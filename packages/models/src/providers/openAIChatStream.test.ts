import { describe, expect, it, vi } from 'vitest'
import { OpenAIChatStreamParser } from './openAIChatStream'

function createParser() {
  const onTextDelta = vi.fn()
  const onReasoningDelta = vi.fn()
  const onToolCallDelta = vi.fn()
  const onToolCallReady = vi.fn()
  const onUsage = vi.fn()
  const parser = new OpenAIChatStreamParser({
    extractReasoningDelta: delta => {
      const value = delta as { reasoning_content?: string }
      return value?.reasoning_content || ''
    },
    onTextDelta,
    onReasoningDelta,
    onToolCallDelta,
    onToolCallReady,
    onUsage,
  })
  return { parser, onTextDelta, onReasoningDelta, onToolCallDelta, onToolCallReady, onUsage }
}

describe('OpenAIChatStreamParser', () => {
  it('assembles text, reasoning, and indexed tool calls', () => {
    const { parser, onTextDelta, onReasoningDelta, onToolCallDelta } = createParser()

    parser.handleLine(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'plan', content: 'hello' } }] })}`)
    parser.handleLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tool-1', function: { name: 'read_file', arguments: '{"path":' } }] } }] })}`)
    parser.handleLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] } }] })}`)
    parser.handleLine('data: [DONE]')

    expect(parser.snapshot()).toMatchObject({
      text: 'hello',
      reasoning: 'plan',
      toolCalls: [{ id: 'tool-1', name: 'read_file', argumentsJson: '{"path":"a.ts"}' }],
      sawTerminalEvent: true,
      receivedData: true,
    })
    expect(onTextDelta).toHaveBeenCalledWith('hello')
    expect(onReasoningDelta).toHaveBeenCalledWith('plan')
    expect(onToolCallDelta).toHaveBeenLastCalledWith({
      id: 'tool-1',
      name: 'read_file',
      argumentsJson: '{"path":"a.ts"}',
    })
  })

  it('records usage, cache fields, and output-limit termination', () => {
    const { parser, onUsage } = createParser()

    parser.handleLine(`data: ${JSON.stringify({ usage: {
      prompt_tokens: 100,
      completion_tokens: 40,
      completion_tokens_details: { reasoning_tokens: 12 },
      prompt_tokens_details: { cached_tokens: 70 },
      prompt_cache_miss_tokens: 30,
    }, choices: [] })}`)
    parser.handleLine(`data: ${JSON.stringify({ choices: [{ finish_reason: 'length', delta: {} }] })}`)

    expect(parser.snapshot()).toMatchObject({
      inputTokens: 100,
      outputTokens: 40,
      reasoningTokens: 12,
      cacheReadTokens: 70,
      cacheMissTokens: 30,
      sawTerminalEvent: true,
      interrupted: true,
    })
    expect(onUsage).toHaveBeenCalledWith({
      input: 100,
      output: 40,
      cached: 70,
      reasoning: 12,
      total: 140,
      source: 'provider',
    })
  })

  it('ignores malformed data while preserving stream receipt', () => {
    const { parser } = createParser()

    parser.handleLine('data: not-json')

    expect(parser.snapshot()).toMatchObject({ receivedData: true, text: '', reasoning: '' })
  })

  it('captures mid-stream SSE error payloads as streamFailure', () => {
    const { parser } = createParser()

    parser.handleLine(`data: ${JSON.stringify({ error: { message: 'Upstream gateway timeout mid-stream' } })}`)

    expect(parser.snapshot()).toMatchObject({
      streamFailure: 'Upstream gateway timeout mid-stream',
      interrupted: true,
    })
  })

  it('surfaces refusal and content_filter terminal reasons when no answer is emitted', () => {
    const { parser: filtered } = createParser()
    filtered.handleLine(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'content_filter' }] })}`)
    expect(filtered.snapshot()).toMatchObject({
      sawTerminalEvent: true,
      interrupted: true,
      streamFailure: 'Model refused or filtered the request (finish_reason: content_filter)',
    })

    const { parser: refused } = createParser()
    refused.handleLine(`data: ${JSON.stringify({ choices: [{ delta: { refusal: 'Policy blocked this prompt' }, finish_reason: 'stop' }] })}`)
    expect(refused.snapshot()).toMatchObject({
      sawTerminalEvent: true,
      streamFailure: 'Model refused the request: Policy blocked this prompt',
    })
  })

  it('closes earlier tool_calls mid-stream on higher tc.index arrival and flushes remaining in ascending order', () => {
    const { parser, onToolCallReady } = createParser()

    parser.handleLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_0', function: { name: 'read_file', arguments: '{"path":' } }] } }] })}`)
    parser.handleLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] } }] })}`)
    expect(onToolCallReady).not.toHaveBeenCalled()

    // Arrival of index 1 immediately closes index 0 mid-stream!
    parser.handleLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_1', function: { name: 'git_status', arguments: '' } }] } }] })}`)
    expect(onToolCallReady).toHaveBeenCalledTimes(1)
    expect(onToolCallReady).toHaveBeenLastCalledWith({
      index: 0,
      id: 'call_0',
      name: 'read_file',
      argumentsJson: '{"path":"a.ts"}',
    })

    // Arrival of index 2 immediately closes zero-arg index 1 ("" -> "{}")!
    parser.handleLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 2, id: 'call_2', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } }] } }] })}`)
    expect(onToolCallReady).toHaveBeenCalledTimes(2)
    expect(onToolCallReady).toHaveBeenLastCalledWith({
      index: 1,
      id: 'call_1',
      name: 'git_status',
      argumentsJson: '{}',
    })

    // Terminal finish_reason flushes index 2, and [DONE] does not re-emit
    parser.handleLine(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}`)
    parser.handleLine('data: [DONE]')

    expect(onToolCallReady).toHaveBeenCalledTimes(3)
    expect(onToolCallReady.mock.calls.map(c => c[0])).toEqual([
      { index: 0, id: 'call_0', name: 'read_file', argumentsJson: '{"path":"a.ts"}' },
      { index: 1, id: 'call_1', name: 'git_status', argumentsJson: '{}' },
      { index: 2, id: 'call_2', name: 'read_file', argumentsJson: '{"path":"b.ts"}' },
    ])
  })

  it('never emits a higher tool index out-of-order ahead of an incomplete lower index', () => {
    const { parser, onToolCallReady } = createParser()

    // Index 0 has incomplete JSON when index 1 and index 2 arrive
    parser.handleLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_0', function: { name: 'write_file', arguments: '{"path":' } }] } }] })}`)
    parser.handleLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_1', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] } }] })}`)
    parser.handleLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 2, id: 'call_2', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } }] } }] })}`)
    expect(onToolCallReady).not.toHaveBeenCalled()

    // Once index 0 finishes and [DONE] arrives, all three emit in strict [0, 1, 2] order
    parser.handleLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts","content":"ok"}' } }] } }] })}`)
    parser.handleLine('data: [DONE]')
    expect(onToolCallReady.mock.calls.map(c => c[0].index)).toEqual([0, 1, 2])
  })

  it('maps DeepSeek prompt_cache_hit_tokens and prompt_cache_miss_tokens accurately', () => {
    const { parser, onUsage } = createParser()

    parser.handleLine(`data: ${JSON.stringify({
      usage: {
        prompt_tokens: 2683,
        completion_tokens: 95,
        prompt_cache_hit_tokens: 2432,
        prompt_cache_miss_tokens: 251,
      },
      choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }],
    })}`)

    expect(parser.snapshot()).toMatchObject({
      inputTokens: 2683,
      outputTokens: 95,
      cacheReadTokens: 2432,
      cacheMissTokens: 251,
      sawTerminalEvent: true,
    })
    expect(onUsage).toHaveBeenCalledWith({
      input: 2683,
      output: 95,
      cached: 2432,
      total: 2778,
      source: 'provider',
    })
  })
})
