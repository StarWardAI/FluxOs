import { buildModelProtocolUrl, looksLikeDeepSeekModel } from '../modelProtocol'
import { resolveNativeReasoningRequest } from '../modelRegistry'
import { combineMaxOutputTokens, estimateRequestInputTokens, getLearnedMaxOutputTokens, resolveRequestMaxTokens } from '../modelRequestBudget'
import { inferProviderFromBaseUrl } from '../normalizeBaseUrl'
import { isReasoningSamplingActive, setOpenAIChatMaxTokens, setOpenAIPromptCacheLifetime, shouldOmitSamplingTemperature, supportsSamplingTemperature } from '../requestCompatibility'
import { completeModelExchange } from './completion'
import { prepareSummary, readSummary } from './summary'
import { requestHeaders, openAITools, usesDefaultToolChoice, usesPromptCacheKey, reviseRejectedRequest } from './requestShared'
import type { ModelProviderAdapter, ModelRequestInput, PreparedModelRequest } from './providerAdapter'
import { normalizeOpenAIToolMessages } from '../modelMessages'
import { withOpenRouterCacheControl, extractStructuredReasoningDelta } from './messageTransforms'
import { OpenAIChatStreamParser } from './openAIChatStream'
import { stripSystemStaticBoundary } from './systemPromptBoundary'

function prepare(input: ModelRequestInput): PreparedModelRequest {
  const { config, model, settings, messages } = input
  const effectiveProvider = config.provider === 'custom'
    ? inferProviderFromBaseUrl(config.baseUrl, 'custom')
    : config.provider
  const url = buildModelProtocolUrl(config.baseUrl, 'openai_chat', effectiveProvider)
  const headers = requestHeaders(config, 'openai_chat', input.traceHeaders)
  const openaiTools = openAITools(input)
  // Resolve reasoning first: when thinking is active the gateway rejects any
  // sampling temperature other than 1, and DeepSeek active tool-call loops
  // require reasoning_content preservation on assistant turns after last user.
  const reasoningRequest = resolveNativeReasoningRequest(config.defaultModel, config.reasoning, effectiveProvider, config.modelCapabilities)
  const isDeepSeek = effectiveProvider === 'deepseek' || looksLikeDeepSeekModel(config.defaultModel)
  const reasoningDisabled = config.reasoning?.enabled === false
    || config.modelCapabilities?.reasoning === false
    || reasoningRequest?.enabled === false

  const sanitizedMessages = messages.map(message => {
    if ((message.role === 'system' || message.role === 'developer') && typeof message.content === 'string') {
      const cleaned = stripSystemStaticBoundary(message.content)
      if (cleaned !== message.content) return { ...message, content: cleaned }
    }
    return message
  })

  const pairedMessages = normalizeOpenAIToolMessages(sanitizedMessages, {
    provider: isDeepSeek ? 'deepseek' : effectiveProvider,
    model: config.defaultModel,
    reasoningEnabled: !reasoningDisabled,
    interleavedReasoningField: config.modelCapabilities?.interleavedReasoningField,
  }).map(message => {
    if (
      !Object.prototype.hasOwnProperty.call(message, 'responses_reasoning_items')
      && !Object.prototype.hasOwnProperty.call(message, 'isCompactedStub')
    ) {
      return message
    }
    const { responses_reasoning_items: _omitted, isCompactedStub: _compacted, ...clean } = message
    return clean
  })
  const requestMessages = config.provider === 'openrouter'
    ? withOpenRouterCacheControl(pairedMessages)
    : pairedMessages

  const promptSystem = (sanitizedMessages.find(m => m.role === 'system')?.content as string)
    || stripSystemStaticBoundary(input.systemPrompt || '')
  const maxTokens = resolveRequestMaxTokens(
    settings.maxTokens || config.maxTokens,
    combineMaxOutputTokens(
      model?.maxOutputTokens ?? config.maxOutputTokens,
      getLearnedMaxOutputTokens(url, config.defaultModel),
    ),
    {
      contextWindow: model?.contextWindow ?? config.contextWindow,
      estimatedInputTokens: estimateRequestInputTokens({
        systemPrompt: requestMessages.some(m => m.role === 'system') ? undefined : promptSystem,
        tools: openaiTools,
        messages: requestMessages,
      }),
    },
  )
  const body: Record<string, unknown> = {
    model: config.defaultModel,
    messages: requestMessages,
    stream: true,
  }
  const hasActiveWireReasoning = pairedMessages.some(
    message => message.role === 'assistant' && Object.prototype.hasOwnProperty.call(message, 'reasoning_content'),
  )
  const reasoningActive = isReasoningSamplingActive(config) || hasActiveWireReasoning
  const candidateTemperature = reasoningActive
    ? config.temperature
    : (config.temperature ?? settings.temperature)
  if (
    !shouldOmitSamplingTemperature(config)
    && supportsSamplingTemperature(config)
    && typeof candidateTemperature === 'number'
    && Number.isFinite(candidateTemperature)
  ) {
    body.temperature = candidateTemperature
  }
  if (maxTokens > 0) setOpenAIChatMaxTokens(body, maxTokens, effectiveProvider, config.defaultModel)
  if (reasoningRequest?.thinking) body.thinking = reasoningRequest.thinking
  if (reasoningRequest?.reasoningEffort) body.reasoning_effort = reasoningRequest.reasoningEffort
  if (reasoningRequest?.outputConfig) body.output_config = reasoningRequest.outputConfig

  // OpenAI streaming spec: usage is NOT sent unless we opt in via
  // stream_options.include_usage. Without this, mimo / Kimi / DeepSeek
  // / OpenRouter / Qwen all return zero token counts, the per-call
  // record gets dropped by tokenStatsStore's zero-value guard, and
  // the Settings → Usage panel stays empty no matter how much the
  // user spends. The OpenAI Cookbook explicitly recommends always
  // setting this when you stream and care about telemetry.
  // https://platform.openai.com/docs/api-reference/chat/create#chat-create-stream_options
  body.stream_options = { include_usage: true }
  if (openaiTools.length > 0) {
    body.tools = openaiTools
    if (!usesDefaultToolChoice(config)) {
      body.tool_choice = 'auto'
    }
    // Most OpenAI-compatible providers default this to true, but some
    // (older Azure deployments, certain proxies) require explicit opt-in
    // to emit multiple tool_calls in a single assistant turn. Without
    // parallel_tool_calls=true the model is silently forced into one
    // tool call per turn, which produces the "thinks→one search→thinks"
    // loop users see in chat.
    body.parallel_tool_calls = true
  }
  if (usesPromptCacheKey(config)) {
    body.prompt_cache_key = input.promptCacheKey(config.defaultModel, openaiTools)
    setOpenAIPromptCacheLifetime(body, config.defaultModel, config.modelCapabilities)
  }
  return { protocol: 'openai_chat', url, headers, body, reasoning: reasoningRequest, prompt: { system: promptSystem, tools: openaiTools, messages: requestMessages } }
}

export const openAIChatAdapter: ModelProviderAdapter = {
  protocol: 'openai_chat',
  messageFormat: 'openai',
  prepare,
  createStream: (request, callbacks) => new OpenAIChatStreamParser({ ...callbacks, extractReasoningDelta: delta => extractStructuredReasoningDelta(delta) }),
  reviseRejectedRequest,
  complete: completeModelExchange,
  prepareSummary: input => prepareSummary('openai_chat', input),
  readSummary: payload => readSummary('openai_chat', payload),
}
