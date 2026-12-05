import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ToolCall } from '@fluxos/contracts/agentTypes'
import type { AnyConversationEvent } from '@fluxos/contracts/conversationEvent'
import { ModelSurface } from '@fluxos/models/modelSurface'
import type { PersistedConversation } from './types'
import { ConversationRuntimeRepositoryV2 } from './conversationRuntimeRepositoryV2'

const argumentsJson = ' {\n  "path" : "src/a.ts", "offset": 1\n}\t '
const call: ToolCall = {
  id: 'provider-call', name: 'read_file', arguments: { path: 'src/a.ts', offset: 1 },
  modelInvocation: { name: 'call_tool', arguments: { name: 'read_file', arguments_json: argumentsJson } },
  operationIdentity: { sessionId: 'session', turnId: 'assistant', callId: 'provider-call' },
}

function conversation(root: string, toolCall: ToolCall): PersistedConversation {
  return {
    id: 'conversation', title: 'Gateway invocation', createdAt: 1, updatedAt: 3, mode: 'vibe',
    provider: 'custom', model: 'fixture', workspacePath: root, turnCount: 2,
    turns: [
      { id: 'assistant', role: 'assistant', content: '', timestamp: 1, toolCalls: [structuredClone(toolCall)] },
      { id: 'result', role: 'tool_result', content: '', timestamp: 2,
        toolResults: [{ toolCallId: toolCall.id, name: toolCall.name, output: 'ok', isError: false,
          operationIdentity: toolCall.operationIdentity }] },
    ],
  }
}

describe('model invocation in canonical conversations', () => {
  it.each(['snapshot', 'canonical'] as const)('retains execution and model identities after reopening %s events', mode => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-model-invocation-'))
    try {
      const repository = () => new ConversationRuntimeRepositoryV2(root, 'profile', 'workspace', root)
      const repo = repository()
      const value = conversation(root, call)
      if (mode === 'snapshot') repo.persist(value)
      else {
        let seq = 0
        const append = (type: AnyConversationEvent['type'], payload: unknown) => repo.appendCanonical({
          schemaVersion: 1, eventId: `event-${++seq}`, conversationId: value.id, threadId: value.id,
          runId: 'run', turnId: 'assistant', seq, at: seq, source: 'agent', provenance: 'live', type, payload,
        } as AnyConversationEvent, value)
        append('run.started', { objective: 'Read a file' })
        append('turn.started', { turn: value.turns[0] })
        append('tool.proposed', { toolCall: call })
        append('tool.completed', { toolResult: value.turns[1]!.toolResults![0] })
      }
      const loaded = repository().load(value.id)!
      const restored = loaded.turns.flatMap(turn => turn.toolCalls ?? [])[0]!
      expect(restored).toMatchObject({ name: call.name, arguments: call.arguments,
        modelInvocation: call.modelInvocation, operationIdentity: call.operationIdentity })
      expect(restored.modelInvocation?.arguments.arguments_json).toBe(argumentsJson)
      expect(loaded.turns.flatMap(turn => turn.toolResults ?? [])[0]?.toolCallId).toBe(restored.id)
      const proposed = loaded.canonicalEvents?.find(event => event.type === 'tool.proposed')
      expect(proposed?.type === 'tool.proposed' ? proposed.payload.toolCall.modelInvocation : undefined).toEqual(call.modelInvocation)
      expect(new ModelSurface(undefined, loaded.turns).projectTurns().flatMap(turn => turn.toolCalls ?? [])[0]?.modelInvocation)
        .toEqual(call.modelInvocation)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
