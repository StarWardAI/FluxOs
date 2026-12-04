import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AgentTool, ToolCall } from '@fluxos/contracts/agentTypes'
import { parseApplyPatch } from '@fluxos/tools/applyPatch'
import { listOwnedBackgroundCommands } from '@fluxos/tools/backgroundCommandOwnership'
import { analyzeShellCommandSecurity } from '@fluxos/tools/shellSecurity'

export const DEFAULT_TOOL_WRITE_LOCK_TIMEOUT_MS = 30_000

export interface ToolWriteScope {
  workspacePath?: string
  sessionId?: string
  memoryRoot?: string
  globalMemoryRoot?: string
}

export interface AcquireToolWriteOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export class ToolWriteConflictError extends Error {
  constructor(
    readonly kind: 'background_conflict' | 'timeout' | 'aborted',
    message: string,
  ) {
    super(message)
    this.name = 'ToolWriteConflictError'
  }
}

type Resource =
  | { kind: 'host' }
  | { kind: 'workspace-shell'; workspacePath: string }
  | { kind: 'path'; path: string }
  | { kind: 'session'; id: string }
  | { kind: 'control'; target: 'agent' | 'terminal'; id: string }

interface QueuedWaiter {
  readonly wanted: Resource[]
  readonly resolve: (release: () => void) => void
  readonly reject: (error: unknown) => void
  cleanup: () => void
}

// One cooperative host process. This is neither an OS lock nor a remote lease.
const owners = new Map<symbol, Resource[]>()
const waitQueue: QueuedWaiter[] = []

function normalizePath(path: string): string {
  return process.platform === 'darwin' ? path.normalize('NFC').toLowerCase()
    : process.platform === 'win32' ? path.toLowerCase() : path
}

function canonicalPath(path: string): string {
  let ancestor = resolve(path)
  const missing: string[] = []
  for (;;) {
    try {
      const canonical = join(realpathSync.native(ancestor), ...missing)
      // Conservative on platforms that commonly use case-insensitive volumes,
      // including not-yet-created leaves. False conflicts are safer than aliasing.
      return normalizePath(canonical)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP' && code !== 'EACCES' && code !== 'EPERM') {
        return normalizePath(resolve(path))
      }
      const parent = dirname(ancestor)
      if (parent === ancestor) return normalizePath(resolve(path))
      missing.unshift(basename(ancestor))
      ancestor = parent
    }
  }
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

function pathsOverlap(leftPath: string, rightPath: string): boolean {
  return contains(leftPath, rightPath) || contains(rightPath, leftPath)
}

function overlaps(left: Resource, right: Resource): boolean {
  if (left.kind === 'control' || right.kind === 'control') {
    return left.kind === 'control' && right.kind === 'control' && left.target === right.target
      && (left.id === right.id || !left.id || !right.id)
  }
  if (left.kind === 'session' || right.kind === 'session') {
    return left.kind === 'session' && right.kind === 'session' && left.id === right.id
  }
  if (left.kind === 'host' || right.kind === 'host') return true
  const leftPath = left.kind === 'workspace-shell' ? left.workspacePath : left.path
  const rightPath = right.kind === 'workspace-shell' ? right.workspacePath : right.path
  return pathsOverlap(leftPath, rightPath)
}

function resourceSetsOverlap(left: readonly Resource[], right: readonly Resource[]): boolean {
  return left.some(l => right.some(r => overlaps(l, r)))
}

export function isPureReadOnlyShellCommand(call: ToolCall, tool: AgentTool): boolean {
  if (tool.access.source !== 'builtin' || tool.name !== 'run_command') return false
  if (call.arguments.run_in_background === true || call.arguments.unsandboxed === true) return false
  if (call.arguments.verification != null) return false
  const command = typeof call.arguments.command === 'string' ? call.arguments.command.trim() : ''
  if (!command) return false
  const analysis = analyzeShellCommandSecurity(command, { platform: process.platform })
  return analysis.verdict === 'allow' && analysis.isReadOnly === true && !analysis.misparsingSuspected
}

function resources(call: ToolCall, tool: AgentTool, scope: ToolWriteScope): Resource[] {
  if (isCancellationControl(tool)) {
    const terminal = tool.name === 'kill_terminal'
    return [{ kind: 'control', target: terminal ? 'terminal' : 'agent', id: String(call.arguments[terminal ? 'session_id' : 'agent_id'] ?? '') }]
  }
  if (tool.access.source === 'builtin' && tool.name === 'write_terminal') {
    const id = String(call.arguments.session_id ?? '')
    for (const command of listOwnedBackgroundCommands()) {
      if (command.sessionId === id) return [{ kind: 'control', target: 'terminal', id }]
    }
  }
  if (tool.access.source === 'builtin' && tool.name === 'run_command') {
    if (scope.workspacePath) {
      const wsCanonical = canonicalPath(scope.workspacePath)
      const shellTargets: Resource[] = [{ kind: 'workspace-shell', workspacePath: wsCanonical }]
      if (typeof call.arguments.cwd === 'string' && call.arguments.cwd.trim()) {
        const cwdCanonical = canonicalPath(resolve(scope.workspacePath, call.arguments.cwd))
        if (!contains(wsCanonical, cwdCanonical)) {
          shellTargets.push({ kind: 'workspace-shell', workspacePath: cwdCanonical })
        }
      }
      return shellTargets
    }
    return [{ kind: 'host' }]
  }
  const writes = tool.access.resources.filter(resource => resource.access !== 'read')
  // Only trusted host declarations are used; never infer shell effects from text.
  if (!writes.length) return [{ kind: 'host' }]
  const declared = writes.flatMap<Resource>(resource => {
    if ((resource.kind === 'session' || resource.kind === 'memory') && resource.scope === 'run' && scope.sessionId) {
      return [{ kind: 'session', id: scope.sessionId }]
    }
    if (resource.kind === 'memory' && resource.scope === 'profile' && scope.memoryRoot) {
      return [{ kind: 'path', path: canonicalPath(scope.memoryRoot) }]
    }
    if (resource.kind === 'filesystem' && resource.access === 'write'
      && resource.argument === 'path' && typeof call.arguments.path === 'string' && scope.workspacePath) {
      return [{ kind: 'path', path: canonicalPath(resolve(scope.workspacePath, call.arguments.path)) }]
    }
    if (resource.kind === 'filesystem' && resource.access === 'write'
      && resource.argument === 'patch' && typeof call.arguments.patch === 'string' && scope.workspacePath) {
      try {
        const operations = parseApplyPatch(call.arguments.patch)
        const targets: Resource[] = []
        for (const op of operations) {
          targets.push({ kind: 'path', path: canonicalPath(resolve(scope.workspacePath, op.path)) })
          if (op.kind === 'update' && op.moveTo) {
            targets.push({ kind: 'path', path: canonicalPath(resolve(scope.workspacePath, op.moveTo)) })
          }
        }
        if (targets.length > 0) return targets
      } catch {
        return [{ kind: 'host' }]
      }
    }
    if (resource.kind === 'repository' && resource.scope === 'workspace' && scope.workspacePath) {
      return [{ kind: 'path', path: canonicalPath(scope.workspacePath) }]
    }
    // Unresolved or unparseable effects take the coarse host domain.
    return [{ kind: 'host' }]
  })
  if (scope.globalMemoryRoot && writes.some(resource => resource.kind === 'memory' && resource.scope === 'profile')) {
    declared.push({ kind: 'path', path: canonicalPath(scope.globalMemoryRoot) })
  }
  return declared
}

export function needsWriteCoordination(tool: AgentTool, call?: ToolCall): boolean {
  if (call && isPureReadOnlyShellCommand(call, tool)) return false
  return !tool.isReadOnly || tool.access.resources.some(resource => resource.access !== 'read'
    && !(resource.kind === 'memory' && resource.scope === 'run'))
}

function isCancellationControl(tool: AgentTool): boolean {
  return tool.access.source === 'builtin' && ['kill_terminal', 'cancel_agent', 'close_agent'].includes(tool.name)
}

export function needsOperationReceipt(tool: AgentTool): boolean {
  // Cancellation uses the target's process/task ownership and termination
  // receipts. It must remain available even when the mutation journal is full.
  return !isCancellationControl(tool)
    && !(tool.access.source === 'builtin' && ['tool_search', 'use_skill'].includes(tool.name))
}

function hasBackgroundCommandConflict(wanted: readonly Resource[]): boolean {
  for (const command of listOwnedBackgroundCommands()) {
    const workspace: Resource = { kind: 'path', path: canonicalPath(command.workspace) }
    const cwd: Resource = { kind: 'path', path: canonicalPath(command.cwd) }
    if (wanted.some(resource => overlaps(resource, workspace) || overlaps(resource, cwd))) {
      return true
    }
  }
  return false
}

function hasOwnerConflict(wanted: readonly Resource[]): boolean {
  for (const held of owners.values()) {
    if (resourceSetsOverlap(wanted, held)) return true
  }
  return false
}

function createRelease(token: symbol): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    owners.delete(token)
    drainWaitQueue()
  }
}

function drainWaitQueue(): void {
  let index = 0
  while (index < waitQueue.length) {
    const waiter = waitQueue[index]!
    if (hasBackgroundCommandConflict(waiter.wanted)) {
      waitQueue.splice(index, 1)
      waiter.cleanup()
      waiter.reject(new ToolWriteConflictError(
        'background_conflict',
        'Write conflict: another invocation or a background command owns an overlapping resource. This call was not dispatched. Confirm the earlier work has ended with read_terminal or stop it if needed, then inspect current state before retrying.',
      ))
      continue
    }
    const blockedByEarlierWaiter = waitQueue
      .slice(0, index)
      .some(earlier => resourceSetsOverlap(waiter.wanted, earlier.wanted))
    if (blockedByEarlierWaiter || hasOwnerConflict(waiter.wanted)) {
      index += 1
      continue
    }
    waitQueue.splice(index, 1)
    waiter.cleanup()
    const token = Symbol('tool-write')
    owners.set(token, waiter.wanted)
    waiter.resolve(createRelease(token))
  }
}

/**
 * Non-blocking immediate try-acquire. Atomically claims every resource if free
 * (and not behind an overlapping FIFO waiter), or returns undefined.
 */
export function acquireToolWrite(call: ToolCall, tool: AgentTool, scope: ToolWriteScope): (() => void) | undefined {
  if (isPureReadOnlyShellCommand(call, tool)) {
    return () => {}
  }
  const wanted = resources(call, tool, scope)
  if (hasBackgroundCommandConflict(wanted)) return undefined
  if (hasOwnerConflict(wanted)) return undefined
  if (waitQueue.some(waiter => resourceSetsOverlap(wanted, waiter.wanted))) return undefined
  const token = Symbol('tool-write')
  owners.set(token, wanted)
  return createRelease(token)
}

/**
 * Fair FIFO async resource lock with AbortSignal and timeout support.
 * Background daemon conflicts fail immediately with a diagnostic error so the
 * model can inspect or stop the background session; foreground invocation
 * contentions wait in strict FIFO arrival order up to `timeoutMs`.
 */
export function acquireToolWriteAsync(
  call: ToolCall,
  tool: AgentTool,
  scope: ToolWriteScope,
  options: AcquireToolWriteOptions = {},
): Promise<() => void> {
  const { signal, timeoutMs = DEFAULT_TOOL_WRITE_LOCK_TIMEOUT_MS } = options
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason ?? new ToolWriteConflictError('aborted', 'Write lock acquisition aborted before dispatch.'),
    )
  }
  if (isPureReadOnlyShellCommand(call, tool)) {
    return Promise.resolve(() => {})
  }
  const wanted = resources(call, tool, scope)
  if (hasBackgroundCommandConflict(wanted)) {
    return Promise.reject(new ToolWriteConflictError(
      'background_conflict',
      'Write conflict: another invocation or a background command owns an overlapping resource. This call was not dispatched. Confirm the earlier work has ended with read_terminal or stop it if needed, then inspect current state before retrying.',
    ))
  }
  const blockedByQueued = waitQueue.some(waiter => resourceSetsOverlap(wanted, waiter.wanted))
  if (!blockedByQueued && !hasOwnerConflict(wanted)) {
    const token = Symbol('tool-write')
    owners.set(token, wanted)
    return Promise.resolve(createRelease(token))
  }

  return new Promise<() => void>((resolveLease, rejectLease) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const removeFromQueue = () => {
      const idx = waitQueue.indexOf(waiter)
      if (idx >= 0) {
        waitQueue.splice(idx, 1)
        drainWaitQueue()
      }
    }
    const onAbort = () => {
      waiter.cleanup()
      removeFromQueue()
      rejectLease(
        signal?.reason ?? new ToolWriteConflictError('aborted', 'Write lock acquisition aborted while queued.'),
      )
    }
    const waiter: QueuedWaiter = {
      wanted,
      resolve: resolveLease,
      reject: rejectLease,
      cleanup: () => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        signal?.removeEventListener('abort', onAbort)
      },
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      timer = setTimeout(() => {
        waiter.cleanup()
        removeFromQueue()
        rejectLease(new ToolWriteConflictError(
          'timeout',
          `Write lock timeout after ${timeoutMs}ms waiting for an overlapping resource to release.`,
        ))
      }, timeoutMs)
    }
    waitQueue.push(waiter)
  })
}
