import { REASONING_EFFORTS, type NativeReasoningConfig, type ReasoningEffort } from '@fluxos/contracts/agentTypes'
import type { ModelCapabilities } from './config'
import {
  isDeepSeekFlashFamily,
  isDeepSeekFlashVariant,
  isDeepSeekProFamily,
  isDefaultReasoningFamily,
  looksLikeClaudeModel,
  looksLikeDeepSeekModel,
  looksLikeGlmModel,
  looksLikeKimiModel,
} from './modelFamily'

export type SupportedModelProvider = 'openai' | 'anthropic' | 'deepseek' | 'kimi' | 'glm'

export type ReasoningControlKind = 'effort' | 'adaptive-effort' | 'budget' | 'toggle-effort' | 'toggle' | 'fixed' | 'adaptive'

export interface ModelReasoningCapabilities {
  family: SupportedModelProvider
  control: ReasoningControlKind
  efforts: ReasoningEffort[]
  supportsToggle: boolean
  defaultEnabled: boolean
  defaultEffort?: ReasoningEffort
  defaultBudgetTokens?: number
  omitTemperature: boolean
  preservesReasoningContent?: boolean
  description: string
}

export interface NativeReasoningRequest {
  enabled: boolean
  reasoningEffort?: ReasoningEffort
  thinking?: {
    type: 'disabled' | 'enabled' | 'adaptive'
    budget_tokens?: number
    keep?: 'all'
  }
  outputConfig?: { effort: ReasoningEffort }
  omitTemperature: boolean
}

export function normalizeModelKey(value?: string): string {
  return (value || '').trim().toLowerCase()
}

function capabilities(
  family: SupportedModelProvider,
  control: ReasoningControlKind,
  efforts: ReasoningEffort[],
  options: Partial<ModelReasoningCapabilities>,
): ModelReasoningCapabilities {
  return {
    family,
    control,
    efforts,
    supportsToggle: control !== 'fixed',
    defaultEnabled: true,
    omitTemperature: control !== 'effort',
    description: 'Provider-native reasoning control.',
    ...options,
  }
}

function reconcileAdvertisedReasoning(
  base: ModelReasoningCapabilities,
  discovered?: ModelCapabilities,
): ModelReasoningCapabilities | null {
  if (!discovered) return base
  if (discovered.reasoning === false) return null
  const resolvedSupportsToggle = discovered.reasoningMandatory
    ? false
    : (discovered.reasoningToggle ?? base.supportsToggle)
  if (base.control === 'budget' || base.control === 'toggle' || (base.control === 'fixed' && base.efforts.length === 0)) {
    return {
      ...base,
      supportsToggle: resolvedSupportsToggle,
      defaultEnabled: discovered.reasoningDefaultEnabled ?? base.defaultEnabled,
      defaultEffort: discovered.reasoningDefaultEffort ?? base.defaultEffort,
    }
  }
  const advertised = discovered.reasoningEfforts?.filter(effort => REASONING_EFFORTS.includes(effort)) ?? []
  if (advertised.length === 0) {
    return {
      ...base,
      supportsToggle: resolvedSupportsToggle,
      defaultEnabled: discovered.reasoningDefaultEnabled ?? base.defaultEnabled,
      defaultEffort: discovered.reasoningDefaultEffort ?? base.defaultEffort,
    }
  }
  const intersection = base.efforts.filter(effort => advertised.includes(effort))
  const efforts = intersection.length > 0 ? intersection : advertised
  const nonNone = efforts.filter(effort => effort !== 'none')
  const defaultEffort = efforts.includes(base.defaultEffort as ReasoningEffort)
    ? base.defaultEffort
    : efforts.includes('medium')
      ? 'medium'
      : (nonNone[0] ?? efforts[0])
  return {
    ...base,
    efforts,
    defaultEffort: discovered.reasoningDefaultEffort && efforts.includes(discovered.reasoningDefaultEffort)
      ? discovered.reasoningDefaultEffort
      : defaultEffort,
    supportsToggle: resolvedSupportsToggle,
    defaultEnabled: discovered.reasoningDefaultEnabled ?? base.defaultEnabled,
  }
}

export function getModelReasoningCapabilities(
  model: string,
  provider?: string,
  discovered?: ModelCapabilities,
): ModelReasoningCapabilities | null {
  if (discovered?.reasoning === false) return null

  const providerKey = normalizeModelKey(provider)
  const modelKey = normalizeModelKey(model)
  const hasInterleavedReasoningContent = Boolean(discovered?.interleavedReasoningField?.trim())

  if (!discovered?.reasoning) {
    if (isDeepSeekFlashFamily(model)) {
      return capabilities('deepseek', 'toggle-effort', ['low', 'medium', 'high', 'max'], {
        supportsToggle: true,
        defaultEnabled: isDeepSeekFlashVariant(model),
        defaultEffort: 'medium',
        omitTemperature: true,
        preservesReasoningContent: true,
        description: 'Hybrid thinking toggle with native reasoning effort levels for DeepSeek Flash/Chat.',
      })
    }
    if (!isDefaultReasoningFamily(model)) return null
    const defaultEfforts: ReasoningEffort[] = ['low', 'medium', 'high']
    if (isDeepSeekProFamily(model)) {
      return capabilities('deepseek', 'toggle-effort', defaultEfforts, {
        supportsToggle: true,
        defaultEnabled: true,
        defaultEffort: 'high',
        omitTemperature: true,
        preservesReasoningContent: true,
        description: 'Default reasoning capabilities inferred from DeepSeek reasoning family.',
      })
    }
    return capabilities('openai', 'effort', defaultEfforts, {
      supportsToggle: true,
      defaultEnabled: true,
      defaultEffort: 'medium',
      omitTemperature: true,
      preservesReasoningContent: hasInterleavedReasoningContent,
      description: 'Default reasoning capabilities inferred from modern reasoning model family.',
    })
  }

  const isDeepSeek = providerKey === 'deepseek' || looksLikeDeepSeekModel(modelKey)
  const isGlm = providerKey === 'glm' || looksLikeGlmModel(modelKey)
  const isKimi = providerKey === 'kimi' || looksLikeKimiModel(modelKey)
  const endpoints = discovered.supportedEndpoints?.map(endpoint => endpoint.trim().toLowerCase()) ?? []
  const isMessagesOnly = providerKey === 'anthropic'
    || (endpoints.length > 0 && endpoints.every(endpoint => endpoint.endsWith('messages') || endpoint === 'anthropic_messages'))
  const isAdaptive = Boolean(
    discovered.reasoningEfforts?.includes('adaptive' as never)
      || discovered.supportedParameters?.includes('adaptive_thinking'),
  )
  const isClaude = isMessagesOnly || isAdaptive || looksLikeClaudeModel(modelKey)
  const family: SupportedModelProvider = isClaude && !isDeepSeek && !isGlm && !isKimi
    ? 'anthropic'
    : isDeepSeek
      ? 'deepseek'
      : isKimi
        ? 'kimi'
        : isGlm
          ? 'glm'
          : 'openai'

  const efforts = (discovered.reasoningEfforts ?? []).filter(
    (effort): effort is ReasoningEffort => REASONING_EFFORTS.includes(effort),
  )

  // Only treat reasoning as fixed when the catalog explicitly declares that
  // thinking is mandatory AND exposes no effort, toggle, budget, or adaptive controls.
  if (
    discovered.reasoningMandatory === true
    && efforts.length === 0
    && !discovered.reasoningSupportsMaxTokens
    && !discovered.reasoningToggle
    && !isAdaptive
  ) {
    return reconcileAdvertisedReasoning(capabilities(family, 'fixed', [], {
      supportsToggle: false,
      omitTemperature: true,
      preservesReasoningContent: isDeepSeek || isKimi || isGlm || hasInterleavedReasoningContent,
      description: 'Reasoning is always on for this model and has no adjustable parameters.',
    }), discovered)
  }

  // Extended thinking controlled by token budget (e.g. manual-thinking Claude models).
  if (discovered.reasoningSupportsMaxTokens === true && efforts.length === 0 && !isAdaptive) {
    return reconcileAdvertisedReasoning(capabilities(family === 'openai' ? 'anthropic' : family, 'budget', [], {
      supportsToggle: !discovered.reasoningMandatory,
      defaultBudgetTokens: 8_192,
      omitTemperature: true,
      description: 'Extended thinking controlled by a token budget.',
    }), discovered)
  }

  // Anthropic adaptive thinking (`thinking:{type:'adaptive'}` + `output_config:{effort}`).
  if (isAdaptive || (isMessagesOnly && !isDeepSeek && !isGlm && !isKimi)) {
    const available = efforts.length > 0
      ? efforts
      : (['low', 'medium', 'high', 'xhigh', 'max'] as ReasoningEffort[])
    const defaultEffort = discovered.reasoningDefaultEffort && available.includes(discovered.reasoningDefaultEffort)
      ? discovered.reasoningDefaultEffort
      : available.includes('high')
        ? 'high'
        : (available.find(effort => effort !== 'none') ?? available[0])
    return reconcileAdvertisedReasoning(capabilities('anthropic', 'adaptive', available, {
      supportsToggle: !discovered.reasoningMandatory,
      defaultEffort,
      omitTemperature: true,
      description: 'Anthropic adaptive thinking with native effort control.',
    }), discovered)
  }

  // Pure on/off thinking switch without discrete effort levels (e.g. Kimi K2.6, GLM-5).
  if (discovered.reasoningToggle === true && efforts.length === 0) {
    return reconcileAdvertisedReasoning(capabilities(family, 'toggle', [], {
      supportsToggle: !discovered.reasoningMandatory,
      omitTemperature: true,
      preservesReasoningContent: isDeepSeek || isKimi || isGlm || hasInterleavedReasoningContent,
      description: 'Model thinking can be toggled on or off.',
    }), discovered)
  }

  // DeepSeek & GLM pair thinking toggle (`thinking:{type:'enabled'|'disabled'}`) with effort levels.
  if (isDeepSeek || isGlm) {
    const available = efforts.length > 0
      ? efforts
      : (['low', 'high', 'max'] as ReasoningEffort[])
    const defaultEffort = discovered.reasoningDefaultEffort && available.includes(discovered.reasoningDefaultEffort)
      ? discovered.reasoningDefaultEffort
      : available.includes('high')
        ? 'high'
        : (available.find(effort => effort !== 'none') ?? available[0])
    return reconcileAdvertisedReasoning(capabilities(isDeepSeek ? 'deepseek' : 'glm', 'toggle-effort', available, {
      supportsToggle: !discovered.reasoningMandatory,
      defaultEffort,
      omitTemperature: true,
      preservesReasoningContent: true,
      description: 'Thinking toggle with native reasoning effort levels.',
    }), discovered)
  }

  // Standard effort negotiation (OpenAI, OpenRouter, Kimi K3, and custom OpenAI-compatible gateways).
  const available = efforts.length > 0
    ? efforts
    : (isKimi ? ['low', 'high', 'max'] : ['low', 'medium', 'high', 'xhigh', 'max']) as ReasoningEffort[]
  const nonNone = available.filter(effort => effort !== 'none')
  const defaultEffort = discovered.reasoningDefaultEffort && available.includes(discovered.reasoningDefaultEffort)
    ? discovered.reasoningDefaultEffort
    : available.includes('medium')
      ? 'medium'
      : (nonNone[0] ?? available[0])
  return reconcileAdvertisedReasoning(capabilities(family, 'effort', available, {
    supportsToggle: !discovered.reasoningMandatory,
    defaultEffort,
    omitTemperature: false,
    preservesReasoningContent: isKimi || hasInterleavedReasoningContent,
    description: 'Reasoning effort reported by the active API model metadata.',
  }), discovered)
}

export function normalizeNativeReasoningConfig(
  model: string,
  config?: NativeReasoningConfig,
  provider?: string,
  discovered?: ModelCapabilities,
): NativeReasoningConfig | undefined {
  const capability = getModelReasoningCapabilities(model, provider, discovered)
  if (!capability) return undefined

  const enabled = capability.supportsToggle
    ? (config?.enabled ?? capability.defaultEnabled) !== false && config?.effort !== 'none'
    : true
  const requestedEffort = config?.effort
  const activeEfforts = capability.efforts.filter(effort => effort !== 'none' || !capability.supportsToggle)
  const effort = capability.efforts.length > 0
    ? !enabled && capability.efforts.includes('none')
      ? 'none'
      : activeEfforts.includes(requestedEffort as ReasoningEffort)
        ? requestedEffort
        : (capability.defaultEffort && activeEfforts.includes(capability.defaultEffort)
            ? capability.defaultEffort
            : (activeEfforts[0] ?? capability.efforts[0]))
    : undefined
  const budgetTokens = capability.control === 'budget'
    ? Math.max(1_024, Math.min(128_000, Math.round(config?.budgetTokens ?? capability.defaultBudgetTokens ?? 8_192)))
    : undefined

  return { enabled, effort, budgetTokens }
}

export function resolveNativeReasoningRequest(
  model: string,
  config?: NativeReasoningConfig,
  provider?: string,
  discovered?: ModelCapabilities,
): NativeReasoningRequest | null {
  const capability = getModelReasoningCapabilities(model, provider, discovered)
  const normalized = normalizeNativeReasoningConfig(model, config, provider, discovered)
  if (!capability || !normalized) return null

  const request: NativeReasoningRequest = {
    enabled: normalized.enabled !== false,
    omitTemperature: capability.omitTemperature && normalized.enabled !== false,
  }

  if (capability.control === 'effort') {
    if (request.enabled) {
      request.reasoningEffort = normalized.effort
      request.omitTemperature = request.reasoningEffort !== undefined && request.reasoningEffort !== 'none'
    } else {
      if (capability.efforts.includes('none')) request.reasoningEffort = 'none'
      else if (capability.family === 'kimi') request.thinking = { type: 'disabled' }
      request.omitTemperature = false
    }
  } else if (capability.control === 'toggle-effort') {
    if (request.enabled && normalized.effort && normalized.effort !== 'none') {
      request.thinking = { type: 'enabled' }
      request.reasoningEffort = normalized.effort
      request.omitTemperature = true
    } else {
      request.thinking = { type: 'disabled' }
      request.omitTemperature = false
    }
  } else if (capability.control === 'toggle') {
    request.thinking = { type: request.enabled ? 'enabled' : 'disabled' }
    request.omitTemperature = request.enabled
  } else if (capability.control === 'budget') {
    if (request.enabled) {
      request.thinking = { type: 'enabled', budget_tokens: normalized.budgetTokens }
      request.omitTemperature = true
    } else {
      request.omitTemperature = false
    }
  } else if (capability.control === 'adaptive') {
    // Adaptive thinking never carries budget_tokens; the model sizes it.
    if (request.enabled) {
      request.thinking = { type: 'adaptive' }
      if (normalized.effort && normalized.effort !== 'none') request.outputConfig = { effort: normalized.effort }
    }
    request.omitTemperature = request.enabled
  } else if (normalized.effort) {
    request.reasoningEffort = normalized.effort
  }
  return request
}

export function formatNativeReasoningSetting(
  model: string,
  config?: NativeReasoningConfig,
  provider?: string,
  discovered?: ModelCapabilities,
): string | null {
  const capability = getModelReasoningCapabilities(model, provider, discovered)
  const normalized = normalizeNativeReasoningConfig(model, config, provider, discovered)
  if (!capability || !normalized) return null
  if (normalized.enabled === false || normalized.effort === 'none') return 'off'
  if (capability.control === 'budget') return `${normalized.budgetTokens}t`
  if (normalized.effort) return normalized.effort
  if (capability.control === 'fixed') return 'fixed'
  return 'on'
}
