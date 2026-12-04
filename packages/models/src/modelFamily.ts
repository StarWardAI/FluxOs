import type { ModelCapabilities } from '@fluxos/contracts/modelConfigTypes'

export type StructuralModelTierClass = 'fast' | 'balanced' | 'heavy' | 'standard'

export interface ParsedModelIdentity {
  /** Lowercased gateway/provider prefix before `/`, or empty string. */
  namespace: string
  /** Lowercased bare model slug after optional `/`. */
  slug: string
  /** Canonical vendor/series root (`gpt`, `o`, `codex`, `claude`, `deepseek`, `kimi`, `glm`, `gemini`, `qwen`, etc.). */
  family: string
  /** Numeric generation tuple (e.g. `[6, 2]` for `gpt-6.2-astra`, `[5, 5]` for `claude-opus-5-5`). */
  version: number[]
  /** Structural tier classification inferred strictly from generic tier tokens. */
  tierClass: StructuralModelTierClass
  /** Non-version, non-tier variant stems (e.g. `['astra']` for `gpt-6.2-astra-mini`). */
  variantTokens: string[]
  /** All normalized word tokens excluding calendar date stamps. */
  tokens: string[]
  /** True when tokens indicate an embedding/audio/image/moderation utility model rather than an agent chat model. */
  isNonAgentUtility: boolean
}

const FAST_TIER_TOKENS = new Set([
  'nano',
  'mini',
  'flash',
  'haiku',
  'lite',
  'air',
  'turbo',
  'instant',
  'fast',
  'small',
])

const BALANCED_TIER_TOKENS = new Set([
  'sonnet',
  'standard',
  'balanced',
])

const HEAVY_TIER_TOKENS = new Set([
  'opus',
  'pro',
  'ultra',
  'max',
  'heavy',
  'reasoner',
])

const NON_AGENT_TOKENS = new Set([
  'embed',
  'embedding',
  'embeddings',
  'tts',
  'whisper',
  'transcribe',
  'transcriber',
  'transcription',
  'moderation',
  'rerank',
  'reranker',
  'dall',
  'sora',
  'imagen',
  'image',
])

const IGNORED_VARIANT_STOPWORDS = new Set([
  'latest',
  'preview',
  'beta',
  'exp',
  'experimental',
  'instruct',
  'chat',
  'thinking',
])

export function stripCalendarDateStamps(slug: string): string {
  return slug
    // YYYY-MM-DD or YYYY.MM.DD or YYYY_MM_DD
    .replace(/(?:^|[-_.:])20\d{2}[-_.:](?:0[1-9]|1[0-2])[-_.:](?:0[1-9]|[12]\d|3[01])(?=$|[-_.:])/g, '')
    // Compact YYYYMMDD (e.g. -20261022)
    .replace(/(?:^|[-_.:])20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?=$|[-_.:])/g, '')
    // YYYY-MM (e.g. -2026-09)
    .replace(/(?:^|[-_.:])20\d{2}[-_.:](?:0[1-9]|1[0-2])(?=$|[-_.:])/g, '')
    // Trailing MMDD calendar stamp (e.g. -0813, -0528, -0324)
    .replace(/[-_.:](?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/g, '')
}

function extractVersionTuple(cleanedSlug: string, family: string): number[] {
  if (family === 'o') {
    const oMatch = /(?:^|[-_.:])o([1-9]\d*)(?:\.(\d+))?(?=$|[-_.:])/i.exec(cleanedSlug)
    if (!oMatch) return []
    const out = [Number(oMatch[1])]
    if (oMatch[2] !== undefined) out.push(Number(oMatch[2]))
    return out
  }

  if (family === 'gpt') {
    // Match `gpt-6.2`, `gpt-5`, `gpt-4o` -> [4], `gpt-4.1` -> [4, 1]
    const gptMatch = /(?:^|[-_.:])gpt[-_.:]?(\d+)(?:\.(\d+))?[a-z]*(?=$|[-_.:])/i.exec(cleanedSlug)
    if (!gptMatch) return []
    const out = [Number(gptMatch[1])]
    if (gptMatch[2] !== undefined) out.push(Number(gptMatch[2]))
    return out
  }

  if (family === 'deepseek') {
    const dsMatch = /(?:^|[-_.:])(?:v|r)(\d+)(?:\.(\d+))?(?=$|[-_.:])/i.exec(cleanedSlug)
    if (!dsMatch) return []
    const out = [Number(dsMatch[1])]
    if (dsMatch[2] !== undefined) out.push(Number(dsMatch[2]))
    return out
  }

  if (family === 'kimi') {
    const kimiMatch = /(?:^|[-_.:])k(\d+)(?:\.(\d+))?(?=$|[-_.:])/i.exec(cleanedSlug)
    if (!kimiMatch) return []
    const out = [Number(kimiMatch[1])]
    if (kimiMatch[2] !== undefined) out.push(Number(kimiMatch[2]))
    return out
  }

  if (family === 'claude') {
    // Handles both `claude-opus-5-5` / `claude-sonnet-5.5` and `claude-5-5-sonnet` / `claude-5.5-opus`
    const dotMatch = /(\d+)\.(\d+)/.exec(cleanedSlug)
    if (dotMatch) return [Number(dotMatch[1]), Number(dotMatch[2])]
    const hyphenPair = /(?:^|[-_])(\d+)[-_](\d+)(?=$|[-_])/.exec(cleanedSlug)
    if (hyphenPair && Number(hyphenPair[1]) < 100 && Number(hyphenPair[2]) < 100) {
      return [Number(hyphenPair[1]), Number(hyphenPair[2])]
    }
    const single = /(?:^|[-_])(\d+)(?=$|[-_])/.exec(cleanedSlug)
    if (single && Number(single[1]) < 100) return [Number(single[1])]
    return []
  }

  // Generic version extraction (e.g. `glm-5.2-air`, `gemini-3.5-pro`, `qwen3.5-coder`)
  const genericDot = /(?:^|[-_.:a-z])(\d+)\.(\d+)(?=$|[-_.:a-z])/i.exec(cleanedSlug)
  if (genericDot && Number(genericDot[1]) < 1000) {
    return [Number(genericDot[1]), Number(genericDot[2])]
  }
  const genericSingle = /(?:^|[-_.:a-z])(\d+)(?=$|[-_.:])/i.exec(cleanedSlug)
  if (genericSingle && Number(genericSingle[1]) < 1000) {
    return [Number(genericSingle[1])]
  }
  return []
}

function inferFamily(cleanedSlug: string): string {
  if (/(?:^|[-_.:])codex(?=$|[-_.:])/.test(cleanedSlug) && !/^gpt[-_.:]?\d/.test(cleanedSlug)) {
    return 'codex'
  }
  if (/^o[1-9]\d*(?:$|[._:-])/.test(cleanedSlug)) {
    return 'o'
  }
  if (/^gpt(?=$|[-_.:0-9])/.test(cleanedSlug)) {
    return 'gpt'
  }
  if (/^claude(?=$|[-_.:])/.test(cleanedSlug)) {
    return 'claude'
  }
  if (/^deepseek(?=$|[-_.:])/.test(cleanedSlug)) {
    return 'deepseek'
  }
  if (/^(?:kimi|moonshot)(?=$|[-_.:])/.test(cleanedSlug)) {
    return 'kimi'
  }
  if (/^(?:glm|chatglm|zhipu(?:ai)?|zai)(?=$|[-_.:0-9])/.test(cleanedSlug)) {
    return 'glm'
  }
  if (/^gemini(?=$|[-_.:0-9])/.test(cleanedSlug)) {
    return 'gemini'
  }
  if (/^qwen(?=$|[-_.:0-9])/.test(cleanedSlug)) {
    return 'qwen'
  }
  const firstAlpha = /^([a-z]+)/.exec(cleanedSlug)
  return firstAlpha?.[1] || cleanedSlug
}

export function parseModelIdentity(rawModel: string): ParsedModelIdentity {
  const trimmed = String(rawModel || '').trim().toLowerCase()
  const slashIdx = trimmed.lastIndexOf('/')
  const namespace = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : ''
  const slug = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed
  const cleanedSlug = stripCalendarDateStamps(slug)
  const family = inferFamily(cleanedSlug)
  const version = extractVersionTuple(cleanedSlug, family)

  const rawTokens = cleanedSlug
    .split(/[-_.:]+/)
    .filter(Boolean)

  const isNonAgentUtility = rawTokens.some(token => NON_AGENT_TOKENS.has(token))

  let tierClass: StructuralModelTierClass = 'standard'
  if (rawTokens.some(token => FAST_TIER_TOKENS.has(token))) {
    tierClass = 'fast'
  } else if (rawTokens.some(token => BALANCED_TIER_TOKENS.has(token))) {
    tierClass = 'balanced'
  } else if (rawTokens.some(token => HEAVY_TIER_TOKENS.has(token))) {
    tierClass = 'heavy'
  }

  const variantTokens = rawTokens.filter(token => {
    if (token === family) return false
    if (/^\d+$/.test(token)) return false
    if (/^(?:v|r|k|o)\d+$/.test(token)) return false
    if (/^gpt\d*[a-z]*$/.test(token) && token.startsWith('gpt')) return false
    if (FAST_TIER_TOKENS.has(token) || BALANCED_TIER_TOKENS.has(token) || HEAVY_TIER_TOKENS.has(token)) return false
    if (IGNORED_VARIANT_STOPWORDS.has(token) || NON_AGENT_TOKENS.has(token)) return false
    return true
  })

  return {
    namespace,
    slug,
    family,
    version,
    tierClass,
    variantTokens,
    tokens: rawTokens,
    isNonAgentUtility,
  }
}

export function compareModelVersion(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0
    const bv = b[i] ?? 0
    if (av !== bv) return av > bv ? 1 : -1
  }
  return 0
}

/**
 * Version-agnostic detection of OpenAI Responses-preferred families
 * (Codex, o-series >= 1, and modern GPT >= 5 including 6.x+ and future generations).
 */
export function isModernOpenAIResponsesModel(model?: string): boolean {
  const normalized = String(model || '').trim()
  if (!normalized) return false
  if (/(?:^|[/_.:-])codex(?:$|[/_.:-])/i.test(normalized)) return true
  const parsed = parseModelIdentity(normalized)
  if (parsed.family === 'o' && parsed.version.length > 0 && parsed.version[0]! >= 1) return true
  if (parsed.family === 'gpt' && parsed.version.length > 0 && compareModelVersion(parsed.version, [5]) >= 0) {
    return true
  }
  return false
}

export function looksLikeClaudeModel(model?: string): boolean {
  return /(?:^|[\s/_.:-])claude(?:$|[\s/_.:-])/i.test(String(model || '').trim())
}

export function looksLikeDeepSeekModel(model?: string): boolean {
  return /(?:^|[\s/_.:-])deepseek(?:$|[\s/_.:-])/i.test(String(model || '').trim())
}

export function looksLikeKimiModel(model?: string): boolean {
  return /(?:^|[\s/_.:-])(?:kimi|moonshot(?:ai)?)(?:$|[\s/_.:0-9-])/i.test(String(model || '').trim())
}

export function looksLikeGlmModel(model?: string): boolean {
  return /(?:^|[\s/_.:-])(?:glm|chatglm|zhipu(?:ai)?|zai)(?:$|[\s/_.:0-9-])/i.test(String(model || '').trim())
}

export function isNonAgentUtility(model?: string): boolean {
  const normalized = String(model || '').trim()
  if (!normalized) return false
  return parseModelIdentity(normalized).isNonAgentUtility
}

/**
 * Version-agnostic DeepSeek reasoning/Pro family check (`deepseek-reasoner`, `deepseek-r*`, `deepseek-v*-pro`, etc.).
 */
export function isDeepSeekProFamily(model?: string): boolean {
  const normalized = String(model || '').trim()
  return /(?:^|[/_.:-])deepseek(?:[-_.:]?(?:v\d+(?:\.\d+)?[-_.:]?)?(?:pro|reasoner)|[-_.:]?r\d+)(?:$|[/_.:-])/i.test(normalized)
}

/**
 * Version-agnostic DeepSeek low-latency Flash/Chat family check (`deepseek-chat`, `deepseek-flash`, `deepseek-v*-flash`, etc.).
 */
export function isDeepSeekFlashFamily(model?: string): boolean {
  const normalized = String(model || '').trim()
  return /(?:^|[/_.:-])deepseek(?:[-_.:]?(?:v\d+(?:\.\d+)?[-_.:]?)?(?:flash|chat))(?:$|[/_.:-])/i.test(normalized)
}

/**
 * Version-agnostic DeepSeek Flash variant check (excludes `deepseek-chat`, whose hybrid thinking defaults to disabled).
 */
export function isDeepSeekFlashVariant(model?: string): boolean {
  return /(?:^|[/_.:-])deepseek[-_.:]?(?:v\d+(?:\.\d+)?[-_.:]?)?flash(?:$|[/_.:-])/i.test(String(model || '').trim())
}

const NON_REASONING_GPT_SNAPSHOT_TOKENS = new Set([
  'chat',
  'realtime',
  'audio',
  'image',
])

/**
 * Models whose upstream defaults to active reasoning unless explicitly disabled.
 */
export function isDefaultReasoningFamily(model?: string): boolean {
  const normalized = String(model || '').trim()
  if (!normalized) return false
  const parsed = parseModelIdentity(normalized)
  if (parsed.isNonAgentUtility) return false
  if (isDeepSeekProFamily(normalized)) return true
  if (!isModernOpenAIResponsesModel(normalized)) return false
  if (parsed.family === 'gpt' && parsed.tokens.some(token => NON_REASONING_GPT_SNAPSHOT_TOKENS.has(token))) {
    return false
  }
  return true
}

export type OpenAICacheLifetimeMode = 'options_30m' | 'retention_24h' | 'none'

/**
 * Determines OpenAI prompt-cache lifetime wire format from live capabilities first,
 * falling back to numeric family generation comparison without hardcoded release strings.
 */
export function resolveOpenAICacheLifetimeMode(
  model?: string,
  capabilities?: ModelCapabilities,
): OpenAICacheLifetimeMode {
  const params = capabilities?.supportedParameters?.map(p => p.toLowerCase())
  if (params?.includes('prompt_cache_options')) return 'options_30m'
  if (params?.includes('prompt_cache_retention')) return 'retention_24h'

  const normalized = String(model || '').trim()
  if (!normalized) return 'none'
  const parsed = parseModelIdentity(normalized)

  if (parsed.family === 'gpt' && parsed.version.length > 0) {
    if (compareModelVersion(parsed.version, [5, 6]) >= 0) {
      return 'options_30m'
    }
    if (compareModelVersion(parsed.version, [4, 1]) >= 0) {
      return 'retention_24h'
    }
    return 'none'
  }

  if (parsed.family === 'codex' || /(?:^|[/_.:-])codex(?:$|[/_.:-])/i.test(normalized)) {
    return 'retention_24h'
  }

  if (parsed.family === 'o' && parsed.version.length > 0 && compareModelVersion(parsed.version, [3]) >= 0) {
    return 'retention_24h'
  }

  return 'none'
}
