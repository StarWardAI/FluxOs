import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import stripAnsi from 'strip-ansi'
import { REASONING_EFFORTS, type ReasoningEffort } from '@fluxos/contracts/agentTypes'
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  getConfigDir,
  type ModelCapabilities,
  type ModelMetadataSource,
  type ModelPreset,
  type FluxAgentConfig,
} from './config'
import { writeFileAtomicSync } from '@fluxos/platform/fileIO'
import { isNonAgentUtility, looksLikeGlmModel, looksLikeKimiModel, stripCalendarDateStamps } from './modelFamily'
import { normalizeNativeReasoningConfig } from './modelRegistry'
import { defaultMaxTokensForModel } from './modelRequestBudget'
import { inferProviderFromBaseUrl, normalizeBaseUrl } from './normalizeBaseUrl'
import { createFluxAgentRequestHeaders } from './clientIdentity'

const DISCOVERY_CACHE_VERSION = 4
const DISCOVERY_CACHE_TTL_MS = 5 * 60 * 1000
const REGISTRY_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 10_000
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const MAX_REGISTRY_RESPONSE_BYTES = 20 * 1024 * 1024
const MAX_MODELS = 2_000
const MAX_MODEL_ID_LENGTH = 256

type JsonRecord = Record<string, unknown>

interface ParsedModelMetadata {
  contextWindow?: number
  maxOutputTokens?: number
  capabilities: ModelCapabilities
  hasMetadata: boolean
}

interface ModelDiscoveryCacheDocument {
  version: number
  fetchedAt: number
  models: ModelPreset[]
}

interface ModelsDevCacheDocument {
  fetchedAt: number
  etag?: string
  data: JsonRecord
}

export interface ModelDiscoveryResult {
  models: ModelPreset[]
  fetchedAt: number
  source: 'network' | 'cache' | 'fallback'
  stale: boolean
  error?: string
}

export interface ModelDiscoveryOptions {
  force?: boolean
  cacheOnly?: boolean
}

class ModelDiscoveryHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : undefined
}

function nested(record: JsonRecord | undefined, ...path: string[]): unknown {
  let current: unknown = record
  for (const key of path) {
    current = asRecord(current)?.[key]
    if (current === undefined) return undefined
  }
  return current
}

function positiveInteger(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  return undefined
}

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  return stripAnsi(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLength)
}

function stringList(value: unknown, maxItems = 64): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result = [...new Set(value
    .map(item => cleanText(item, 96).toLowerCase())
    .filter(Boolean))]
    .slice(0, maxItems)
  return result.length > 0 ? result : undefined
}

function supported(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  const record = asRecord(value)
  return typeof record?.supported === 'boolean' ? record.supported : undefined
}

function mergeBoolean(primary: boolean | undefined, fallback: boolean | undefined): boolean | undefined {
  return primary === undefined ? fallback : primary
}

function mergeLists(primary?: string[], fallback?: string[]): string[] | undefined {
  if (!primary?.length) return fallback
  if (!fallback?.length) return primary
  return [...new Set([...primary, ...fallback])]
}

function compactCapabilities(capabilities: ModelCapabilities): ModelCapabilities {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(capabilities)) {
    if (value === undefined) continue
    if (Array.isArray(value) && value.length === 0) continue
    result[key] = value
  }
  return result as ModelCapabilities
}

function normalizeModalityToken(raw: string): string {
  const lower = raw.trim().toLowerCase()
  if (!lower) return ''
  if (lower.startsWith('image/')) return 'image'
  if (lower.startsWith('audio/')) return 'audio'
  if (lower.startsWith('video/')) return 'video'
  if (lower === 'application/pdf' || lower.endsWith('/pdf')) return 'pdf'
  if (lower.startsWith('text/')) return 'text'
  return lower
}

function modalityList(value: unknown, maxItems = 64): string[] | undefined {
  const items = stringList(value, maxItems)
  if (items) {
    const normalized = [...new Set(items.map(normalizeModalityToken).filter(Boolean))]
    return normalized.length > 0 ? normalized : undefined
  }
  const record = asRecord(value)
  if (!record) return undefined
  const enabled = [...new Set(
    Object.entries(record)
      .filter(([, flag]) => supported(flag) === true)
      .map(([key]) => normalizeModalityToken(cleanText(key, 96)))
      .filter(Boolean),
  )].slice(0, maxItems)
  return enabled.length > 0 ? enabled : undefined
}

function mergeCapabilities(primary: ModelCapabilities, fallback: ModelCapabilities): ModelCapabilities {
  return compactCapabilities({
    tools: mergeBoolean(primary.tools, fallback.tools),
    responsesCustomTools: mergeBoolean(primary.responsesCustomTools, fallback.responsesCustomTools),
    vision: mergeBoolean(primary.vision, fallback.vision),
    reasoning: mergeBoolean(primary.reasoning, fallback.reasoning),
    structuredOutput: mergeBoolean(primary.structuredOutput, fallback.structuredOutput),
    temperatureSupported: mergeBoolean(primary.temperatureSupported, fallback.temperatureSupported),
    interleavedReasoningField: primary.interleavedReasoningField ?? fallback.interleavedReasoningField,
    inputModalities: mergeLists(primary.inputModalities, fallback.inputModalities),
    outputModalities: mergeLists(primary.outputModalities, fallback.outputModalities),
    supportedParameters: mergeLists(primary.supportedParameters, fallback.supportedParameters),
    supportedEndpoints: mergeLists(primary.supportedEndpoints, fallback.supportedEndpoints),
    reasoningEfforts: (primary.reasoningEfforts?.length ? primary.reasoningEfforts : fallback.reasoningEfforts) as ReasoningEffort[] | undefined,
    reasoningDefaultEffort: primary.reasoningDefaultEffort ?? fallback.reasoningDefaultEffort,
    reasoningDefaultEnabled: primary.reasoningDefaultEnabled ?? fallback.reasoningDefaultEnabled,
    reasoningToggle: mergeBoolean(primary.reasoningToggle, fallback.reasoningToggle),
    reasoningMandatory: mergeBoolean(primary.reasoningMandatory, fallback.reasoningMandatory),
    reasoningSupportsMaxTokens: mergeBoolean(primary.reasoningSupportsMaxTokens, fallback.reasoningSupportsMaxTokens),
  })
}

function capabilityEfforts(
  capabilities: JsonRecord | undefined,
  reasoning: JsonRecord | undefined,
  effortRecord: JsonRecord | undefined,
): ReasoningEffort[] | undefined {
  const direct = stringList(reasoning?.supported_efforts)
    ?? stringList(reasoning?.efforts)
    ?? stringList(effortRecord?.supported_levels)
    ?? stringList(effortRecord?.levels)
    ?? stringList(effortRecord?.values)
    ?? stringList(capabilities?.reasoning_efforts)
  if (direct) {
    const valid = direct.filter(value => REASONING_EFFORTS.includes(value as ReasoningEffort)) as ReasoningEffort[]
    return valid.length > 0 ? valid : undefined
  }

  const effort = asRecord(capabilities?.effort)
  if (!effort) return undefined
  const valid = Object.entries(effort)
    .filter(([key, value]) => REASONING_EFFORTS.includes(key as ReasoningEffort) && supported(value) !== false)
    .map(([key]) => key as ReasoningEffort)
  return valid.length > 0 ? valid : undefined
}

function extractModelMetadata(raw: JsonRecord): ParsedModelMetadata {
  const modelInfo = asRecord(raw.model_info)
  const topProvider = asRecord(raw.top_provider)
  const architecture = asRecord(raw.architecture)
  const capabilities = asRecord(raw.capabilities)
  const apiCapabilities = asRecord(raw.api_capabilities)
  const anthropicMessagesCaps = asRecord(apiCapabilities?.anthropic_messages)
  const anthropicMessagesCapList = stringList(apiCapabilities?.anthropic_messages)
  const anthropicToolUpdate = supported(anthropicMessagesCaps?.tool_update)
    ?? (anthropicMessagesCapList?.includes('tool_update') ? true : undefined)
  const reasoning = asRecord(raw.reasoning)
  const effort = asRecord(raw.effort)
  const supportedParameters = stringList(raw.supported_parameters ?? modelInfo?.supported_parameters)
  const inputModalities = modalityList(
    raw.input_modalities
      ?? architecture?.input_modalities
      ?? nested(raw, 'modalities', 'input')
      ?? capabilities?.input
      ?? modelInfo?.input_modalities,
  )
  const outputModalities = modalityList(
    raw.output_modalities
      ?? architecture?.output_modalities
      ?? nested(raw, 'modalities', 'output')
      ?? capabilities?.output
      ?? modelInfo?.output_modalities,
  )
  const temperatureSupported = typeof raw.temperature === 'boolean'
    ? raw.temperature
    : typeof capabilities?.temperature === 'boolean'
      ? capabilities.temperature
      : typeof capabilities?.temperature_supported === 'boolean'
        ? capabilities.temperature_supported
        : undefined
  const interleavedRecord = asRecord(raw.interleaved ?? capabilities?.interleaved)
  const interleavedReasoningField = cleanText(
    interleavedRecord?.field
      ?? raw.interleaved_reasoning_field
      ?? capabilities?.interleaved_reasoning_field,
    64,
  ) || undefined
  const reasoningEfforts = capabilityEfforts(capabilities, reasoning, effort)
  const rawDefaultEffort = cleanText(
    reasoning?.default_effort ?? effort?.default_level ?? capabilities?.default_effort,
    32,
  ).toLowerCase()
  const reasoningDefaultEffort = REASONING_EFFORTS.includes(rawDefaultEffort as ReasoningEffort)
    ? rawDefaultEffort as ReasoningEffort
    : undefined
  const reasoningDefaultEnabled = typeof reasoning?.default_enabled === 'boolean'
    ? reasoning.default_enabled
    : typeof capabilities?.default_enabled === 'boolean' ? capabilities.default_enabled : undefined
  const reasoningToggle = typeof reasoning?.toggle === 'boolean'
    ? reasoning.toggle
    : typeof capabilities?.reasoning_toggle === 'boolean' ? capabilities.reasoning_toggle : undefined
  const reasoningMandatory = typeof reasoning?.mandatory === 'boolean'
    ? reasoning.mandatory
    : typeof capabilities?.mandatory === 'boolean' ? capabilities.mandatory : undefined
  const reasoningSupportsMaxTokens = typeof reasoning?.supports_max_tokens === 'boolean'
    ? reasoning.supports_max_tokens
    : typeof capabilities?.supports_max_tokens === 'boolean' ? capabilities.supports_max_tokens : undefined
  const tools = mergeBoolean(
    supported(capabilities?.tools ?? capabilities?.tool_use ?? capabilities?.function_calling),
    supportedParameters?.some(parameter => parameter === 'tools' || parameter === 'tool_choice')
      ? true
      : anthropicToolUpdate === true
        ? true
        : undefined,
  )
  const vision = mergeBoolean(
    supported(capabilities?.image_input ?? capabilities?.vision),
    inputModalities?.includes('image') ? true : inputModalities?.length ? false : undefined,
  )
  const reasoningSupported = mergeBoolean(
    supported(capabilities?.thinking ?? capabilities?.reasoning),
    reasoning
      || reasoningEfforts?.length
      || reasoningToggle
      || reasoningSupportsMaxTokens
      || supportedParameters?.some(parameter => parameter.includes('reasoning') || parameter === 'adaptive_thinking' || parameter === 'thinking')
      ? true
      : undefined,
  )
  const structuredOutput = mergeBoolean(
    supported(capabilities?.structured_outputs ?? capabilities?.structured_output),
    supportedParameters?.some(parameter => parameter === 'structured_outputs' || parameter === 'response_format')
      ? true
      : undefined,
  )
  const contextWindow = positiveInteger(
    raw.context_window,
    raw.context_length,
    raw.max_context_length,
    raw.max_input_tokens,
    raw.inputTokenLimit,
    modelInfo?.context_window,
    modelInfo?.context_length,
    modelInfo?.max_input_tokens,
    topProvider?.context_length,
  )
  const maxOutputTokens = positiveInteger(
    raw.max_completion_tokens,
    raw.max_output_tokens,
    raw.outputTokenLimit,
    raw.max_tokens,
    modelInfo?.max_output_tokens,
    modelInfo?.max_tokens,
    topProvider?.max_completion_tokens,
  )
  const parsedCapabilities = compactCapabilities({
    tools,
    responsesCustomTools: typeof capabilities?.responses_custom_tools === 'boolean' ? capabilities.responses_custom_tools : undefined,
    vision,
    reasoning: reasoningSupported,
    structuredOutput,
    temperatureSupported,
    interleavedReasoningField,
    inputModalities,
    outputModalities,
    supportedParameters,
    supportedEndpoints: stringList(raw.supported_endpoint_types ?? modelInfo?.supported_endpoint_types),
    reasoningEfforts,
    reasoningDefaultEffort,
    reasoningDefaultEnabled,
    reasoningToggle,
    reasoningMandatory,
    reasoningSupportsMaxTokens,
  })
  const hasMetadata = Boolean(
    contextWindow
      || maxOutputTokens
      || Object.keys(parsedCapabilities).length > 0,
  )
  return { contextWindow, maxOutputTokens, capabilities: parsedCapabilities, hasMetadata }
}

function mergeMetadata(primary: ParsedModelMetadata, fallback?: ParsedModelMetadata): ParsedModelMetadata {
  if (!fallback) return primary
  return {
    contextWindow: primary.contextWindow ?? fallback.contextWindow,
    maxOutputTokens: primary.maxOutputTokens ?? fallback.maxOutputTokens,
    capabilities: mergeCapabilities(primary.capabilities, fallback.capabilities),
    hasMetadata: primary.hasMetadata || fallback.hasMetadata,
  }
}

function modelRows(payload: unknown): JsonRecord[] {
  const record = asRecord(payload)
  const rows = Array.isArray(record?.data)
    ? record.data
    : Array.isArray(record?.models)
      ? record.models
      : []
  return rows
    .map(asRecord)
    .filter((row): row is JsonRecord => Boolean(row))
    .slice(0, MAX_MODELS)
}

function modelId(row: JsonRecord): string {
  return cleanText(row.id ?? row.model_name ?? row.name, MAX_MODEL_ID_LENGTH)
    .replace(/^models\//, '')
}

function modelName(row: JsonRecord, fallback: string): string {
  return cleanText(row.display_name ?? row.displayName ?? row.name, 160) || fallback
}

function isAgentCandidate(id: string, metadata: ParsedModelMetadata): boolean {
  if (isNonAgentUtility(id)) {
    return false
  }
  const endpoints = metadata.capabilities.supportedEndpoints
  if (!endpoints?.length) return true
  return endpoints.some(endpoint => /chat|response|message|generate.?content/i.test(endpoint))
}

function discoveryCacheDirectory(): string {
  const directory = join(getConfigDir(), 'cache')
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true })
  return directory
}

function apiKeyFingerprint(apiKey: string): string {
  return createHash('sha256').update(apiKey || 'anonymous').digest('hex').slice(0, 16)
}

function discoveryCachePath(config: FluxAgentConfig): string {
  const identity = [
    config.activeApiConfigId || 'main',
    config.provider,
    config.baseUrl.replace(/\/+$/, '').toLowerCase(),
    apiKeyFingerprint(config.apiKey),
  ].join('|')
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, 24)
  return join(discoveryCacheDirectory(), `models-${hash}.json`)
}

function validCachedModels(value: unknown): value is ModelPreset[] {
  return Array.isArray(value) && value.every(item => {
    const record = asRecord(item)
    return Boolean(
      record
      && typeof record.id === 'string'
      && typeof record.model === 'string'
      && typeof record.contextWindow === 'number'
      && typeof record.maxTokens === 'number',
    )
  })
}

export function readCachedModelDiscovery(config: FluxAgentConfig, allowStale = true): ModelDiscoveryResult | undefined {
  const path = discoveryCachePath(config)
  if (!existsSync(path)) return undefined
  try {
    const document = JSON.parse(readFileSync(path, 'utf-8')) as ModelDiscoveryCacheDocument
    if (document.version !== DISCOVERY_CACHE_VERSION || !validCachedModels(document.models)) return undefined
    const stale = Date.now() - document.fetchedAt >= DISCOVERY_CACHE_TTL_MS
    if (stale && !allowStale) return undefined
    return { models: document.models, fetchedAt: document.fetchedAt, source: 'cache', stale }
  } catch {
    return undefined
  }
}

function writeDiscoveryCache(config: FluxAgentConfig, result: ModelDiscoveryResult): void {
  const document: ModelDiscoveryCacheDocument = {
    version: DISCOVERY_CACHE_VERSION,
    fetchedAt: result.fetchedAt,
    models: result.models,
  }
  writeFileAtomicSync(discoveryCachePath(config), JSON.stringify(document), 0o600)
}

function retryable(error: unknown): boolean {
  return !(error instanceof ModelDiscoveryHttpError) || error.status === 429 || error.status >= 500
}

function wait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function fetchJson(url: string, headers: Record<string, string>, maxBytes = MAX_RESPONSE_BYTES): Promise<unknown> {
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'error',
      })
      if (!response.ok) throw new ModelDiscoveryHttpError(response.status, `Model API returned HTTP ${response.status}`)
      const contentLength = positiveInteger(response.headers.get('content-length'))
      if (contentLength && contentLength > maxBytes) throw new Error('Model API response is too large')
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength > maxBytes) throw new Error('Model API response is too large')
      return JSON.parse(new TextDecoder().decode(bytes))
    } catch (error) {
      lastError = error
      if (attempt >= 2 || !retryable(error)) throw error
      await wait(200 * (2 ** attempt) + Math.floor(Math.random() * 100))
    } finally {
      clearTimeout(timeout)
    }
  }
  throw lastError
}

function requestHeaders(config: FluxAgentConfig): Record<string, string> {
  const headers: Record<string, string> = createFluxAgentRequestHeaders({ Accept: 'application/json' })
  if (!config.apiKey) return headers
  if (config.provider === 'anthropic') {
    headers['x-api-key'] = config.apiKey
    headers['anthropic-version'] = '2023-06-01'
  } else {
    headers.Authorization = `Bearer ${config.apiKey}`
  }
  return headers
}

function modelsUrl(config: FluxAgentConfig): string {
  const baseUrl = config.provider === 'anthropic'
    ? config.baseUrl.replace(/\/+$/, '')
    : normalizeBaseUrl(config.baseUrl)
  return `${baseUrl}/models`
}

function modelInfoUrl(config: FluxAgentConfig): string {
  return `${normalizeBaseUrl(config.baseUrl)}/model/info`
}

async function loadGatewayMetadata(config: FluxAgentConfig, rows: JsonRecord[]): Promise<Map<string, ParsedModelMetadata>> {
  if (!['custom', 'openrouter'].includes(config.provider)) return new Map()
  if (!rows.some(row => !extractModelMetadata(row).contextWindow)) return new Map()
  try {
    const payload = await fetchJson(modelInfoUrl(config), requestHeaders(config))
    return new Map(modelRows(payload).map(row => [modelId(row).toLowerCase(), extractModelMetadata(row)]))
  } catch {
    return new Map()
  }
}

function modelsDevCachePath(): string {
  return join(discoveryCacheDirectory(), 'models-dev.json')
}

function isValidModelsDevCatalog(value: unknown): value is JsonRecord {
  const record = asRecord(value)
  if (!record) return false
  for (const entry of Object.values(record)) {
    const models = asRecord(asRecord(entry)?.models)
    if (models && Object.keys(models).length > 0) return true
  }
  return false
}

function readModelsDevCache(): ModelsDevCacheDocument | undefined {
  const path = modelsDevCachePath()
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as ModelsDevCacheDocument
    if (!parsed || typeof parsed.fetchedAt !== 'number' || !isValidModelsDevCatalog(parsed.data)) return undefined
    const etag = typeof parsed.etag === 'string' && parsed.etag.trim() ? parsed.etag.trim() : undefined
    return { fetchedAt: parsed.fetchedAt, ...(etag ? { etag } : {}), data: parsed.data }
  } catch {
    return undefined
  }
}

async function fetchModelsDevDocument(etag?: string): Promise<
  | { kind: 'not_modified'; etag?: string }
  | { kind: 'updated'; data?: JsonRecord; etag?: string }
> {
  const headers = createFluxAgentRequestHeaders({ Accept: 'application/json' })
  if (etag) headers['If-None-Match'] = etag

  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const response = await fetch('https://models.dev/api.json', {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'error',
      })
      const responseEtag = cleanText(response.headers.get('etag'), 256) || undefined
      if (response.status === 304 && etag) {
        return { kind: 'not_modified', etag: responseEtag ?? etag }
      }
      if (!response.ok) {
        throw new ModelDiscoveryHttpError(response.status, `Model API returned HTTP ${response.status}`)
      }
      const contentLength = positiveInteger(response.headers.get('content-length'))
      if (contentLength && contentLength > MAX_REGISTRY_RESPONSE_BYTES) {
        throw new Error('Model API response is too large')
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength > MAX_REGISTRY_RESPONSE_BYTES) {
        throw new Error('Model API response is too large')
      }
      const parsed = JSON.parse(new TextDecoder().decode(bytes))
      return { kind: 'updated', data: isValidModelsDevCatalog(parsed) ? parsed : undefined, etag: responseEtag }
    } catch (error) {
      lastError = error
      if (attempt >= 2 || !retryable(error)) throw error
      await wait(200 * (2 ** attempt) + Math.floor(Math.random() * 100))
    } finally {
      clearTimeout(timeout)
    }
  }
  throw lastError
}

async function loadModelsDev(): Promise<JsonRecord | undefined> {
  const cached = readModelsDevCache()
  if (cached && Date.now() - cached.fetchedAt < REGISTRY_CACHE_TTL_MS) return cached.data
  try {
    const fetched = await fetchModelsDevDocument(cached?.etag)
    if (fetched.kind === 'not_modified' && cached) {
      const nextCache: ModelsDevCacheDocument = {
        fetchedAt: Date.now(),
        ...(fetched.etag ? { etag: fetched.etag } : {}),
        data: cached.data,
      }
      writeFileAtomicSync(modelsDevCachePath(), JSON.stringify(nextCache), 0o600)
      return cached.data
    }
    if (fetched.kind !== 'updated' || !fetched.data) return cached?.data
    const nextCache: ModelsDevCacheDocument = {
      fetchedAt: Date.now(),
      ...(fetched.etag ? { etag: fetched.etag } : {}),
      data: fetched.data,
    }
    writeFileAtomicSync(modelsDevCachePath(), JSON.stringify(nextCache), 0o600)
    return fetched.data
  } catch {
    return cached?.data
  }
}

function providerScore(providerId: string, config: FluxAgentConfig): number {
  const id = providerId.toLowerCase()
  const effective = config.provider === 'custom'
    ? inferProviderFromBaseUrl(config.baseUrl, 'custom')
    : config.provider
  if (id === effective) return 4
  if (effective === 'glm' && (looksLikeGlmModel(id) || id.includes('zhipu'))) return 4
  if (effective === 'kimi' && (looksLikeKimiModel(id) || id.includes('moonshot') || id.includes('kimi'))) return 4
  if (id.includes(effective)) return 3
  return 0
}

function normalizeLookupSlug(value: string): string {
  return value.toLowerCase().replace(/(\d)\.(\d)/g, '$1-$2')
}

function normalizeRelayLookupSlug(value: string): string {
  let cleaned = value.trim().toLowerCase()
  cleaned = cleaned.replace(/^(?:\[[^\]]+\]\s*)+/, '')
  cleaned = cleaned.replace(/^(?:(?:pro|vip|free|fast)\/)+/i, '')
  if (cleaned.includes('/')) {
    cleaned = cleaned.slice(cleaned.lastIndexOf('/') + 1)
  }
  cleaned = cleaned.replace(/^(?:\[[^\]]+\]\s*)+/, '')
  cleaned = stripCalendarDateStamps(cleaned.replace(/-latest$/i, '')).replace(/-\d{4}$/, '')
  return normalizeLookupSlug(cleaned)
}

function parseModelsDevReasoning(model: JsonRecord): {
  reasoning?: boolean
  reasoningEfforts?: string[]
  reasoningDefaultEffort?: string
  reasoningDefaultEnabled?: boolean
  reasoningToggle?: boolean
  reasoningMandatory?: boolean
  reasoningSupportsMaxTokens?: boolean
} {
  const modelCaps = asRecord(model.capabilities)
  const v2Reasoning = asRecord(modelCaps?.reasoning)
  const reasoning = typeof model.reasoning === 'boolean'
    ? model.reasoning
    : supported(modelCaps?.reasoning)

  if (v2Reasoning) {
    const v2EffortObj = asRecord(v2Reasoning.effort)
    let effortValues = stringList(v2Reasoning.effort)?.filter(value => value !== 'default' && value !== 'null')
      ?? stringList(v2EffortObj?.values ?? v2EffortObj?.levels ?? v2EffortObj?.supported_levels)?.filter(value => value !== 'default' && value !== 'null')
    if (!effortValues && v2EffortObj) {
      const mapped = Object.entries(v2EffortObj)
        .filter(([key, val]) => REASONING_EFFORTS.includes(key as ReasoningEffort) && supported(val) !== false)
        .map(([key]) => key.toLowerCase())
      if (mapped.length > 0) effortValues = mapped
    }
    const rawDefault = v2Reasoning.default
    const defaultEnabled = typeof rawDefault === 'boolean'
      ? rawDefault
      : typeof v2Reasoning.default_enabled === 'boolean'
        ? v2Reasoning.default_enabled
        : typeof rawDefault === 'string' && ['enabled', 'on'].includes(rawDefault.toLowerCase())
          ? true
          : typeof rawDefault === 'string' && ['disabled', 'off'].includes(rawDefault.toLowerCase())
            ? false
            : undefined
    const rawDefaultEffort = cleanText(
      typeof rawDefault === 'string'
        ? rawDefault
        : (v2Reasoning.default_effort ?? v2EffortObj?.default),
      32,
    ).toLowerCase()
    const defaultEffort = REASONING_EFFORTS.includes(rawDefaultEffort as ReasoningEffort)
      ? rawDefaultEffort
      : undefined
    const toggle = typeof v2Reasoning.toggle === 'boolean' ? v2Reasoning.toggle : undefined
    const budgetRecord = asRecord(v2Reasoning.budget)
    const supportsBudget = typeof v2Reasoning.budget === 'boolean'
      ? (v2Reasoning.budget || undefined)
      : budgetRecord
        ? (supported(budgetRecord) !== false ? true : undefined)
        : undefined
    const mandatory = typeof v2Reasoning.mandatory === 'boolean'
      ? v2Reasoning.mandatory
      : (reasoning === true && toggle === false && !effortValues?.length && !supportsBudget ? true : undefined)
    return {
      reasoning,
      reasoningEfforts: effortValues,
      reasoningDefaultEffort: defaultEffort,
      reasoningDefaultEnabled: defaultEnabled,
      reasoningToggle: toggle,
      reasoningMandatory: mandatory,
      reasoningSupportsMaxTokens: supportsBudget,
    }
  }

  const rawOptions = model.reasoning_options
  if (Array.isArray(rawOptions)) {
    const records = rawOptions.map(asRecord).filter((item): item is JsonRecord => Boolean(item))
    if (records.length > 0 || rawOptions.length === 0) {
      const toggle = records.some(option => option.type === 'toggle') || undefined
      const effortOption = records.find(option => option.type === 'effort')
      const effortValues = stringList(effortOption?.values)?.filter(value => value !== 'default' && value !== 'null')
      const rawDefaultEffort = cleanText(effortOption?.default, 32).toLowerCase()
      const defaultEffort = REASONING_EFFORTS.includes(rawDefaultEffort as ReasoningEffort)
        ? rawDefaultEffort
        : undefined
      const supportsBudget = records.some(option => option.type === 'budget_tokens') || undefined
      const mandatory = reasoning === true && rawOptions.length === 0 ? true : undefined
      return {
        reasoning,
        reasoningEfforts: effortValues,
        reasoningDefaultEffort: defaultEffort,
        reasoningToggle: toggle,
        reasoningMandatory: mandatory,
        reasoningSupportsMaxTokens: supportsBudget,
      }
    }
    return {
      reasoning,
      reasoningEfforts: stringList(rawOptions)?.filter(value => value !== 'default' && value !== 'null'),
    }
  }
  const recordOptions = asRecord(rawOptions)
  if (recordOptions) {
    return {
      reasoning,
      reasoningEfforts: Object.keys(recordOptions).map(key => key.toLowerCase()).filter(value => value !== 'default'),
    }
  }
  return { reasoning }
}

function findModelsDevMetadata(registry: JsonRecord | undefined, id: string, config: FluxAgentConfig): ParsedModelMetadata | undefined {
  if (!registry) return undefined
  const normalized = id.toLowerCase()
  const shortId = normalized.includes('/') ? normalized.slice(normalized.lastIndexOf('/') + 1) : normalized
  const shortSlug = normalizeLookupSlug(shortId)
  const relaySlug = normalizeRelayLookupSlug(id)
  let best: { score: number; metadata: ParsedModelMetadata } | undefined

  for (const [providerId, providerValue] of Object.entries(registry)) {
    const models = asRecord(asRecord(providerValue)?.models)
    if (!models) continue
    for (const [key, modelValue] of Object.entries(models)) {
      const model = asRecord(modelValue)
      if (!model) continue
      const entryId = cleanText(model.id, MAX_MODEL_ID_LENGTH).toLowerCase() || key.toLowerCase()
      const keyLower = key.toLowerCase()
      const canonical = cleanText(model.canonical_model_id, MAX_MODEL_ID_LENGTH).toLowerCase()
      const canonicalShort = canonical.includes('/') ? canonical.slice(canonical.lastIndexOf('/') + 1) : canonical
      const fullId = `${providerId}/${entryId}`.toLowerCase()
      const exact = normalized === fullId || normalized === entryId || normalized === keyLower || (Boolean(canonical) && normalized === canonical)
      const short = shortId === entryId || shortId === keyLower || (Boolean(canonicalShort) && shortId === canonicalShort)
      const slugMatch = !exact && !short && (
        shortSlug === normalizeLookupSlug(entryId)
        || shortSlug === normalizeLookupSlug(keyLower)
        || (Boolean(canonicalShort) && shortSlug === normalizeLookupSlug(canonicalShort))
      )
      const relayMatch = !exact && !short && !slugMatch && Boolean(relaySlug) && (
        relaySlug === normalizeLookupSlug(entryId)
        || relaySlug === normalizeLookupSlug(keyLower)
        || (Boolean(canonicalShort) && relaySlug === normalizeLookupSlug(canonicalShort))
      )
      if (!exact && !short && !slugMatch && !relayMatch) continue
      const providerLower = providerId.toLowerCase()
      const isCanonicalVendor = Boolean(canonical) && (
        canonical.startsWith(`${providerLower}/`)
        || (providerLower === 'zai' && canonical.startsWith('zhipuai/'))
      )
      const hasReasoningOptions = Array.isArray(model.reasoning_options) && model.reasoning_options.length > 0
      const score = (exact ? 10 : short ? 6 : slugMatch ? 3 : 2)
        + providerScore(providerId, config)
        + (isCanonicalVendor ? 2 : 0)
        + (hasReasoningOptions ? 0.5 : 0)
      if (best && best.score >= score) continue
      const modelCaps = asRecord(model.capabilities)
      const limit = asRecord(model.limit ?? model.limits ?? modelCaps?.limit)
      const modalities = asRecord(model.modalities ?? modelCaps?.modalities)
      const inputMods = modalityList(modalities?.input ?? modelCaps?.input)
      const outputMods = modalityList(modalities?.output ?? modelCaps?.output)
      const parsedReasoning = parseModelsDevReasoning(model)
      const temperature = typeof model.temperature === 'boolean'
        ? model.temperature
        : typeof modelCaps?.temperature === 'boolean'
          ? modelCaps.temperature
          : undefined
      const metadata = extractModelMetadata({
        context_length: limit?.context ?? limit?.input,
        max_output_tokens: limit?.output,
        input_modalities: inputMods,
        output_modalities: outputMods,
        temperature,
        interleaved: model.interleaved ?? modelCaps?.interleaved,
        capabilities: {
          tools: model.tool_call ?? supported(modelCaps?.tools ?? modelCaps?.tool_call),
          vision: typeof modelCaps?.vision === 'boolean'
            ? modelCaps.vision
            : (inputMods?.includes('image') ? true : inputMods?.length ? false : undefined),
          reasoning: parsedReasoning.reasoning,
          structured_outputs: model.structured_output ?? supported(modelCaps?.structured_output ?? modelCaps?.structured_outputs),
          temperature,
          reasoning_efforts: parsedReasoning.reasoningEfforts,
          default_effort: parsedReasoning.reasoningDefaultEffort,
          default_enabled: parsedReasoning.reasoningDefaultEnabled,
          reasoning_toggle: parsedReasoning.reasoningToggle,
          mandatory: parsedReasoning.reasoningMandatory,
          supports_max_tokens: parsedReasoning.reasoningSupportsMaxTokens,
        },
      })
      best = { score, metadata }
    }
  }
  return best?.metadata
}

function fallbackPresets(config: FluxAgentConfig, registry?: JsonRecord): ModelPreset[] {
  if (!config.model) return []
  return [configuredPreset(config, findModelsDevMetadata(registry, config.model, config))]
}

function configuredPreset(config: FluxAgentConfig, registryMetadata?: ParsedModelMetadata): ModelPreset {
  const hasAuthoritativeSource = Boolean(
    config.modelMetadataSources?.some(source => source === 'api' || source === 'gateway'),
  )
  const useRegistryLimits = Boolean(registryMetadata?.hasMetadata && !hasAuthoritativeSource)
  const contextWindow = useRegistryLimits
    ? (registryMetadata?.contextWindow ?? (config.contextWindow || DEFAULT_CONTEXT_WINDOW))
    : (config.contextWindow || registryMetadata?.contextWindow || DEFAULT_CONTEXT_WINDOW)
  const maxOutputTokens = useRegistryLimits
    ? (registryMetadata?.maxOutputTokens ?? config.maxOutputTokens)
    : (config.maxOutputTokens ?? registryMetadata?.maxOutputTokens)
  const maxTokens = useRegistryLimits && (registryMetadata?.maxOutputTokens || registryMetadata?.contextWindow)
    ? defaultMaxTokensForModel(maxOutputTokens, contextWindow)
    : (config.maxTokens || DEFAULT_MAX_TOKENS)
  const capabilities = registryMetadata?.hasMetadata
    ? (hasAuthoritativeSource
        ? mergeCapabilities(config.modelCapabilities ?? {}, registryMetadata.capabilities)
        : mergeCapabilities(registryMetadata.capabilities, config.modelCapabilities ?? {}))
    : config.modelCapabilities
  const effectiveProvider = config.provider === 'custom'
    ? inferProviderFromBaseUrl(config.baseUrl, 'custom')
    : config.provider
  const reasoning = config.reasoning
    ?? (capabilities ? normalizeNativeReasoningConfig(config.model, undefined, effectiveProvider, capabilities) : undefined)
  const metadataSources = registryMetadata?.hasMetadata
    ? uniqueSources(
        ...(config.modelMetadataSources?.filter(source => source !== 'default') ?? []),
        'models.dev',
        (!hasAuthoritativeSource && !registryMetadata.contextWindow) ? 'default' : undefined,
      )
    : (config.modelMetadataSources ?? ['default'])

  return {
    id: config.model,
    name: config.model,
    model: config.model,
    provider: config.provider,
    baseUrl: config.baseUrl,
    contextWindow,
    maxTokens,
    maxOutputTokens,
    reasoning,
    description: 'Currently configured model; availability was not confirmed by the model API.',
    capabilities,
    metadataSources,
    availability: 'configured',
  }
}

function uniqueSources(...sources: Array<ModelMetadataSource | undefined>): ModelMetadataSource[] {
  return [...new Set(sources.filter((source): source is ModelMetadataSource => Boolean(source)))]
}

function endpointLabel(baseUrl: string): string {
  try {
    return cleanText(new URL(baseUrl).host, 120)
  } catch {
    return 'the active API'
  }
}

function buildPreset(
  row: JsonRecord,
  config: FluxAgentConfig,
  gatewayMetadata: ParsedModelMetadata | undefined,
  registryMetadata: ParsedModelMetadata | undefined,
): ModelPreset | undefined {
  const id = modelId(row)
  if (!id) return undefined
  const apiMetadata = extractModelMetadata(row)
  let metadata = mergeMetadata(apiMetadata, gatewayMetadata)
  metadata = mergeMetadata(metadata, registryMetadata)
  if (!isAgentCandidate(id, metadata)) return undefined

  const contextWindow = metadata.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  const maxOutputTokens = metadata.maxOutputTokens
  const maxTokens = defaultMaxTokensForModel(maxOutputTokens, contextWindow)
  const sources = uniqueSources(
    'api',
    gatewayMetadata?.hasMetadata ? 'gateway' : undefined,
    registryMetadata?.hasMetadata ? 'models.dev' : undefined,
    (apiMetadata.contextWindow || gatewayMetadata?.contextWindow || registryMetadata?.contextWindow) ? undefined : 'default',
  )
  const description = cleanText(row.description, 500)
    || `Available from ${endpointLabel(config.baseUrl)}.`

  const effectiveProvider = config.provider === 'custom'
    ? inferProviderFromBaseUrl(config.baseUrl, 'custom')
    : config.provider
  return {
    id,
    name: modelName(row, id),
    model: id,
    provider: config.provider,
    baseUrl: config.baseUrl,
    contextWindow,
    maxTokens,
    maxOutputTokens,
    reasoning: normalizeNativeReasoningConfig(id, undefined, effectiveProvider, metadata.capabilities),
    description,
    capabilities: metadata.capabilities,
    metadataSources: sources,
    availability: 'api',
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof ModelDiscoveryHttpError) {
    if (error.status === 401 || error.status === 403) return `Model discovery was rejected by the API (${error.status}).`
    return error.message
  }
  if (error instanceof Error && error.name === 'AbortError') return 'Model discovery timed out.'
  return error instanceof Error ? cleanText(error.message, 240) : 'Model discovery failed.'
}

export async function discoverModelPresets(
  config: FluxAgentConfig,
  options: ModelDiscoveryOptions = {},
): Promise<ModelDiscoveryResult> {
  if (!config.baseUrl) {
    return {
      models: fallbackPresets(config, readModelsDevCache()?.data),
      fetchedAt: Date.now(),
      source: 'fallback',
      stale: false,
      error: 'Configure an API endpoint to discover available models.',
    }
  }

  const cached = readCachedModelDiscovery(config, true)
  if (!options.force && cached && (!cached.stale || options.cacheOnly)) return cached
  if (options.cacheOnly) {
    return {
      models: fallbackPresets(config, readModelsDevCache()?.data),
      fetchedAt: Date.now(),
      source: 'fallback',
      stale: false,
      error: 'Using cached model list; refresh to fetch online models.',
    }
  }

  try {
    const payload = await fetchJson(modelsUrl(config), requestHeaders(config))
    const rows = modelRows(payload)
    if (rows.length === 0) throw new Error('The model API returned no selectable models.')
    const gateway = await loadGatewayMetadata(config, rows)
    const needsRegistry = rows.some(row => {
      const key = modelId(row).toLowerCase()
      const api = extractModelMetadata(row)
      const enriched = mergeMetadata(api, gateway.get(key))
      const caps = enriched.capabilities
      const hasExplicitCapabilityEnvelope = Boolean(
        asRecord(row.capabilities)
          || asRecord(row.reasoning)
          || asRecord(row.effort)
          || gateway.has(key),
      )
      const missingReasoningControls = caps.reasoning === true
        && !caps.reasoningEfforts?.length
        && !caps.reasoningSupportsMaxTokens
        && caps.reasoningToggle === undefined
        && caps.reasoningMandatory === undefined
      return !enriched.contextWindow
        || !enriched.maxOutputTokens
        || (!hasExplicitCapabilityEnvelope && caps.reasoning === undefined)
        || missingReasoningControls
    })
    const registry = needsRegistry ? await loadModelsDev() : undefined
    const seen = new Set<string>()
    const models = rows.flatMap(row => {
      const id = modelId(row)
      const key = id.toLowerCase()
      if (!id || seen.has(key)) return []
      seen.add(key)
      const preset = buildPreset(
        row,
        config,
        gateway.get(key),
        findModelsDevMetadata(registry, id, config),
      )
      return preset ? [preset] : []
    })

    if (config.model && !seen.has(config.model.toLowerCase())) {
      const configuredRegistry = registry ?? await loadModelsDev()
      models.unshift(configuredPreset(config, findModelsDevMetadata(configuredRegistry, config.model, config)))
    }
    models.sort((a, b) => {
      if (a.model === config.model) return -1
      if (b.model === config.model) return 1
      return a.name.localeCompare(b.name)
    })
    const result: ModelDiscoveryResult = {
      models,
      fetchedAt: Date.now(),
      source: 'network',
      stale: false,
    }
    writeDiscoveryCache(config, result)
    return result
  } catch (error) {
    if (cached) return { ...cached, stale: true, error: errorMessage(error) }
    const isAuthError = error instanceof ModelDiscoveryHttpError && (error.status === 401 || error.status === 403)
    const fallbackRegistry = isAuthError ? readModelsDevCache()?.data : await loadModelsDev()
    return {
      models: fallbackPresets(config, fallbackRegistry),
      fetchedAt: Date.now(),
      source: 'fallback',
      stale: false,
      error: errorMessage(error),
    }
  }
}

export async function getModelPresets(config: FluxAgentConfig, options?: ModelDiscoveryOptions): Promise<ModelPreset[]> {
  return (await discoverModelPresets(config, options)).models
}
