import { createHash } from 'node:crypto'
import { buildModelProtocolUrl, looksLikeDeepSeekModel, looksLikeDeepSeekProModel } from '../modelProtocol'
import { resolveNativeReasoningRequest, type NativeReasoningRequest } from '../modelRegistry'
import { combineMaxOutputTokens, estimateRequestInputTokens, fitThinkingBudget, getLearnedMaxOutputTokens, resolveRequestMaxTokens } from '../modelRequestBudget'
import { inferProviderFromBaseUrl } from '../normalizeBaseUrl'
import { isReasoningSamplingActive, stripAnthropicThinkingBlocksFromMessage, supportsSamplingTemperature } from '../requestCompatibility'

import { completeModelExchange } from './completion'
import { prepareSummary, readSummary } from './summary'
import { requestHeaders, usesDefaultToolChoice, reviseRejectedRequest } from './requestShared'
import type { ModelProviderAdapter, ModelRequestInput, PreparedModelRequest } from './providerAdapter'
import { toolsToAnthropicFormat, externalToolSchema } from '../toolSchemas'
import { isGenuineUserMessage, normalizeAnthropicToolMessages } from '../modelMessages'
import { getThinkingBlockSourceModel } from '../modelTurnMessages'
import { withRecentMessageCacheControl, extractStructuredReasoningDelta } from './messageTransforms'
import { AnthropicStreamParser } from './anthropicStream'
import { SYSTEM_STATIC_BOUNDARY, splitSystemStaticBoundary, stripSystemStaticBoundary } from './systemPromptBoundary'
export { SYSTEM_STATIC_BOUNDARY, splitSystemStaticBoundary, stripSystemStaticBoundary }

const MAX_SIGNATURE_BINDINGS = 2_048
const SIGNATURE_PREFIX_BINDINGS = new Map<string, { model: string; prefixHash: string }>()

export function resetAnthropicThinkingPrefixBindings(): void {
  SIGNATURE_PREFIX_BINDINGS.clear()
}

function stripEphemeralWireNoise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripEphemeralWireNoise)
  if (!value || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) {
    if (
      key === 'cache_control'
      || key === 'isSyntheticContext'
      || key === 'isCompactedStub'
      || key === 'thinkingModel'
      || key === 'model'
    ) {
      continue
    }
    out[key] = stripEphemeralWireNoise(record[key])
  }
  return out
}

function isCompactedMessageStub(message: Record<string, unknown>): boolean {
  if (message.isCompactedStub === true) return true
  const raw = typeof message.content === 'string'
    ? message.content
    : JSON.stringify(message.content ?? '')
  return (
    (raw.includes('[older ') && raw.includes('result omitted from model context'))
    || raw.includes('[superseded by newer read_file of ')
    || raw.includes('omitted by an explicit model-context replacement:')
    || raw.includes('<compressed_conversation_history>')
    || raw.includes('<development_handoff_checkpoint>')
  )
}

export function sanitizeAnthropicThinkingBlocks(
  messages: Array<Record<string, unknown>>,
  options?: { currentModel?: string },
): Array<Record<string, unknown>> {
  const activeModelKey = String(options?.currentModel || '').trim().toLowerCase()
  let lastGenuineUserIndex = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isGenuineUserMessage(messages[i]!)) {
      lastGenuineUserIndex = i
      break
    }
  }

  const canonicalPrefix: unknown[] = []
  let sawCompactedStubInPrefix = false
  const sanitized: Array<Record<string, unknown>> = []

  for (let index = 0; index < messages.length; index += 1) {
    const rawMsg = messages[index]!
    const msgLevelModel = typeof rawMsg.thinkingModel === 'string' ? rawMsg.thinkingModel.trim().toLowerCase() : ''
    const isCompacted = isCompactedMessageStub(rawMsg)
    const { thinkingModel: _tm, isSyntheticContext: _sc, isCompactedStub: _cs, ...cleanMsg } = rawMsg

    if (cleanMsg.role !== 'assistant' || !Array.isArray(cleanMsg.content)) {
      if (isCompacted) sawCompactedStubInPrefix = true
      sanitized.push(cleanMsg)
      canonicalPrefix.push(stripEphemeralWireNoise(cleanMsg))
      continue
    }

    const rawBlocks = cleanMsg.content
    const hasThinking = rawBlocks.some(block => {
      if (!block || typeof block !== 'object') return false
      const t = (block as Record<string, unknown>).type
      return t === 'thinking' || t === 'redacted_thinking'
    })

    if (!hasThinking) {
      sanitized.push(cleanMsg)
      canonicalPrefix.push(stripEphemeralWireNoise(cleanMsg))
      continue
    }

    const prefixHash = createHash('sha256').update(JSON.stringify(canonicalPrefix)).digest('hex')
    const hasCompactedHistoricalPrefix = index < lastGenuineUserIndex && sawCompactedStubInPrefix
    let invalidSignatureDetected = hasCompactedHistoricalPrefix

    if (!invalidSignatureDetected) {
      for (const entry of rawBlocks) {
        if (!entry || typeof entry !== 'object') continue
        const block = entry as Record<string, unknown>
        if (block.type !== 'thinking' && block.type !== 'redacted_thinking') continue
        const blockModel = (
          getThinkingBlockSourceModel(block)
          ?? (typeof block.model === 'string' ? block.model : '')
          ?? ''
        ).trim().toLowerCase() || msgLevelModel
        if (blockModel && activeModelKey && blockModel !== activeModelKey) {
          invalidSignatureDetected = true
          break
        }
        if (block.type === 'thinking') {
          const signature = typeof block.signature === 'string' ? block.signature.trim() : ''
          if (!signature) {
            invalidSignatureDetected = true
            break
          }
          const bound = SIGNATURE_PREFIX_BINDINGS.get(signature)
          if (bound) {
            if ((bound.model && activeModelKey && bound.model !== activeModelKey) || bound.prefixHash !== prefixHash) {
              invalidSignatureDetected = true
              break
            }
          }
        }
      }
    }

    if (invalidSignatureDetected) {
      const stripped = stripAnthropicThinkingBlocksFromMessage(cleanMsg).message
      sanitized.push(stripped)
      canonicalPrefix.push(stripEphemeralWireNoise(stripped))
      continue
    }

    const cleanBlocks = rawBlocks.map(entry => {
      if (!entry || typeof entry !== 'object') return entry
      const block = entry as Record<string, unknown>
      if (block.type === 'thinking' && typeof block.signature === 'string' && block.signature.trim()) {
        const sig = block.signature.trim()
        if (!SIGNATURE_PREFIX_BINDINGS.has(sig)) {
          if (SIGNATURE_PREFIX_BINDINGS.size >= MAX_SIGNATURE_BINDINGS) {
            const oldestKey = SIGNATURE_PREFIX_BINDINGS.keys().next().value
            if (oldestKey !== undefined) SIGNATURE_PREFIX_BINDINGS.delete(oldestKey)
          }
          SIGNATURE_PREFIX_BINDINGS.set(sig, { model: activeModelKey, prefixHash })
        }
      }
      if (!Object.prototype.hasOwnProperty.call(block, 'model')) return entry
      const { model: _m, ...restBlock } = block
      return restBlock
    })

    const nextAssistant = { ...cleanMsg, content: cleanBlocks }
    sanitized.push(nextAssistant)
    canonicalPrefix.push(stripEphemeralWireNoise(nextAssistant))
  }

  return sanitized
}

function stripNonFirstPartyToolFlags(tool: object): object {
  if (!Object.prototype.hasOwnProperty.call(tool, 'eager_input_streaming')) return tool
  const { eager_input_streaming: _omitted, ...clean } = tool as Record<string, unknown>
  return clean
}

function prepare(input: ModelRequestInput): PreparedModelRequest {
  const { config, model, settings, systemPrompt, messages } = input
  const effectiveProvider = config.provider === 'custom'
    ? inferProviderFromBaseUrl(config.baseUrl, 'custom')
    : config.provider
  const isDeepSeek = effectiveProvider === 'deepseek' || looksLikeDeepSeekModel(config.defaultModel)
  const isFirstPartyAnthropic = effectiveProvider === 'anthropic'
    && (!config.baseUrl?.trim() || inferProviderFromBaseUrl(config.baseUrl, 'anthropic') === 'anthropic')

  const url = buildModelProtocolUrl(config.baseUrl, 'anthropic_messages', effectiveProvider)
  const headers = requestHeaders(config, 'anthropic_messages', input.traceHeaders)
  if (isDeepSeek && !config.customHeaders?.Authorization) {
    delete headers.Authorization
  }
  if (!isFirstPartyAnthropic && !config.customHeaders?.['anthropic-beta']) {
    delete headers['anthropic-beta']
  }

  const rawAnthropicTools = input.config.modelCapabilities?.tools === false ? [] : [
    ...toolsToAnthropicFormat(input.tools),
    ...input.externalTools.map(tool => {
      const record = tool as unknown as Record<string, unknown>
      return {
        name: tool.name,
        description: tool.description,
        input_schema: externalToolSchema(tool),
        ...(isFirstPartyAnthropic && typeof record.eager_input_streaming === 'boolean'
          ? { eager_input_streaming: record.eager_input_streaming }
          : {}),
      }
    }),
  ]
  const anthropicTools = isFirstPartyAnthropic
    ? rawAnthropicTools
    : rawAnthropicTools.map(stripNonFirstPartyToolFlags)

  const requestedCacheTtl = (settings as { cacheTtl?: unknown } | undefined)?.cacheTtl
    ?? (config as { cacheTtl?: unknown } | undefined)?.cacheTtl
  const prefixCacheControl: Record<string, unknown> = requestedCacheTtl === '1h'
    ? { type: 'ephemeral', ttl: '1h' }
    : { type: 'ephemeral' }

  // CRITICAL FIX: Anthropic only honors the LAST 4 cache_control breakpoints
  // per request. Previously every tool got cache_control, which (a) burned
  // all 4 breakpoints on tools, leaving system + history uncached, and
  // (b) ignored markers on earlier tools. Mark only the LAST tool so the
  // entire (system) + (tools-as-one-block) prefix is one cache breakpoint.
  // See: https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching
  const cachedTools = anthropicTools.length > 0
    ? anthropicTools.map((t, i) => i === anthropicTools.length - 1
        ? { ...(t as object), cache_control: { ...prefixCacheControl } }
        : t)
    : anthropicTools

  const effectiveSystemPrompt = systemPrompt || (
    typeof messages.find(m => m.role === 'system')?.content === 'string'
      ? String(messages.find(m => m.role === 'system')!.content)
      : ''
  )
  const cleanSystemPrompt = stripSystemStaticBoundary(effectiveSystemPrompt)
  const systemParts = splitSystemStaticBoundary(effectiveSystemPrompt)
  const systemBlocks = systemParts.map(part => ({
    type: 'text',
    text: part,
    cache_control: { ...prefixCacheControl },
  }))
  const maxMessageCacheBreakpoints = Math.max(1, 4 - (cachedTools.length > 0 ? 1 : 0) - systemBlocks.length)
  const normalizedMessages = sanitizeAnthropicThinkingBlocks(
    normalizeAnthropicToolMessages(messages.filter(m => m.role !== 'system')),
    { currentModel: config.defaultModel },
  )
  const requestMessages = withRecentMessageCacheControl(
    normalizedMessages,
    maxMessageCacheBreakpoints,
  )
  const maxTokens = resolveRequestMaxTokens(
    settings.maxTokens || config.maxTokens,
    combineMaxOutputTokens(
      model?.maxOutputTokens ?? config.maxOutputTokens,
      getLearnedMaxOutputTokens(url, config.defaultModel),
    ),
    {
      contextWindow: model?.contextWindow ?? config.contextWindow,
      estimatedInputTokens: estimateRequestInputTokens({
        systemPrompt: cleanSystemPrompt,
        tools: anthropicTools,
        messages: requestMessages,
      }),
    },
  )
  const anthropicMaxTokens = maxTokens > 0 ? maxTokens : (model?.maxTokens || 8192)

  let reasoningRequest: NativeReasoningRequest | null = resolveNativeReasoningRequest(
    config.defaultModel,
    config.reasoning,
    effectiveProvider,
    config.modelCapabilities,
  )
  if (!reasoningRequest && isDeepSeek && config.modelCapabilities?.reasoning !== false) {
    const deepSeekThinkingActive = (config.reasoning?.enabled === true && config.reasoning.effort !== 'none')
      || (config.reasoning?.enabled !== false && looksLikeDeepSeekProModel(config.defaultModel))
    if (deepSeekThinkingActive) {
      const effort = config.reasoning?.effort && config.reasoning.effort !== 'none'
        ? config.reasoning.effort
        : undefined
      reasoningRequest = {
        enabled: true,
        thinking: { type: 'enabled' },
        ...(effort ? { reasoningEffort: effort, outputConfig: { effort } } : {}),
        omitTemperature: true,
      }
    }
  }

  const sendsThinking = Boolean(
    reasoningRequest?.thinking
      && reasoningRequest.enabled !== false
      && reasoningRequest.thinking.type !== 'disabled',
  )
  const reasoningActive = sendsThinking || isReasoningSamplingActive(config)
  const candidateTemperature = reasoningActive
    ? (!sendsThinking ? config.temperature : undefined)
    : (config.temperature ?? settings.temperature)

  const requestBody: Record<string, unknown> = {
    model: config.defaultModel,
    max_tokens: anthropicMaxTokens,
    ...(supportsSamplingTemperature(config)
      && typeof candidateTemperature === 'number'
      && Number.isFinite(candidateTemperature)
      ? { temperature: candidateTemperature }
      : {}),
    system: systemBlocks,
    messages: requestMessages,
    stream: true,
  }
  if (reasoningRequest?.thinking) {
    if (isDeepSeek && reasoningRequest.thinking.type !== 'disabled') {
      requestBody.thinking = { type: 'enabled' }
    } else if (reasoningRequest.thinking.type === 'adaptive') {
      // Opus 4.6+ style: the model decides its own thinking budget, so no
      // budget_tokens is sent. Effort goes through output_config instead.
      requestBody.thinking = { type: 'adaptive' }
    } else {
      const thinking = { ...reasoningRequest.thinking }
      if (typeof thinking.budget_tokens === 'number' && thinking.budget_tokens > 0) {
        thinking.budget_tokens = fitThinkingBudget(thinking.budget_tokens, anthropicMaxTokens)
      }
      requestBody.thinking = thinking
    }
  }
  if (reasoningRequest?.outputConfig) {
    requestBody.output_config = reasoningRequest.outputConfig
  } else if (reasoningRequest?.enabled && reasoningRequest.reasoningEffort && reasoningRequest.reasoningEffort !== 'none') {
    requestBody.output_config = { effort: reasoningRequest.reasoningEffort }
  } else if (isDeepSeek && sendsThinking && config.reasoning?.effort && config.reasoning.effort !== 'none') {
    requestBody.output_config = { effort: config.reasoning.effort }
  }
  if (cachedTools.length > 0) {
    requestBody.tools = cachedTools
    // DeepSeek selects tools automatically when tool_choice is omitted. Keep
    // Thinking enabled because its Thinking mode rejects named tool choices.
    if (!usesDefaultToolChoice({ ...config, provider: effectiveProvider })) {
      requestBody.tool_choice = { type: 'auto' }
    }
  }
  return { protocol: 'anthropic_messages', url, headers, body: requestBody, reasoning: reasoningRequest, prompt: { system: cleanSystemPrompt, tools: anthropicTools, messages: requestMessages } }
}

export const anthropicAdapter: ModelProviderAdapter = {
  protocol: 'anthropic_messages',
  messageFormat: 'anthropic',
  prepare,
  createStream: (request, callbacks) => new AnthropicStreamParser({ ...callbacks, extractReasoningDelta: delta => extractStructuredReasoningDelta(delta, { allowTypedText: true }) }),
  reviseRejectedRequest,
  complete: completeModelExchange,
  prepareSummary: input => prepareSummary('anthropic_messages', input),
  readSummary: payload => readSummary('anthropic_messages', payload),
}
