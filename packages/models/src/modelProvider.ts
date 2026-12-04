import type { APIConfig } from '@fluxos/contracts/stateTypes'
import { anthropicAdapter } from './providers/anthropicAdapter'
import { SYSTEM_STATIC_BOUNDARY, splitSystemStaticBoundary, stripSystemStaticBoundary } from './providers/systemPromptBoundary'
export { SYSTEM_STATIC_BOUNDARY, splitSystemStaticBoundary, stripSystemStaticBoundary }
import { openAIChatAdapter } from './providers/openAIChatAdapter'
import { openAIResponsesAdapter } from './providers/openAIResponsesAdapter'
import {
  applyCachedParamRemovals,
  readRequestReasoningEffort,
  recordAcceptedReasoningEffort,
  recordRejectedParam,
  type EndpointCapabilityConfig,
} from './endpointCapabilityCache'
export * from './endpointCapabilityCache'
import type { ModelProtocol } from './modelProtocol'
import { inferProviderFromBaseUrl } from './normalizeBaseUrl'
import { consumeDowngradedReasoningEffort } from './providers/requestShared'
import { extractUnsupportedRequestParam } from './requestCompatibility'
import type {
  ModelProviderAdapter,
  ModelExchange,
  ModelExchangeOptions,
  ModelStreamCallbacks,
  PreparedModelRequest,
} from './providers/providerAdapter'
export type * from './providers/providerAdapter'

const preparedRequestConfigs = new WeakMap<PreparedModelRequest, APIConfig>()

function bindConfigTrackingAdapter(base: ModelProviderAdapter): ModelProviderAdapter {
  return {
    protocol: base.protocol,
    messageFormat: base.messageFormat,
    prepare(input) {
      const prepared = base.prepare(input)
      preparedRequestConfigs.set(prepared, input.config)
      return prepared
    },
    createStream: (request, callbacks) => base.createStream(request, callbacks),
    reviseRejectedRequest: (request, result) => base.reviseRejectedRequest(request, result),
    complete: (exchange, callbacks) => base.complete(exchange, callbacks),
    prepareSummary: input => base.prepareSummary(input),
    readSummary: payload => base.readSummary(payload),
  }
}

const adapters: Readonly<Record<ModelProtocol, ModelProviderAdapter>> = {
  anthropic_messages: bindConfigTrackingAdapter(anthropicAdapter),
  openai_chat: bindConfigTrackingAdapter(openAIChatAdapter),
  openai_responses: bindConfigTrackingAdapter(openAIResponsesAdapter),
}

/** Providers using an existing wire protocol only need config/capability registration. */
export function getModelProviderAdapter(protocol: ModelProtocol): ModelProviderAdapter {
  return adapters[protocol]
}

function resolveExchangeEndpointConfig(
  request: PreparedModelRequest,
  explicitConfig?: EndpointCapabilityConfig,
): EndpointCapabilityConfig {
  if (explicitConfig) return explicitConfig
  const tracked = preparedRequestConfigs.get(request)
  if (tracked) return tracked
  return {
    provider: inferProviderFromBaseUrl(request.url, 'custom'),
    baseUrl: request.url,
    defaultModel: typeof request.body.model === 'string' ? request.body.model : '',
  }
}

/** One bounded parameter-negotiation loop, independent of host retry/backoff policy. */
export async function exchangeModelRequest(
  adapter: ModelProviderAdapter,
  request: PreparedModelRequest,
  options: ModelExchangeOptions & { config?: EndpointCapabilityConfig },
): Promise<ModelExchange> {
  const endpointConfig = resolveExchangeEndpointConfig(request, options.config)
  applyCachedParamRemovals(endpointConfig, request)

  const emittedToolIndices = new Set<number>()
  const userOnToolCallReady = options.callbacks.onToolCallReady
  const callbacks: ModelStreamCallbacks = userOnToolCallReady
    ? {
        ...options.callbacks,
        onToolCallReady: toolCall => {
          if (emittedToolIndices.has(toolCall.index)) return
          emittedToolIndices.add(toolCall.index)
          userOnToolCallReady(toolCall)
        },
      }
    : options.callbacks
  const parser = adapter.createStream(request, callbacks)
  let receivedStreamData = false
  const send = async () => {
    const serializedBody = JSON.stringify(request.body)
    const requestStartedAt = Date.now()
    const result = await options.send(request, serializedBody, line => parser.handleLine(line), {
      streamId: options.streamId, signal: options.signal, retry: false,
    }, () => parser.snapshot())
    receivedStreamData ||= parser.hasReceivedData || result.receivedStreamData === true
    return { result, serializedBody, requestStartedAt }
  }
  let attempt = await send()
  let sawEffortDowngrade = false
  for (let retry = 0; !attempt.result.success && retry < 4; retry += 1) {
    // Every protocol must stop renegotiation once *any* response bytes were observed.
    if (options.signal?.aborted || receivedStreamData) break
    const errorBeforeRevise = attempt.result.error
    const message = adapter.reviseRejectedRequest(request, attempt.result)
    if (!message) break
    if (consumeDowngradedReasoningEffort(request) || /rejected reasoning effort [a-z]+; retrying with [a-z]+\./i.test(message)) {
      sawEffortDowngrade = true
    }
    const rejectedParam = message.match(/rejected "([^"]+)"; retrying without /)?.[1]
      ?? (!message.includes('; retrying with ') ? extractUnsupportedRequestParam(errorBeforeRevise) ?? undefined : undefined)
    options.notify?.(message)
    // Notification observers may synchronously stop the run.
    if (options.signal?.aborted) break
    if (rejectedParam && rejectedParam !== 'thinking.signature') {
      recordRejectedParam(endpointConfig, request.protocol, rejectedParam)
    }
    attempt = await send()
  }
  if (attempt.result.success && sawEffortDowngrade) {
    const acceptedEffort = readRequestReasoningEffort(request.body)
    if (acceptedEffort) {
      recordAcceptedReasoningEffort(endpointConfig, request.protocol, acceptedEffort)
    }
  }
  return {
    request,
    ...attempt,
    stream: parser.snapshot(),
    receivedStreamData,
    responseReceivedAt: Date.now(),
    emittedToolIndices,
    ...(callbacks.onToolCallReady ? { onToolCallReady: callbacks.onToolCallReady } : {}),
  }
}
