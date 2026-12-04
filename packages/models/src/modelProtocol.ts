import type { APIConfig } from '@fluxos/contracts/stateTypes'
import {
  isDeepSeekFlashFamily,
  isDeepSeekProFamily,
  isModernOpenAIResponsesModel,
  looksLikeClaudeModel,
  looksLikeDeepSeekModel,
  looksLikeKimiModel,
} from './modelFamily'
import { inferProviderFromBaseUrl, isAnthropicEndpointUrl, normalizeBaseUrl } from './normalizeBaseUrl'
export { isAnthropicEndpointUrl, looksLikeClaudeModel, looksLikeDeepSeekModel, looksLikeKimiModel }

export type ModelProtocol = 'anthropic_messages' | 'openai_chat' | 'openai_responses'

export type ModelProtocolErrorKind = 'http' | 'network' | 'response_shape' | 'stream' | 'internal'

export interface ModelProtocolAttempt {
  protocol: ModelProtocol
  url: string
  status?: number
  error: string
  receivedStreamData: boolean
  fallbackAllowed: boolean
}

export interface ModelProtocolErrorOptions {
  protocol: ModelProtocol
  url: string
  status?: number
  kind?: ModelProtocolErrorKind
  receivedStreamData?: boolean
  retryAfterMs?: number
}

const PROTOCOL_LABELS: Record<ModelProtocol, string> = {
  anthropic_messages: 'Anthropic Messages',
  openai_chat: 'OpenAI Chat Completions',
  openai_responses: 'OpenAI Responses',
}

const PROTOCOL_PATHS: Record<ModelProtocol, string> = {
  anthropic_messages: '/messages',
  openai_chat: '/chat/completions',
  openai_responses: '/responses',
}

const DIRECT_FALLBACK_STATUSES = new Set([404, 405, 415])
const NEVER_CROSS_PROTOCOL_STATUSES = new Set([401, 403, 408, 409, 425, 429])
const PROTOCOL_MISMATCH_DETAIL = new RegExp([
  '(?:unknown|unsupported|unrecognized|invalid|missing|required|expected|must provide|does not support|not found)',
  '.{0,100}',
  '(?:endpoint|route|path|url|schema|payload|request format|model|messages|instructions|input|max_tokens|max_completion_tokens|max_output_tokens|anthropic-version|x-api-key|authorization|content-type|tool_choice|tools|stream|thinking|output_config|cache_control|prompt_cache_key|prompt_cache_options|prompt_cache_retention)',
  '|(?:endpoint|route|path|url|schema|payload|request format|model|messages|instructions|input|max_tokens|max_completion_tokens|max_output_tokens|anthropic-version|x-api-key|authorization|content-type|thinking|output_config|cache_control|prompt_cache_key|prompt_cache_options|prompt_cache_retention)',
  '.{0,100}',
  '(?:unknown|unsupported|unrecognized|invalid|missing|required|expected|not found)',
].join(''), 'i')

export class ModelProtocolRequestError extends Error {
  readonly protocol: ModelProtocol
  readonly url: string
  readonly status?: number
  readonly kind: ModelProtocolErrorKind
  readonly receivedStreamData: boolean
  readonly retryAfterMs?: number

  constructor(message: string, options: ModelProtocolErrorOptions) {
    super(compactProtocolError(message))
    this.name = 'ModelProtocolRequestError'
    this.protocol = options.protocol
    this.url = options.url
    this.status = options.status
    this.kind = options.kind || (options.status ? 'http' : 'internal')
    this.receivedStreamData = options.receivedStreamData === true
    this.retryAfterMs = options.retryAfterMs
  }
}

export function protocolLabel(protocol: ModelProtocol): string {
  return PROTOCOL_LABELS[protocol]
}

export function protocolPath(protocol: ModelProtocol): string {
  return PROTOCOL_PATHS[protocol]
}

export function buildModelProtocolUrl(
  baseUrl: string,
  protocol: ModelProtocol,
  provider?: APIConfig['provider'] | string,
): string {
  const effectiveProvider = !provider || provider === 'custom'
    ? inferProviderFromBaseUrl(baseUrl, (provider as APIConfig['provider']) || 'custom')
    : provider
  if (protocol === 'anthropic_messages') {
    if (effectiveProvider === 'deepseek') {
      return `${deepSeekAnthropicBaseUrl(baseUrl)}${protocolPath(protocol)}`
    }
    if (isAnthropicEndpointUrl(baseUrl)) {
      return `${anthropicEndpointBaseUrl(baseUrl)}${protocolPath(protocol)}`
    }
  }
  const suffix = protocolPath(protocol)
  const normalized = normalizeBaseUrl(baseUrl)
  const baseWithoutDuplicateEndpoint = normalized.toLowerCase().endsWith(suffix)
    ? normalized.slice(0, -suffix.length)
    : normalized
  return `${baseWithoutDuplicateEndpoint}${suffix}`
}

function anthropicEndpointBaseUrl(baseUrl: string): string {
  const stripped = baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/messages$/i, '')
    .replace(/\/v\d+$/i, '')
  return `${stripped}/v1`
}

function deepSeekAnthropicBaseUrl(baseUrl: string): string {
  const stripped = baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/messages$/i, '')
    .replace(/\/v\d+$/i, '')
    .replace(/\/anthropic$/i, '')
    .replace(/\/v\d+$/i, '')
  return `${stripped}/anthropic/v1`
}

export function planModelProtocols(
  provider: APIConfig['provider'],
  model: string,
  supportedEndpoints?: string[],
  baseUrl?: string,
): ModelProtocol[] {
  return filterModelProtocols(planUnfilteredModelProtocols(provider, model, baseUrl), supportedEndpoints)
}

function planUnfilteredModelProtocols(
  provider: APIConfig['provider'],
  model: string,
  baseUrl?: string,
): ModelProtocol[] {
  if (isAnthropicEndpointUrl(baseUrl)) {
    const effectiveProvider = provider === 'custom' ? inferProviderFromBaseUrl(baseUrl || '', 'custom') : provider
    if ((effectiveProvider === 'deepseek' || looksLikeDeepSeekModel(model)) && looksLikeDeepSeekProModel(model)) {
      return ['anthropic_messages', 'openai_chat']
    }
    return ['anthropic_messages', 'openai_chat', 'openai_responses']
  }
  // Custom endpoints are generally OpenAI-compatible gateways even when the
  // model id contains "claude" or "gpt". Provider configuration outranks
  // the model marketing name for third-party protocol selection.
  if (provider === 'custom' || provider === 'openrouter') {
    return ['openai_chat', 'openai_responses', 'anthropic_messages']
  }
  if (provider === 'anthropic' || looksLikeClaudeModel(model)) {
    return ['anthropic_messages', 'openai_chat', 'openai_responses']
  }
  if (provider === 'deepseek' || looksLikeDeepSeekModel(model)) {
    if (looksLikeDeepSeekProModel(model)) {
      return ['openai_chat', 'anthropic_messages']
    }
    if (looksLikeDeepSeekFlashModel(model)) {
      return ['openai_chat', 'openai_responses', 'anthropic_messages']
    }
  }
  if (provider === 'openai' || looksLikeResponsesPreferredModel(model)) {
    return ['openai_responses', 'openai_chat', 'anthropic_messages']
  }
  return ['openai_chat', 'openai_responses', 'anthropic_messages']
}

export function filterModelProtocols(protocols: ModelProtocol[], supportedEndpoints?: string[]): ModelProtocol[] {
  if (!supportedEndpoints?.length) return protocols
  const allowed = new Set<ModelProtocol>()
  for (const endpoint of supportedEndpoints) {
    const normalized = endpoint.trim().toLowerCase().replace(/\/+$/, '')
    if (normalized.endsWith('/chat/completions') || normalized === 'chat/completions' || normalized === 'openai_chat') {
      allowed.add('openai_chat')
    } else if (normalized.endsWith('/responses') || normalized === 'responses' || normalized === 'openai_responses') {
      allowed.add('openai_responses')
    } else if (
      normalized.endsWith('/messages')
      || normalized === 'messages'
      || normalized === 'anthropic_messages'
      || normalized.endsWith('/anthropic')
      || normalized === 'anthropic'
    ) {
      allowed.add('anthropic_messages')
    }
  }
  const filtered = protocols.filter(protocol => allowed.has(protocol))
  return filtered.length > 0 ? filtered : protocols
}

export function looksLikeResponsesPreferredModel(model: string): boolean {
  return isModernOpenAIResponsesModel(model)
}

export function looksLikeDeepSeekProModel(model: string): boolean {
  return isDeepSeekProFamily(model)
}

export function looksLikeDeepSeekFlashModel(model: string): boolean {
  return isDeepSeekFlashFamily(model)
}

export function shouldFallbackProtocol(error: ModelProtocolRequestError): boolean {
  if (error.kind === 'response_shape') return true
  if (error.receivedStreamData) return false
  if (error.status === undefined) return false
  if (NEVER_CROSS_PROTOCOL_STATUSES.has(error.status) || error.status >= 500) return false
  if (DIRECT_FALLBACK_STATUSES.has(error.status)) return true
  if (error.status === 400 || error.status === 422) {
    if (/(?:max_tokens|max_completion_tokens|max_output_tokens).{0,80}(?:valid range|out of range|too (?:large|high|small|low)|must be (?:less|greater)|exceed)/i.test(error.message)) {
      return false
    }
    return PROTOCOL_MISMATCH_DETAIL.test(error.message)
  }
  return false
}

export function toProtocolAttempt(error: ModelProtocolRequestError): ModelProtocolAttempt {
  return {
    protocol: error.protocol,
    url: error.url,
    status: error.status,
    error: error.message,
    receivedStreamData: error.receivedStreamData,
    fallbackAllowed: shouldFallbackProtocol(error),
  }
}

export function formatProtocolAttempt(attempt: ModelProtocolAttempt): string {
  const status = attempt.status ? `HTTP ${attempt.status}` : attempt.receivedStreamData ? 'stream error' : 'request error'
  const detail = attempt.status && new RegExp(`^HTTP\\s+${attempt.status}\\b`, 'i').test(attempt.error)
    ? attempt.error
    : `${status}: ${attempt.error}`
  return `${protocolLabel(attempt.protocol)} ${attempt.url} — ${detail}`
}

export function formatProtocolFailure(attempts: ModelProtocolAttempt[]): string {
  if (attempts.length === 0) return 'Model request failed before a protocol attempt was recorded.'
  const lines = attempts.map((attempt, index) => `${index + 1}. ${formatProtocolAttempt(attempt)}`)
  return `All compatible model protocols failed:\n${lines.join('\n')}`
}

export function compactProtocolError(message: string, maxLength = 700): string {
  const compact = String(message || 'Model request failed').replace(/\s+/g, ' ').trim()
  return compact.length > maxLength ? `${compact.slice(0, maxLength - 1)}…` : compact
}

/** Maps an explicitly enabled custom tool to its single canonical string input. */
export type ResponsesCustomToolInputs = Readonly<Record<string, string>>

export function toResponsesTools(tools: unknown[], customInputs: ResponsesCustomToolInputs = {}): Array<Record<string, unknown>> {
  const converted: Array<Record<string, unknown>> = []
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue
    const record = tool as Record<string, unknown>
    const fn = record.function && typeof record.function === 'object'
      ? record.function as Record<string, unknown>
      : null
    if (record.type !== 'function' || !fn || typeof fn.name !== 'string') continue
    if (Object.prototype.hasOwnProperty.call(customInputs, fn.name)) {
      converted.push({
        type: 'custom', name: fn.name,
        description: `${typeof fn.description === 'string' ? fn.description : ''}\nPass the literal ${customInputs[fn.name]} text. Do not wrap it in JSON or a code fence.`,
        format: { type: 'text' },
      })
      continue
    }
    converted.push({
      type: 'function',
      name: fn.name,
      description: typeof fn.description === 'string' ? fn.description : undefined,
      parameters: fn.parameters && typeof fn.parameters === 'object'
        ? fn.parameters
        : { type: 'object', properties: {} },
      ...(typeof fn.strict === 'boolean' ? { strict: fn.strict } : {}),
    })
  }
  return converted
}

export function toResponsesInput(messages: Array<Record<string, unknown>>, customInputs: ResponsesCustomToolInputs = {}): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = []
  const customCallIds = new Set<string>()
  for (const message of messages) {
    const role = typeof message.role === 'string' ? message.role : ''
    if (!role && message.type === 'reasoning') {
      appendResponsesReasoningItems(input, [message])
      continue
    }
    if (role === 'system' || role === 'developer') continue

    if (role === 'tool') {
      const callId = typeof message.tool_call_id === 'string' ? message.tool_call_id : ''
      if (!callId) continue
      input.push({
        type: customCallIds.has(callId) ? 'custom_tool_call_output' : 'function_call_output',
        call_id: callId,
        output: stringifyResponseContent(message.content),
      })
      continue
    }

    if (role === 'assistant' && Array.isArray(message.tool_calls)) {
      appendResponsesReasoningItems(input, message.responses_reasoning_items)
      if (hasResponseContent(message.content)) {
        input.push({ role: 'assistant', content: convertResponseMessageContent(message.content) })
      }
      for (const toolCall of message.tool_calls) {
        if (!toolCall || typeof toolCall !== 'object') continue
        const record = toolCall as Record<string, unknown>
        const fn = record.function && typeof record.function === 'object'
          ? record.function as Record<string, unknown>
          : null
        if (!fn || typeof fn.name !== 'string') continue
        const callId = typeof record.id === 'string' && record.id ? record.id : `call_${input.length}`
        if (Object.prototype.hasOwnProperty.call(customInputs, fn.name)) {
          let args: unknown = fn.arguments
          try { if (typeof args === 'string') args = JSON.parse(args) } catch { /* Preserve malformed history in its function envelope. */ }
          const key = customInputs[fn.name]
          if (args && typeof args === 'object' && !Array.isArray(args)
            && Object.keys(args).length === 1 && Object.prototype.hasOwnProperty.call(args, key)
            && typeof (args as Record<string, unknown>)[key] === 'string') {
            customCallIds.add(callId)
            input.push({ type: 'custom_tool_call', call_id: callId, name: fn.name, input: (args as Record<string, unknown>)[key] })
            continue
          }
        }
        customCallIds.delete(callId)
        input.push({
          type: 'function_call',
          call_id: callId,
          name: fn.name,
          arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {}),
        })
      }
      continue
    }

    if (role === 'user' || role === 'assistant') {
      if (role === 'assistant') appendResponsesReasoningItems(input, message.responses_reasoning_items)
      input.push({ role, content: convertResponseMessageContent(message.content) })
    }
  }
  return input
}

function appendResponsesReasoningItems(input: Array<Record<string, unknown>>, rawItems: unknown): void {
  if (!Array.isArray(rawItems)) return
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (record.type !== 'reasoning') continue
    const summary = Array.isArray(record.summary)
      ? record.summary
          .filter((part): part is { type: 'summary_text'; text: string } =>
            Boolean(part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'))
          .map(part => ({ type: 'summary_text' as const, text: part.text }))
      : []
    const encryptedContent = typeof record.encrypted_content === 'string' && record.encrypted_content
      ? record.encrypted_content
      : undefined
    if (summary.length === 0 && !encryptedContent) continue
    input.push({
      type: 'reasoning',
      ...(typeof record.id === 'string' && record.id ? { id: record.id } : {}),
      summary,
      ...(encryptedContent ? { encrypted_content: encryptedContent } : {}),
    })
  }
}

function hasResponseContent(content: unknown): boolean {
  if (typeof content === 'string') return Boolean(content)
  return Array.isArray(content) && content.length > 0
}

function stringifyResponseContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (content === undefined || content === null) return ''
  try {
    return JSON.stringify(content)
  } catch {
    return String(content)
  }
}

function convertResponseMessageContent(content: unknown): unknown {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : stringifyResponseContent(content)
  return content.map(block => {
    if (!block || typeof block !== 'object') return { type: 'input_text', text: String(block) }
    const record = block as Record<string, unknown>
    if (record.type === 'text') return { type: 'input_text', text: typeof record.text === 'string' ? record.text : '' }
    if (record.type === 'image_url') {
      const imageUrl = record.image_url && typeof record.image_url === 'object'
        ? (record.image_url as Record<string, unknown>).url
        : record.image_url
      return { type: 'input_image', image_url: imageUrl }
    }
    return record
  })
}
