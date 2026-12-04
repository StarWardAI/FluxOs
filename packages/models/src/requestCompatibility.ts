import type { ReasoningEffort } from '@fluxos/contracts/agentTypes'
import type { ModelCapabilities } from '@fluxos/contracts/modelConfigTypes'
import type { APIConfig } from '@fluxos/contracts/stateTypes'
import { isDefaultReasoningFamily, isModernOpenAIResponsesModel, looksLikeKimiModel, resolveOpenAICacheLifetimeMode } from './modelFamily'
import { resolveNativeReasoningRequest } from './modelRegistry'
import { MIN_CLAMPED_OUTPUT_TOKENS, fitThinkingBudget } from './modelRequestBudget'
import { inferProviderFromBaseUrl } from './normalizeBaseUrl'
export { looksLikeKimiModel }

export function isReasoningSamplingActive(config: APIConfig): boolean {
  const effectiveProvider = config.provider === 'custom'
    ? inferProviderFromBaseUrl(config.baseUrl, 'custom')
    : config.provider
  const request = resolveNativeReasoningRequest(
    config.defaultModel,
    config.reasoning,
    effectiveProvider,
    config.modelCapabilities,
  )
  if (request?.omitTemperature === true) return true
  if (request?.enabled && (request.thinking || request.reasoningEffort || request.outputConfig)) return true
  if (config.reasoning?.enabled === true && config.reasoning.effort !== 'none') return true
  if (
    config.reasoning?.enabled !== false
    && config.modelCapabilities?.reasoning !== false
    && isDefaultReasoningFamily(config.defaultModel)
  ) {
    return true
  }
  return false
}

export function shouldOmitSamplingTemperature(config: APIConfig): boolean {
  if (!isReasoningSamplingActive(config)) return false
  // Thinking-capable upstreams reject default hardcoded temperature/top_p while
  // reasoning is active unless explicitly configured on APIConfig.
  return typeof config.temperature !== 'number' || !Number.isFinite(config.temperature)
}

/** Return false only when the active model metadata explicitly excludes it. */
export function supportsSamplingTemperature(config: APIConfig): boolean {
  if (config.modelCapabilities?.temperatureSupported === false) return false
  const parameters = config.modelCapabilities?.supportedParameters
  if (!parameters?.length) return true
  return parameters.some(parameter => parameter.trim().toLowerCase() === 'temperature')
}

export function setOpenAIPromptCacheLifetime(
  body: Record<string, unknown>,
  model?: string,
  capabilities?: ModelCapabilities,
): void {
  const mode = resolveOpenAICacheLifetimeMode(model, capabilities)
  if (mode === 'options_30m') {
    body.prompt_cache_options = { ttl: '30m' }
    return
  }
  if (mode === 'retention_24h') {
    body.prompt_cache_retention = '24h'
  }
}

function parseTokenNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const parsed = Number(raw.replace(/_/g, ''))
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

export type ClampedMaxTokensKind = 'model_limit' | 'context_overflow'

export function clampRejectedMaxTokens(
  body: Record<string, unknown>,
  error?: string,
): { field: string; from: number; to: number; kind: ClampedMaxTokensKind } | null {
  if (!error) return null
  const fields = ['max_output_tokens', 'max_completion_tokens', 'max_tokens'] as const
  const field = fields.find(candidate => {
    const value = body[candidate]
    return typeof value === 'number' && Number.isFinite(value) && value > 0
  })
  if (!field) return null

  const current = Math.floor(body[field] as number)
  if (current <= MIN_CLAMPED_OUTPUT_TOKENS) return null

  let parsedTarget: number | undefined
  let kind: ClampedMaxTokensKind = 'model_limit'

  const rangeMatch = error.match(/valid range[^[\n]*\[\d[\d_]*\s*,\s*(\d[\d_]*)\]/i)
  const gtMatch = error.match(/(?:max_tokens|max_completion_tokens|max_output_tokens)\s*[:=]?\s*\d[\d_]*\s*>\s*(\d[\d_]*)/i)
  const forwardLimitMatch = error.match(
    /(?:max_tokens|max_completion_tokens|max_output_tokens|completion tokens|output tokens)[^.\n]{0,100}?(?:at most|less than or equal to|<=|maximum(?: allowed)?(?: value)?(?: is| of)?|cannot exceed|not exceed|must not exceed|up to)\s*(\d[\d_]*)/i,
  )
  const reverseLimitMatch = error.match(
    /(?:at most|less than or equal to|<=|maximum(?: allowed)?(?: value)?(?: is| of)?|cannot exceed|not exceed|must not exceed)\s*(\d[\d_]*)\s*(?:completion|output)\s*tokens/i,
  )

  if (rangeMatch?.[1]) {
    parsedTarget = parseTokenNumber(rangeMatch[1])
  } else if (gtMatch?.[1]) {
    parsedTarget = parseTokenNumber(gtMatch[1])
  } else if (forwardLimitMatch?.[1]) {
    parsedTarget = parseTokenNumber(forwardLimitMatch[1])
  } else if (reverseLimitMatch?.[1]) {
    parsedTarget = parseTokenNumber(reverseLimitMatch[1])
  } else {
    const contextOverflowMatch = error.match(
      /(?:maximum context length is|context_length_exceeded|context window[^\d]{0,30})\s*(\d[\d_]*)[^\n]{0,160}?\((\d[\d_]*)\s+in (?:the )?(?:messages|prompt)/i,
    )
    const anthropicContextSumMatch = error.match(
      /input length and [`'"]?(?:max_tokens|max_completion_tokens|max_output_tokens)[`'"]? exceed context limit:\s*(\d[\d_]*)\s*\+\s*\d[\d_]*\s*>\s*(\d[\d_]*)/i,
    )
    if (contextOverflowMatch?.[1] && contextOverflowMatch[2]) {
      const maxContext = parseTokenNumber(contextOverflowMatch[1])
      const promptTokens = parseTokenNumber(contextOverflowMatch[2])
      if (maxContext !== undefined && promptTokens !== undefined) {
        const room = maxContext - promptTokens - 512
        if (room < MIN_CLAMPED_OUTPUT_TOKENS) return null
        parsedTarget = room
        kind = 'context_overflow'
      }
    } else if (anthropicContextSumMatch?.[1] && anthropicContextSumMatch[2]) {
      const promptTokens = parseTokenNumber(anthropicContextSumMatch[1])
      const maxContext = parseTokenNumber(anthropicContextSumMatch[2])
      if (maxContext !== undefined && promptTokens !== undefined) {
        const room = maxContext - promptTokens - 512
        if (room < MIN_CLAMPED_OUTPUT_TOKENS) return null
        parsedTarget = room
        kind = 'context_overflow'
      }
    } else if (
      /(?:max_tokens|max_completion_tokens|max_output_tokens)[^.\n]{0,80}?(?:out of range|too (?:large|high)|exceed)/i.test(error)
    ) {
      parsedTarget = Math.floor(current / 2)
      if (/(?:context|prompt|input\s+(?:length|tokens)|messages)/i.test(error)) {
        kind = 'context_overflow'
      }
    }
  }

  if (parsedTarget === undefined || parsedTarget < 1) return null
  const to = Math.max(MIN_CLAMPED_OUTPUT_TOKENS, Math.min(current - 1, Math.floor(parsedTarget)))
  if (to >= current) return null

  body[field] = to
  if (body.thinking && typeof body.thinking === 'object' && !Array.isArray(body.thinking)) {
    const thinking = body.thinking as Record<string, unknown>
    if (typeof thinking.budget_tokens === 'number' && Number.isFinite(thinking.budget_tokens) && thinking.budget_tokens > 0) {
      thinking.budget_tokens = fitThinkingBudget(thinking.budget_tokens, to)
    }
  }
  return { field, from: current, to, kind }
}

export function setOpenAIChatMaxTokens(
  body: Record<string, unknown>,
  maxTokens: number,
  provider?: APIConfig['provider'] | string,
  model?: string,
): 'max_tokens' | 'max_completion_tokens' | null {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return null
  const key = provider === 'kimi' || looksLikeKimiModel(model) || isModernOpenAIResponsesModel(model)
    ? 'max_completion_tokens'
    : 'max_tokens'
  delete body.max_tokens
  delete body.max_completion_tokens
  body[key] = Math.floor(maxTokens)
  return key
}

export function extractUnsupportedRequestParam(error?: string): string | null {
  if (!error) return null
  const quoted = error.match(/Unsupported parameter:\s*["'`]?([A-Za-z0-9_.-]+)["'`]?/i)
  if (quoted?.[1]) return quoted[1]
  const named = error.match(/(?:unknown|unrecognized|unsupported|invalid)\s+(?:parameter|field|key|argument)\s*[:=]?\s*["'`]?([A-Za-z0-9_.-]+)["'`]?/i)
  if (named?.[1]) return named[1]
  const deprecated = error.match(/["'`]?([A-Za-z0-9_.-]+)["'`]?\s+is\s+deprecated\b/i)
  if (deprecated?.[1]) return deprecated[1]
  // `temperature may only be set to 1 when thinking is enabled`: the field is
  // the offender even though the wording does not use "unsupported".
  if (/temperature[^.]*?\b(?:thinking|reasoning)\b/i.test(error)) return 'temperature'
  if (/top_p[^.]*?\b(?:thinking|reasoning)\b/i.test(error)) return 'top_p'
  if (/invalid\s+signature\s+in\s+thinking\s+block|\bsignature\b[^.]*?\bthinking\b|\bthinking[.\s:'"`[\]0-9]*signature\b/i.test(error)) {
    return 'thinking.signature'
  }
  if (
    /(?:\bcache_control[.\s:'"`[\]0-9]*ttl\b|\bttl\b[^.]*?\b(?:1h|ephemeral|cache_control)\b|\b(?:1h|extended)[_ -]*cache[_ -]*ttl\b)/i.test(error)
    && /(?:extra inputs?|extra fields?|not permitted|not allowed|not supported|unsupported|unrecognized|unknown|invalid|not enabled|rejected)/i.test(error)
  ) {
    return 'cache_control.ttl'
  }
  if (!/(?:extra inputs?|extra fields?|not permitted|not allowed|not supported|unsupported|unrecognized|deprecated)/i.test(error)) return null
  const knownOptionalParams = [
    'cache_control.ttl', 'cache_control', 'eager_input_streaming', 'anthropic-beta', 'output_config', 'thinking', 'reasoning_effort',
    'reasoning.encrypted_content', 'include',
    'reasoning', 'summary', 'temperature', 'top_p', 'stream_options', 'parallel_tool_calls', 'tool_choice',
    'tools', 'prompt_cache_key', 'prompt_cache_options.ttl', 'prompt_cache_options', 'prompt_cache_retention', 'store', 'text.verbosity', 'verbosity', 'text',
    'max_completion_tokens', 'max_output_tokens', 'max_tokens',
  ]
  return knownOptionalParams.find(param => error.toLowerCase().includes(param.toLowerCase())) || null
}

export function removeOpenAICompatibleRequestParam(body: Record<string, unknown>, param: string): boolean {
  const pathParts = param.split('.')
  const rootParam = pathParts[0]
  if (pathParts.length > 1) {
    let target: Record<string, unknown> | undefined = body
    for (const key of pathParts.slice(0, -1)) {
      const value = target?.[key]
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        target = undefined
        break
      }
      target = value as Record<string, unknown>
    }
    const nestedKey = pathParts[pathParts.length - 1]
    if (target && Object.prototype.hasOwnProperty.call(target, nestedKey)) {
      delete target[nestedKey]
      const rootValue = body[rootParam]
      if (rootValue && typeof rootValue === 'object' && !Array.isArray(rootValue) && Object.keys(rootValue).length === 0) {
        delete body[rootParam]
      }
      return true
    }
  }
  if (rootParam === 'summary') {
    const reasoning = body.reasoning
    if (reasoning && typeof reasoning === 'object' && !Array.isArray(reasoning) && Object.prototype.hasOwnProperty.call(reasoning, 'summary')) {
      delete (reasoning as Record<string, unknown>).summary
      return true
    }
  }
  if (rootParam === 'verbosity') {
    const text = body.text
    if (text && typeof text === 'object' && !Array.isArray(text) && Object.prototype.hasOwnProperty.call(text, 'verbosity')) {
      delete (text as Record<string, unknown>).verbosity
      if (Object.keys(text as Record<string, unknown>).length === 0) delete body.text
      return true
    }
  }
  if (param === 'reasoning.encrypted_content') {
    if (Array.isArray(body.include)) {
      const next = body.include.filter(item => item !== 'reasoning.encrypted_content')
      if (next.length !== body.include.length) {
        if (next.length > 0) body.include = next
        else delete body.include
        return true
      }
    }
  }
  const removable = new Set([
    'temperature', 'top_p', 'max_output_tokens', 'max_completion_tokens', 'max_tokens',
    'stream_options', 'tools', 'tool_choice', 'parallel_tool_calls',
    'thinking', 'reasoning', 'reasoning_effort', 'output_config', 'include',
    'prompt_cache_key', 'prompt_cache_options', 'prompt_cache_retention', 'store', 'text',
  ])
  if (!removable.has(rootParam)) return false
  if (rootParam === 'max_completion_tokens' && Object.prototype.hasOwnProperty.call(body, rootParam)) {
    const value = body[rootParam]
    delete body[rootParam]
    if (!Object.prototype.hasOwnProperty.call(body, 'max_tokens')) body.max_tokens = value
    return true
  }
  const aliases = new Set<string>([rootParam])
  if (rootParam === 'max_output_tokens' || rootParam === 'max_completion_tokens' || rootParam === 'max_tokens') {
    aliases.add('max_output_tokens')
    aliases.add('max_completion_tokens')
    aliases.add('max_tokens')
  }
  if (rootParam === 'tools' || rootParam === 'tool_choice' || rootParam === 'parallel_tool_calls') {
    aliases.add('tools')
    aliases.add('tool_choice')
    aliases.add('parallel_tool_calls')
  }
  let removed = false
  for (const key of aliases) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      delete body[key]
      removed = true
    }
  }
  return removed
}

const REASONING_EFFORT_FALLBACKS: ReasoningEffort[] = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none']

export function downgradeReasoningEffort(body: Record<string, unknown>): { from: ReasoningEffort; to: ReasoningEffort } | null {
  const candidates: Array<{ target: Record<string, unknown>; key: string }> = [{ target: body, key: 'reasoning_effort' }]
  for (const key of ['output_config', 'reasoning']) {
    const value = body[key]
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      candidates.push({ target: value as Record<string, unknown>, key: 'effort' })
    }
  }

  for (const candidate of candidates) {
    const current = candidate.target[candidate.key]
    if (typeof current !== 'string') continue
    const index = REASONING_EFFORT_FALLBACKS.indexOf(current as ReasoningEffort)
    if (index < 0 || index >= REASONING_EFFORT_FALLBACKS.length - 1) continue
    const next = REASONING_EFFORT_FALLBACKS[index + 1]
    candidate.target[candidate.key] = next
    return { from: current as ReasoningEffort, to: next }
  }
  return null
}

export function isReasoningEffortValueError(error?: string): boolean {
  if (!error || !/(?:reasoning[_ .-]?effort|output_config.*effort|effort)/i.test(error)) return false
  return /(?:invalid|unsupported value|not supported|allowed values|one of|must be|input should be)/i.test(error)
}

export function stripAnthropicThinkingBlocksFromMessage(
  message: Record<string, unknown>,
): { message: Record<string, unknown>; stripped: boolean } {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) {
    return { message, stripped: false }
  }
  const blocks = message.content
  let hasThinkingBlock = false
  const fallbackTexts: string[] = []
  const kept: unknown[] = []
  for (const block of blocks) {
    if (block && typeof block === 'object') {
      const record = block as Record<string, unknown>
      if (record.type === 'thinking' || record.type === 'redacted_thinking') {
        hasThinkingBlock = true
        if (record.type === 'thinking' && typeof record.thinking === 'string' && record.thinking.trim()) {
          fallbackTexts.push(record.thinking.trim())
        }
        continue
      }
    }
    kept.push(block)
  }
  if (!hasThinkingBlock) {
    return { message, stripped: false }
  }
  const nextContent = kept.length > 0
    ? kept
    : [{ type: 'text', text: fallbackTexts.join('\n\n') || '...' }]
  return {
    message: { ...message, content: nextContent },
    stripped: true,
  }
}

export function removeAnthropicCompatibleRequestParam(
  body: Record<string, unknown>,
  headers: Record<string, string>,
  param: string,
): boolean {
  const pathParts = param.split('.')
  const rootParam = pathParts[0]
  const nestedParam = pathParts[pathParts.length - 1]
  if (param === 'thinking.signature') {
    if (!Array.isArray(body.messages)) return false
    let strippedAny = false
    body.messages = body.messages.map(entry => {
      if (!entry || typeof entry !== 'object') return entry
      const res = stripAnthropicThinkingBlocksFromMessage(entry as Record<string, unknown>)
      if (res.stripped) strippedAny = true
      return res.message
    })
    return strippedAny
  }
  if (param === 'eager_input_streaming' || rootParam === 'eager_input_streaming' || nestedParam === 'eager_input_streaming') {
    if (!Array.isArray(body.tools)) return false
    let removed = false
    body.tools = body.tools.map(tool => {
      if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return tool
      const record = tool as Record<string, unknown>
      if (!Object.prototype.hasOwnProperty.call(record, 'eager_input_streaming')) return tool
      const { eager_input_streaming: _omitted, ...rest } = record
      removed = true
      return rest
    })
    return removed
  }
  if (param === 'cache_control.ttl' || rootParam === 'ttl' || nestedParam === 'ttl') {
    let strippedTtl = false
    const downgradeCacheControl = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(downgradeCacheControl)
      if (!value || typeof value !== 'object') return value
      const output: Record<string, unknown> = {}
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'cache_control' && child && typeof child === 'object' && !Array.isArray(child)) {
          const cc = child as Record<string, unknown>
          if (Object.prototype.hasOwnProperty.call(cc, 'ttl')) {
            const { ttl: _ttl, ...rest } = cc
            output[key] = Object.keys(rest).length > 0 ? rest : { type: 'ephemeral' }
            strippedTtl = true
            continue
          }
        }
        output[key] = downgradeCacheControl(child)
      }
      return output
    }
    for (const key of ['system', 'messages', 'tools']) {
      if (body[key] !== undefined) body[key] = downgradeCacheControl(body[key])
    }
    if (strippedTtl) return true
  }
  if (rootParam === 'cache_control' || nestedParam === 'cache_control') {
    let removed = false
    const strip = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(strip)
      if (!value || typeof value !== 'object') return value
      const output: Record<string, unknown> = {}
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'cache_control') {
          removed = true
          continue
        }
        output[key] = strip(child)
      }
      return output
    }
    for (const key of ['system', 'messages', 'tools']) {
      if (body[key] !== undefined) body[key] = strip(body[key])
    }
    return removed
  }
  if (rootParam === 'anthropic-beta' || rootParam === 'anthropic_beta') {
    if (headers['anthropic-beta'] === undefined) return false
    delete headers['anthropic-beta']
    return true
  }
  const removable = new Set(['temperature', 'top_p', 'thinking', 'output_config', 'tool_choice'])
  if (!removable.has(rootParam) || !Object.prototype.hasOwnProperty.call(body, rootParam)) return false
  delete body[rootParam]
  return true
}
