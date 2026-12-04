import { describe, expect, it, vi } from 'vitest'
import { parseTextToolCalls } from '@fluxos/contracts/toolCallMarkup'
import type { AgentTurn } from '@fluxos/contracts/agentTypes'
import { turnToModelMessages } from '../modelTurnMessages'
import { openAIChatAdapter } from './openAIChatAdapter'
import { openAIResponsesAdapter } from './openAIResponsesAdapter'
import { OpenAIResponsesStreamParser } from './openAIResponsesStream'

describe('OpenAIResponsesStreamParser', () => {
  it('assembles reasoning, text, aliased function calls, and completed output', () => {
    const onTextDelta = vi.fn()
    const onReasoningDelta = vi.fn()
    const onToolCallDelta = vi.fn()
    const parser = new OpenAIResponsesStreamParser({ onTextDelta, onReasoningDelta, onToolCallDelta })

    parser.handleLine(`data: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: 'plan' })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hello' })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'item-1', call_id: 'call-1', name: 'read_file' } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'item-1', delta: '{"path":"a.ts"}' })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'call-1', name: 'read_file', arguments: '{"path":"a.ts"}' }] } })}`)

    expect(parser.snapshot()).toMatchObject({
      text: 'hello',
      reasoning: 'plan',
      toolCalls: [{ id: 'call-1', name: 'read_file', argumentsJson: '{"path":"a.ts"}' }],
      sawTerminalEvent: true,
      streamFailure: '',
      receivedData: true,
    })
    expect(onTextDelta).toHaveBeenCalledWith('hello')
    expect(onReasoningDelta).toHaveBeenCalledWith('plan')
    expect(onToolCallDelta).toHaveBeenCalledWith({
      id: 'call-1',
      name: 'read_file',
      argumentsJson: '{"path":"a.ts"}',
    })
  })

  it('harvests completed reasoning and usage, and reports incomplete failures', () => {
    const onReasoningDelta = vi.fn()
    const onUsage = vi.fn()
    const parser = new OpenAIResponsesStreamParser({ onReasoningDelta, onUsage })

    parser.handleLine(`data: ${JSON.stringify({ type: 'response.incomplete', response: {
      usage: { input_tokens: 20, output_tokens: 8, output_tokens_details: { reasoning_tokens: 4 }, input_tokens_details: { cached_tokens: 6 } },
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'completed plan' }] }],
    } })}`)

    expect(parser.snapshot()).toMatchObject({
      reasoning: 'completed plan',
      inputTokens: 20,
      outputTokens: 8,
      reasoningTokens: 4,
      cacheReadTokens: 6,
      sawTerminalEvent: true,
      streamFailure: 'max_output_tokens',
    })
    expect(onReasoningDelta).toHaveBeenCalledWith('completed plan')
    expect(onUsage).toHaveBeenCalledWith({ input: 20, output: 8, cached: 6, reasoning: 4, total: 28, source: 'provider' })
  })

  it('ignores malformed events while preserving stream receipt', () => {
    const parser = new OpenAIResponsesStreamParser()

    parser.handleLine('data: not-json')

    expect(parser.snapshot()).toMatchObject({ receivedData: true, text: '', reasoning: '' })
  })

  it('handles SSE event: error headers and enforces character limits on .done arguments', () => {
    const parser = new OpenAIResponsesStreamParser()
    parser.handleLine('event: error')
    parser.handleLine('data: {"message":"Rate limit exceeded during stream"}')
    expect(parser.snapshot()).toMatchObject({
      sawTerminalEvent: true,
      streamFailure: 'Rate limit exceeded during stream',
    })
  })

  it('requests encrypted_content in store:false mode and replays stateless reasoning items across tool turns', () => {
    const parser = new OpenAIResponsesStreamParser()
    parser.handleLine(`data: ${JSON.stringify({
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        type: 'reasoning',
        id: 'rs_stateless_01',
        summary: [{ type: 'summary_text', text: 'Inspecting module boundary' }],
        encrypted_content: 'gAAAAABn_encrypted_blob_xyz',
      },
    })}`)
    parser.handleLine(`data: ${JSON.stringify({
      type: 'response.completed',
      response: {
        output: [
          {
            type: 'reasoning',
            id: 'rs_stateless_01',
            summary: [{ type: 'summary_text', text: 'Inspecting module boundary' }],
            encrypted_content: 'gAAAAABn_encrypted_blob_xyz',
          },
          {
            type: 'function_call',
            call_id: 'call_read_1',
            name: 'read_file',
            arguments: '{"path":"src/index.ts"}',
          },
        ],
      },
    })}`)

    const snap = parser.snapshot()
    expect(snap.rawResponsesReasoningItems).toEqual([
      {
        type: 'reasoning',
        id: 'rs_stateless_01',
        summary: [{ type: 'summary_text', text: 'Inspecting module boundary' }],
        encrypted_content: 'gAAAAABn_encrypted_blob_xyz',
      },
    ])

    const assistantTurn: AgentTurn = {
      id: 'turn_1',
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      toolCalls: [{ id: 'call_read_1', name: 'read_file', arguments: { path: 'src/index.ts' } }],
      metadata: {
        rawReasoningPayload: {
          provider: 'openai-responses',
          blocks: [],
          reasoningContent: 'Inspecting module boundary',
          responsesReasoningItems: snap.rawResponsesReasoningItems,
        },
      },
    }
    const toolTurn: AgentTurn = {
      id: 'turn_2',
      role: 'tool_result',
      content: '',
      timestamp: Date.now(),
      toolResults: [{ toolCallId: 'call_read_1', name: 'read_file', output: 'export const x = 1', isError: false }],
    }

    const modelMessages = [
      { role: 'system', content: 'You are FluxAgent.' },
      { role: 'user', content: 'Check index.ts' },
      ...turnToModelMessages(assistantTurn, 'openai'),
      ...turnToModelMessages(toolTurn, 'openai'),
    ]

    const preparedResponses = openAIResponsesAdapter.prepare({
      config: {
        provider: 'openai',
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-5',
        reasoning: { enabled: true, effort: 'high' },
      },
      model: null,
      settings: {},
      systemPrompt: 'You are FluxAgent.',
      messages: modelMessages,
      tools: [],
      externalTools: [],
      traceHeaders: {},
      promptCacheKey: () => 'cache-key',
    })

    expect(preparedResponses.body.include).toEqual(['reasoning.encrypted_content'])
    expect(preparedResponses.body.input).toEqual([
      { role: 'user', content: 'Check index.ts' },
      {
        type: 'reasoning',
        id: 'rs_stateless_01',
        summary: [{ type: 'summary_text', text: 'Inspecting module boundary' }],
        encrypted_content: 'gAAAAABn_encrypted_blob_xyz',
      },
      {
        type: 'function_call',
        call_id: 'call_read_1',
        name: 'read_file',
        arguments: '{"path":"src/index.ts"}',
      },
      expect.objectContaining({
        type: 'function_call_output',
        call_id: 'call_read_1',
      }),
    ])

    // Verify fallback to openai_chat strips responses_reasoning_items cleanly
    const preparedChat = openAIChatAdapter.prepare({
      config: {
        provider: 'openai',
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-5',
        reasoning: { enabled: true, effort: 'high' },
      },
      model: null,
      settings: {},
      systemPrompt: 'You are FluxAgent.',
      messages: modelMessages,
      tools: [],
      externalTools: [],
      traceHeaders: {},
      promptCacheKey: () => 'cache-key',
    })
    const chatMessages = preparedChat.body.messages as Array<Record<string, unknown>>
    expect(chatMessages.some(m => 'responses_reasoning_items' in m)).toBe(false)
  })

  it('ignores literal DSML examples inside Markdown code fences while still parsing unquoted DSML tool calls', () => {
    const proseWithFence = [
      'Here is an example of leaked DSML markup:',
      '```xml',
      '<｜DSML｜function_calls>',
      '<｜DSML｜invoke name="run_command">',
      '<｜DSML｜parameter name="command">rm -rf /tmp/demo</｜DSML｜parameter>',
      '</｜DSML｜invoke>',
      '</｜DSML｜function_calls>',
      '```',
      'And inline `<｜DSML｜invoke name="read_file"><｜DSML｜parameter name="path">a.ts</｜DSML｜parameter></｜DSML｜invoke>` is also ignored.',
    ].join('\n')

    const ignored = parseTextToolCalls(proseWithFence)
    expect(ignored.toolCalls).toHaveLength(0)
    expect(ignored.containsToolMarkup).toBe(false)

    const realLeak = 'Let me check that.\n<｜DSML｜invoke name="read_file"><｜DSML｜parameter name="path">src/app.ts</｜DSML｜parameter></｜DSML｜invoke>'
    const parsed = parseTextToolCalls(realLeak)
    expect(parsed.toolCalls).toHaveLength(1)
    expect(parsed.toolCalls[0]).toMatchObject({ name: 'read_file', arguments: { path: 'src/app.ts' } })
  })

  it('emits onToolCallReady on response.output_item.done for function_call and custom_tool_call at most once', () => {
    const onToolCallReady = vi.fn()
    const parser = new OpenAIResponsesStreamParser({ onToolCallReady }, { apply_patch: 'patch' })

    parser.handleLine(`data: ${JSON.stringify({
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'reasoning', id: 'rs_1', summary: [] },
    })}`)
    parser.handleLine(`data: ${JSON.stringify({
      type: 'response.output_item.done',
      output_index: 0,
      item: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc_only_blob' },
    })}`)
    expect(onToolCallReady).not.toHaveBeenCalled()

    parser.handleLine(`data: ${JSON.stringify({
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_read_a', name: 'read_file', arguments: '' },
    })}`)
    parser.handleLine(`data: ${JSON.stringify({
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_1',
      delta: '{"path":"src/a.ts"}',
    })}`)
    expect(onToolCallReady).not.toHaveBeenCalled()

    // Mid-stream closure on response.output_item.done
    parser.handleLine(`data: ${JSON.stringify({
      type: 'response.output_item.done',
      output_index: 1,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_read_a', name: 'read_file', arguments: '{"path":"src/a.ts"}' },
    })}`)
    expect(onToolCallReady).toHaveBeenCalledTimes(1)
    expect(onToolCallReady).toHaveBeenLastCalledWith({
      index: 0,
      id: 'call_read_a',
      name: 'read_file',
      argumentsJson: '{"path":"src/a.ts"}',
    })

    // Custom tool call item
    const patchBody = '*** Begin Patch\n*** Delete File: old.ts\n*** End Patch'
    parser.handleLine(`data: ${JSON.stringify({
      type: 'response.output_item.added',
      output_index: 2,
      item: { type: 'custom_tool_call', id: 'ct_1', call_id: 'call_patch_1', name: 'apply_patch', input: '' },
    })}`)
    parser.handleLine(`data: ${JSON.stringify({
      type: 'response.output_item.done',
      output_index: 2,
      item: { type: 'custom_tool_call', id: 'ct_1', call_id: 'call_patch_1', name: 'apply_patch', input: patchBody },
    })}`)
    // Subsequent response.completed must not duplicate either emission
    parser.handleLine(`data: ${JSON.stringify({
      type: 'response.completed',
      response: {
        output: [
          { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc_only_blob' },
          { type: 'function_call', id: 'fc_1', call_id: 'call_read_a', name: 'read_file', arguments: '{"path":"src/a.ts"}' },
          { type: 'custom_tool_call', id: 'ct_1', call_id: 'call_patch_1', name: 'apply_patch', input: patchBody },
        ],
      },
    })}`)

    expect(onToolCallReady).toHaveBeenCalledTimes(2)
    expect(onToolCallReady.mock.calls.map(c => c[0])).toEqual([
      { index: 0, id: 'call_read_a', name: 'read_file', argumentsJson: '{"path":"src/a.ts"}' },
      { index: 1, id: 'call_patch_1', name: 'apply_patch', argumentsJson: JSON.stringify({ patch: patchBody }) },
    ])
    expect(parser.snapshot().rawResponsesReasoningItems).toEqual([
      { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc_only_blob' },
    ])
  })
})
