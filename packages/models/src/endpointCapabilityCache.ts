import { REASONING_EFFORTS, type ReasoningEffort } from '@fluxos/contracts/agentTypes'
import type { FluxAgentProvider } from '@fluxos/contracts/modelConfigTypes'
import type { APIConfig } from '@fluxos/contracts/stateTypes'
import type { ModelProtocol } from './modelProtocol'
import { inferProviderFromBaseUrl, normalizeBaseUrl } from './normalizeBaseUrl'
import type { PreparedModelRequest } from './providers/providerAdapter'
import {
  removeAnthropicCompatibleRequestParam,
  removeOpenAICompatibleRequestParam,
} from './requestCompatibility'

export const ENDPOINT_CAPABILITY_CACHE_MAX_ENTRIES = 128
export const ENDPOINT_CAPABILITY_CACHE_TTL_MS = 30 * 60_000

const MAX_REJECTED_PARAMS_PER_PROTOCOL = 64

export interface EndpointCapabilityConfig {
  provider?: APIConfig['provider'] | string
  baseUrl?: string
  defaultModel?: string
  model?: string
}

interface EndpointCapabilityEntry {
  workingProtocol?: ModelProtocol
  rejectedParamsByProtocol: Map<ModelProtocol, Set<string>>
  reasoningEffortCeilingByProtocol: Map<ModelProtocol, ReasoningEffort>
  expiresAt: number
}

const endpointCapabilityCache = new Map<string, EndpointCapabilityEntry>()

function stripProtocolEndpointSuffix(url: string): string {
  return url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(?:chat\/completions|responses|messages)$/i, '')
    .replace(/\/+$/, '')
}

export function normalizeEndpointCapabilityKey(
  config: EndpointCapabilityConfig | null | undefined,
  fallback?: { url?: string; model?: string },
): string | null {
  const rawModel = String(
    config?.defaultModel ?? config?.model ?? fallback?.model ?? '',
  ).trim().toLowerCase()
  if (!rawModel) return null

  const rawBase = stripProtocolEndpointSuffix(String(config?.baseUrl ?? fallback?.url ?? ''))
  const normalizedBaseUrl = rawBase ? normalizeBaseUrl(rawBase).toLowerCase() : ''

  const rawProvider = String(config?.provider ?? '').trim().toLowerCase()
  const effectiveProvider = !rawProvider || rawProvider === 'custom'
    ? inferProviderFromBaseUrl(rawBase, (rawProvider || 'custom') as FluxAgentProvider)
    : rawProvider

  return `${effectiveProvider}|${normalizedBaseUrl}|${rawModel}`
}

function getLiveEntry(key: string, now = Date.now()): EndpointCapabilityEntry | undefined {
  const entry = endpointCapabilityCache.get(key)
  if (!entry) return undefined
  if (now >= entry.expiresAt) {
    endpointCapabilityCache.delete(key)
    return undefined
  }
  endpointCapabilityCache.delete(key)
  endpointCapabilityCache.set(key, entry)
  return entry
}

function upsertEntry(key: string, now = Date.now()): EndpointCapabilityEntry {
  const existing = endpointCapabilityCache.get(key)
  if (existing && now < existing.expiresAt) {
    endpointCapabilityCache.delete(key)
    existing.expiresAt = now + ENDPOINT_CAPABILITY_CACHE_TTL_MS
    endpointCapabilityCache.set(key, existing)
    return existing
  }
  if (existing) {
    endpointCapabilityCache.delete(key)
  }
  if (endpointCapabilityCache.size >= ENDPOINT_CAPABILITY_CACHE_MAX_ENTRIES) {
    for (const [candidateKey, candidateEntry] of endpointCapabilityCache) {
      if (now >= candidateEntry.expiresAt) {
        endpointCapabilityCache.delete(candidateKey)
      }
    }
    while (endpointCapabilityCache.size >= ENDPOINT_CAPABILITY_CACHE_MAX_ENTRIES) {
      const oldestKey = endpointCapabilityCache.keys().next().value
      if (oldestKey === undefined) break
      endpointCapabilityCache.delete(oldestKey)
    }
  }
  const fresh: EndpointCapabilityEntry = {
    rejectedParamsByProtocol: new Map(),
    reasoningEffortCeilingByProtocol: new Map(),
    expiresAt: now + ENDPOINT_CAPABILITY_CACHE_TTL_MS,
  }
  endpointCapabilityCache.set(key, fresh)
  return fresh
}

export function recordWorkingProtocol(
  config: EndpointCapabilityConfig,
  protocol: ModelProtocol,
): void {
  const key = normalizeEndpointCapabilityKey(config)
  if (!key) return
  const entry = upsertEntry(key)
  entry.workingProtocol = protocol
}

export function orderProtocolsWithCache(
  config: EndpointCapabilityConfig,
  plannedProtocols: readonly ModelProtocol[],
): ModelProtocol[] {
  const planned = [...plannedProtocols]
  if (planned.length <= 1) return planned
  const key = normalizeEndpointCapabilityKey(config)
  if (!key) return planned
  const entry = getLiveEntry(key)
  if (!entry?.workingProtocol) return planned
  const index = planned.indexOf(entry.workingProtocol)
  if (index <= 0) return planned
  return [
    entry.workingProtocol,
    ...planned.slice(0, index),
    ...planned.slice(index + 1),
  ]
}

export function recordRejectedParam(
  config: EndpointCapabilityConfig,
  protocol: ModelProtocol,
  param: string,
): void {
  const normalizedParam = String(param || '').trim()
  if (!normalizedParam) return
  const key = normalizeEndpointCapabilityKey(config)
  if (!key) return
  const entry = upsertEntry(key)
  let params = entry.rejectedParamsByProtocol.get(protocol)
  if (!params) {
    params = new Set<string>()
    entry.rejectedParamsByProtocol.set(protocol, params)
  }
  if (params.has(normalizedParam)) {
    params.delete(normalizedParam)
  } else if (params.size >= MAX_REJECTED_PARAMS_PER_PROTOCOL) {
    const oldest = params.values().next().value
    if (oldest !== undefined) params.delete(oldest)
  }
  params.add(normalizedParam)
}

function asValidReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return (REASONING_EFFORTS as readonly string[]).includes(normalized)
    ? (normalized as ReasoningEffort)
    : undefined
}

export function readRequestReasoningEffort(body: Record<string, unknown>): ReasoningEffort | undefined {
  const direct = asValidReasoningEffort(body.reasoning_effort)
  if (direct) return direct
  for (const nestedKey of ['reasoning', 'output_config'] as const) {
    const container = body[nestedKey]
    if (!container || typeof container !== 'object' || Array.isArray(container)) continue
    const nested = asValidReasoningEffort((container as Record<string, unknown>).effort)
    if (nested) return nested
  }
  return undefined
}

export function recordAcceptedReasoningEffort(
  config: EndpointCapabilityConfig,
  protocol: ModelProtocol,
  effort: ReasoningEffort,
): void {
  const validEffort = asValidReasoningEffort(effort)
  if (!validEffort) return
  const key = normalizeEndpointCapabilityKey(config)
  if (!key) return
  const entry = upsertEntry(key)
  const existing = entry.reasoningEffortCeilingByProtocol.get(protocol)
  const next = existing !== undefined
    && REASONING_EFFORTS.indexOf(existing) < REASONING_EFFORTS.indexOf(validEffort)
    ? existing
    : validEffort
  entry.reasoningEffortCeilingByProtocol.set(protocol, next)
}

export function getCachedReasoningEffortCeiling(
  config: EndpointCapabilityConfig,
  protocol: ModelProtocol,
  fallback?: { url?: string; model?: string },
): ReasoningEffort | undefined {
  const key = normalizeEndpointCapabilityKey(config, fallback)
  if (!key) return undefined
  const entry = getLiveEntry(key)
  return entry?.reasoningEffortCeilingByProtocol.get(protocol)
}

function clampBodyReasoningEffort(body: Record<string, unknown>, ceiling: ReasoningEffort): boolean {
  const ceilingRank = REASONING_EFFORTS.indexOf(ceiling)
  if (ceilingRank < 0) return false
  let clamped = false

  const directEffort = asValidReasoningEffort(body.reasoning_effort)
  if (directEffort && REASONING_EFFORTS.indexOf(directEffort) > ceilingRank) {
    body.reasoning_effort = ceiling
    clamped = true
  }

  for (const nestedKey of ['reasoning', 'output_config'] as const) {
    const container = body[nestedKey]
    if (!container || typeof container !== 'object' || Array.isArray(container)) continue
    const record = container as Record<string, unknown>
    const nestedEffort = asValidReasoningEffort(record.effort)
    if (nestedEffort && REASONING_EFFORTS.indexOf(nestedEffort) > ceilingRank) {
      record.effort = ceiling
      if (nestedKey === 'reasoning' && ceiling === 'none') {
        delete record.summary
      }
      clamped = true
    }
  }

  return clamped
}

export function applyCachedParamRemovals(
  config: EndpointCapabilityConfig,
  request: Pick<PreparedModelRequest, 'protocol' | 'body' | 'headers'> & { url?: string },
): string[] {
  const fallbackModel = typeof request.body.model === 'string' ? request.body.model : ''
  const key = normalizeEndpointCapabilityKey(config, { url: request.url, model: fallbackModel })
  if (!key) return []
  const entry = getLiveEntry(key)
  if (!entry) return []

  const removed: string[] = []
  const params = entry.rejectedParamsByProtocol.get(request.protocol)
  if (params && params.size > 0) {
    for (const param of params) {
      const didRemove = request.protocol === 'anthropic_messages'
        ? removeAnthropicCompatibleRequestParam(request.body, request.headers, param)
        : removeOpenAICompatibleRequestParam(request.body, param)
      if (didRemove) {
        removed.push(param)
      }
    }
  }

  const effortCeiling = entry.reasoningEffortCeilingByProtocol.get(request.protocol)
  if (effortCeiling !== undefined) {
    clampBodyReasoningEffort(request.body, effortCeiling)
  }

  return removed
}

export function clearEndpointCapabilityCache(): void {
  endpointCapabilityCache.clear()
}
