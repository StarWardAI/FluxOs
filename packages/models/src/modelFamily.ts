import type { ModelCapabilities } from '@fluxos/contracts/modelConfigTypes'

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

function extractBareSlug(rawModel?: string): string {
  const trimmed = String(rawModel || '').trim().toLowerCase()
  const slashIdx = trimmed.lastIndexOf('/')
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed
}

export function stripCalendarDateStamps(slug: string): string {
  return slug
    // YYYY-MM-DD or YYYY.MM.DD or YYYY_MM_DD
    .replace(/(?:^|[-_.:])20\d{2}[-_.:](?:0[1-9]|1[0-2])[-_.:](?:0[1-9]|[12]\d|3[01])(?=$|[-_.:])/g, '')
    // Compact YYYYMMDD (e.g. -20250514)
    .replace(/(?:^|[-_.:])20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?=$|[-_.:])/g, '')
    // YYYY-MM (e.g. -2025-05)
    .replace(/(?:^|[-_.:])20\d{2}[-_.:](?:0[1-9]|1[0-2])(?=$|[-_.:])/g, '')
    // Trailing MMDD calendar stamp (e.g. -0813, -0528, -0324)
    .replace(/[-_.:](?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/g, '')
}

export function isNonAgentUtility(model?: string): boolean {
  const slug = stripCalendarDateStamps(extractBareSlug(model))
  if (!slug) return false
  return slug.split(/[-_.:]+/).some(token => NON_AGENT_TOKENS.has(token))
}

/**
 * Wire-protocol helper for OpenAI Responses-preferred families (codex, o-series, gpt-5+).
 */
export function isModernOpenAIResponsesModel(model?: string): boolean {
  const slug = stripCalendarDateStamps(extractBareSlug(model))
  if (!slug) return false
  if (/(?:^|[-_.:])codex(?=$|[-_.:])/.test(slug)) return true
  if (/^o[1-9]\d*(?:$|[-_.:])/.test(slug)) return true
  if (/^gpt[-_.:]?([5-9]|\d{2,})(?:$|[-_.:a-z])/.test(slug)) return true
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

/**
 * Wire-protocol helper for DeepSeek reasoning/Pro models (`deepseek-reasoner`, `deepseek-r1`, `deepseek-*-pro`).
 */
export function isDeepSeekProFamily(model?: string): boolean {
  const normalized = String(model || '').trim()
  return /(?:^|[/_.:-])deepseek(?:[-_.:]?(?:v\d+(?:\.\d+)?[-_.:]?)?(?:pro|reasoner)|[-_.:]?r\d+)(?:$|[/_.:-])/i.test(normalized)
}

/**
 * Wire-protocol helper for DeepSeek Chat/Flash models (`deepseek-chat`, `deepseek-flash`).
 */
export function isDeepSeekFlashFamily(model?: string): boolean {
  const normalized = String(model || '').trim()
  return /(?:^|[/_.:-])deepseek(?:[-_.:]?(?:v\d+(?:\.\d+)?[-_.:]?)?(?:flash|chat))(?:$|[/_.:-])/i.test(normalized)
}

/**
 * Wire-protocol helper for DeepSeek Flash variants (excludes `deepseek-chat`).
 */
export function isDeepSeekFlashVariant(model?: string): boolean {
  return /(?:^|[/_.:-])deepseek[-_.:]?(?:v\d+(?:\.\d+)?[-_.:]?)?flash(?:$|[/_.:-])/i.test(String(model || '').trim())
}

export type OpenAICacheLifetimeMode = 'options_30m' | 'retention_24h' | 'none'

/**
 * Determines OpenAI prompt-cache lifetime wire format from explicit capabilities first,
 * falling back only to known OpenAI prompt-cache retention families.
 */
export function resolveOpenAICacheLifetimeMode(
  model?: string,
  capabilities?: ModelCapabilities,
): OpenAICacheLifetimeMode {
  const params = capabilities?.supportedParameters?.map(p => p.toLowerCase())
  if (params?.includes('prompt_cache_options')) return 'options_30m'
  if (params?.includes('prompt_cache_retention')) return 'retention_24h'

  const slug = stripCalendarDateStamps(extractBareSlug(model))
  if (!slug) return 'none'

  if (
    /^gpt-4\.1(?:$|[-_.:])/.test(slug)
    || /^gpt-5(?:$|[-_.:])/.test(slug)
    || /(?:^|[-_.:])codex(?=$|[-_.:])/.test(slug)
    || /^o[3-9]\d*(?:$|[-_.:])/.test(slug)
  ) {
    return 'retention_24h'
  }

  return 'none'
}
