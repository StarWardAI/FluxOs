import { describe, expect, it, vi } from 'vitest'
import type { AgentTool, AgentTurn } from '@fluxos/contracts/agentTypes'
import { normalizeOpenAIToolMessages } from '../modelMessages'
import { toResponsesInput } from '../modelProtocol'
import { ModelSurface } from '../modelSurface'
import { turnToModelMessages } from '../modelTurnMessages'
import { exchangeModelRequest } from '../modelProvider'
import { anthropicAdapter, resetAnthropicThinkingPrefixBindings } from './anthropicAdapter'
import { openAIChatAdapter } from './openAIChatAdapter'
import { openAIResponsesAdapter } from './openAIResponsesAdapter'

describe('DeepSeek multi-step reasoning_content preservation and historical stripping (SPEC-10)', () => {
  it('strips reasoning_content before the last genuine user message while preserving it across active multi-step tool loops', () => {
    const messages = normalizeOpenAIToolMessages([
      { role: 'system', content: 'You are FluxAgent.' },
      { role: 'user', content: 'First question' },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Historical step 1 reasoning',
        tool_calls: [{ id: 'tc_hist_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
      },
      { role: 'tool', tool_call_id: 'tc_hist_1', content: '{"status":"succeeded","output":"const a = 1"}' },
      {
        role: 'assistant',
        content: 'Answered first question',
        reasoning_content: 'Historical final reasoning',
      },
      { role: 'user', content: 'Second question requiring multi-step tools' },
      {
        role: 'assistant',
        content: '',
        reasoning: 'Active step 1 reasoning via reasoning field',
        tool_calls: [{ id: 'tc_active_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } }],
      },
      { role: 'tool', tool_call_id: 'tc_active_1', content: '{"status":"succeeded","output":"const b = 2"}' },
      {
        role: 'assistant',
        content: '',
        // Empty/missing reasoning on active DeepSeek tool loop must default to ''
        tool_calls: [{ id: 'tc_active_2', type: 'function', function: { name: 'read_file', arguments: '{"path":"c.ts"}' } }],
      },
      { role: 'tool', tool_call_id: 'tc_active_2', content: '{"status":"succeeded","output":"const c = 3"}' },
    ], { provider: 'deepseek', reasoningEnabled: true })

    // Asst 1 & Asst 2 before User 2 must NOT carry reasoning_content or reasoning
    expect(messages[2]).not.toHaveProperty('reasoning_content')
    expect(messages[2]).not.toHaveProperty('reasoning')
    expect(messages[4]).not.toHaveProperty('reasoning_content')
    expect(messages[4]).not.toHaveProperty('reasoning')

    // Asst 3 & Asst 4 after User 2 MUST carry reasoning_content (and strip raw 'reasoning' alias)
    expect(messages[6]).toMatchObject({
      role: 'assistant',
      reasoning_content: 'Active step 1 reasoning via reasoning field',
    })
    expect(messages[6]).not.toHaveProperty('reasoning')
    expect(messages[8]).toMatchObject({
      role: 'assistant',
      reasoning_content: '',
    })
  })

  it('does not treat synthetic tool visual-evidence user blocks as a new genuine user turn', () => {
    const messages = normalizeOpenAIToolMessages([
      { role: 'user', content: 'Inspect screenshot and patch UI' },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Taking screenshot first',
        tool_calls: [{ id: 'tc_shot', type: 'function', function: { name: 'browser_screenshot', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'tc_shot', content: '{"status":"succeeded","output":"captured"}' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Visual evidence returned by a tool is attached below.\nInspect the captured frame.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Now editing CSS after inspecting frame',
        tool_calls: [{ id: 'tc_edit', type: 'function', function: { name: 'edit_file', arguments: '{"path":"app.css"}' } }],
      },
      { role: 'tool', tool_call_id: 'tc_edit', content: '{"status":"succeeded","output":"updated"}' },
    ], { provider: 'deepseek', reasoningEnabled: true })

    // Both assistant turns belong to the active user request ("Inspect screenshot and patch UI")
    expect(messages[1]).toMatchObject({ role: 'assistant', reasoning_content: 'Taking screenshot first' })
    expect(messages[4]).toMatchObject({ role: 'assistant', reasoning_content: 'Now editing CSS after inspecting frame' })
  })

  it('prepares DeepSeek openai_chat wire payload from AgentTurns with historical stripping and active preservation', () => {
    const turns: AgentTurn[] = [
      { id: 'u1', role: 'user', content: 'Check package.json', timestamp: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        timestamp: 2,
        toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'package.json' } }],
        metadata: {
          rawReasoningPayload: { provider: 'openai-compatible', blocks: [], reasoningContent: 'Old turn reasoning' },
        },
      },
      {
        id: 'tr1',
        role: 'tool_result',
        content: '',
        timestamp: 3,
        toolResults: [{ toolCallId: 'c1', name: 'read_file', output: '{"name":"demo"}', isError: false }],
      },
      {
        id: 'a2',
        role: 'assistant',
        content: 'Package name is demo.',
        timestamp: 4,
        metadata: {
          rawReasoningPayload: { provider: 'openai-compatible', blocks: [], reasoningContent: 'Old answer reasoning' },
        },
      },
      { id: 'u2', role: 'user', content: 'Now inspect tsconfig and vitest config', timestamp: 5 },
      {
        id: 'a3',
        role: 'assistant',
        content: '',
        timestamp: 6,
        toolCalls: [{ id: 'c2', name: 'read_file', arguments: { path: 'tsconfig.json' } }],
        metadata: {
          rawReasoningPayload: { provider: 'openai-compatible', blocks: [], reasoningContent: 'Active loop step 1 reasoning' },
        },
      },
      {
        id: 'tr2',
        role: 'tool_result',
        content: '',
        timestamp: 7,
        toolResults: [{ toolCallId: 'c2', name: 'read_file', output: '{"compilerOptions":{}}', isError: false }],
      },
    ]

    const rawMessages = [
      { role: 'system', content: 'System prompt' },
      ...turns.flatMap(turn => turnToModelMessages(turn, 'openai')),
    ]

    const prepared = openAIChatAdapter.prepare({
      config: {
        provider: 'deepseek',
        apiKey: 'sk-deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        defaultModel: 'deepseek-v4-pro',
      },
      model: null,
      settings: { maxTokens: 8192, temperature: 0.2 },
      systemPrompt: 'System prompt',
      messages: rawMessages,
      tools: [],
      externalTools: [],
      traceHeaders: {},
      promptCacheKey: () => 'ds-key',
    })

    const wireMessages = prepared.body.messages as Array<Record<string, unknown>>
    const assistants = wireMessages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(3)
    expect(assistants[0]).not.toHaveProperty('reasoning_content')
    expect(assistants[1]).not.toHaveProperty('reasoning_content')
    expect(assistants[2]).toMatchObject({
      role: 'assistant',
      reasoning_content: 'Active loop step 1 reasoning',
    })
  })

  it('preserves standalone encrypted reasoning items in toResponsesInput and openAIResponsesAdapter', () => {
    const converted = toResponsesInput([
      { role: 'user', content: 'Solve carefully' },
      {
        type: 'reasoning',
        id: 'rs_direct_01',
        summary: [],
        encrypted_content: 'gAAAAABn_direct_encrypted_state',
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"x.ts"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
    ])

    expect(converted[1]).toEqual({
      type: 'reasoning',
      id: 'rs_direct_01',
      summary: [],
      encrypted_content: 'gAAAAABn_direct_encrypted_state',
    })

    const prepared = openAIResponsesAdapter.prepare({
      config: {
        provider: 'openai',
        apiKey: 'sk-openai',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'o4-mini',
      },
      model: null,
      settings: { maxTokens: 4096, temperature: 0.2 },
      systemPrompt: 'System prompt',
      messages: [
        { role: 'system', content: 'System prompt' },
        { role: 'user', content: 'Solve carefully' },
      ],
      tools: [],
      externalTools: [],
      traceHeaders: {},
      promptCacheKey: () => 'o4-key',
    })

    expect(prepared.body.store).toBe(false)
    expect(prepared.body.include).toEqual(['reasoning.encrypted_content'])
    expect(prepared.body.prompt_cache_retention).toBe('24h')
  })

  it('retains active-run reasoning_content across mid-run <model_context>, <system-reminder>, <fact_ledger_gate>, and <subagent_completions> synthetic turns while stripping isSyntheticContext from the wire (SPEC-18)', () => {
    const baseTurns: AgentTurn[] = [
      { id: 'u_hist', role: 'user', content: 'Summarize README', timestamp: 1 },
      {
        id: 'a_hist',
        role: 'assistant',
        content: 'README summarized.',
        timestamp: 2,
        metadata: {
          rawReasoningPayload: { provider: 'openai-compatible', blocks: [], reasoningContent: 'Historical completed CoT' },
        },
      },
      { id: 'u_active', role: 'user', content: 'Refactor parser and verify tests', timestamp: 3 },
      {
        id: 'a_step_1',
        role: 'assistant',
        content: '',
        timestamp: 4,
        toolCalls: [{ id: 'tc_1', name: 'read_file', arguments: { path: 'src/parser.ts' } }],
        metadata: {
          rawReasoningPayload: { provider: 'openai-compatible', blocks: [], reasoningContent: 'Step 1 active CoT' },
        },
      },
      {
        id: 'tr_1',
        role: 'tool_result',
        content: '',
        timestamp: 5,
        toolResults: [{ toolCallId: 'tc_1', name: 'read_file', output: 'export const parse = () => {}', isError: false }],
      },
      {
        id: 'syn_reminder',
        role: 'user',
        content: '<system-reminder>\nActive mode: vibe\n</system-reminder>',
        timestamp: 6,
        metadata: { isSyntheticContext: true },
      },
      {
        id: 'a_step_2',
        role: 'assistant',
        content: '',
        timestamp: 7,
        toolCalls: [{ id: 'tc_2', name: 'run_command', arguments: { command: 'npx vitest run' } }],
        // Missing reasoningContent on active DeepSeek tool call -> must default to ''
      },
      {
        id: 'tr_2',
        role: 'tool_result',
        content: '',
        timestamp: 8,
        toolResults: [{ toolCallId: 'tc_2', name: 'run_command', output: 'PASS', isError: false }],
      },
      {
        id: 'syn_gate',
        role: 'user',
        content: '',
        timestamp: 9,
        metadata: {
          internal: true,
          internalKind: 'fact_ledger_gate',
          runtimeContext: '<runtime_context>\n<fact_ledger_gate reason="verify">\nConfirm edge cases.\n</fact_ledger_gate>\n</runtime_context>',
        },
      },
      {
        id: 'syn_subagent',
        role: 'user',
        content: '',
        timestamp: 10,
        metadata: {
          internal: true,
          internalKind: 'subagent_completion',
          runtimeContext: '<subagent_completions>\n<subagent id="w1">verified</subagent>\n</subagent_completions>',
        },
      },
    ]

    const surface = new ModelSurface(undefined, baseTurns)
    surface.appendSnapshot('work_execution', '<work>task 1 in progress</work>', 11)
    surface.appendSnapshot('work_execution', '<work>task 1 verified</work>', 12)

    const projected = surface.projectTurns()
    const rawMessages = [
      { role: 'system', content: 'You are FluxAgent.' },
      ...projected.flatMap(turn => turnToModelMessages(turn, 'openai')),
    ]

    const prepared = openAIChatAdapter.prepare({
      config: {
        provider: 'deepseek',
        apiKey: 'sk-ds',
        baseUrl: 'https://api.deepseek.com',
        defaultModel: 'deepseek-reasoner',
      },
      model: null,
      settings: { maxTokens: 8192, temperature: 0.7 },
      systemPrompt: 'You are FluxAgent.',
      messages: rawMessages,
      tools: [],
      externalTools: [],
      traceHeaders: {},
      promptCacheKey: () => 'ds-shield',
    })

    // Default hardcoded temperature is NOT injected when reasoning is active
    expect(prepared.body.temperature).toBeUndefined()
    expect(prepared.body.top_p).toBeUndefined()

    // Zero internal isSyntheticContext marker leakage onto the wire
    expect(JSON.stringify(prepared.body)).not.toContain('isSyntheticContext')

    const wireMessages = prepared.body.messages as Array<Record<string, unknown>>
    const assistants = wireMessages.filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(3)
    // Historical turn before genuine u_active is stripped
    expect(assistants[0]).not.toHaveProperty('reasoning_content')
    // Both active-run assistant turns 100% retain reasoning_content despite mid-run synthetic user turns!
    expect(assistants[1]).toMatchObject({ role: 'assistant', reasoning_content: 'Step 1 active CoT' })
    expect(assistants[2]).toMatchObject({ role: 'assistant', reasoning_content: '' })
  })

  it('prepares DeepSeek /anthropic endpoint with x-api-key, thinking enabled + output_config effort, no eager_input_streaming, and stale signature self-healing (SPEC-18)', async () => {
    resetAnthropicThinkingPrefixBindings()

    const externalTool = {
      name: 'mcp__demo__ping',
      description: 'Ping',
      parameters: [],
      inputSchema: { type: 'object', properties: {} },
      eager_input_streaming: true,
    } as unknown as AgentTool

    const step1Turns: AgentTurn[] = [
      { id: 'u1', role: 'user', content: 'Inspect module', timestamp: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Reading file.',
        timestamp: 2,
        toolCalls: [{ id: 'tc1', name: 'read_file', arguments: { path: 'a.ts' } }],
        metadata: {
          model: 'deepseek-reasoner',
          rawReasoningPayload: {
            provider: 'anthropic',
            blocks: [{ type: 'thinking', thinking: 'Need to read a.ts first', signature: 'sig_ds_turn1' }],
          },
        },
      },
      {
        id: 'tr1',
        role: 'tool_result',
        content: '',
        timestamp: 3,
        toolResults: [{ toolCallId: 'tc1', name: 'read_file', output: 'const a = 1;\n'.repeat(30), isError: false }],
      },
      {
        id: 'a2',
        role: 'assistant',
        content: 'Done reading.',
        timestamp: 4,
        metadata: {
          model: 'deepseek-reasoner',
          rawReasoningPayload: {
            provider: 'anthropic',
            blocks: [{ type: 'thinking', thinking: 'Analyzed a.ts', signature: 'sig_ds_turn2' }],
          },
        },
      },
    ]

    const prepared1 = anthropicAdapter.prepare({
      config: {
        provider: 'custom',
        apiKey: 'ds-secret-key',
        baseUrl: 'https://api.deepseek.com/anthropic',
        defaultModel: 'deepseek-reasoner',
        reasoning: { enabled: true, effort: 'high' },
      },
      model: null,
      settings: { maxTokens: 8192, temperature: 0.7 },
      systemPrompt: 'System instructions',
      messages: step1Turns.flatMap(t => turnToModelMessages(t, 'anthropic')),
      tools: [],
      externalTools: [externalTool],
      traceHeaders: {},
      promptCacheKey: () => 'ds-anth',
    })

    expect(prepared1.url).toBe('https://api.deepseek.com/anthropic/v1/messages')
    expect(prepared1.headers['x-api-key']).toBe('ds-secret-key')
    expect(prepared1.headers['anthropic-version']).toBe('2023-06-01')
    expect(prepared1.headers.Authorization).toBeUndefined()
    expect(prepared1.body.thinking).toEqual({ type: 'enabled' })
    expect(prepared1.body.output_config).toEqual({ effort: 'high' })
    expect(prepared1.body.temperature).toBeUndefined()
    expect(prepared1.body.tool_choice).toBeUndefined()
    expect(JSON.stringify(prepared1.body.tools)).not.toContain('eager_input_streaming')

    // On intact same-model prefix, both signed thinking blocks are preserved
    expect(JSON.stringify(prepared1.body.messages)).toContain('sig_ds_turn1')
    expect(JSON.stringify(prepared1.body.messages)).toContain('sig_ds_turn2')

    // Now prune tr1 in the prefix before a2 -> sig_ds_turn2's prefix changed, so sig_ds_turn2 is stripped while sig_ds_turn1 (before tr1) stays valid!
    const prunedTurns: AgentTurn[] = [
      step1Turns[0]!,
      step1Turns[1]!,
      {
        ...step1Turns[2]!,
        toolResults: [{ toolCallId: 'tc1', name: 'read_file', output: '[older read_file result omitted from model context]', isError: false }],
      },
      step1Turns[3]!,
      { id: 'u2', role: 'user', content: 'Follow-up question', timestamp: 5 },
    ]
    const preparedAfterPrune = anthropicAdapter.prepare({
      config: {
        provider: 'deepseek',
        apiKey: 'ds-secret-key',
        baseUrl: 'https://api.deepseek.com/anthropic',
        defaultModel: 'deepseek-reasoner',
        reasoning: { enabled: true, effort: 'high' },
      },
      model: null,
      settings: { maxTokens: 8192, temperature: 0.7 },
      systemPrompt: 'System instructions',
      messages: prunedTurns.flatMap(t => turnToModelMessages(t, 'anthropic')),
      tools: [],
      externalTools: [],
      traceHeaders: {},
      promptCacheKey: () => 'ds-anth',
    })
    expect(JSON.stringify(preparedAfterPrune.body.messages)).toContain('sig_ds_turn1')
    expect(JSON.stringify(preparedAfterPrune.body.messages)).not.toContain('sig_ds_turn2')
    expect(JSON.stringify(preparedAfterPrune.body.messages)).toContain('Done reading.')

    // Now switch active model to claude-sonnet-4-6 -> sig_ds_turn1 belongs to deepseek-reasoner and is stripped automatically, preserving tool_use!
    const preparedCrossModel = anthropicAdapter.prepare({
      config: {
        provider: 'anthropic',
        apiKey: 'sk-ant',
        baseUrl: 'https://api.anthropic.com',
        defaultModel: 'claude-sonnet-4-6',
      },
      model: null,
      settings: { maxTokens: 8192, temperature: 0.7 },
      systemPrompt: 'System instructions',
      messages: step1Turns.flatMap(t => turnToModelMessages(t, 'anthropic')),
      tools: [],
      externalTools: [],
      traceHeaders: {},
      promptCacheKey: () => 'ant-key',
    })
    expect(JSON.stringify(preparedCrossModel.body.messages)).not.toContain('sig_ds_turn1')
    expect(JSON.stringify(preparedCrossModel.body.messages)).not.toContain('sig_ds_turn2')
    expect(JSON.stringify(preparedCrossModel.body.messages)).toContain('"type":"tool_use"')

    // Reactive fallback: if upstream still rejects with HTTP 400 "invalid signature in thinking block", exchangeModelRequest strips thinking blocks and retries cleanly
    const sentPayloads: Array<Record<string, unknown>> = []
    const send = vi.fn(async (_req, serialized: string) => {
      sentPayloads.push(JSON.parse(serialized))
      return sentPayloads.length === 1
        ? { success: false, status: 400, error: 'messages.1.content.0: Invalid signature in thinking block' }
        : { success: true, data: '' }
    })
    await exchangeModelRequest(anthropicAdapter, prepared1, { streamId: 88, callbacks: {}, send })
    expect(send).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(sentPayloads[0]?.messages)).toContain('sig_ds_turn1')
    expect(JSON.stringify(sentPayloads[1]?.messages)).not.toContain('sig_ds_turn1')
    expect(JSON.stringify(sentPayloads[1]?.messages)).toContain('"type":"tool_use"')
  })

  it('preserves active-run reasoning_content across tool loops for custom models advertising interleavedReasoningField: reasoning_content (SPEC-23)', () => {
    const turns: AgentTurn[] = [
      { id: 'u1', role: 'user', content: 'Previous turn', timestamp: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Old reply',
        timestamp: 2,
        metadata: {
          rawReasoningPayload: { provider: 'openai-compatible', blocks: [], reasoningContent: 'Historical CoT' },
        },
      },
      { id: 'u2', role: 'user', content: 'Inspect files with stranger interleaved model', timestamp: 3 },
      {
        id: 'a2',
        role: 'assistant',
        content: '',
        timestamp: 4,
        toolCalls: [{ id: 'tc_a', name: 'read_file', arguments: { path: 'index.ts' } }],
        metadata: {
          rawReasoningPayload: { provider: 'openai-compatible', blocks: [], reasoningContent: 'Step 1 CoT' },
        },
      },
      {
        id: 'tr_a',
        role: 'tool_result',
        content: '',
        timestamp: 5,
        toolResults: [{ toolCallId: 'tc_a', name: 'read_file', output: 'export {}', isError: false }],
      },
      {
        id: 'a3',
        role: 'assistant',
        content: '',
        timestamp: 6,
        // Empty reasoning on step 2 tool call -> must still send reasoning_content: ''
        toolCalls: [{ id: 'tc_b', name: 'read_file', arguments: { path: 'types.ts' } }],
      },
      {
        id: 'tr_b',
        role: 'tool_result',
        content: '',
        timestamp: 7,
        toolResults: [{ toolCallId: 'tc_b', name: 'read_file', output: 'export type X = 1', isError: false }],
      },
    ]

    const prepared = openAIChatAdapter.prepare({
      config: {
        provider: 'custom',
        apiKey: 'sk-relay',
        baseUrl: 'https://relay.example/v1',
        defaultModel: 'nebula-7-reasoner',
        modelCapabilities: {
          tools: true,
          reasoning: true,
          temperatureSupported: false,
          interleavedReasoningField: 'reasoning_content',
        },
        reasoning: { enabled: true, effort: 'high' },
      },
      model: null,
      settings: { temperature: 0.5 },
      systemPrompt: 'You are FluxAgent.',
      messages: [
        { role: 'system', content: 'You are FluxAgent.' },
        ...turns.flatMap(turn => turnToModelMessages(turn, 'openai')),
      ],
      tools: [],
      externalTools: [],
      traceHeaders: {},
      promptCacheKey: () => 'nebula-cache',
    })

    expect(prepared.body.temperature).toBeUndefined()
    const assistants = (prepared.body.messages as Array<Record<string, unknown>>).filter(m => m.role === 'assistant')
    expect(assistants).toHaveLength(3)
    expect(assistants[0]).not.toHaveProperty('reasoning_content')
    expect(assistants[1]).toMatchObject({ role: 'assistant', reasoning_content: 'Step 1 CoT' })
    expect(assistants[2]).toMatchObject({ role: 'assistant', reasoning_content: '' })
  })
})
