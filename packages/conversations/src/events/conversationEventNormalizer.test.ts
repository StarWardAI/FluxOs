import { describe, expect, it } from 'vitest'
import type { AgentEventType } from '@fluxos/agent-runtime/agentEngine'
import type { AgentSession, AgentTurn, ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import type { WorkRun } from '@fluxos/contracts/workExecutionTypes'
import { ConversationEventLog } from './conversationEventLog'
import { ConversationEventNormalizer } from './conversationEventNormalizer'

const userTurn: AgentTurn = {
  id: 'user-1',
  role: 'user',
  content: '检查项目',
  timestamp: 10,
  metadata: { workRunId: 'run-1' },
}

const assistantTurn: AgentTurn = {
  id: 'assistant-1',
  role: 'assistant',
  content: '检查完成',
  timestamp: 20,
  metadata: {
    workRunId: 'run-1',
    thinking: { content: '先分析项目', status: 'complete', source: 'provider' },
  },
}

const session: AgentSession = {
  id: 'conversation-1',
  mode: 'vibe',
  turns: [userTurn, assistantTurn],
  currentTaskId: null,
  createdAt: 1,
  updatedAt: 20,
  totalTokens: { input: 1, output: 1 },
}

function append(log: ConversationEventLog, events: ReturnType<ConversationEventNormalizer['normalizeAgent']>) {
  return log.appendMany(events)
}

describe('ConversationEventNormalizer', () => {
  it('binds live tool proposals and results to their owning assistant turn after stream completion', () => {
    const normalizer = new ConversationEventNormalizer('conversation-1')
    normalizer.startRun({ runId: 'run-1' })
    const identity = { sessionId: 'conversation-1', turnId: 'assistant-1', callId: 'tool-1' }
    normalizer.normalizeAgent({ type: 'turn:complete', turn: assistantTurn })
    const proposed = normalizer.normalizeAgent({ type: 'tool:call', toolCall: {
      id: 'tool-1', name: 'read_file', arguments: { path: 'notes.md' }, operationIdentity: identity,
    } })
    const completed = normalizer.normalizeAgent({ type: 'tool:result', toolResult: {
      toolCallId: 'tool-1', name: 'read_file', output: 'retained result', isError: false, operationIdentity: identity,
    } })
    expect(proposed[0]).toMatchObject({ type: 'tool.proposed', turnId: 'assistant-1' })
    expect(completed[0]).toMatchObject({ type: 'tool.completed', turnId: 'assistant-1' })
  })

  it('does not duplicate the full task tree and tool history in canonical runtime events', () => {
    const normalizer = new ConversationEventNormalizer('conversation-1')
    normalizer.startRun({runId: 'run-1'})
    expect(normalizer.normalizeAgent({type: 'active:task', context: null})).toEqual([])
    expect(normalizer.normalizeAgent({type: 'task:update', taskId: 'task', status: 'completed', progress: 100})).toEqual([])
    expect(normalizer.normalizeAgent({type: 'task:system', context: null, tree: []})).toEqual([])
  })

  it('sends each large tool result once and resets activity baselines on activation', () => {
    const normalizer = new ConversationEventNormalizer('conversation-1')
    normalizer.startRun({runId: 'run-1'})
    const run: WorkRun = {id: 'run-1', conversationId: 'conversation-1', objective: 'Read', presentation: 'work', status: 'running', phase: 'tool_running', rootStepIds: [], steps: {}, activities: {}, startedAt: 1, updatedAt: 2}
    const old = {id: 'old', runId: run.id, kind: 'tool' as const, title: 'read_file', status: 'completed' as const, attempt: 1, startedAt: 1, updatedAt: 2, result: 'x'.repeat(100_000)}
    const update = (current: WorkRun) => normalizer.normalizeAgent({type: 'work:execution', snapshot: {schemaVersion: 1, currentRunId: run.id, runs: [current]}}).find(event => event.type === 'execution.updated')!
    const first = update({...run, activities: {old}})
    expect(first.payload.update.runs[0].activities.old.result).toHaveLength(100_000)
    const second = update({...run, updatedAt: 3, activities: {old: {...old}, fresh: {...old, id: 'fresh', result: 'small'}}})
    expect(Object.keys(second.payload.update.runs[0].activities)).toEqual(['fresh'])
    expect(JSON.stringify(second)).not.toContain('x'.repeat(100))
    const third = update({...run, activities: {fresh: {...old, id: 'fresh', result: 'corrected'}}})
    expect(third.payload.update.removedActivityIds[run.id]).toEqual(['old'])
    expect(third.payload.update.runs[0].activities.fresh.result).toBe('corrected')
    update({ ...run, activities: { old, fresh: { ...old, id: 'fresh', result: 'corrected' } } })
    const terminal = normalizer.finishRun({ outcome: 'completed', run: {
      ...run, status: 'completed', phase: 'completed', completedAt: 4,
      activities: { old: { ...old }, final: { ...old, id: 'final', result: 'settled here' } },
    } }).find(event => event.type === 'run.completed')!
    expect(terminal.payload.run?.activities).toEqual({ final: expect.objectContaining({ result: 'settled here' }) })
    expect(terminal.payload.removedActivityIds).toEqual(['fresh'])
    expect(JSON.stringify(terminal)).not.toContain('x'.repeat(100))
    normalizer.activate('conversation-1')
    normalizer.startRun({runId: 'run-1'})
    expect(update({...run, activities: {old}}).payload.update.runs[0].activities.old.result).toHaveLength(100_000)
  })

  it('emits command activities only when their captured process outcome or other fields change', () => {
    const normalizer = new ConversationEventNormalizer('conversation-1')
    normalizer.startRun({ runId: 'run-1' })
    const activity = {
      id: 'command', runId: 'run-1', kind: 'tool', title: 'run_command', status: 'running',
      attempt: 1, startedAt: 1, updatedAt: 2, result: 'command output\n'.repeat(6000), process: { state: 'running' },
    } as const
    const run: WorkRun = {
      id: 'run-1', conversationId: 'conversation-1', objective: 'Check', presentation: 'work',
      status: 'running', phase: 'tool_running', rootStepIds: [], steps: {}, activities: { command: activity },
      startedAt: 1, updatedAt: 2,
    }
    const update = (current: WorkRun) => normalizer.normalizeAgent({
      type: 'work:execution', snapshot: { schemaVersion: 1, currentRunId: run.id, runs: [structuredClone(current)] },
    }).find(event => event.type === 'execution.updated')!.payload.update.runs[0].activities

    expect(update(run).command.process).toEqual({ state: 'running' })
    expect(update(run)).toEqual({})
    const exited: WorkRun = { ...run, activities: { command: { ...activity, process: { state: 'exited', exitCode: 1 } } } }
    expect(update(exited).command.process).toEqual({ state: 'exited', exitCode: 1 })
    expect(update(exited)).toEqual({})
    const terminal = normalizer.finishRun({
      outcome: 'completed', run: { ...structuredClone(exited), status: 'completed', phase: 'completed', completedAt: 3 },
    }).find(event => event.type === 'run.completed')!
    expect(terminal.payload.run?.activities).toEqual({})
  })

  it('normalizes an ordinary send into one ordered run, turn, step, stream, and terminal lifecycle', () => {
    const normalizer = new ConversationEventNormalizer('conversation-1')
    const log = new ConversationEventLog('conversation-1')

    log.appendMany(normalizer.startRun({ runId: 'run-1', objective: userTurn.content, at: 1 }))
    append(log, normalizer.normalizeAgent({ type: 'turn:start', turn: userTurn }, { at: 2 }))
    append(log, normalizer.normalizeAgent({ type: 'stream:start' }, { at: 3 }))
    append(log, normalizer.normalizeAgent({ type: 'stream:thinking_delta', text: '先分析项目' }, { at: 4 }))
    append(log, normalizer.normalizeAgent({ type: 'stream:delta', text: '检查完成' }, { at: 5 }))
    append(log, normalizer.normalizeAgent({ type: 'stream:end' }, { at: 6 }))
    append(log, normalizer.normalizeAgent({ type: 'turn:complete', turn: assistantTurn }, { at: 7 }))
    append(log, normalizer.normalizeAgent({ type: 'session:complete', session }, { at: 8 }))
    log.appendMany(normalizer.finishRun({ outcome: 'completed', at: 8 }))

    expect(log.getEvents().map(event => event.type)).toEqual([
      'run.started',
      'turn.started',
      'step.started',
      'stream.started',
      'stream.delta',
      'stream.started',
      'stream.delta',
      'stream.ended',
      'stream.ended',
      'step.completed',
      'stream.committed',
      'stream.committed',
      'turn.completed',
      'run.completed',
    ])
    expect(log.getEvents().every((event, index) => event.seq === index + 1)).toBe(true)
    expect(log.getEvents().find(event => event.type === 'step.started')).toMatchObject({ runId: 'run-1', stepId: 'run-1:step:1' })
  })

  it('keeps an edited user turn visible while starting a fresh live run without duplicating the turn fact', () => {
    const normalizer = new ConversationEventNormalizer('conversation-1')
    const log = new ConversationEventLog('conversation-1')
    const edited = { ...userTurn, content: '检查整个项目', timestamp: 30 }

    log.appendMany(normalizer.restoreTurns([edited]))
    log.appendMany(normalizer.startRun({ runId: 'run-1', objective: edited.content, at: 31 }))
    append(log, normalizer.normalizeAgent({ type: 'turn:start', turn: edited }, { at: 32 }))
    log.appendMany(normalizer.finishRun({ outcome: 'completed', at: 33 }))

    expect(log.getEvents().map(event => event.type)).toEqual([
      'turn.started',
      'run.completed',
      'run.started',
      'run.completed',
    ])
    expect(log.getEvents()[0]).toMatchObject({ provenance: 'restored', turnId: 'user-1' })
    expect(log.getEvents()[1]).toMatchObject({ provenance: 'restored', runId: 'run-1', payload: { outcome: 'interrupted' } })
    expect(log.getEvents()[2]).toMatchObject({ provenance: 'live', runId: 'run-1' })
    expect(log.getEvents()[3]).toMatchObject({ provenance: 'live', runId: 'run-1', payload: { outcome: 'completed' } })
  })

  it('assigns stable step ids across a tool continuation', () => {
    const normalizer = new ConversationEventNormalizer('conversation-1')
    const log = new ConversationEventLog('conversation-1')
    const toolCall: ToolCall = { id: 'tool-1', name: 'read_file', arguments: { path: 'a.ts' } }
    const toolResult: ToolResult = { toolCallId: 'tool-1', name: 'read_file', output: 'ok', isError: false }

    log.appendMany(normalizer.startRun({ runId: 'run-1', at: 1 }))
    for (const event of [
      { type: 'stream:start' },
      { type: 'stream:delta', text: '先读取' },
      { type: 'stream:end' },
      { type: 'tool:call', toolCall },
      { type: 'tool:result', toolResult },
      { type: 'stream:start' },
      { type: 'stream:delta', text: '最终答案' },
      { type: 'stream:end' },
    ] satisfies AgentEventType[]) append(log, normalizer.normalizeAgent(event))

    const events = log.getEvents()
    expect(events.filter(event => event.type === 'step.started').map(event => event.stepId)).toEqual(['run-1:step:1', 'run-1:step:2'])
    expect(events.find(event => event.type === 'tool.proposed')).toMatchObject({ stepId: 'run-1:step:1', itemId: 'tool-1' })
    expect(events.find(event => event.type === 'tool.completed')).toMatchObject({ stepId: 'run-1:step:1', itemId: 'tool-1' })
  })

  it('preserves approval identity from request through resolution', () => {
    const normalizer = new ConversationEventNormalizer('conversation-1')
    normalizer.startRun({ runId: 'run-1' })
    const requested = normalizer.normalizeAgent({
      type: 'approval:state',
      requestId: 'approval-1',
      requestKind: 'permission',
      state: 'requested',
      question: 'Allow write?',
      options: ['allow-once', 'deny'],
      reason: '需要确认写入',
      ui: { workflow: 'design-atlas', stage: 'research-gate', renderer: 'choice', title: '选择研究深度' },
      toolName: 'write_file',
      path: 'a.ts',
    })
    const resolved = normalizer.normalizeAgent({
      type: 'approval:state',
      requestId: 'approval-1',
      requestKind: 'permission',
      state: 'resolved',
      decision: 'allow-once',
      question: 'Allow write?',
      toolName: 'write_file',
      path: 'a.ts',
    })

    expect(requested[0]).toMatchObject({
      type: 'approval.requested',
      itemId: 'approval-1',
      runId: 'run-1',
      payload: {
        options: ['allow-once', 'deny'],
        reason: '需要确认写入',
        ui: { workflow: 'design-atlas', stage: 'research-gate' },
      },
    })
    expect([...requested, ...resolved]).toMatchObject([
      { type: 'approval.requested', itemId: 'approval-1', runId: 'run-1' },
      { type: 'approval.resolved', itemId: 'approval-1', runId: 'run-1' },
    ])
  })

  it('settles an open step and run as interrupted after pause and stop', () => {
    const normalizer = new ConversationEventNormalizer('conversation-1')
    const log = new ConversationEventLog('conversation-1')
    log.appendMany(normalizer.startRun({ runId: 'run-1' }))
    append(log, normalizer.normalizeAgent({ type: 'stream:start' }))
    append(log, normalizer.normalizeAgent({ type: 'stream:thinking_delta', text: '处理中' }))
    append(log, normalizer.normalizeAgent({ type: 'run:state', state: { phase: 'paused', updatedAt: 4 } }))
    log.appendMany(normalizer.finishRun({ outcome: 'interrupted', at: 5 }))

    expect(log.getEvents().find(event => event.type === 'step.completed')?.payload).toEqual({ index: 1, outcome: 'interrupted' })
    expect(log.getEvents().at(-1)).toMatchObject({ type: 'run.completed', payload: { outcome: 'interrupted' } })
  })

  it('leaves failure settlement to the run owner and publishes it exactly once', () => {
    const normalizer = new ConversationEventNormalizer('conversation-1')
    const log = new ConversationEventLog('conversation-1')
    log.appendMany(normalizer.startRun({ runId: 'run-1' }))
    append(log, normalizer.normalizeAgent({ type: 'error', error: 'network failed' }))
    append(log, normalizer.normalizeAgent({ type: 'error', error: 'duplicate failure' }))
    expect(log.getEvents().filter(event => event.type === 'run.completed')).toHaveLength(0)
    log.appendMany(normalizer.finishRun({ outcome: 'failed', error: 'network failed' }))
    log.appendMany(normalizer.finishRun({ outcome: 'failed', error: 'duplicate failure' }))

    expect(log.getEvents().filter(event => event.type === 'run.completed')).toEqual([
      expect.objectContaining({ payload: { outcome: 'failed', error: 'network failed' } }),
    ])
  })

  it('never regresses a completed run back to a running phase', () => {
    const normalizer = new ConversationEventNormalizer('conversation-1')
    const log = new ConversationEventLog('conversation-1')
    log.appendMany(normalizer.startRun({ runId: 'run-1' }))
    append(log, normalizer.normalizeAgent({ type: 'session:complete', session }))
    log.appendMany(normalizer.finishRun({ outcome: 'completed' }))
    append(log, normalizer.normalizeAgent({ type: 'run:state', state: { phase: 'completed', updatedAt: 10 } }))

    expect(log.getEvents().map(event => event.type)).toEqual(['run.started', 'run.completed'])
  })

  it('restores deterministic facts with explicit restored provenance', () => {
    const toolCall: ToolCall = { id: 'tool-1', name: 'read_file', arguments: { path: 'a.ts' } }
    const toolResult: ToolResult = { toolCallId: 'tool-1', name: 'read_file', output: 'ok', isError: false }
    const turns: AgentTurn[] = [
      userTurn,
      { ...assistantTurn, toolCalls: [toolCall] },
      { id: 'result-1', role: 'tool_result', content: 'ok', timestamp: 30, toolResults: [toolResult], metadata: { workRunId: 'run-1' } },
    ]
    const first = new ConversationEventNormalizer('conversation-1').restoreTurns(turns)
    const second = new ConversationEventNormalizer('conversation-1').restoreTurns(turns)

    expect(first).toEqual(second)
    expect(first.every(event => event.provenance === 'restored')).toBe(true)
    expect(first.map(event => event.type)).toContain('tool.completed')
    expect(first.at(-1)).toMatchObject({ type: 'run.completed', runId: 'run-1', payload: { outcome: 'interrupted' } })
  })

  it('closes every legacy run according to its last durable turn', () => {
    const interruptedAssistant: AgentTurn = {
      ...assistantTurn,
      id: 'assistant-interrupted',
      content: '只完成了一部分',
      metadata: { ...assistantTurn.metadata, interrupted: true },
    }
    const nextUser: AgentTurn = {
      ...userTurn,
      id: 'user-2',
      content: '继续检查',
      timestamp: 30,
      metadata: { workRunId: 'run-2' },
    }
    const nextAssistant: AgentTurn = {
      ...assistantTurn,
      id: 'assistant-2',
      timestamp: 40,
      metadata: { ...assistantTurn.metadata, workRunId: 'run-2' },
    }

    const completed = new ConversationEventNormalizer('conversation-1').restoreTurns([userTurn, assistantTurn])
    const interrupted = new ConversationEventNormalizer('conversation-1').restoreTurns([userTurn, interruptedAssistant])
    const pendingInput = new ConversationEventNormalizer('conversation-1').restoreTurns([userTurn])
    const consecutiveRuns = new ConversationEventNormalizer('conversation-1').restoreTurns([userTurn, nextUser, nextAssistant])

    expect(completed.at(-1)).toMatchObject({ type: 'run.completed', payload: { outcome: 'completed' } })
    expect(interrupted.at(-1)).toMatchObject({ type: 'run.completed', payload: { outcome: 'interrupted' } })
    expect(pendingInput.at(-1)).toMatchObject({ type: 'run.completed', payload: { outcome: 'interrupted' } })
    expect(consecutiveRuns.filter(event => event.type === 'run.completed')).toMatchObject([
      { runId: 'run-1', payload: { outcome: 'interrupted' } },
      { runId: 'run-2', payload: { outcome: 'completed' } },
    ])
  })
})
