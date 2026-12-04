import { parseTextToolCalls, stripTextToolCallMarkup } from '@fluxos/contracts/toolCallMarkup'
import { ModelProtocolRequestError } from '../modelProtocol'
import { hasCompleteToolPayloads, isOutputLimitFinishReason, normalizeCompletedToolArgumentsJson } from '../modelStream'
import type { ModelCompletion, ModelExchange, ModelStreamCallbacks } from './providerAdapter'

/** Normalize wire results while preserving each protocol's terminal-event contract. */
export function completeModelExchange(
  exchange: ModelExchange,
  callbacks?: Pick<ModelStreamCallbacks, 'onToolCallReady'>,
): ModelCompletion {
  const { request, result, stream, receivedStreamData } = exchange
  const { protocol, url } = request
  const anthropic = protocol === 'anthropic_messages'
  const responses = protocol === 'openai_responses'
  const { inputTokens, outputTokens, cacheReadTokens } = stream
  const totalInput = inputTokens + (anthropic ? cacheReadTokens + (stream.cacheCreationTokens ?? 0) : 0)
  const completion: ModelCompletion = {
    text: stream.text, reasoning: stream.reasoning, toolCalls: [],
    tokens: { input: totalInput, output: outputTokens, cached: cacheReadTokens, total: totalInput + outputTokens, source: 'provider' },
    usage: { inputTokens: anthropic ? Math.max(0, inputTokens + (stream.cacheCreationTokens ?? 0))
      : stream.cacheMissTokens ?? Math.max(0, inputTokens - cacheReadTokens),
      outputTokens, cached: cacheReadTokens, totalInputTokens: totalInput },
    shouldRecordUsage: inputTokens > 0 || outputTokens > 0,
    cache: { inputTokens: totalInput, cacheReadTokens, ...(anthropic ? { cacheCreationTokens: stream.cacheCreationTokens ?? 0 } : {}) },
    interrupted: !responses && stream.interrupted === true,
    reasoningTokenCount: stream.reasoningTokens || Math.max(1, Math.ceil(stream.reasoning.length / 4)),
    rawReasoningPayload: anthropic
      ? (stream.rawReasoningBlocks?.length ? { provider: 'anthropic', blocks: stream.rawReasoningBlocks } : undefined)
      : responses && stream.rawResponsesReasoningItems?.length
        ? {
            provider: 'openai-responses',
            blocks: [],
            responsesReasoningItems: stream.rawResponsesReasoningItems,
            ...(stream.reasoning ? { reasoningContent: stream.reasoning } : {}),
          }
        : (stream.reasoning ? { provider: 'openai-compatible', blocks: [], reasoningContent: stream.reasoning } : undefined),
    rememberRequest: result.success,
  }
  const fail = (message: string, kind: 'http' | 'network' | 'stream' | 'response_shape', report = true): ModelCompletion => {
    completion.failure = { error: new ModelProtocolRequestError(message, { protocol, url, kind, receivedStreamData,
      ...(kind === 'http' || kind === 'network' ? { status: result.status, retryAfterMs: result.retryAfterMs } : {}),
    }), reportAsRequestError: report, preservePartial: kind !== 'response_shape' }
    if (anthropic) completion.rememberRequest = false
    return completion
  }
  if (!result.success && !stream.sawTerminalEvent) {
    const message = (anthropic && stream.streamFailure) || result.error
      || (anthropic ? 'Anthropic request failed' : responses ? 'Responses request failed' : 'Model request failed')
    return fail(message, result.status ? 'http' : 'network')
  }
  const hasCompleteInterruptedTools = (calls: Array<{ name: string; argumentsJson: string }>): boolean =>
    calls.length > 0 && calls.every(call =>
      Boolean(call.name.trim())
      && call.argumentsJson.trim().length > 0
      && normalizeCompletedToolArgumentsJson(call.argumentsJson) !== null,
    )
  const streamFailure = stream.streamFailure || (anthropic && !stream.sawTerminalEvent ? 'Anthropic stream ended before a terminal event' : '')
  if (streamFailure) {
    if (responses && isOutputLimitFinishReason(streamFailure) && stream.toolCalls.length > 0 && !hasCompleteInterruptedTools(stream.toolCalls)) {
      completion.truncatedToolCalls = stream.toolCalls
        .filter(call => Boolean(call.name.trim()))
        .map(call => ({ id: call.id, name: call.name }))
    }
    return fail(streamFailure, 'stream', !(responses && isOutputLimitFinishReason(streamFailure)))
  }

  let entries = stream.toolCalls
  if (!anthropic && !stream.sawTerminalEvent) {
    const textTools = parseTextToolCalls(completion.text)
    const visibleText = Boolean(stripTextToolCallMarkup(completion.text, { stripIncomplete: true }))
    const complete = hasCompleteToolPayloads(entries)
    if (!visibleText && !complete && textTools.toolCalls.length === 0) {
      return fail(`${responses ? 'Responses' : 'Model'} stream ended before a terminal event`, 'response_shape')
    }
    if (!complete) entries = []
    if (textTools.containsToolMarkup && textTools.toolCalls.length === 0) {
      completion.text = stripTextToolCallMarkup(completion.text, { stripIncomplete: true })
    }
  }
  if (completion.interrupted && entries.length > 0 && !hasCompleteInterruptedTools(entries)) {
    completion.truncatedToolCalls = entries
      .filter(call => Boolean(call.name.trim()))
      .map(call => ({ id: call.id, name: call.name }))
    entries = []
  }
  completion.toolCalls = entries.map(entry => {
    const raw = (entry.argumentsJson || '').trim()
    let args: Record<string, unknown> = {}
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>
        } else {
          args = { __invalid_arguments_json__: raw.slice(0, 200) }
        }
      } catch {
        args = { __invalid_arguments_json__: raw.slice(0, 200) }
      }
    }
    return { id: entry.id, name: entry.name, arguments: args }
  })
  if (!anthropic) {
    const textTools = parseTextToolCalls(completion.text)
    if (textTools.containsToolMarkup) {
      completion.text = completion.interrupted && textTools.toolCalls.length === 0
        ? stripTextToolCallMarkup(completion.text, { stripIncomplete: true })
        : textTools.cleanedText
      if (completion.toolCalls.length === 0 && textTools.toolCalls.length > 0) {
        completion.toolCalls.push(...textTools.toolCalls)
      } else if (completion.interrupted && textTools.toolCalls.length === 0 && !completion.truncatedToolCalls?.length) {
        completion.truncatedToolCalls = [{ id: 'markup_tool_0', name: 'tool_call' }]
      }
    }
  }
  const onToolCallReady = callbacks?.onToolCallReady ?? exchange.onToolCallReady
  if (onToolCallReady && !completion.interrupted && completion.toolCalls.length > 0) {
    for (let index = 0; index < completion.toolCalls.length; index += 1) {
      if (exchange.emittedToolIndices?.has(index)) continue
      const toolCall = completion.toolCalls[index]!
      if (!toolCall.id.trim() || !toolCall.name.trim()) continue
      if (Object.prototype.hasOwnProperty.call(toolCall.arguments, '__invalid_arguments_json__')) continue
      const rawEntry = entries[index]
      const argumentsJson = rawEntry
        ? (normalizeCompletedToolArgumentsJson(rawEntry.argumentsJson) ?? JSON.stringify(toolCall.arguments))
        : JSON.stringify(toolCall.arguments)
      onToolCallReady({
        index,
        id: toolCall.id,
        name: toolCall.name,
        argumentsJson,
      })
    }
  }
  return completion
}
