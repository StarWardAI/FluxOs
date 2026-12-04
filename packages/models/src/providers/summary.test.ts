import { afterEach, describe, expect, it } from 'vitest'
import type { AgentTurn } from '@fluxos/contracts/agentTypes'
import type { APIConfig } from '@fluxos/contracts/stateTypes'
import {
  buildContinuationSummaryAnchors,
  buildWarmPrefixContinuationSummaryPrompt,
  collectContinuationHandoffFacts,
} from '../../../agent-runtime/src/contextCompaction'
import { clearEndpointCapabilityCache, recordRejectedParam } from '../endpointCapabilityCache'
import { prepareSummary, readSummary } from './summary'

const sse = (...events: unknown[]) => events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}`).join('\n\n')
const baseConfig: APIConfig = {
  provider: 'anthropic',
  apiKey: 'test-key',
  baseUrl: 'https://api.anthropic.com',
  defaultModel: 'claude-sonnet-4-6',
}

describe('summary responses from current streaming gateways', () => {
  it('reads complete Chat SSE and usage despite a non-stream request', () => {
    const response = readSummary('openai_chat', sse({ id: 'reply', choices: [{ delta: { content: '{"memories":[],' } }] },
      { choices: [{ delta: { content: '"summaries":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } }, '[DONE]'))
    expect(response).toMatchObject({ structured: true, text: '{"memories":[],"summaries":[]}', responseId: 'reply' })
    expect(response.usage.at(-1)).toMatchObject({ input: 100, output: 20 })
  })
  it('reads Responses SSE through its current protocol parser', () => {
    const response = readSummary('openai_responses', sse({ type: 'response.output_text.delta', delta: '{"memories":[],"summaries":[]}' },
      { type: 'response.completed', response: { id: 'reply', status: 'completed', usage: { input_tokens: 10, output_tokens: 5 } } }))
    expect(response.text).toContain('memories'); expect(response.structured).toBe(true)
  })
  it('reads Messages SSE and requires a completed message', () => {
    const response = readSummary('anthropic_messages', sse({ type: 'message_start', message: { id: 'msg', usage: { input_tokens: 10 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"memories":[],"summaries":[]}' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }, { type: 'message_stop' }))
    expect(response.text).toContain('memories'); expect(response.responseId).toBe('msg')
  })
  it('rejects interrupted streams instead of committing partial memory', () => {
    expect(() => readSummary('openai_chat', sse({ choices: [{ delta: { content: '{"memories":[]}' } }] }))).toThrow('incomplete')
    expect(() => readSummary('openai_chat', sse({ choices: [{ delta: { content: '{"memories":[]}' }, finish_reason: 'length' }] }, '[DONE]'))).toThrow('incomplete')
  })
})

describe('warm-prefix compaction prompt and Anthropic cache_control budget (SPEC-17 / SPEC-23)', () => {
  afterEach(() => {
    clearEndpointCapabilityCache()
  })

  it('emits workspace snapshot, anchor checklist, optional tail turns, and strict XML-only instructions with zero duplicated transcript', () => {
    const oldTurns: AgentTurn[] = [
      { id: 'turn-user-1', role: 'user', content: 'UNIQUE_HISTORICAL_TRANSCRIPT_PAYLOAD_ALPHA', timestamp: 1 },
      {
        id: 'turn-assistant-1',
        role: 'assistant',
        content: 'Edited core module.',
        timestamp: 2,
        toolCalls: [{ id: 'tc-1', name: 'edit_file', arguments: { path: 'src/engine.ts' } }],
      },
      {
        id: 'turn-tool-1',
        role: 'tool_result',
        content: '',
        timestamp: 3,
        toolResults: [{ toolCallId: 'tc-1', name: 'edit_file', output: 'UNIQUE_TOOL_RESULT_PAYLOAD_BETA', isError: false }],
      },
    ]
    const recentTurns: AgentTurn[] = [
      { id: 'turn-user-2', role: 'user', content: 'UNIQUE_RECENT_TRANSCRIPT_PAYLOAD_GAMMA', timestamp: 4 },
    ]
    const snapshot = {
      workspacePath: '/repo/fluxos',
      gitStatus: 'M src/engine.ts',
    }
    const facts = collectContinuationHandoffFacts(oldTurns, recentTurns, snapshot)
    const anchors = buildContinuationSummaryAnchors(facts)

    const prompt = buildWarmPrefixContinuationSummaryPrompt(snapshot, anchors)
    expect(prompt).toContain('<workspace_snapshot>')
    expect(prompt).toContain('<workspace_path>/repo/fluxos</workspace_path>')
    expect(prompt).toContain('M src/engine.ts')
    expect(prompt).toContain('<required_anchors>')
    expect(prompt).toContain('- turn-user-2')
    expect(prompt).toContain('- src/engine.ts')
    expect(prompt).toContain('Summarize the conversation above into the exact <continuation_summary> XML structure')
    expect(prompt).toContain('Do NOT call any tools. Output ONLY the <continuation_summary> XML text.')
    expect(prompt).toContain('<conversation_goal>')
    expect(prompt).toContain('<next_step_hint>')
    expect(prompt).not.toContain('<recent_tail_turns>')

    // Zero bytes of duplicated conversation turns or XML history wrappers
    expect(prompt).not.toContain('<older_conversation>')
    expect(prompt).not.toContain('<recent_working_history>')
    expect(prompt).not.toContain('UNIQUE_HISTORICAL_TRANSCRIPT_PAYLOAD_ALPHA')
    expect(prompt).not.toContain('UNIQUE_TOOL_RESULT_PAYLOAD_BETA')
    expect(prompt).not.toContain('UNIQUE_RECENT_TRANSCRIPT_PAYLOAD_GAMMA')

    // Tail turns after warmPrefix capture are included verbatim in <recent_tail_turns>
    const withTailPrompt = buildWarmPrefixContinuationSummaryPrompt(snapshot, anchors, {
      tailTurnsText: '<turn role="tool_result" id="turn-tool-tail">PASS 12 tests</turn>',
    })
    expect(withTailPrompt).toContain('<recent_tail_turns>\n<turn role="tool_result" id="turn-tool-tail">PASS 12 tests</turn>\n</recent_tail_turns>')

    // Empty snapshot omits <workspace_snapshot> completely
    const minimalPrompt = buildWarmPrefixContinuationSummaryPrompt({}, { turnIds: ['u-9'], filePaths: ['a.ts'] })
    expect(minimalPrompt).not.toContain('<workspace_snapshot>')
    expect(minimalPrompt).toContain('- u-9')
    expect(minimalPrompt).toContain('- a.ts')
  })

  it('caps total Anthropic cache_control breakpoints across tools + system + messages to <= 4 on warmPrefix summary', () => {
    const warmPrefix = {
      model: 'claude-sonnet-4-6',
      tools: [
        {
          name: 'tool_one',
          description: 'first',
          input_schema: { type: 'object', properties: { cache_control: { type: 'string' } } },
          cache_control: { type: 'ephemeral' },
        },
        {
          name: 'tool_two',
          description: 'second',
          input_schema: { type: 'object', properties: {} },
          cache_control: { type: 'ephemeral' },
        },
      ],
      system: [
        { type: 'text', text: 'static identity', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 'dynamic workspace', cache_control: { type: 'ephemeral' } },
      ],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'turn 1', cache_control: { type: 'ephemeral' } }] },
        { role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] },
        { role: 'user', content: [{ type: 'text', text: 'turn 2', cache_control: { type: 'ephemeral' } }] },
      ],
      stream: true,
    }
    const beforeSnapshot = structuredClone(warmPrefix)
    const prompt = buildWarmPrefixContinuationSummaryPrompt(undefined, ['turn-2'])

    const prepared = prepareSummary('anthropic_messages', {
      config: baseConfig,
      systemPrompt: 'unused when warmPrefix present',
      prompt,
      maxTokens: 2_048,
      warmPrefix,
    })

    // Caller warmPrefix is never mutated
    expect(warmPrefix).toEqual(beforeSnapshot)
    expect(prepared.body.stream).toBe(false)

    const tools = prepared.body.tools as Array<Record<string, unknown>>
    const system = prepared.body.system as Array<Record<string, unknown>>
    const messages = prepared.body.messages as Array<Record<string, unknown>>

    // Tool input_schema property literally named "cache_control" is untouched
    expect((tools[0].input_schema as Record<string, unknown>).properties).toEqual({ cache_control: { type: 'string' } })

    // Count actual Anthropic cache_control breakpoints across tools + system + messages
    const countBreakpoints = () => {
      let count = 0
      for (const tool of tools) if ('cache_control' in tool) count += 1
      for (const block of system) if ('cache_control' in block) count += 1
      for (const msg of messages) {
        if ('cache_control' in msg) count += 1
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block && typeof block === 'object' && 'cache_control' in (block as Record<string, unknown>)) count += 1
          }
        }
      }
      return count
    }

    expect(countBreakpoints()).toBeLessThanOrEqual(4)
    expect(countBreakpoints()).toBe(4)
    // Last tool, both system blocks, and final warmPrefix message keep their cache breakpoints
    expect(tools[0].cache_control).toBeUndefined()
    expect(tools[1].cache_control).toEqual({ type: 'ephemeral' })
    expect(system[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(system[1].cache_control).toEqual({ type: 'ephemeral' })
    expect(messages).toHaveLength(3)
    expect(messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'turn 2', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: prompt },
      ],
    })
  })

  it('fixes warmPrefix model override, Anthropic user merging & thinking budget reserve, DeepSeek tool_choice omission, and cached param stripping (SPEC-23)', () => {
    // 1 + 2 + 3: Model override, string user content merge, and thinking.budget_tokens XML headroom
    const anthropicWarmStringUser = {
      model: 'claude-opus-4-6-stale',
      thinking: { type: 'enabled', budget_tokens: 16_000 },
      messages: [
        { role: 'user', content: 'first user prompt' },
      ],
      stream: true,
    }
    const anthropicSummary = prepareSummary('anthropic_messages', {
      config: baseConfig,
      systemPrompt: 'unused',
      prompt: 'summarize now',
      maxTokens: 2_048,
      warmPrefix: anthropicWarmStringUser,
    })
    expect(anthropicSummary.body.model).toBe('claude-sonnet-4-6')
    expect(anthropicSummary.body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'first user prompt' },
          { type: 'text', text: 'summarize now' },
        ],
      },
    ])
    expect(anthropicSummary.body.max_tokens).toBe(2_048)
    expect(anthropicSummary.body.thinking).toEqual({ type: 'enabled', budget_tokens: 1_024 })

    // Small maxTokens (<= 1536) boosts max_tokens to 2048 and keeps budget_tokens = 1024 (1024 left for XML)
    const smallBudgetSummary = prepareSummary('anthropic_messages', {
      config: baseConfig,
      systemPrompt: 'unused',
      prompt: 'summarize now',
      maxTokens: 1_200,
      warmPrefix: anthropicWarmStringUser,
    })
    expect(smallBudgetSummary.body.max_tokens).toBe(2_048)
    expect(smallBudgetSummary.body.thinking).toEqual({ type: 'enabled', budget_tokens: 1_024 })

    // 4: DeepSeek Thinking & unsupported tool_choice omit tool_choice: 'none' instead of triggering HTTP 400
    const deepseekChatWarm = {
      model: 'deepseek-chat',
      thinking: { type: 'enabled' },
      tools: [{ type: 'function', function: { name: 'read_file' } }],
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }],
    }
    const deepseekSummary = prepareSummary('openai_chat', {
      config: {
        provider: 'custom',
        apiKey: 'k',
        baseUrl: 'https://relay.example.com/v1',
        defaultModel: 'deepseek-v4-reasoner',
      },
      systemPrompt: 'unused',
      prompt: 'summarize',
      maxTokens: 2_048,
      warmPrefix: deepseekChatWarm,
    })
    expect(deepseekSummary.body.model).toBe('deepseek-v4-reasoner')
    expect(deepseekSummary.body.tool_choice).toBeUndefined()

    const noToolChoiceModelSummary = prepareSummary('openai_chat', {
      config: {
        provider: 'custom',
        apiKey: 'k',
        baseUrl: 'https://relay.example.com/v1',
        defaultModel: 'acme-model',
        modelCapabilities: { supportedParameters: ['tools', 'temperature'] },
      },
      systemPrompt: 'unused',
      prompt: 'summarize',
      maxTokens: 2_048,
      warmPrefix: {
        model: 'acme-model',
        tools: [{ type: 'function', function: { name: 'read_file' } }],
        messages: [{ role: 'user', content: 'hello' }],
      },
    })
    expect(noToolChoiceModelSummary.body.tool_choice).toBeUndefined()

    // 5: Cached rejected parameters from endpointCapabilityCache are stripped before returning
    const proxyConfig: APIConfig = {
      provider: 'custom',
      apiKey: 'k',
      baseUrl: 'https://vllm.example.com/v1',
      defaultModel: 'kimi-k3',
    }
    recordRejectedParam(proxyConfig, 'openai_chat', 'max_completion_tokens')
    recordRejectedParam(proxyConfig, 'openai_chat', 'parallel_tool_calls')
    const cachedStrippedSummary = prepareSummary('openai_chat', {
      config: proxyConfig,
      systemPrompt: 'unused',
      prompt: 'summarize',
      maxTokens: 2_048,
      warmPrefix: {
        model: 'kimi-k3',
        tools: [{ type: 'function', function: { name: 'read_file' } }],
        parallel_tool_calls: true,
        messages: [{ role: 'user', content: 'hello' }],
      },
    })
    expect(cachedStrippedSummary.body.parallel_tool_calls).toBeUndefined()
    expect(cachedStrippedSummary.body.max_completion_tokens).toBeUndefined()
    expect(cachedStrippedSummary.body.max_tokens).toBe(2_048)
  })
})
