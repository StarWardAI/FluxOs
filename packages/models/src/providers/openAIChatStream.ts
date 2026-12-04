import type { TokenUsage } from '@fluxos/contracts/agentTypes'
import {
  BoundedStreamBuffer,
  MAX_STREAM_REASONING_CHARS,
  MAX_STREAM_TEXT_CHARS,
  MAX_STREAM_TOOL_ARGUMENT_CHARS,
  appendBoundedString,
  isOutputLimitFinishReason,
  isRefusalFinishReason,
  normalizeCompletedToolArgumentsJson,
  type CompletedStreamToolCall,
} from '../modelStream'

export interface OpenAIChatStreamToolCall {
  id: string
  name: string
  argumentsJson: string
}

export interface OpenAIChatStreamSnapshot {
  text: string
  reasoning: string
  toolCalls: OpenAIChatStreamToolCall[]
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheMissTokens: number | null
  sawTerminalEvent: boolean
  interrupted: boolean
  streamFailure: string
  receivedData: boolean
}

export interface OpenAIChatStreamCallbacks {
  extractReasoningDelta: (delta: unknown) => string
  onTextDelta?: (text: string) => void
  onReasoningDelta?: (text: string) => void
  onToolCallDelta?: (toolCall: OpenAIChatStreamToolCall) => void
  onToolCallReady?: (toolCall: CompletedStreamToolCall) => void
  onUsage?: (usage: TokenUsage) => void
  onResponseId?: (id: string) => void
}

export class OpenAIChatStreamParser {
  private readonly textBuffer = new BoundedStreamBuffer(MAX_STREAM_TEXT_CHARS)
  private readonly reasoningBuffer = new BoundedStreamBuffer(MAX_STREAM_REASONING_CHARS)
  private readonly refusalBuffer = new BoundedStreamBuffer(MAX_STREAM_TEXT_CHARS)
  private readonly toolCallMap = new Map<number, OpenAIChatStreamToolCall>()
  private readonly explicitToolIds = new Set<number>()
  private readonly explicitEmptyToolIds = new Set<number>()
  private readonly emittedToolIndices = new Set<number>()
  private usage: TokenUsage = { source: 'unknown' }
  private inputTokens = 0
  private outputTokens = 0
  private reasoningTokens = 0
  private cacheReadTokens = 0
  private cacheMissTokens: number | null = null
  private sawTerminalEvent = false
  private interrupted = false
  private streamFailure = ''
  private refusalFinishReason = ''
  private receivedData = false

  constructor(private readonly callbacks: OpenAIChatStreamCallbacks) {}

  get hasReceivedData(): boolean {
    return this.receivedData
  }

  handleLine(line: string): void {
    this.receivedData = true
    if (!line.startsWith('data:')) return
    const json = line.slice(5).trim()
    if (json === '[DONE]') {
      this.sawTerminalEvent = true
      if (!this.interrupted && !this.streamFailure) {
        this.flushRemainingToolCalls()
      }
      return
    }
    if (!json) return

    try {
      const chunk = JSON.parse(json) as Record<string, any>
      if (typeof chunk.id === 'string') this.callbacks.onResponseId?.(chunk.id)
      this.handleUsage(chunk.usage)

      if (chunk.error && !this.streamFailure) {
        this.streamFailure = typeof chunk.error === 'string' && chunk.error.trim()
          ? chunk.error.trim()
          : typeof chunk.error?.message === 'string' && chunk.error.message.trim()
            ? chunk.error.message.trim()
            : 'Chat stream returned an error payload'
        this.interrupted = true
      }

      const choice = chunk.choices?.[0]
      if (!choice) return
      const hasFinishReason = choice.finish_reason !== undefined && choice.finish_reason !== null
      if (hasFinishReason) {
        this.sawTerminalEvent = true
        if (isRefusalFinishReason(choice.finish_reason)) {
          this.refusalFinishReason = String(choice.finish_reason)
          this.interrupted = true
        } else {
          this.interrupted = this.interrupted || isOutputLimitFinishReason(choice.finish_reason)
        }
      }

      const delta = choice.delta
      if (delta) {
        const reasoningText = this.callbacks.extractReasoningDelta(delta)
        if (reasoningText) {
          const accepted = this.reasoningBuffer.append(reasoningText)
          if (accepted) this.callbacks.onReasoningDelta?.(accepted)
        }
        if (typeof delta.refusal === 'string' && delta.refusal) {
          this.refusalBuffer.append(delta.refusal)
        }
        if (delta.content) {
          const accepted = this.textBuffer.append(delta.content)
          if (accepted) this.callbacks.onTextDelta?.(accepted)
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const toolCall of delta.tool_calls) this.handleToolCallDelta(toolCall)
        }
      }

      if (hasFinishReason && !this.interrupted && !this.streamFailure) {
        this.flushRemainingToolCalls()
      }
    } catch {}
  }

  snapshot(): OpenAIChatStreamSnapshot {
    const text = this.textBuffer.toString()
    const refusal = this.refusalBuffer.toString().trim()
    const streamFailure = this.streamFailure
      || (!text.trim() && !this.toolCallMap.size && (this.refusalFinishReason || refusal)
        ? (refusal ? `Model refused the request: ${refusal}` : `Model refused or filtered the request (finish_reason: ${this.refusalFinishReason})`)
        : '')
    return {
      text,
      reasoning: this.reasoningBuffer.toString(),
      toolCalls: [...this.toolCallMap.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, toolCall]) => ({ ...toolCall })),
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      reasoningTokens: this.reasoningTokens,
      cacheReadTokens: this.cacheReadTokens,
      cacheMissTokens: this.cacheMissTokens,
      sawTerminalEvent: this.sawTerminalEvent,
      interrupted: this.interrupted,
      streamFailure,
      receivedData: this.receivedData,
    }
  }

  private handleUsage(usage: Record<string, any> | undefined): void {
    if (!usage) return
    const numeric = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
    if (numeric(usage.prompt_tokens)) this.usage.input = this.inputTokens = usage.prompt_tokens
    if (numeric(usage.completion_tokens)) this.usage.output = this.outputTokens = usage.completion_tokens
    const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens
    if (numeric(reasoning)) this.usage.reasoning = this.reasoningTokens = reasoning
    const hitTokens = numeric(usage.prompt_cache_hit_tokens) ? usage.prompt_cache_hit_tokens : undefined
    const detailCached = numeric(usage.prompt_tokens_details?.cached_tokens) ? usage.prompt_tokens_details.cached_tokens : undefined
    const cached = (hitTokens !== undefined && hitTokens > 0) ? hitTokens : (detailCached ?? hitTokens)
    if (numeric(cached)) this.usage.cached = this.cacheReadTokens = cached
    if (numeric(usage.prompt_cache_miss_tokens)) this.cacheMissTokens = usage.prompt_cache_miss_tokens
    if (!numeric(usage.prompt_tokens) && hitTokens !== undefined && numeric(usage.prompt_cache_miss_tokens)) {
      this.usage.input = this.inputTokens = hitTokens + usage.prompt_cache_miss_tokens
    }
    if (this.usage.input === undefined && this.usage.output === undefined) return
    this.usage.source = 'provider'
    if (this.usage.input !== undefined && this.usage.output !== undefined) this.usage.total = this.usage.input + this.usage.output
    this.callbacks.onUsage?.({ ...this.usage })
  }

  private handleToolCallDelta(toolCall: Record<string, any>): void {
    const index = typeof toolCall.index === 'number' ? toolCall.index : 0
    this.emitPriorReadyToolCalls(index)
    if (typeof toolCall.id === 'string') {
      if (toolCall.id.trim()) {
        this.explicitToolIds.add(index)
        this.explicitEmptyToolIds.delete(index)
      } else if (!this.explicitToolIds.has(index)) {
        this.explicitEmptyToolIds.add(index)
      }
    }
    if (!this.toolCallMap.has(index)) {
      this.toolCallMap.set(index, {
        id: toolCall.id || `tc-${index}`,
        name: toolCall.function?.name || '',
        argumentsJson: '',
      })
    }
    const entry = this.toolCallMap.get(index)!
    if (toolCall.id) entry.id = toolCall.id
    if (toolCall.function?.name) entry.name = toolCall.function.name
    if (!toolCall.function?.arguments) return
    entry.argumentsJson = appendBoundedString(
      entry.argumentsJson,
      toolCall.function.arguments,
      MAX_STREAM_TOOL_ARGUMENT_CHARS,
    )
    this.callbacks.onToolCallDelta?.({ ...entry })
  }

  private emitPriorReadyToolCalls(currentIndex: number): void {
    if (this.interrupted || this.streamFailure) return
    const sortedIndices = [...this.toolCallMap.keys()].sort((left, right) => left - right)
    for (const priorIndex of sortedIndices) {
      if (priorIndex >= currentIndex) break
      if (this.emittedToolIndices.has(priorIndex)) continue
      const prior = this.toolCallMap.get(priorIndex)
      if (!prior || !this.explicitToolIds.has(priorIndex) || !prior.id.trim() || !prior.name.trim()) {
        break
      }
      const normalizedArgs = normalizeCompletedToolArgumentsJson(prior.argumentsJson)
      if (normalizedArgs === null) {
        break
      }
      this.emittedToolIndices.add(priorIndex)
      this.callbacks.onToolCallReady?.({
        index: priorIndex,
        id: prior.id,
        name: prior.name,
        argumentsJson: normalizedArgs,
      })
    }
  }

  private flushRemainingToolCalls(): void {
    const sortedIndices = [...this.toolCallMap.keys()].sort((left, right) => left - right)
    for (const index of sortedIndices) {
      if (this.emittedToolIndices.has(index)) continue
      if (this.explicitEmptyToolIds.has(index)) continue
      const entry = this.toolCallMap.get(index)
      if (!entry || !entry.id.trim() || !entry.name.trim()) continue
      const normalizedArgs = normalizeCompletedToolArgumentsJson(entry.argumentsJson)
      if (normalizedArgs === null) continue
      this.emittedToolIndices.add(index)
      this.callbacks.onToolCallReady?.({
        index,
        id: entry.id,
        name: entry.name,
        argumentsJson: normalizedArgs,
      })
    }
  }
}
