import { describe, expect, it } from 'vitest'
import type { AgentTurn } from '@fluxos/contracts/agentTypes'
import { normalizeAnthropicToolMessages, normalizeOpenAIToolMessages } from './modelMessages'
import { getModelProviderAdapter } from './modelProvider'
import { ModelSurface } from './modelSurface'
import { turnToModelMessages } from './modelTurnMessages'

function readTurnPair(
  index: number,
  path: string,
  output: string,
  extraArgs: Record<string, unknown> = {},
  options: { isError?: boolean; sourceVersion?: string } = {},
): [AgentTurn, AgentTurn] {
  const callId = `call_read_${index}`
  return [
    {
      id: `asst_${index}`,
      role: 'assistant',
      content: '',
      timestamp: index * 10,
      toolCalls: [{ id: callId, name: 'read_file', arguments: { path, ...extraArgs } }],
    },
    {
      id: `res_${index}`,
      role: 'tool_result',
      content: '',
      timestamp: index * 10 + 1,
      toolResults: [{
        toolCallId: callId,
        name: 'read_file',
        output,
        isError: options.isError ?? false,
        retrieval: {
          operation: 'read_file',
          resources: [{ path, ...(options.sourceVersion ? { sourceVersion: options.sourceVersion } : {}) }],
        },
      }],
    },
  ]
}

describe('ModelSurface micro-compaction & superseded read_file deduplication (SPEC-02 §2.3)', () => {
  it('folds older full-file read_file results into a compact superseded stub while preserving the newest read and 100% tool pairing', () => {
    const fileBodyV1 = 'export function alpha() {\n  return 1\n}\n'.repeat(25)
    const fileBodyV2 = 'export function alpha() {\n  return 2\n}\n'.repeat(25)
    const otherBody = 'export const untouched = true\n'.repeat(20)

    const turns: AgentTurn[] = [
      { id: 'u1', role: 'user', content: 'Inspect files', timestamp: 1 },
      ...readTurnPair(1, 'src/alpha.ts', fileBodyV1, {}, { sourceVersion: '1'.repeat(64) }),
      ...readTurnPair(2, 'src/other.ts', otherBody, {}, { sourceVersion: '2'.repeat(64) }),
      ...readTurnPair(3, 'src/alpha.ts', fileBodyV2, {}, { sourceVersion: '3'.repeat(64) }),
      { id: 'a_done', role: 'assistant', content: 'Inspected.', timestamp: 99 },
    ]

    const surface = new ModelSurface(undefined, turns)
    expect(surface.deduplicateSupersededFileReads()).toBe(true)
    // Idempotent on second invocation
    expect(surface.deduplicateSupersededFileReads()).toBe(false)
    expect(surface.getState().generation).toBe(1)

    const projected = surface.projectConversationTurns()
    const toolTurns = projected.filter(t => t.role === 'tool_result')
    expect(toolTurns).toHaveLength(3)
    expect(toolTurns[0]?.toolResults?.[0]?.output).toBe('[superseded by newer read_file of src/alpha.ts]')
    expect(toolTurns[1]?.toolResults?.[0]?.output).toBe(otherBody)
    expect(toolTurns[2]?.toolResults?.[0]?.output).toBe(fileBodyV2)

    // Verify 100% tool_use <-> tool_result pairing in both Anthropic and OpenAI wire formats
    const anthropicWire = normalizeAnthropicToolMessages(projected.flatMap(t => turnToModelMessages(t, 'anthropic')))
    expect(JSON.stringify(anthropicWire)).not.toContain('The tool result is unavailable')
    const openAIWire = normalizeOpenAIToolMessages(projected.flatMap(t => turnToModelMessages(t, 'openai')))
    expect(JSON.stringify(openAIWire)).not.toContain('The tool result is unavailable')
  })

  it('preserves distinct line-range slices while folding repeated identical slices and ignoring failed reads', () => {
    const sliceA = '1: line one\n2: line two\n'.repeat(10)
    const sliceB = '51: line fifty-one\n52: line fifty-two\n'.repeat(10)

    const turns: AgentTurn[] = [
      { id: 'u1', role: 'user', content: 'Check slices', timestamp: 1 },
      ...readTurnPair(1, 'src/large.ts', sliceA, { offset: 1, limit: 50 }),
      ...readTurnPair(2, 'src/large.ts', sliceB, { offset: 51, limit: 50 }),
      ...readTurnPair(3, 'src/large.ts', sliceA, { offset: 1, limit: 50 }),
      ...readTurnPair(4, 'src/large.ts', 'ENOENT: permission denied', {}, { isError: true }),
    ]

    const surface = new ModelSurface(undefined, turns)
    expect(surface.deduplicateSupersededFileReads()).toBe(true)

    const toolTurns = surface.projectConversationTurns().filter(t => t.role === 'tool_result')
    // Read #1 (offset 1, limit 50) superseded by Read #3 (same offset 1, limit 50, identical output)
    expect(toolTurns[0]?.toolResults?.[0]?.output).toBe('[superseded by newer read_file of src/large.ts]')
    // Read #2 (offset 51, limit 50) is a distinct range and is NOT superseded
    expect(toolTurns[1]?.toolResults?.[0]?.output).toBe(sliceB)
    // Read #3 (latest offset 1, limit 50) is kept intact because Read #4 failed with isError=true
    expect(toolTurns[2]?.toolResults?.[0]?.output).toBe(sliceA)
    expect(toolTurns[3]?.toolResults?.[0]?.isError).toBe(true)
  })

  it('supports keepRecentToolTurns and minCharsToPrune with structured metadata receipts in pruneStaleToolResults', () => {
    const bigSearchOutput = 'match line in src/engine.ts\n'.repeat(40) // > 600 chars
    const shortOutput = 'tiny output' // < 600 chars
    const recentOutput = 'recent file contents\n'.repeat(45) // > 600 chars, inside recent window

    const turns: AgentTurn[] = [
      { id: 'u1', role: 'user', content: 'Run deep investigation', timestamp: 1 },
      // Tool turn 1 (older than keepRecentToolTurns=6, > 600 chars -> pruned with snapshot metadata!)
      {
        id: 'a_old_search',
        role: 'assistant',
        content: '',
        timestamp: 2,
        toolCalls: [{ id: 'tc_old_search', name: 'search_content', arguments: { pattern: 'engine' } }],
      },
      {
        id: 'tr_old_search',
        role: 'tool_result',
        content: '',
        timestamp: 3,
        toolResults: [{
          toolCallId: 'tc_old_search',
          name: 'search_content',
          output: bigSearchOutput,
          isError: false,
          retrieval: { operation: 'search_content', resources: [], snapshot: 'snap_99', total: 42 },
        }],
      },
      // Tool turn 2 (older than keepRecentToolTurns=6, but < 600 chars -> kept intact!)
      {
        id: 'a_old_short',
        role: 'assistant',
        content: '',
        timestamp: 4,
        toolCalls: [{ id: 'tc_old_short', name: 'run_command', arguments: { command: 'pwd' } }],
      },
      {
        id: 'tr_old_short',
        role: 'tool_result',
        content: '',
        timestamp: 5,
        toolResults: [{ toolCallId: 'tc_old_short', name: 'run_command', output: shortOutput, isError: false }],
      },
    ]

    // Append 6 recent tool turns (protected by keepRecentToolTurns: 6)
    for (let i = 1; i <= 6; i += 1) {
      const [asst, res] = readTurnPair(10 + i, `src/recent_${i}.ts`, recentOutput, {}, { sourceVersion: 'a'.repeat(64) })
      turns.push(asst, res)
    }

    const surface = new ModelSurface(undefined, turns)
    expect(surface.pruneStaleToolResults({ keepRecentToolTurns: 6, minCharsToPrune: 600 })).toBe(true)
    expect(surface.pruneStaleToolResults({ keepRecentToolTurns: 6, minCharsToPrune: 600 })).toBe(false)

    const toolTurns = surface.projectConversationTurns().filter(t => t.role === 'tool_result')
    expect(toolTurns).toHaveLength(8)
    // Old large search output was pruned with snapshot metadata
    expect(toolTurns[0]?.toolResults?.[0]?.output).toContain('older search_content result omitted from model context')
    expect(toolTurns[0]?.toolResults?.[0]?.output).toContain('snapshot=snap_99 total=42')
    // Old short output below minCharsToPrune was untouched
    expect(toolTurns[1]?.toolResults?.[0]?.output).toBe(shortOutput)
    // All 6 recent tool turns remain 100% byte-identical
    for (let i = 2; i < 8; i += 1) {
      expect(toolTurns[i]?.toolResults?.[0]?.output).toBe(recentOutput)
    }

    // Pruned toolResult carries isCompactedStub: true internally, which adapters strip before wire serialization
    expect((toolTurns[0]?.toolResults?.[0] as { isCompactedStub?: boolean })?.isCompactedStub).toBe(true)
    expect((toolTurns[1]?.toolResults?.[0] as { isCompactedStub?: boolean })?.isCompactedStub).toBeUndefined()

    const projectedTurns = surface.projectConversationTurns()
    for (const protocol of ['anthropic_messages', 'openai_chat'] as const) {
      const format = protocol === 'anthropic_messages' ? 'anthropic' : 'openai'
      const prepared = getModelProviderAdapter(protocol).prepare({
        config: {
          provider: format === 'anthropic' ? 'anthropic' : 'openai',
          apiKey: 'k',
          baseUrl: 'https://api.example.com/v1',
          defaultModel: format === 'anthropic' ? 'claude-sonnet-4-6' : 'gpt-5.6',
        },
        model: null,
        settings: {},
        systemPrompt: 'system',
        messages: projectedTurns.flatMap(t => turnToModelMessages(t, format)),
        tools: [],
        externalTools: [],
        traceHeaders: {},
        promptCacheKey: () => 'cache-key',
      })
      expect(JSON.stringify(prepared.body)).not.toContain('isCompactedStub')
    }
  })
})
