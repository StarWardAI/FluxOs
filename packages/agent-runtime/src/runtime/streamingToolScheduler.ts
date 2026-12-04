import type { AgentTool, ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import type { EnhancedToolDef } from '@fluxos/contracts/toolTypes'
import type { CompletedStreamToolCall } from '@fluxos/models'
import { decodeDeferredToolCall } from '@fluxos/tools/toolDiscovery'
import { normalizeBuiltInToolArguments } from '@fluxos/tools/toolArgumentNormalization'
import { createAgentRunInterruption } from './runControl'
import { createToolExecutionErrorResult, settleToolExecution } from './toolExecutionResult'
import { needsWriteCoordination } from './toolWriteCoordinator'

export const DEFAULT_SPECULATIVE_MAX_CONCURRENCY = 8

export function isToolConcurrencySafe(
  tool: AgentTool | undefined,
  parsedArgs: Record<string, unknown>,
): boolean {
  if (!tool || !tool.isReadOnly) return false
  if (needsWriteCoordination(tool, { id: 'speculative-check', name: tool.name, arguments: parsedArgs })) {
    return false
  }
  const predicate = (tool as EnhancedToolDef).isConcurrencySafeFor
  if (typeof predicate === 'function') {
    return predicate(parsedArgs) === true
  }
  return tool.isConcurrencySafe === true
}

export interface StreamingToolSchedulerOptions {
  maxParallelToolCalls?: number
  parentSignal?: AbortSignal
  resolveTool(name: string): AgentTool | undefined
  canSpeculativelyExecute(toolCall: ToolCall, tool: AgentTool): boolean
  executeSpeculative(toolCall: ToolCall, signal: AbortSignal): Promise<ToolResult>
}

interface SpeculativeEntry {
  readonly index: number
  readonly id: string
  readonly decodedCall: ToolCall
  readonly normalizedArgsKey: string
  readonly abortController: AbortController
  readonly cleanupParentAbort: () => void
  status: 'queued_speculative' | 'running' | 'completed' | 'aborted'
  promise: Promise<ToolResult>
  startExecution: () => void
  consumed: boolean
}

export interface StreamingToolSchedulerStats {
  admittedCount: number
  inFlightCount: number
  completedCount: number
  hasSeenBarrier: boolean
  discarded: boolean
}

/**
 * Mid-stream speculative read-only tool scheduler (`SPEC-01` §2.2).
 *
 * Launches concurrency-safe, pre-authorized read-only tools as soon as their
 * individual tool block closes on the wire (`onToolCallReady`) while the model
 * continues streaming subsequent tool calls or prose.
 *
 * Strict safety invariants:
 * 1. Read-After-Write barrier: the first non-concurrency-safe or non-auto-allowed
 *    tool sets `hasSeenBarrier = true`; all subsequent tools wait for post-stream
 *    sequential/batched execution.
 * 2. Asymmetric sibling failure isolation: an error in one speculative read-only
 *    tool resolves to an error `ToolResult` for that call only and never aborts
 *    sibling speculative reads.
 * 3. Clean rollback on stream discard/fallback/pause: `discard()` aborts all
 *    in-flight speculative `AbortController`s immediately without emitting
 *    orphaned ledger events.
 */
export class StreamingToolScheduler {
  private readonly maxConcurrency: number
  private readonly entriesByIndex = new Map<number, SpeculativeEntry>()
  private readonly pendingQueue: SpeculativeEntry[] = []
  private inFlightCount = 0
  private completedCount = 0
  private barrierSeen = false
  private isDiscarded = false
  private nextExpectedIndex = 0

  constructor(private readonly options: StreamingToolSchedulerOptions) {
    const rawLimit = options.maxParallelToolCalls
    this.maxConcurrency = typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.max(1, Math.floor(rawLimit))
      : DEFAULT_SPECULATIVE_MAX_CONCURRENCY
  }

  get hasSeenBarrier(): boolean {
    return this.barrierSeen
  }

  get discarded(): boolean {
    return this.isDiscarded
  }

  getStats(): StreamingToolSchedulerStats {
    return {
      admittedCount: this.entriesByIndex.size,
      inFlightCount: this.inFlightCount,
      completedCount: this.completedCount,
      hasSeenBarrier: this.barrierSeen,
      discarded: this.isDiscarded,
    }
  }

  onToolCallReady(completed: CompletedStreamToolCall): boolean {
    if (this.isDiscarded || this.barrierSeen) return false
    if (this.options.parentSignal?.aborted) {
      this.barrierSeen = true
      return false
    }
    if (completed.index !== this.nextExpectedIndex) {
      // Out-of-order index gap: set barrier conservatively to preserve ordering.
      this.barrierSeen = true
      return false
    }
    this.nextExpectedIndex += 1

    if (!completed.id?.trim() || !completed.name?.trim()) {
      this.barrierSeen = true
      return false
    }

    let parsedArgs: Record<string, unknown> = {}
    const trimmedJson = (completed.argumentsJson || '').trim()
    if (trimmedJson) {
      try {
        const parsed: unknown = JSON.parse(trimmedJson)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          this.barrierSeen = true
          return false
        }
        parsedArgs = parsed as Record<string, unknown>
      } catch {
        this.barrierSeen = true
        return false
      }
    }

    let candidate: ToolCall = {
      id: completed.id,
      name: completed.name,
      arguments: parsedArgs,
    }
    try {
      candidate = decodeDeferredToolCall(candidate)
    } catch {
      this.barrierSeen = true
      return false
    }
    candidate = {
      ...candidate,
      arguments: normalizeBuiltInToolArguments(candidate.name, candidate.arguments),
    }

    if (candidate.name === 'ask_user' || candidate.name === 'present_workflow') {
      this.barrierSeen = true
      return false
    }

    const tool = this.options.resolveTool(candidate.name)
    if (!tool || !isToolConcurrencySafe(tool, candidate.arguments)) {
      this.barrierSeen = true
      return false
    }

    if (!this.options.canSpeculativelyExecute(candidate, tool)) {
      this.barrierSeen = true
      return false
    }

    const abortController = new AbortController()
    const parentSignal = this.options.parentSignal
    const onParentAbort = () => {
      abortController.abort(parentSignal?.reason ?? createAgentRunInterruption('stop'))
    }
    if (parentSignal) {
      if (parentSignal.aborted) {
        this.barrierSeen = true
        return false
      }
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
    const cleanupParentAbort = () => {
      parentSignal?.removeEventListener('abort', onParentAbort)
    }

    let resolvePromise!: (result: ToolResult) => void
    const promise = new Promise<ToolResult>(resolve => {
      resolvePromise = resolve
    })

    const entry: SpeculativeEntry = {
      index: completed.index,
      id: completed.id,
      decodedCall: candidate,
      normalizedArgsKey: stableArgsKey(candidate.arguments),
      abortController,
      cleanupParentAbort,
      status: 'queued_speculative',
      promise,
      consumed: false,
      startExecution: () => {
        if (this.isDiscarded || abortController.signal.aborted) {
          entry.status = 'aborted'
          cleanupParentAbort()
          resolvePromise(
            createToolExecutionErrorResult(candidate, new Error('Speculative tool call discarded')),
          )
          return
        }
        entry.status = 'running'
        this.inFlightCount += 1
        void settleToolExecution(
          candidate,
          abortController.signal,
          () => this.options.executeSpeculative(candidate, abortController.signal),
        )
          .catch(error => createToolExecutionErrorResult(candidate, error))
          .then(result => {
            if (entry.status === 'running') {
              entry.status = abortController.signal.aborted ? 'aborted' : 'completed'
              if (entry.status === 'completed') this.completedCount += 1
            }
            resolvePromise(result)
          })
          .finally(() => {
            cleanupParentAbort()
            this.inFlightCount = Math.max(0, this.inFlightCount - 1)
            this.pumpQueue()
          })
      },
    }

    this.entriesByIndex.set(completed.index, entry)
    this.pendingQueue.push(entry)
    this.pumpQueue()
    return true
  }

  private pumpQueue(): void {
    if (this.isDiscarded) return
    while (this.inFlightCount < this.maxConcurrency && this.pendingQueue.length > 0) {
      const next = this.pendingQueue.shift()!
      if (next.status !== 'queued_speculative') continue
      next.startExecution()
    }
  }

  /**
   * Consume a pre-started speculative tool result if one matches `toolCall` at `index`
   * (or by unique `toolCall.id` if `index` is omitted). Returns `undefined` when the
   * call was not started speculatively so the caller can execute it normally.
   */
  consume(toolCall: ToolCall, index?: number): Promise<ToolResult> | undefined {
    if (this.isDiscarded) return undefined
    let entry = index !== undefined ? this.entriesByIndex.get(index) : undefined
    if (!entry) {
      for (const candidate of this.entriesByIndex.values()) {
        if (!candidate.consumed && candidate.id === toolCall.id) {
          entry = candidate
          break
        }
      }
    }
    if (!entry || entry.consumed || entry.status === 'aborted') return undefined
    if (entry.id !== toolCall.id || entry.decodedCall.name !== toolCall.name) {
      return undefined
    }
    if (entry.normalizedArgsKey !== stableArgsKey(toolCall.arguments)) {
      return undefined
    }
    entry.consumed = true
    return entry.promise.then(result => ({
      ...result,
      ...(toolCall.operationIdentity
        ? { operationIdentity: structuredClone(toolCall.operationIdentity) }
        : {}),
    }))
  }

  /**
   * Abort any speculative entries that were not part of the final committed tool list
   * (e.g. truncated after an `ask_user` planning boundary).
   */
  discardUnconsumed(keepIds?: ReadonlySet<string>): void {
    for (const entry of this.entriesByIndex.values()) {
      if (entry.consumed) continue
      if (keepIds && keepIds.has(entry.id)) continue
      entry.consumed = true
      entry.cleanupParentAbort()
      if (entry.status !== 'completed') {
        entry.status = 'aborted'
        entry.abortController.abort(createAgentRunInterruption('stop'))
      }
    }
    for (let i = this.pendingQueue.length - 1; i >= 0; i -= 1) {
      if (this.pendingQueue[i]!.status === 'aborted') {
        this.pendingQueue.splice(i, 1)
      }
    }
  }

  /**
   * Abort all in-flight and queued speculative executions immediately when a stream
   * fails, pauses, aborts, or falls back to another protocol.
   */
  discard(): void {
    if (this.isDiscarded) return
    this.isDiscarded = true
    this.pendingQueue.length = 0
    for (const entry of this.entriesByIndex.values()) {
      entry.cleanupParentAbort()
      if (entry.status !== 'completed') {
        entry.status = 'aborted'
        entry.abortController.abort(createAgentRunInterruption('stop'))
      }
    }
    this.entriesByIndex.clear()
  }

  /**
   * Finalize all tool calls after stream completion, reusing speculative promises
   * for pre-started prefix calls and executing remaining calls via `executeRemaining`
   * while strictly preserving original `allFinalToolCalls` index order.
   */
  async finalizeAfterStream(
    allFinalToolCalls: readonly ToolCall[],
    executeRemaining: (remainingCalls: ToolCall[], startIndex: number) => Promise<ToolResult[]>,
  ): Promise<ToolResult[]> {
    if (allFinalToolCalls.length === 0) {
      this.discard()
      return []
    }
    const finalIds = new Set(allFinalToolCalls.map(call => call.id))
    this.discardUnconsumed(finalIds)

    const prefixResults: Array<Promise<ToolResult>> = []
    let splitIndex = 0
    while (splitIndex < allFinalToolCalls.length) {
      const call = allFinalToolCalls[splitIndex]!
      const consumed = this.consume(call, splitIndex)
      if (!consumed) break
      prefixResults.push(consumed)
      splitIndex += 1
    }
    // Discard any orphaned speculative entries beyond splitIndex
    this.discardUnconsumed()

    const resolvedPrefix = prefixResults.length > 0 ? await Promise.all(prefixResults) : []
    if (splitIndex >= allFinalToolCalls.length) {
      return resolvedPrefix
    }
    const remaining = allFinalToolCalls.slice(splitIndex)
    const remainingResults = await executeRemaining(remaining, splitIndex)
    return [...resolvedPrefix, ...remainingResults]
  }
}

function stableArgsKey(args: Record<string, unknown>): string {
  const sortValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sortValue)
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, sortValue(v)]),
      )
    }
    return value
  }
  try {
    return JSON.stringify(sortValue(args))
  } catch {
    return ''
  }
}
