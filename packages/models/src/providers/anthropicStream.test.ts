import { describe, expect, it, vi } from 'vitest'
import { AnthropicStreamParser } from './anthropicStream'

function createParser() {
  const onTextDelta = vi.fn()
  const onReasoningDelta = vi.fn()
  const onToolCallDelta = vi.fn()
  const onToolCallReady = vi.fn()
  const onUsage = vi.fn()
  const parser = new AnthropicStreamParser({
    extractReasoningDelta: delta => {
      const value = delta as { type?: string; thinking?: string }
      return value?.type === 'thinking_delta' ? value.thinking || '' : ''
    },
    onTextDelta,
    onReasoningDelta,
    onToolCallDelta,
    onToolCallReady,
    onUsage,
  })
  return { parser, onTextDelta, onReasoningDelta, onToolCallDelta, onToolCallReady, onUsage }
}

describe('AnthropicStreamParser', () => {
  it('assembles text, reasoning, signatures, and tool arguments', () => {
    const { parser, onTextDelta, onReasoningDelta, onToolCallDelta } = createParser()

    parser.handleLine('event: content_block_start')
    parser.handleLine(`data: ${JSON.stringify({ index: 0, content_block: { type: 'thinking', thinking: '' } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'hello ' } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'world' } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tool-1', name: 'read_file', input: {} } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' } })}`)

    expect(parser.snapshot()).toMatchObject({
      text: 'hello world',
      reasoning: 'plan',
      rawReasoningBlocks: [{ type: 'thinking', thinking: 'plan', signature: 'sig' }],
      toolCalls: [{ id: 'tool-1', name: 'read_file', argumentsJson: '{"path":"a.ts"}' }],
      receivedData: true,
    })
    expect(onTextDelta).toHaveBeenCalledTimes(2)
    expect(onReasoningDelta).toHaveBeenCalledWith('plan')
    expect(onToolCallDelta).toHaveBeenCalledWith({
      id: 'tool-1',
      name: 'read_file',
      argumentsJson: '{"path":"a.ts"}',
    })
  })

  it('tracks usage and output-limit termination', () => {
    const { parser, onUsage } = createParser()

    parser.handleLine(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 5 } })}`)

    expect(parser.snapshot()).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 3,
      cacheCreationTokens: 2,
      sawTerminalEvent: true,
      interrupted: true,
    })
    expect(onUsage).toHaveBeenLastCalledWith({
      input: 15,
      output: 5,
      cached: 3,
      cacheWrite: 2,
      total: 20,
      source: 'provider',
    })
  })

  it('ignores malformed data while preserving stream receipt', () => {
    const { parser } = createParser()

    parser.handleLine('data: not-json')

    expect(parser.snapshot()).toMatchObject({ receivedData: true, text: '', reasoning: '' })
  })

  it('surfaces Anthropic stop_reason refusal as streamFailure when no content is emitted', () => {
    const { parser } = createParser()

    parser.handleLine(`data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_refused', usage: { input_tokens: 120, output_tokens: 0 } } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 0 } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'message_stop' })}`)

    expect(parser.snapshot()).toMatchObject({
      inputTokens: 120,
      outputTokens: 0,
      sawTerminalEvent: true,
      interrupted: true,
      streamFailure: 'Model refused or filtered the request (stop_reason: refusal)',
    })
  })

  it('emits onToolCallReady immediately on content_block_stop at most once in exact tool order', () => {
    const { parser, onToolCallReady } = createParser()

    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'Checking files...' } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}`)
    expect(onToolCallReady).not.toHaveBeenCalled()

    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_a', name: 'read_file', input: {} } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' } })}`)
    expect(onToolCallReady).not.toHaveBeenCalled()

    // Mid-stream closure of tool 0 BEFORE tool 1 even finishes streaming
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_stop', index: 2 })}`)
    expect(onToolCallReady).toHaveBeenCalledTimes(1)
    expect(onToolCallReady).toHaveBeenLastCalledWith({
      index: 0,
      id: 'toolu_a',
      name: 'read_file',
      argumentsJson: '{"path":"a.ts"}',
    })

    // Zero-arg tool_use block (empty argumentsJson -> '{}')
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'toolu_b', name: 'git_status', input: {} } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_stop', index: 3 })}`)
    // Duplicate stop and terminal message_stop must not re-emit
    parser.handleLine(`data: ${JSON.stringify({ type: 'content_block_stop', index: 3 })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } })}`)
    parser.handleLine(`data: ${JSON.stringify({ type: 'message_stop' })}`)

    expect(onToolCallReady).toHaveBeenCalledTimes(2)
    expect(onToolCallReady.mock.calls.map(c => c[0])).toEqual([
      { index: 0, id: 'toolu_a', name: 'read_file', argumentsJson: '{"path":"a.ts"}' },
      { index: 1, id: 'toolu_b', name: 'git_status', argumentsJson: '{}' },
    ])
  })
})
