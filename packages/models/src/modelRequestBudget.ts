export const DEFAULT_REQUEST_MAX_TOKENS = 65_536
export const MAX_MODEL_OUTPUT_TOKENS = 256_000
export const MIN_CLAMPED_OUTPUT_TOKENS = 1_024
export const CONTEXT_SAFETY_TOKENS = 4_096
export const CONTEXT_SAFETY_RATIO = 0.15
export const MIN_OUTPUT_WITH_RATIO_MARGIN = 32_768

const INLINE_IMAGE_ESTIMATED_TOKENS = 1_500
const DATA_URI_BASE64_RE = /^data:[^;]{1,80};base64,/i
const MAX_LEARNED_OUTPUT_LIMIT_ENTRIES = 512
const learnedMaxOutputTokensCache = new Map<string, number>()

function normalizeLearnedCeilingKey(endpointUrl: string, modelId: string): string | null {
  const normalizedModel = String(modelId || '').trim().toLowerCase()
  if (!normalizedModel) return null
  const rawUrl = String(endpointUrl || '').trim().replace(/\/+$/, '').toLowerCase()
  return rawUrl ? `${rawUrl}|${normalizedModel}` : normalizedModel
}

export function recordLearnedMaxOutputTokens(
  endpointUrl: string,
  modelId: string,
  maxOutputTokens: number,
): void {
  const validLimit = positiveInteger(maxOutputTokens)
  if (validLimit === undefined) return
  const key = normalizeLearnedCeilingKey(endpointUrl, modelId)
  if (!key) return
  const existing = learnedMaxOutputTokensCache.get(key)
  const next = existing !== undefined ? Math.min(existing, validLimit) : validLimit
  if (learnedMaxOutputTokensCache.has(key)) {
    learnedMaxOutputTokensCache.delete(key)
  } else if (learnedMaxOutputTokensCache.size >= MAX_LEARNED_OUTPUT_LIMIT_ENTRIES) {
    const oldest = learnedMaxOutputTokensCache.keys().next().value
    if (oldest !== undefined) learnedMaxOutputTokensCache.delete(oldest)
  }
  learnedMaxOutputTokensCache.set(key, next)
}

export function getLearnedMaxOutputTokens(
  endpointUrl: string,
  modelId: string,
): number | undefined {
  const key = normalizeLearnedCeilingKey(endpointUrl, modelId)
  if (!key) return undefined
  return learnedMaxOutputTokensCache.get(key)
}

export function clearLearnedMaxOutputTokens(): void {
  learnedMaxOutputTokensCache.clear()
}

export function combineMaxOutputTokens(
  declared?: number,
  learned?: number,
): number | undefined {
  const validDeclared = positiveInteger(declared)
  const validLearned = positiveInteger(learned)
  if (validDeclared !== undefined && validLearned !== undefined) {
    return Math.min(validDeclared, validLearned)
  }
  return validDeclared ?? validLearned
}

export interface ResolveRequestMaxTokensOptions {
  contextWindow?: number
  estimatedInputTokens?: number
}

export function defaultMaxTokensForModel(
  maxOutputTokens?: number,
  contextWindow?: number,
): number {
  const validContext = positiveInteger(contextWindow)
  const validOutput = positiveInteger(maxOutputTokens)
  const base = validOutput !== undefined
    ? Math.min(MAX_MODEL_OUTPUT_TOKENS, validOutput)
    : DEFAULT_REQUEST_MAX_TOKENS
  if (validContext !== undefined && validContext > MIN_CLAMPED_OUTPUT_TOKENS) {
    return Math.min(base, validContext)
  }
  return base
}

export function clampMaxTokensToContextWindow(
  base: number,
  contextWindow?: number,
  estimatedInputTokens?: number,
): number {
  const validContext = positiveInteger(contextWindow)
  const validInput = positiveInteger(estimatedInputTokens)
  if (
    validContext === undefined
    || validInput === undefined
    || validContext <= CONTEXT_SAFETY_TOKENS
    || base + validInput + CONTEXT_SAFETY_TOKENS <= validContext
  ) {
    return base
  }
  const margin = Math.max(CONTEXT_SAFETY_TOKENS, Math.ceil(validInput * CONTEXT_SAFETY_RATIO))
  let room = validContext - validInput - margin
  if (room < MIN_OUTPUT_WITH_RATIO_MARGIN) {
    room = Math.min(MIN_OUTPUT_WITH_RATIO_MARGIN, validContext - validInput - CONTEXT_SAFETY_TOKENS)
  }
  return Math.min(base, Math.max(MIN_CLAMPED_OUTPUT_TOKENS, room))
}

export function resolveRequestMaxTokens(
  configuredMaxTokens: number | undefined,
  modelMaxOutputTokens?: number,
  options?: ResolveRequestMaxTokensOptions,
): number {
  const requested = positiveInteger(configuredMaxTokens)
  const outputLimit = positiveInteger(modelMaxOutputTokens)
  const base = requested !== undefined && outputLimit !== undefined
    ? Math.min(requested, outputLimit)
    : (requested ?? (outputLimit !== undefined
      ? Math.min(outputLimit, MAX_MODEL_OUTPUT_TOKENS)
      : DEFAULT_REQUEST_MAX_TOKENS))
  return clampMaxTokensToContextWindow(base, options?.contextWindow, options?.estimatedInputTokens)
}

export function fitThinkingBudget(budgetTokens: number, maxTokens: number): number {
  const validMax = positiveInteger(maxTokens) ?? DEFAULT_REQUEST_MAX_TOKENS
  const validBudget = positiveInteger(budgetTokens) ?? MIN_CLAMPED_OUTPUT_TOKENS
  const floor = Math.min(MIN_CLAMPED_OUTPUT_TOKENS, Math.max(1, validMax - 1))
  if (validBudget <= validMax - MIN_CLAMPED_OUTPUT_TOKENS) {
    return Math.max(floor, validBudget)
  }
  const reserveCeiling = Math.max(
    floor,
    Math.min(validMax - MIN_CLAMPED_OUTPUT_TOKENS, Math.floor(validMax * 0.8)),
  )
  return Math.min(validBudget, reserveCeiling)
}

export function estimateRequestInputTokens(input: {
  systemPrompt?: string
  tools?: readonly unknown[]
  messages?: readonly unknown[]
}): number {
  let chars = 0
  let mediaTokens = 0
  const visited = new WeakSet<object>()

  const visit = (value: unknown, depth: number): void => {
    if (value === null || value === undefined || depth > 24) return
    if (typeof value === 'string') {
      if (value.length > 256 && DATA_URI_BASE64_RE.test(value)) {
        mediaTokens += INLINE_IMAGE_ESTIMATED_TOKENS
        return
      }
      chars += value.length
      return
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      chars += String(value).length
      return
    }
    if (typeof value !== 'object') return
    if (visited.has(value)) return
    visited.add(value)

    if (Array.isArray(value)) {
      chars += 2
      for (const entry of value) {
        chars += 1
        visit(entry, depth + 1)
      }
      visited.delete(value)
      return
    }

    const record = value as Record<string, unknown>
    const blockType = typeof record.type === 'string' ? record.type.toLowerCase() : ''
    if (blockType === 'image' || blockType === 'image_url' || blockType === 'input_image') {
      mediaTokens += INLINE_IMAGE_ESTIMATED_TOKENS
      visited.delete(value)
      return
    }
    if (blockType === 'base64' && typeof record.data === 'string' && record.data.length > 256) {
      mediaTokens += INLINE_IMAGE_ESTIMATED_TOKENS
      visited.delete(value)
      return
    }

    chars += 2
    for (const [key, child] of Object.entries(record)) {
      if (key === 'cache_control' || child === undefined) continue
      chars += key.length + 3
      visit(child, depth + 1)
    }
    visited.delete(value)
  }

  if (input.systemPrompt) visit(input.systemPrompt, 0)
  if (input.tools?.length) visit(input.tools, 0)
  if (input.messages?.length) visit(input.messages, 0)

  return mediaTokens + Math.ceil(chars / 4)
}

function positiveInteger(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}
