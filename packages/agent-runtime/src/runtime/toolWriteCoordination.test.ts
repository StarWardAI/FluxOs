import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AgentTool, ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import { AgentRunControl } from './runControl'
import { ToolCallLifecycle } from './toolCallLifecycle'
import { acquireToolWrite, acquireToolWriteAsync, needsWriteCoordination } from './toolWriteCoordinator'
import { createAgentRunInterruption } from './runControl'
import { getToolByName } from '@fluxos/tools/toolRegistry'
import { ToolOperationStore } from '@fluxos/tools/toolOperationStore'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })))
function workspace() { const root = mkdtempSync(join(tmpdir(), 'fluxagent-write-scope-')); roots.push(root); return root }

const writeTool: AgentTool = {
  name: 'write_file', description: 'write', category: 'write', parameters: [],
  isReadOnly: false, isDestructive: false, isConcurrencySafe: false,
  access: { source: 'builtin', exposure: 'resident', output: 'ToolResult',
    resources: [{ kind: 'filesystem', access: 'write', scope: 'workspace', argument: 'path' }] },
}
const call = (id: string): ToolCall => ({ id, name: 'write_file', arguments: { path: 'shared.txt', content: id } })
const result = (tc: ToolCall): ToolResult => ({ toolCallId: tc.id, name: tc.name, output: 'written', isError: false })
function lifecycle(execute: (tc: ToolCall) => Promise<ToolResult>) {
  const runControl = new AgentRunControl()
  runControl.start()
  return new ToolCallLifecycle({ runControl, resolveTool: () => writeTool,
    validate: () => undefined, authorize: async () => null, execute })
}

describe('cross-lifecycle write ownership', () => {
  it('coordinates global memory mutations across different workspace overlays of one profile', () => {
    const root = workspace(), tool = getToolByName('remember')!
    const firstScope = { memoryRoot: join(root, 'a', 'memory'), globalMemoryRoot: join(root, 'profile-a', 'memory') }
    const secondScope = { memoryRoot: join(root, 'b', 'memory'), globalMemoryRoot: firstScope.globalMemoryRoot }
    const memoryCall: ToolCall = { id: 'memory', name: 'remember', arguments: { text: 'preference' } }
    const release = acquireToolWrite(memoryCall, tool, firstScope)!
    try {
      expect(acquireToolWrite(memoryCall, tool, secondScope)).toBeUndefined()
      const independent = acquireToolWrite(memoryCall, tool, { memoryRoot: join(root, 'c', 'memory'), globalMemoryRoot: join(root, 'profile-b', 'memory') })
      expect(independent).toBeTypeOf('function')
      independent?.()
    } finally { release() }
    const after = acquireToolWrite(memoryCall, tool, secondScope)
    expect(after).toBeTypeOf('function')
    after?.()
  })

  it('admits authorized cancellation without depending on mutation journal health', async () => {
    const store = new ToolOperationStore(join(workspace(), 'unavailable'))
    const begin = vi.spyOn(store, 'begin').mockImplementation(() => { throw new Error('fixture disk full') })
    const runControl = new AgentRunControl()
    runControl.start()
    const execute = vi.fn(async (tc: ToolCall) => result(tc))
    const cancellation = new ToolCallLifecycle({ runControl, resolveTool: () => getToolByName('kill_terminal'),
      validate: () => undefined, authorize: async () => null, execute,
      operations: { store, identity: () => ({ sessionId: 'owner', turnId: 'turn', callId: 'stop' }) } })
    expect(await cancellation.execute({ id: 'stop', name: 'kill_terminal', arguments: { session_id: 'terminal' } })).toMatchObject({ isError: false })
    expect(execute).toHaveBeenCalledOnce()
    expect(begin).not.toHaveBeenCalled()
  })
  it('keeps trusted cancellation available while the target data-plane invocation owns host resources', () => {
    const command = getToolByName('run_command')!
    const release = acquireToolWrite({ id: 'running', name: 'run_command', arguments: { command: 'fixture' } }, command, { sessionId: 'owner' })!
    const controls: Array<() => void> = []
    try {
      for (const name of ['kill_terminal', 'cancel_agent', 'close_agent']) {
        const tool = getToolByName(name)!
        const call: ToolCall = { id: name, name, arguments: { session_id: 'terminal', agent_id: name } }
        const control = acquireToolWrite(call, tool, { sessionId: 'owner' })
        if (control) controls.push(control)
        expect(control, name).toBeTypeOf('function')
        expect(acquireToolWrite(call, { ...tool, access: { ...tool.access, source: 'external' } }, { sessionId: 'owner' })).toBeUndefined()
      }
    } finally { controls.forEach(control => control()); release() }
  })
  it('allows independent files but rejects normalized and symbolic aliases to the same file', () => {
    const root = workspace()
    mkdirSync(join(root, 'folder'))
    symlinkSync(join(root, 'folder'), join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    const firstCall = { ...call('first'), arguments: { path: 'folder/new.txt' } }
    const release = acquireToolWrite(firstCall, writeTool, { workspacePath: root })!
    try {
      expect(acquireToolWrite({ ...call('alias'), arguments: { path: 'alias/./new.txt' } }, writeTool, { workspacePath: root })).toBeUndefined()
      const independent = acquireToolWrite({ ...call('independent'), arguments: { path: 'folder/other.txt' } }, writeTool, { workspacePath: root })
      expect(independent).toBeTypeOf('function')
      independent?.()
    } finally { release() }
  })

  it('rejects repository/file overlap including dot-prefixed children without partial ownership', () => {
    const root = workspace()
    const repository: AgentTool = { ...writeTool, name: 'git_restore', access: { ...writeTool.access,
      resources: [{ kind: 'repository', access: 'write', scope: 'workspace' }] } }
    const release = acquireToolWrite(call('repository'), repository, { workspacePath: root })!
    try {
      expect(acquireToolWrite({ ...call('file'), arguments: { path: '..ordinary-file' } }, writeTool, { workspacePath: root })).toBeUndefined()
    } finally { release() }
    const next = acquireToolWrite(call('after'), writeTool, { workspacePath: root })
    expect(next).toBeTypeOf('function')
    next?.()
  })

  it('scopes apply_patch locks to target paths so disjoint patches and memory writes do not block each other', () => {
    const root = workspace()
    const patchTool = getToolByName('apply_patch')!
    const rememberTool = getToolByName('remember')!
    const patchA: ToolCall = {
      id: 'patch-a',
      name: 'apply_patch',
      arguments: { patch: '*** Begin Patch\n*** Add File: src/a.ts\n+export const a = 1\n*** End Patch' },
    }
    const patchB: ToolCall = {
      id: 'patch-b',
      name: 'apply_patch',
      arguments: { patch: '*** Begin Patch\n*** Add File: src/b.ts\n+export const b = 2\n*** End Patch' },
    }
    const patchOverlap: ToolCall = {
      id: 'patch-overlap',
      name: 'apply_patch',
      arguments: { patch: '*** Begin Patch\n*** Add File: src/a.ts\n+export const a = 3\n*** End Patch' },
    }
    const releaseA = acquireToolWrite(patchA, patchTool, { workspacePath: root })!
    expect(releaseA).toBeTypeOf('function')
    try {
      expect(acquireToolWrite(patchOverlap, patchTool, { workspacePath: root })).toBeUndefined()
      const releaseB = acquireToolWrite(patchB, patchTool, { workspacePath: root })
      expect(releaseB).toBeTypeOf('function')
      releaseB?.()
      const releaseMem = acquireToolWrite(
        { id: 'mem', name: 'remember', arguments: { text: 'note' } },
        rememberTool,
        { memoryRoot: join(root, '.fluxagent', 'memory') },
      )
      expect(releaseMem).toBeTypeOf('function')
      releaseMem?.()
    } finally {
      releaseA()
    }
  })

  it('uses a coarse domain for unknown external effects and releases it on failure', async () => {
    const failing = lifecycle(async () => { throw new Error('unknown external outcome') })
    expect(await failing.execute(call('failed'))).toMatchObject({ isError: true, recovery: { effects: 'unknown' } })
    expect(await lifecycle(async tc => result(tc)).execute(call('after'))).toMatchObject({ isError: false })
  })

  it('never dispatches pre-cancelled writers and releases ownership after cancellation', async () => {
    const controller = new AbortController()
    controller.abort(createAgentRunInterruption('stop'))
    const execute = vi.fn(async (tc: ToolCall) => result(tc))
    const rejected = lifecycle(execute)
    expect(await rejected.execute(call('before'), controller.signal)).toMatchObject({ errorKind: 'abort' })
    expect(execute).not.toHaveBeenCalled()
    const during = new AbortController()
    expect(await lifecycle(async tc => { during.abort(createAgentRunInterruption('stop')); return result(tc) }).execute(call('during'), during.signal))
      .toMatchObject({ errorKind: 'abort' })
    expect(await rejected.execute(call('after'))).toMatchObject({ isError: false })
  })

  it.runIf(process.platform === 'darwin' || process.platform === 'win32')('conservatively rejects case aliases before the file exists', () => {
    const root = workspace()
    const release = acquireToolWrite({ ...call('one'), arguments: { path: 'NEW.txt' } }, writeTool, { workspacePath: root })!
    try { expect(acquireToolWrite({ ...call('two'), arguments: { path: 'new.txt' } }, writeTool, { workspacePath: root })).toBeUndefined() }
    finally { release() }
  })
  it('queues competing foreground writers in fair FIFO order and supports timeout/abort while queued', async () => {
    const root = workspace()
    const order: string[] = []
    let startedFirst!: () => void
    let releaseFirst!: () => void
    const firstReady = new Promise<void>(resolve => { startedFirst = resolve })
    const firstHeld = new Promise<void>(resolve => { releaseFirst = resolve })
    const makeLifecycle = (fn: (tc: ToolCall) => Promise<ToolResult>, writeLockTimeoutMs?: number) => {
      const runControl = new AgentRunControl()
      runControl.start()
      return new ToolCallLifecycle({
        runControl,
        resolveTool: () => writeTool,
        validate: () => undefined,
        authorize: async () => null,
        execute: fn,
        writeScope: () => ({ workspacePath: root }),
        writeLockTimeoutMs,
      })
    }

    const first = makeLifecycle(async tc => {
      order.push(`start:${tc.id}`)
      startedFirst()
      await firstHeld
      order.push(`end:${tc.id}`)
      return result(tc)
    })
    const second = makeLifecycle(async tc => {
      order.push(`start:${tc.id}`)
      order.push(`end:${tc.id}`)
      return result(tc)
    })
    const third = makeLifecycle(async tc => {
      order.push(`start:${tc.id}`)
      order.push(`end:${tc.id}`)
      return result(tc)
    })
    const timedOutExec = vi.fn(async (tc: ToolCall) => result(tc))
    const timedOut = makeLifecycle(timedOutExec, 15)

    const p1 = first.execute(call('first'))
    await firstReady
    const p2 = second.execute(call('second'))
    const p3 = third.execute(call('third'))
    const pTimeout = timedOut.execute(call('timed-out'))

    expect(await pTimeout).toMatchObject({
      isError: true,
      errorKind: 'timeout',
      recovery: { effects: 'none' },
    })
    expect(timedOutExec).not.toHaveBeenCalled()
    expect(order).toEqual(['start:first'])

    releaseFirst()
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r1).toMatchObject({ isError: false })
    expect(r2).toMatchObject({ isError: false })
    expect(r3).toMatchObject({ isError: false })
    expect(order).toEqual([
      'start:first',
      'end:first',
      'start:second',
      'end:second',
      'start:third',
      'end:third',
    ])
  })

  it('scopes run_command locks to workspace-shell and skips exclusive locks for pure read-only commands', async () => {
    const wsA = workspace()
    const wsB = workspace()
    const runCommandTool = getToolByName('run_command')!

    const mutatingA1: ToolCall = { id: 'cmd-a1', name: 'run_command', arguments: { command: 'npm run build' } }
    const mutatingA2: ToolCall = { id: 'cmd-a2', name: 'run_command', arguments: { command: 'npm run lint --fix' } }
    const mutatingB: ToolCall = { id: 'cmd-b', name: 'run_command', arguments: { command: 'npm run build' } }
    const readOnlyA: ToolCall = { id: 'cmd-ro', name: 'run_command', arguments: { command: 'git status --short' } }

    expect(needsWriteCoordination(runCommandTool, mutatingA1)).toBe(true)
    expect(needsWriteCoordination(runCommandTool, readOnlyA)).toBe(false)

    const releaseA1 = await acquireToolWriteAsync(mutatingA1, runCommandTool, { workspacePath: wsA })
    try {
      // Disjoint workspace B acquires immediately without waiting for workspace A
      const releaseB = acquireToolWrite(mutatingB, runCommandTool, { workspacePath: wsB })
      expect(releaseB).toBeTypeOf('function')
      releaseB?.()

      // Read-only command in workspace A does not contend with mutating command in workspace A
      const releaseRo = acquireToolWrite(readOnlyA, runCommandTool, { workspacePath: wsA })
      expect(releaseRo).toBeTypeOf('function')
      releaseRo?.()

      // Second mutating command in workspace A queues behind A1 and resolves once A1 releases
      let a2Acquired = false
      const pA2 = acquireToolWriteAsync(mutatingA2, runCommandTool, { workspacePath: wsA }).then(rel => {
        a2Acquired = true
        return rel
      })
      await new Promise(r => setTimeout(r, 15))
      expect(a2Acquired).toBe(false)
      releaseA1()
      const releaseA2 = await pA2
      expect(a2Acquired).toBe(true)
      releaseA2()
    } finally {
      releaseA1()
    }
  })
})
