import { getEncoding, type Tiktoken, type TiktokenEncoding } from 'js-tiktoken'
import { createHash } from 'node:crypto'
import { createFluxAgentRequestHeaders } from './clientIdentity'

export type TokenCountSource = 'provider' | 'tokenizer' | 'unavailable'

export interface TokenCountResult {
  tokens: number
  source: TokenCountSource
  tokenizer?: string
  reason?: string
}

interface CountOptions {
  provider?: string
  model?: string
}

// No model-name knowledge in the kernel: one generic encoding counts every
// model; exact counts come from provider usage.
const TOKENIZER_ENCODING: TiktokenEncoding = 'o200k_base'
const encoderCache = new Map<TiktokenEncoding, Tiktoken>()
const MAX_CACHED_COUNTS = 4096
const MAX_INLINE_CACHE_KEY = 1024
export const MODEL_MESSAGE_TOKEN_OVERHEAD = 4
const tokenCounts = new Map<string, number>()

function getEncoder(name: TiktokenEncoding): Tiktoken {
  const cached = encoderCache.get(name)
  if (cached) return cached
  const encoder = getEncoding(name)
  encoderCache.set(name, encoder)
  return encoder
}

export function countTextTokens(text: string, options: CountOptions = {}): TokenCountResult {
  void options
  const input = text || ''
  // Long tool outputs are revisited each round. Keep the cache bounded without
  // making a long history evict all of its own previously encoded messages.
  const key = input.length <= MAX_INLINE_CACHE_KEY
    ? `s:${input}`
    : `h:${input.length}:${createHash('sha256').update(input, 'utf16le').digest('base64')}`
  let tokens = tokenCounts.get(key)
  if (tokens !== undefined) {
    tokenCounts.delete(key)
  } else {
    tokens = getEncoder(TOKENIZER_ENCODING).encode(input).length
    if (tokenCounts.size >= MAX_CACHED_COUNTS) tokenCounts.delete(tokenCounts.keys().next().value!)
  }
  tokenCounts.set(key, tokens)
  return {
    tokens,
    source: 'tokenizer',
    tokenizer: TOKENIZER_ENCODING,
  }
}

export function countValueTokens(value: unknown, options: CountOptions = {}): TokenCountResult {
  if (typeof value === 'string') return countTextTokens(value, options)
  return countTextTokens(JSON.stringify(value ?? ''), options)
}

export function countMessagesTokens(messages: Array<Record<string, unknown>>, options: CountOptions = {}): TokenCountResult {
  let total = 0
  for (const message of messages) {
    const count = countValueTokens(message, options)
    if (count.source === 'unavailable') return count
    total += count.tokens + MODEL_MESSAGE_TOKEN_OVERHEAD
  }
  return { tokens: total, source: 'tokenizer', tokenizer: TOKENIZER_ENCODING }
}

export function countTurnishTokens(value: unknown, options: CountOptions = {}): TokenCountResult {
  return countValueTokens(value, options)
}

/**
 * Fast O(N) character-class-calibrated token estimator for synchronous guardrails
 * before provider usage arrives. Accounts for CJK ideographs (~0.68 tok/char),
 * JSON/code punctuation density (~0.46 tok/char), and ASCII prose (~0.27 tok/char).
 */
export function estimateFastTextTokens(text: string): number {
  if (!text) return 0
  let cjkChars = 0
  let structuralChars = 0
  let asciiChars = 0
  let otherChars = 0
  const len = text.length
  // Sample stride on massive >256KB blobs so synchronous checks stay < 0.5ms
  const stride = len > 262_144 ? Math.ceil(len / 131_072) : 1
  for (let i = 0; i < len; i += stride) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x3400 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0x3000 && code <= 0x30ff)
      || (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkChars += 1
    } else if (
      code === 0x7b || code === 0x7d || code === 0x5b || code === 0x5d
      || code === 0x3a || code === 0x2c || code === 0x22 || code === 0x3b
      || code === 0x3c || code === 0x3e || code === 0x2f || code === 0x5c
    ) {
      structuralChars += 1
    } else if (code < 0x80) {
      asciiChars += 1
    } else {
      otherChars += 1
    }
  }
  const weighted = (cjkChars * 0.72 + structuralChars * 0.48 + asciiChars * 0.27 + otherChars * 0.55) * stride
  return Math.max(1, Math.ceil(weighted))
}

export async function countAnthropicMessagesWithProvider(params: {
  baseUrl: string
  apiKey: string
  model: string
  messages: Array<Record<string, unknown>>
  system?: unknown
  tools?: unknown[]
  customHeaders?: Record<string, string>
  fetchImpl?: typeof fetch
}): Promise<TokenCountResult> {
  const fetcher = params.fetchImpl ?? fetch
  const response = await fetcher(`${params.baseUrl.replace(/\/+$/, '')}/messages/count_tokens`, {
    method: 'POST',
    headers: createFluxAgentRequestHeaders({
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${params.apiKey}`,
      'x-api-key': params.apiKey,
      'anthropic-version': '2023-06-01',
      ...(params.customHeaders ?? {}),
    }),
    body: JSON.stringify({
      model: params.model,
      messages: params.messages,
      ...(params.system ? { system: params.system } : {}),
      ...(params.tools && params.tools.length > 0 ? { tools: params.tools } : {}),
    }),
  })

  if (!response.ok) {
    return {
      tokens: 0,
      source: 'unavailable',
      reason: `Anthropic count_tokens failed: ${response.status}`,
    }
  }

  const payload = await response.json() as { input_tokens?: unknown }
  return typeof payload.input_tokens === 'number'
    ? { tokens: payload.input_tokens, source: 'provider' }
    : { tokens: 0, source: 'unavailable', reason: 'Anthropic count_tokens response omitted input_tokens' }
}
