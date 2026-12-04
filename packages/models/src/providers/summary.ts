import { applyCachedParamRemovals } from '../endpointCapabilityCache'
import { isDeepSeekProFamily } from '../modelFamily'
import { buildModelProtocolUrl, toResponsesInput, type ModelProtocol } from '../modelProtocol'
import { fitThinkingBudget } from '../modelRequestBudget'
import { extractModelResponseText } from '../modelResponseText'
import { setOpenAIChatMaxTokens } from '../requestCompatibility'
import { requestHeaders, usesDefaultToolChoice } from './requestShared'
import { AnthropicStreamParser } from './anthropicStream'
import { OpenAIChatStreamParser } from './openAIChatStream'
import { OpenAIResponsesStreamParser } from './openAIResponsesStream'
import { stripSystemStaticBoundary } from './systemPromptBoundary'
import type { ModelSummaryInput, ModelSummaryResponse, PreparedModelRequest } from './providerAdapter'

const MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS = 4

function capAnthropicCacheControlBlocks(body: Record<string, unknown>, maxBlocks = MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS): void {
  const toolHolders: Array<Record<string, unknown>> = []
  const systemHolders: Array<Record<string, unknown>> = []
  const messageHolders: Array<Record<string, unknown>> = []

  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (tool && typeof tool === 'object' && !Array.isArray(tool) && Object.prototype.hasOwnProperty.call(tool, 'cache_control')) {
        toolHolders.push(tool as Record<string, unknown>)
      }
    }
  }

  if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (block && typeof block === 'object' && !Array.isArray(block) && Object.prototype.hasOwnProperty.call(block, 'cache_control')) {
        systemHolders.push(block as Record<string, unknown>)
      }
    }
  }

  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!message || typeof message !== 'object' || Array.isArray(message)) continue
      const msgRecord = message as Record<string, unknown>
      if (Object.prototype.hasOwnProperty.call(msgRecord, 'cache_control')) {
        messageHolders.push(msgRecord)
      }
      if (Array.isArray(msgRecord.content)) {
        for (const block of msgRecord.content) {
          if (block && typeof block === 'object' && !Array.isArray(block) && Object.prototype.hasOwnProperty.call(block, 'cache_control')) {
            messageHolders.push(block as Record<string, unknown>)
          }
        }
      }
    }
  }

  const total = () => toolHolders.length + systemHolders.length + messageHolders.length
  if (total() <= maxBlocks) return

  // Only the final tool breakpoint caches the entire tool catalog prefix.
  while (toolHolders.length > 1) {
    const earliestTool = toolHolders.shift()!
    delete earliestTool.cache_control
  }

  // Drop earlier message breakpoints first, preserving the final warmPrefix history breakpoint.
  while (total() > maxBlocks && messageHolders.length > 1) {
    const earliestMessage = messageHolders.shift()!
    delete earliestMessage.cache_control
  }

  // If system + tools + 1 message still exceeds maxBlocks, trim trailing dynamic system breakpoints before static root.
  while (total() > maxBlocks && systemHolders.length > 1) {
    const trailingSystem = systemHolders.pop()!
    delete trailingSystem.cache_control
  }

  // Final deterministic guard if total still exceeds maxBlocks.
  for (const pool of [messageHolders, systemHolders, toolHolders]) {
    while (total() > maxBlocks && pool.length > 0) {
      const holder = pool.shift()!
      delete holder.cache_control
    }
  }
}

function supportsSummaryExplicitToolChoice(
  config: ModelSummaryInput['config'],
  body: Record<string, unknown>,
): boolean {
  if (config.modelCapabilities?.tools === false) return false
  const supportedParams = config.modelCapabilities?.supportedParameters
  if (supportedParams?.length && !supportedParams.some(param => param.trim().toLowerCase() === 'tool_choice')) {
    return false
  }
  if (usesDefaultToolChoice(config) || isDeepSeekProFamily(config.defaultModel)) return false
  const thinking = body.thinking
  if (
    thinking
    && typeof thinking === 'object'
    && !Array.isArray(thinking)
    && (thinking as Record<string, unknown>).type === 'enabled'
  ) {
    return false
  }
  return true
}

export function prepareSummary(protocol: ModelProtocol, input: ModelSummaryInput): Pick<PreparedModelRequest, 'url' | 'headers' | 'body'> {
  const { config, prompt, maxTokens, systemPrompt, warmPrefix } = input
  let body: Record<string, unknown>
  if (warmPrefix) {
    body = JSON.parse(JSON.stringify(warmPrefix))
    body.model = config.defaultModel
    if (protocol === 'openai_responses') {
      body.input = [...((body.input as unknown[]) || []), ...toResponsesInput([{ role: 'user', content: prompt }])]
      body.max_output_tokens = maxTokens
      body.store = false
      if (Array.isArray(body.tools) && body.tools.length > 0 && supportsSummaryExplicitToolChoice(config, body)) {
        body.tool_choice = 'none'
      } else {
        delete body.tool_choice
      }
    } else if (protocol === 'anthropic_messages') {
      const priorMessages = Array.isArray(body.messages) ? [...(body.messages as unknown[])] : []
      const lastMessage = priorMessages.at(-1)
      if (
        lastMessage
        && typeof lastMessage === 'object'
        && !Array.isArray(lastMessage)
        && (lastMessage as Record<string, unknown>).role === 'user'
      ) {
        const lastRecord = lastMessage as Record<string, unknown>
        if (typeof lastRecord.content === 'string') {
          lastRecord.content = [
            { type: 'text', text: lastRecord.content },
            { type: 'text', text: prompt },
          ]
        } else if (Array.isArray(lastRecord.content)) {
          lastRecord.content = [...lastRecord.content, { type: 'text', text: prompt }]
        } else {
          lastRecord.content = [{ type: 'text', text: prompt }]
        }
        body.messages = priorMessages
      } else {
        body.messages = [...priorMessages, { role: 'user', content: prompt }]
      }
      body.max_tokens = maxTokens
      if (body.thinking && typeof body.thinking === 'object' && !Array.isArray(body.thinking)) {
        const thinking = body.thinking as Record<string, unknown>
        if (
          thinking.type === 'enabled'
          && typeof thinking.budget_tokens === 'number'
          && Number.isFinite(thinking.budget_tokens)
        ) {
          const effectiveMaxTokens = Math.max(Math.floor(maxTokens), 2_048)
          body.max_tokens = effectiveMaxTokens
          const minTextReserve = Math.max(1_024, Math.floor(effectiveMaxTokens * 0.4))
          const maxBudgetTokens = Math.max(1_024, effectiveMaxTokens - minTextReserve)
          thinking.budget_tokens = Math.min(
            fitThinkingBudget(thinking.budget_tokens, effectiveMaxTokens),
            maxBudgetTokens,
          )
        }
      }
      capAnthropicCacheControlBlocks(body, MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS)
    } else {
      body.messages = [...((body.messages as unknown[]) || []), { role: 'user', content: prompt }]
      setOpenAIChatMaxTokens(body, maxTokens, config.provider, config.defaultModel)
      delete body.stream_options
      if (Array.isArray(body.tools) && body.tools.length > 0 && supportsSummaryExplicitToolChoice(config, body)) {
        body.tool_choice = 'none'
      } else {
        delete body.tool_choice
      }
    }
    body.stream = false
  } else if (protocol === 'anthropic_messages') {
    body = { model: config.defaultModel, system: stripSystemStaticBoundary(systemPrompt), messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens }
  } else if (protocol === 'openai_responses') {
    body = { model: config.defaultModel, instructions: stripSystemStaticBoundary(systemPrompt), input: toResponsesInput([{ role: 'user', content: prompt }]), max_output_tokens: maxTokens, store: false }
  } else {
    body = { model: config.defaultModel, messages: [{ role: 'system', content: stripSystemStaticBoundary(systemPrompt) }, { role: 'user', content: prompt }], max_tokens: maxTokens, stream: false }
  }
  if (protocol === 'openai_chat') setOpenAIChatMaxTokens(body, maxTokens, config.provider, config.defaultModel)
  const headers = requestHeaders(config, protocol, {}, false)
  const url = buildModelProtocolUrl(config.baseUrl, protocol, config.provider)
  applyCachedParamRemovals(config, { protocol, body, headers, url })
  return { body, headers, url }
}

export function readSummary(protocol: ModelProtocol, raw: string): ModelSummaryResponse {
  if (/^(?:data:|event:)/m.test(raw)) {
    const response: ModelSummaryResponse = { text: '', structured: true, usage: [] }
    const callbacks = { extractReasoningDelta: () => '', onUsage: (usage: ModelSummaryResponse['usage'][number]) => { response.usage.push(usage) },
      onResponseId: (id: string) => { response.responseId = id } }
    const parser = protocol === 'anthropic_messages' ? new AnthropicStreamParser(callbacks)
      : protocol === 'openai_responses' ? new OpenAIResponsesStreamParser(callbacks) : new OpenAIChatStreamParser(callbacks)
    for (const line of raw.split(/\r?\n/)) parser.handleLine(line)
    const state = parser.snapshot()
    if (!state.sawTerminalEvent || ('interrupted' in state && state.interrupted)
      || ('streamFailure' in state && state.streamFailure) || !state.text.trim()) throw new Error('Summary stream was incomplete or failed')
    response.text = state.text
    return response
  }
  const response: ModelSummaryResponse = { text: extractModelResponseText(protocol, raw), structured: false, usage: [] }
  try {
    const payload = JSON.parse(raw)
    if (typeof payload.id === 'string') response.responseId = payload.id
    response.structured = true
    const onUsage = (usage: ModelSummaryResponse['usage'][number]) => { response.usage.push(usage) }
    if (protocol === 'openai_responses') new OpenAIResponsesStreamParser({ onUsage }).handleLine(`data: ${JSON.stringify({ type: 'response.completed', response: payload })}`)
    else if (protocol === 'openai_chat') new OpenAIChatStreamParser({ onUsage, extractReasoningDelta: () => '' }).handleLine(`data: ${raw}`)
    else {
      const parser = new AnthropicStreamParser({ onUsage, extractReasoningDelta: () => '' })
      parser.handleLine(`data: ${JSON.stringify({ type: 'message_start', message: payload })}`)
      parser.handleLine(`data: ${JSON.stringify({ type: 'message_delta', usage: payload.usage })}`)
    }
  } catch { /* Plain response text is accepted by the existing summary contract. */ }
  return response
}
