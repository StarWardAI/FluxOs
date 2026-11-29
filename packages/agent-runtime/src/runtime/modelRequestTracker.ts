import { createHash, randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { ModelRequestRecord, TokenUsage } from '@fluxos/contracts/agentTypes'

export interface ModelRequestHandle {
  readonly record: ModelRequestRecord
  usage(usage: TokenUsage): void
  responseId(id: string): void
  outputChunk(channel: 'answer' | 'reasoning' | 'tool', nonEmpty: boolean): void
  finish(status: ModelRequestRecord['status'], httpStatus?: number): ModelRequestRecord
}

type RequestTracking = Pick<ModelRequestRecord, 'requestFingerprint' | 'requestSettings'>

export function prepareModelRequestTracking(body: Record<string, unknown>, serializedBody: string): RequestTracking {
  const settings: NonNullable<ModelRequestRecord['requestSettings']> = {}
  const maxTokens = body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens
  if (typeof maxTokens === 'number' && Number.isSafeInteger(maxTokens) && maxTokens > 0) settings.maxOutputTokens = maxTokens
  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature) && body.temperature >= 0) settings.temperature = body.temperature
  const reasoning = body.reasoning as { effort?: unknown } | undefined
  const output = body.output_config as { effort?: unknown } | undefined
  const effort = reasoning?.effort ?? body.reasoning_effort ?? output?.effort
  if (typeof effort === 'string' && /^[a-z0-9_-]{1,32}$/i.test(effort)) settings.reasoningEffort = effort
  const thinking = body.thinking as { budget_tokens?: unknown; type?: unknown } | undefined
  const budget = thinking?.budget_tokens
  if (typeof budget === 'number' && Number.isSafeInteger(budget) && budget >= 0) settings.reasoningBudgetTokens = budget
  const thinkingType = thinking?.type
  if (thinkingType === 'enabled' || thinkingType === 'disabled' || thinkingType === 'adaptive') settings.thinkingType = thinkingType
  return {
    requestFingerprint: createHash('sha256').update(serializedBody).digest('hex'),
    requestSettings: Object.keys(settings).length ? settings : undefined,
  }
}

export class ModelRequestTracker {
  constructor(private readonly emit: (record: ModelRequestRecord) => void) {}

  begin(input: {
    requestId: string; runId?: string; model: string; provider: string;
    protocol: NonNullable<ModelRequestRecord['protocol']>; purpose: ModelRequestRecord['purpose']; tracking: RequestTracking;
  }): ModelRequestHandle {
    const clock = performance.now()
    const at = Date.now()
    const record: ModelRequestRecord = {
      id: randomUUID(), requestId: input.requestId, runId: input.runId,
      model: input.model, provider: input.provider, protocol: input.protocol, purpose: input.purpose,
      status: 'running', startedAt: at, updatedAt: at,
      requestFingerprint: input.tracking.requestFingerprint,
      usage: { source: 'unknown' }, usageFinal: false,
      requestSettings: input.tracking.requestSettings && { ...input.tracking.requestSettings },
    }
    const publish = () => this.emit(structuredClone(record))
    publish()
    return {
      record,
      usage: usage => {
        if (record.status !== 'running') return
        record.usage = { ...record.usage, ...usage }
        record.updatedAt = Math.max(record.updatedAt, Date.now())
        publish()
      },
      responseId: id => { if (record.status === 'running') record.providerResponseId = id },
      outputChunk: (channel, nonEmpty) => {
        if (!nonEmpty || record.status !== 'running') return
        const timing = record.outputTiming ??= {}
        const key = channel === 'answer' ? 'firstAnswerChunkMs' : channel === 'reasoning' ? 'firstReasoningChunkMs' : 'firstToolCallChunkMs'
        if (timing[key] !== undefined) return
        const elapsed = Math.max(0, performance.now() - clock)
        timing[key] = elapsed
        timing.firstOutputChunkMs ??= elapsed
        // Included in existing usage/terminal updates; never emit one event per chunk.
      },
      finish: (status, httpStatus) => {
        if (record.status !== 'running') return structuredClone(record)
        record.status = status
        record.updatedAt = Math.max(record.updatedAt, Date.now())
        record.endedAt = record.updatedAt
        record.durationMs = Math.max(0, performance.now() - clock)
        record.usageFinal = status === 'completed' && record.usage.source === 'provider'
        if (httpStatus !== undefined) record.httpStatus = httpStatus
        publish()
        return structuredClone(record)
      },
    }
  }
}
