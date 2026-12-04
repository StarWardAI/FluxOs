import type { ReasoningEffort } from '@fluxos/contracts/agentTypes'
import type { APIConfig } from '@fluxos/contracts/stateTypes'
import type { Result } from '@fluxos/contracts/toolExecutor'
import { createFluxAgentRequestHeaders } from '../clientIdentity'
import { looksLikeDeepSeekModel, looksLikeKimiModel, looksLikeResponsesPreferredModel, type ModelProtocol } from '../modelProtocol'
import { recordLearnedMaxOutputTokens } from '../modelRequestBudget'
import { toolsToOpenAIFormat, externalToolSchema } from '../toolSchemas'
import { clampRejectedMaxTokens, downgradeReasoningEffort, extractUnsupportedRequestParam, isReasoningEffortValueError,
  removeAnthropicCompatibleRequestParam, removeOpenAICompatibleRequestParam } from '../requestCompatibility'
import type { ModelRequestInput, PreparedModelRequest } from './providerAdapter'

const downgradedRequestEfforts = new WeakMap<PreparedModelRequest, ReasoningEffort>()

export function consumeDowngradedReasoningEffort(request: PreparedModelRequest): ReasoningEffort | undefined {
  const effort = downgradedRequestEfforts.get(request)
  downgradedRequestEfforts.delete(request)
  return effort
}

export function requestHeaders(config: APIConfig, protocol: ModelProtocol, trace: Record<string, string> = {}, turn = true): Record<string, string> {
  const anthropic = protocol === 'anthropic_messages'
  const headers = createFluxAgentRequestHeaders({
    'Content-Type': 'application/json',
    ...(anthropic ? { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01',
      ...(config.provider === 'anthropic' ? {} : { Authorization: `Bearer ${config.apiKey}` }),
    } : { Authorization: `Bearer ${config.apiKey}` }),
    ...config.customHeaders,
    ...trace,
  })
  // Existing Messages turn routes did not include OpenRouter attribution; summaries did.
  if (config.provider === 'openrouter' && (!anthropic || !turn)) {
    headers['HTTP-Referer'] = 'https://fluxagent.dev'
    headers['X-Title'] = 'FluxAgent'
  }
  return headers
}

export function openAITools(input: ModelRequestInput): object[] {
  if (input.config.modelCapabilities?.tools === false) return []
  return [...toolsToOpenAIFormat(input.tools, { strict: input.config.provider === 'openai' }),
    ...input.externalTools.map(tool => ({ type: 'function', function: {
      name: tool.name, description: tool.description, parameters: externalToolSchema(tool),
    } }))]
}

export function usesDefaultToolChoice(config: APIConfig): boolean {
  return config.provider === 'deepseek' || looksLikeDeepSeekModel(config.defaultModel)
}

export function usesPromptCacheKey(config: APIConfig): boolean {
  return config.provider === 'openai' || config.provider === 'kimi' || looksLikeResponsesPreferredModel(config.defaultModel)
    || looksLikeKimiModel(config.defaultModel)
}

export function reviseRejectedRequest(request: PreparedModelRequest, result: Result<string>): string | undefined {
  const { protocol, body, headers } = request
  if (result.status !== 400 && result.status !== 422) return
  const clamped = clampRejectedMaxTokens(body, result.error)
  if (clamped) {
    if (clamped.kind === 'model_limit') {
      recordLearnedMaxOutputTokens(request.url, String(body.model || ''), clamped.to)
    }
    return `${protocol === 'openai_responses' ? 'Responses endpoint' : protocol === 'anthropic_messages' ? 'Messages endpoint' : 'Provider'} rejected ${clamped.field}=${clamped.from}; retrying with ${clamped.to}.`
  }
  if (result.status === 422 && protocol !== 'anthropic_messages') return
  if (isReasoningEffortValueError(result.error)) {
    const fallback = downgradeReasoningEffort(body)
    if (fallback) {
      downgradedRequestEfforts.set(request, fallback.to)
      const label = protocol === 'openai_responses'
        ? 'Responses endpoint'
        : protocol === 'anthropic_messages'
          ? 'Messages endpoint'
          : 'Provider'
      return `${label} rejected reasoning effort ${fallback.from}; retrying with ${fallback.to}.`
    }
  }
  const param = extractUnsupportedRequestParam(result.error)
  if (!param) return
  if (protocol === 'anthropic_messages') {
    if (removeAnthropicCompatibleRequestParam(body, headers, param)) return `Messages endpoint rejected "${param}"; retrying without that optional feature.`
  } else if (removeOpenAICompatibleRequestParam(body, param)) {
    return `${protocol === 'openai_responses' ? 'Responses endpoint' : 'Provider'} rejected "${param}"; retrying without that request parameter.`
  }
}
