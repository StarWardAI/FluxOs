import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AgentTool, ToolCall } from '@fluxos/contracts/agentTypes'
import { parseApplyPatch } from '@fluxos/tools/applyPatch'
import { listOwnedBackgroundCommands } from '@fluxos/tools/backgroundCommandOwnership'

export interface ToolWriteScope {
  workspacePath?: string
  sessionId?: string
  memoryRoot?: string
  globalMemoryRoot?: string
}

type Resource = { kind: 'host' } | { kind: 'path'; path: string } | { kind: 'session'; id: string }
  | { kind: 'control'; target: 'agent' | 'terminal'; id: string }
// One cooperative host process. This is neither an OS lock nor a remote lease.
const owners = new Map<symbol, Resource[]>()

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

function overlaps(left: Resource, right: Resource): boolean {
  if (left.kind === 'control' || right.kind === 'control') {
    return left.kind === 'control' && right.kind === 'control' && left.target === right.target
      && (left.id === right.id || !left.id || !right.id)
  }
  if (left.kind === 'session' || right.kind === 'session') {
    return left.kind === 'session' && right.kind === 'session' && left.id === right.id
  }
  if (left.kind === 'host' || right.kind === 'host') return true
  return contains(left.path, right.path) || contains(right.path, left.path)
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

export function needsWriteCoordination(tool: AgentTool): boolean {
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

/** Atomically claims every resource or rejects; never holds a partial lock set. */
export function acquireToolWrite(call: ToolCall, tool: AgentTool, scope: ToolWriteScope): (() => void) | undefined {
  const wanted = resources(call, tool, scope)
  if ([...owners.values()].some(held => wanted.some(left => held.some(right => overlaps(left, right))))) return undefined
  for (const command of listOwnedBackgroundCommands()) {
    const workspace: Resource = { kind: 'path', path: canonicalPath(command.workspace) }
    const cwd: Resource = { kind: 'path', path: canonicalPath(command.cwd) }
    if (wanted.some(resource => overlaps(resource, workspace) || overlaps(resource, cwd))) return undefined
  }
  const token = Symbol('tool-write')
  owners.set(token, wanted)
  return () => { owners.delete(token) }
}
