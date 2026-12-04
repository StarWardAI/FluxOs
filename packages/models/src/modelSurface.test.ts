import { describe, expect, it, vi } from 'vitest'
import type { AgentTurn } from '@fluxos/contracts/agentTypes'
import type { ModelSurfaceSnapshotUpdate } from '@fluxos/contracts/modelSurfaceTypes'
import { ModelSurface } from './modelSurface'

function turn(id: string, role: AgentTurn['role'], content: string, timestamp: number): AgentTurn {
  return { id, role, content, timestamp }
}

describe('ModelSurface', () => {
  it('preserves literal gateway arguments through persistence and detects envelope changes', () => {
    const argumentsJson = ' {\n  "path" : "a.ts"\n}\t '
    const turns: AgentTurn[] = [{ id: 'assistant-1', role: 'assistant', content: '', timestamp: 1,
      toolCalls: [{ id: 'call', name: 'read_file', arguments: { path: 'a.ts' },
        modelInvocation: { name: 'call_tool', arguments: { name: 'read_file', arguments_json: argumentsJson } } }] }]
    const surface = new ModelSurface(undefined, turns)
    const restored = new ModelSurface(JSON.parse(JSON.stringify(surface.getState())))
    expect(restored.projectTurns()).toEqual(turns)
    const changed = structuredClone(turns)
    changed[0]!.toolCalls![0]!.modelInvocation!.arguments.arguments_json = '{"path":"a.ts"}'
    expect(restored.syncTurns(changed)).toBe(true)
    expect(restored.getState().generation).toBe(1)
    expect(surface.projectTurns()[0]!.toolCalls![0]!.modelInvocation!.arguments.arguments_json).toBe(argumentsJson)
  })

  it('keeps caller-owned turns and returned projections isolated while applying internal replacements', () => {
    const turns: AgentTurn[] = [
      turn('user-1', 'user', 'inspect', 1),
      { id: 'result-1', role: 'tool_result', content: '', timestamp: 2, toolResults: [{ toolCallId: 'call', name: 'read_file', output: 'x'.repeat(200), isError: false }] },
      turn('assistant-1', 'assistant', 'done', 3),
      turn('user-2', 'user', 'next', 4),
    ]
    const original = structuredClone(turns)
    const surface = new ModelSurface(undefined, turns)
    const prior = surface.projectTurns()
    expect(surface.enforceImageBudget()).toBe(false)
    expect(surface.pruneStaleToolResults()).toBe(true)
    expect(turns).toEqual(original)
    expect(prior).toEqual(original)
    const projected = surface.projectTurns()
    projected[1]!.toolResults![0]!.output = 'caller mutation'
    expect(surface.projectTurns()[1]!.toolResults![0]!.output).toContain('result omitted')
    expect(new ModelSurface(surface.getState()).projectTurns()).toEqual(surface.projectTurns())
  })
  it('keeps unchanged history append-only and snapshots only changed state', () => {
    const surface = new ModelSurface()
    const turns = [turn('user-1', 'user', 'build it', 1)]

    expect(surface.syncTurns(turns)).toBe(true)
    expect(surface.appendSnapshot('work_execution', '<work>one</work>', 2)).toBe(true)
    expect(surface.appendSnapshot('work_execution', '<work>one</work>', 3)).toBe(false)
    expect(surface.syncTurns([...turns, turn('assistant-1', 'assistant', 'working', 4)])).toBe(true)

    const state = surface.getState()
    expect(state.generation).toBe(0)
    expect(state.events.map(event => event.kind)).toEqual(['turn', 'snapshot', 'turn'])
    expect(surface.projectTurns().map(item => item.content)).toEqual([
      'build it',
      expect.stringContaining('<work>one</work>'),
      'working',
    ])
  })

  it('records one explicit replacement when an earlier turn changes', () => {
    const surface = new ModelSurface(undefined, [turn('user-1', 'user', 'before', 1)])
    surface.appendSnapshot('runtime', 'workspace A', 2)

    expect(surface.syncTurns([turn('user-1', 'user', 'after', 1)])).toBe(true)
    const state = surface.getState()
    const replacement = state.events.at(-1)
    expect(replacement).toMatchObject({ kind: 'replacement', generation: 1, reason: 'turn_divergence' })
    expect(surface.projectConversationTurns().map(item => item.content)).toEqual(['after'])
    expect(surface.projectTurns().some(item => item.content.includes('workspace A'))).toBe(true)
  })

  it('retries the same snapshot commit before writing a later relocation and append', () => {
    const surface = new ModelSurface(undefined, [turn('user-1', 'user', 'before', 1)])
    const record = vi.fn<(id: string, update: ModelSurfaceSnapshotUpdate) => void>()
      .mockImplementationOnce(() => { throw new Error('projection acknowledgement failed') })
    surface.setSnapshotRecorder(record)
    surface.appendSnapshot('work_execution', 'step one', 2)
    expect(() => surface.flushSnapshots()).toThrow('projection acknowledgement failed')

    surface.syncTurns([turn('user-1', 'user', 'revised', 1), turn('user-2', 'user', 'continue', 3)])
    surface.appendSnapshot('activated_skill:tests', 'run tests', 4)
    surface.flushSnapshots()
    surface.flushSnapshots()

    expect(record).toHaveBeenCalledTimes(3)
    expect(record.mock.calls[1]).toEqual(record.mock.calls[0])
    expect(record.mock.calls[0]?.[1]).toMatchObject({
      appended: [{ after: { turnId: 'user-1' }, snapshot: { revision: 1, content: 'step one' } }],
    })
    expect(record.mock.calls[2]?.[1]).toMatchObject({
      relocate: { turnId: 'user-2' }, appended: [{ after: { turnId: 'user-2' }, snapshot: { revision: 1, content: 'run tests' } }],
    })
    expect(record.mock.calls[2]?.[0]).not.toBe(record.mock.calls[0]?.[0])
  })

  it('prunes stale tool output through a replacement generation', () => {
    const surface = new ModelSurface(undefined, [
      turn('user-1', 'user', 'inspect', 1),
      { id: 'assistant-1', role: 'assistant', content: '', timestamp: 2, toolCalls: [{ id: 'call-1', name: 'read_file', arguments: { path: 'a.ts' } }] },
      { id: 'result-1', role: 'tool_result', content: '', timestamp: 3, toolResults: [{ toolCallId: 'call-1', name: 'read_file', output: 'x'.repeat(200), isError: false }] },
      turn('assistant-2', 'assistant', 'done', 4),
      turn('user-2', 'user', 'next', 5),
    ])

    expect(surface.pruneStaleToolResults()).toBe(true)
    expect(surface.getState()).toMatchObject({ generation: 1 })
    expect(surface.projectTurns()[2]?.toolResults?.[0]?.output).toContain('result omitted from model context')
    expect(surface.pruneStaleToolResults()).toBe(false)
    const generation = surface.getState().generation
    expect(surface.syncTurns([
      turn('user-1', 'user', 'inspect', 1),
      { id: 'assistant-1', role: 'assistant', content: '', timestamp: 2, toolCalls: [{ id: 'call-1', name: 'read_file', arguments: { path: 'a.ts' } }] },
      { id: 'result-1', role: 'tool_result', content: '', timestamp: 3, toolResults: [{ toolCallId: 'call-1', name: 'read_file', output: 'x'.repeat(200), isError: false }] },
      turn('assistant-2', 'assistant', 'done', 4),
      turn('user-2', 'user', 'next', 5),
    ])).toBe(false)
    expect(surface.getState().generation).toBe(generation)
  })

  it('evicts old images in one explicit replacement while retaining the newest evidence', () => {
    const image = (id: string, timestamp: number): AgentTurn => ({
      id: `user-${id}`,
      role: 'user',
      content: id,
      timestamp,
      metadata: { attachments: [{ id, type: 'image', path: `/tmp/${id}.png`, mime: 'image/png', filename: `${id}.png`, size: 100 }] },
    })
    const surface = new ModelSurface(undefined, [image('one', 1), image('two', 2), image('three', 3), image('four', 4)])

    expect(surface.enforceImageBudget({ maxImages: 3, maxImageBytes: 1000, maxTotalBytes: 1000 })).toBe(true)
    const projected = surface.projectConversationTurns()
    expect(projected[0]?.metadata?.attachments).toBeUndefined()
    expect(projected[0]?.content).toContain('explicit model-context replacement')
    expect(projected.slice(1).flatMap(item => item.metadata?.attachments ?? []).map(item => item.id)).toEqual(['two', 'three', 'four'])
  })

  it('round-trips persisted state without changing projected messages', () => {
    const surface = new ModelSurface(undefined, [turn('user-1', 'user', 'hello', 1)])
    surface.appendSnapshot('work_execution', 'step 1', 2)
    const restored = new ModelSurface(surface.getState())

    expect(restored.projectTurns()).toEqual(surface.projectTurns())
    expect(restored.firstDifference(surface.projectTurns())).toBeNull()
  })

  it('marks snapshot turns with isSyntheticContext, preserves sent prefix before lastAssistantIndex by default, and deduplicates history when explicitly requested (SPEC-18 / SPEC-23)', () => {
    const surface = new ModelSurface(undefined, [turn('user-1', 'user', 'implement feature', 1)])
    surface.appendSnapshot('work_execution', '<work>rev 1</work>', 2)
    surface.appendSnapshot('activated_skill:lint', '<skill>lint v1</skill>', 3)
    surface.syncTurns([
      turn('user-1', 'user', 'implement feature', 1),
      turn('assistant-1', 'assistant', 'step 1 done', 4),
    ])
    surface.appendSnapshot('work_execution', '<work>rev 2</work>', 5)
    surface.appendSnapshot('work_execution', '<work>rev 3</work>', 6)
    surface.appendSnapshot('activated_skill:lint', '<skill>lint v2</skill>', 7)

    // Hot-cache & durable V2 replay default: all recorded snapshots remain in-place with synthetic metadata
    const projected = surface.projectTurns()
    const snapshotTurns = projected.filter(item => item.id.startsWith('model-surface-snapshot:'))
    expect(snapshotTurns).toHaveLength(5)
    expect(snapshotTurns.every(item => item.metadata?.isSyntheticContext === true)).toBe(true)
    expect(projected[3]?.id).toBe('assistant-1')
    expect(snapshotTurns[3]?.content).toContain('<work>rev 3</work>')
    expect(snapshotTurns[4]?.content).toContain('source="activated_skill:lint" revision="2"')

    // Cold-cache / explicit historical deduplication drops superseded historical snapshots
    const deduplicatedHistory = surface.projectTurns({ deduplicateHistoricalSnapshots: true })
    const historicalSnapshots = deduplicatedHistory.filter(item => item.id.startsWith('model-surface-snapshot:'))
    expect(historicalSnapshots).toHaveLength(2)
    expect(historicalSnapshots[0]?.content).toContain('revision="3"')
    expect(historicalSnapshots[0]?.content).toContain('<work>rev 3</work>')
    expect(historicalSnapshots[1]?.content).toContain('source="activated_skill:lint" revision="2"')
    expect(JSON.stringify(deduplicatedHistory)).not.toContain('<work>rev 1</work>')
    expect(JSON.stringify(deduplicatedHistory)).not.toContain('<work>rev 2</work>')
    expect(JSON.stringify(deduplicatedHistory)).not.toContain('<skill>lint v1</skill>')
  })

  it('keeps 0..lastAssistantIndex turn IDs and indices 100% invariant when appending new fact_ledger snapshots in the tail (SPEC-23)', () => {
    const surface = new ModelSurface(undefined, [turn('user-1', 'user', 'audit engine', 1)])
    surface.appendSnapshot('fact_ledger', '<ledger>v1</ledger>', 2)
    const sentTurns: AgentTurn[] = [
      turn('user-1', 'user', 'audit engine', 1),
      {
        id: 'assistant-read',
        role: 'assistant',
        content: '',
        timestamp: 3,
        toolCalls: [{ id: 'tc-big', name: 'read_file', arguments: { path: 'src/big.ts' } }],
      },
      {
        id: 'result-big',
        role: 'tool_result',
        content: '',
        timestamp: 4,
        toolResults: [{ toolCallId: 'tc-big', name: 'read_file', output: 'line\n'.repeat(200), isError: false }],
      },
      turn('assistant-summary', 'assistant', 'Read big.ts.', 5),
    ]
    surface.syncTurns(sentTurns)

    const beforeTailSnapshots = surface.projectTurns()
    const lastAssistantIndex = beforeTailSnapshots.map(t => t.role).lastIndexOf('assistant')
    expect(lastAssistantIndex).toBe(4)
    const cachedPrefixIds = beforeTailSnapshots.slice(0, lastAssistantIndex + 1).map(t => t.id)
    expect(cachedPrefixIds).toEqual([
      'user-1',
      expect.stringMatching(/^model-surface-snapshot:fact_ledger:1:/),
      'assistant-read',
      'result-big',
      'assistant-summary',
    ])

    // Append newer fact_ledger snapshots after assistant-summary + user-2
    surface.syncTurns([...sentTurns, turn('user-2', 'user', 'apply fix', 6)])
    surface.appendSnapshot('fact_ledger', '<ledger>v2</ledger>', 7)
    surface.appendSnapshot('fact_ledger', '<ledger>v3</ledger>', 8)

    const afterTailSnapshots = surface.projectTurns()
    // Every turn ID and index in 0..lastAssistantIndex is 100% unchanged (zero KV-cache shift!)
    expect(afterTailSnapshots.slice(0, lastAssistantIndex + 1).map(t => t.id)).toEqual(cachedPrefixIds)
    expect(afterTailSnapshots.slice(0, lastAssistantIndex + 1)).toEqual(beforeTailSnapshots.slice(0, lastAssistantIndex + 1))

    // Durable snapshots remain intact in the tail prior to cold-cache pruning
    const tailTurns = afterTailSnapshots.slice(lastAssistantIndex + 1)
    expect(tailTurns).toHaveLength(3)
    expect(tailTurns[0]?.id).toBe('user-2')
    expect(tailTurns[2]?.id).toMatch(/^model-surface-snapshot:fact_ledger:3:/)
    expect(tailTurns[2]?.content).toContain('<ledger>v3</ledger>')

    // Cold-cache pruneStaleToolResults cleans up superseded historical snapshots
    expect(surface.pruneStaleToolResults()).toBe(true)
    const afterColdPrune = surface.projectTurns()
    expect(JSON.stringify(afterColdPrune)).not.toContain('<ledger>v1</ledger>')
    expect(JSON.stringify(afterColdPrune)).not.toContain('<ledger>v2</ledger>')
    expect(afterColdPrune.filter(t => t.id.startsWith('model-surface-snapshot:fact_ledger:'))).toHaveLength(1)
  })
})
