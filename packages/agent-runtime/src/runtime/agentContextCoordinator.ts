import type { AgentStateProvider, ContextCompactionState, ContextReservoirEntry, ContextSegment } from '@fluxos/contracts/stateTypes'
import type { AgentTurn } from '@fluxos/contracts/agentTypes'
import { toolInvocationKey, toolResultExecutionStatus } from '@fluxos/contracts/toolResultData'
import { ContextManager } from '../contextManager'
import { MAX_CONSECUTIVE_COMPACTION_FAILURES } from '../contextPolicy'
import { ModelSurface, type PruneStaleToolResultsOptions } from '@fluxos/models'
import type { ModelSurfaceState } from '@fluxos/contracts/modelSurfaceTypes'

export const ANTHROPIC_DEFAULT_CACHE_TTL_MS = 5 * 60_000
export const ANTHROPIC_EXTENDED_CACHE_TTL_MS = 60 * 60_000
export const OPENAI_DEEPSEEK_CACHE_TTL_MS = 30 * 60_000
export const PROMPT_CACHE_WARM_WINDOW_RATIO = 0.88
export const MICRO_COMPACT_HIGH_WATER_RATIO = 0.85

export interface CacheTtlCheckOptions {
  provider?: string
  cacheTtl?: '5m' | '1h'
  ttlMs?: number
}

export function resolveProviderCacheTtlMs(options?: CacheTtlCheckOptions): number {
  if (typeof options?.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0) {
    return options.ttlMs
  }
  const provider = options?.provider?.trim().toLowerCase() ?? ''
  if (provider === 'anthropic' || provider === 'anthropic-compatible') {
    return options?.cacheTtl === '1h' ? ANTHROPIC_EXTENDED_CACHE_TTL_MS : ANTHROPIC_DEFAULT_CACHE_TTL_MS
  }
  return OPENAI_DEEPSEEK_CACHE_TTL_MS
}

export function resolveWarmPromptCacheWindowMs(options?: CacheTtlCheckOptions): number {
  return Math.floor(resolveProviderCacheTtlMs(options) * PROMPT_CACHE_WARM_WINDOW_RATIO)
}

export interface PreservedContextFile {
  path: string
  content: string
  sourceVersion?: string
}

export interface SpeculativeCompactionArtifact {
  startMessageId: string
  endMessageId: string
  coveredTurnIds: string[]
  segment: ContextSegment
  preservedFiles: PreservedContextFile[]
  createdAt: number
}

export type ContextCompactionEventType =
  | 'context:compaction_started'
  | 'context:compaction_summarizing'
  | 'context:compaction_fallback'
  | 'context:compaction_committing'
  | 'context:compaction_completed'
  | 'context:compaction_interrupted'
  | 'context:compaction_failed'
  | 'context:compaction_progress'

interface AgentContextCoordinatorOptions {
  onCompactionEvent?: (eventType: ContextCompactionEventType, state: ContextCompactionState) => void
  heartbeatMs?: number
  now?: () => number
}

interface ContextCompactionScope {
  signal: AbortSignal
  close: () => void
}

interface PrepareModelSurfaceOptions {
  modelSurface: ModelSurface
  candidateTurns: AgentTurn[]
  workExecutionContext: string
  factLedgerContext?: string
  activatedSkills?: Array<{ id: string; content: string }>
  preservedFilesContext?: string
  currentRunId?: string
  supportsVision: boolean
  coldCachePrune?: boolean
  microCompact?: boolean | PruneStaleToolResultsOptions
}

interface PreparedModelSurface {
  turns: AgentTurn[]
  state: ModelSurfaceState
}

export class AgentContextCoordinator {
  readonly manager = new ContextManager()
  pendingCompactionFiles?: { compactionId: string; files: PreservedContextFile[] }
  private preparedTurnCount = 0
  private forceCompactionBeforeNextCall = false
  private contextLimitRetry = false
  private compactionState: ContextCompactionState | null = null
  private compactionPromise: Promise<boolean> | null = null
  private compactionAbortController: AbortController | null = null
  private compactionHeartbeat: ReturnType<typeof setInterval> | null = null
  private speculativeArtifact: SpeculativeCompactionArtifact | null = null
  private speculativePromise: Promise<void> | null = null
  private speculativeAbortController: AbortController | null = null
  private consecutiveModelSummaryFailures = 0
  private lastModelResponseTimestamp = 0

  private readonly heartbeatMs: number
  private readonly now: () => number

  constructor(
    private readonly stateProvider: AgentStateProvider,
    private readonly options: AgentContextCoordinatorOptions = {},
  ) {
    this.heartbeatMs = options.heartbeatMs ?? 1_500
    this.now = options.now ?? Date.now
  }

  isCompacting(): boolean {
    return this.compactionPromise !== null
      || (this.compactionState?.phase !== undefined
        && !['completed', 'interrupted', 'failed'].includes(this.compactionState.phase))
  }

  getSegments(): ContextSegment[] {
    return this.stateProvider.getContextSegments()
  }

  setSegments(segments: ContextSegment[]): void {
    this.stateProvider.setContextSegments(segments)
  }

  getReservoir(): ContextReservoirEntry[] {
    return this.stateProvider.getContextReservoir()
  }

  setReservoir(entries: ContextReservoirEntry[]): void {
    this.stateProvider.setContextReservoir(entries)
  }

  collectPreservedFiles(turns: readonly AgentTurn[]): PreservedContextFile[] {
    const pathByToolCallId = new Map<string, string>()
    for (const turn of turns) {
      if (turn.role !== 'assistant' || !turn.toolCalls) continue
      for (const call of turn.toolCalls) {
        if (call.name === 'read_file' && typeof call.arguments.path === 'string') {
          pathByToolCallId.set(toolInvocationKey(call.id, call.operationIdentity), call.arguments.path)
        }
      }
    }
    const preserved: PreservedContextFile[] = []
    const seenPaths = new Set<string>()
    const maxFiles = 5
    const maxChars = 20_000
    for (let index = turns.length - 1; index >= 0 && preserved.length < maxFiles; index -= 1) {
      const turn = turns[index]
      for (const result of turn.toolResults ?? []) {
        if (result.name !== 'read_file') continue
        if (toolResultExecutionStatus(result) !== 'completed') continue
        if (result.output.startsWith('[File ') && result.output.includes('unchanged since earlier read_file')) continue
        const callPath = pathByToolCallId.get(toolInvocationKey(result.toolCallId, result.operationIdentity))
        if (!callPath) continue
        const resource = result.retrieval?.operation === 'read_file' ? result.retrieval.resources[0] : undefined
        const path = resource?.path ?? callPath
        if (!path || seenPaths.has(path)) continue
        seenPaths.add(path)
        const content = result.output.length > maxChars
          ? `${result.output.slice(0, maxChars)}\n<recent_file_truncated />`
          : result.output
        const sourceVersion = resource?.sourceVersion
        preserved.push({ path, content, ...(sourceVersion && /^[a-f0-9]{64}$/u.test(sourceVersion) ? { sourceVersion } : {}) })
        if (preserved.length >= maxFiles) break
      }
    }
    return preserved.reverse()
  }

  addReservoirEntry(
    startMessageId: string,
    endMessageId: string,
    turns: AgentTurn[],
    source: ContextReservoirEntry['source'],
    countTurnChars: (turn: AgentTurn) => number,
    originalCharCount = turns.reduce((sum, turn) => sum + countTurnChars(turn), 0),
  ): void {
    if (turns.length === 0) return
    this.stateProvider.addContextReservoirEntry({
      id: `reservoir-${startMessageId}-${endMessageId}`,
      startMessageId,
      endMessageId,
      turns: turns.map(turn => ({ ...turn })),
      source,
      originalCharCount,
      createdAt: this.now(),
    })
    this.pruneReservoir(countTurnChars)
  }

  prepareModelSurface(options: PrepareModelSurfaceOptions): PreparedModelSurface {
    options.modelSurface.syncTurns(options.candidateTurns)
    // Cache-safe micro-compaction (`SPEC-02` §2.3): only mutate historical tool outputs
    // when the provider's prompt cache has already expired (>= TTL idle) OR when context
    // occupancy exceeds the 85% high-water mark before full summarization.
    const hasLiveReadDedupStub = options.candidateTurns.some(turn =>
      turn.role === 'tool_result'
      && turn.toolResults?.some(r => r.name === 'read_file' && r.output.startsWith('[File ') && r.output.includes('unchanged since earlier read_file')),
    )
    if (options.microCompact) {
      const customOpts = typeof options.microCompact === 'object' ? options.microCompact : {}
      options.modelSurface.pruneStaleToolResults({
        keepRecentToolTurns: 6,
        minCharsToPrune: 600,
        deduplicateReads: !hasLiveReadDedupStub,
        ...customOpts,
      })
    } else if (options.coldCachePrune) {
      const toolTurnCount = options.candidateTurns.filter(t => t.role === 'tool_result' && t.toolResults?.length).length
      if (toolTurnCount > 6) {
        options.modelSurface.pruneStaleToolResults({
          keepRecentToolTurns: 6,
          minCharsToPrune: 600,
          deduplicateReads: !hasLiveReadDedupStub,
        })
      } else {
        options.modelSurface.pruneStaleToolResults(options.currentRunId)
      }
    }
    options.modelSurface.appendSnapshot('work_execution', options.workExecutionContext)
    if (options.factLedgerContext !== undefined) {
      options.modelSurface.appendSnapshot('fact_ledger', options.factLedgerContext || null)
    }
    const activeSkillSources = new Set((options.activatedSkills ?? []).map(skill => `activated_skill:${skill.id}`))
    for (const source of options.modelSurface.getSnapshotSources()) {
      if (source.startsWith('activated_skill:') && !activeSkillSources.has(source)) {
        options.modelSurface.appendSnapshot(source, null)
      }
    }
    for (const skill of options.activatedSkills ?? []) {
      options.modelSurface.appendSnapshot(`activated_skill:${skill.id}`, skill.content)
    }
    if (options.preservedFilesContext) {
      options.modelSurface.appendSnapshot('compaction_files', options.preservedFilesContext)
    }
    // While prompt cache is warm, retain exact previously sent tool results until
    // explicit compaction or cold-cache TTL expiry so follow-ups keep their prefix.
    if (options.supportsVision) options.modelSurface.enforceImageBudget()
    return {
      turns: options.modelSurface.projectTurns(),
      state: options.modelSurface.getState(),
    }
  }

  get lastModelExchangeAt(): number {
    return this.lastModelResponseTimestamp
  }

  recordModelResponseTimestamp(timestamp = this.now()): void {
    this.lastModelResponseTimestamp = timestamp
  }

  isPromptCacheWarm(now = this.now(), ttlOptions?: CacheTtlCheckOptions): boolean {
    if (this.lastModelResponseTimestamp <= 0) return false
    const windowMs = resolveWarmPromptCacheWindowMs(ttlOptions)
    return (now - this.lastModelResponseTimestamp) <= windowMs
  }

  shouldColdCachePrune(now = this.now(), ttlOptions?: CacheTtlCheckOptions): boolean {
    return this.lastModelResponseTimestamp > 0
      && (now - this.lastModelResponseTimestamp) >= resolveProviderCacheTtlMs(ttlOptions)
  }

  recordModelSummaryOutcome(succeeded: boolean): void {
    if (succeeded) {
      this.consecutiveModelSummaryFailures = 0
    } else {
      this.consecutiveModelSummaryFailures += 1
    }
  }

  isModelSummaryCircuitOpen(): boolean {
    return this.consecutiveModelSummaryFailures >= MAX_CONSECUTIVE_COMPACTION_FAILURES
  }

  getSpeculativeArtifact(): SpeculativeCompactionArtifact | null {
    return this.speculativeArtifact
  }

  setSpeculativeArtifact(artifact: SpeculativeCompactionArtifact | null): void {
    this.speculativeArtifact = artifact
  }

  consumeMatchingSpeculativeArtifact(
    startMessageId: string,
    oldTurns: readonly AgentTurn[],
  ): SpeculativeCompactionArtifact | null {
    const candidate = this.speculativeArtifact
    if (!candidate) return null
    if (candidate.startMessageId !== startMessageId) {
      this.speculativeArtifact = null
      return null
    }
    if (candidate.coveredTurnIds.length === 0 || candidate.coveredTurnIds.length > oldTurns.length) {
      return null
    }
    for (let i = 0; i < candidate.coveredTurnIds.length; i += 1) {
      if (oldTurns[i]?.id !== candidate.coveredTurnIds[i]) {
        this.speculativeArtifact = null
        return null
      }
    }
    this.speculativeArtifact = null
    return candidate
  }

  isSpeculativeCompactionRunning(): boolean {
    return this.speculativePromise !== null
  }

  runSpeculativeCompaction(task: (signal: AbortSignal) => Promise<void>): void {
    if (this.speculativePromise || this.isCompacting()) return
    const controller = new AbortController()
    this.speculativeAbortController = controller
    const p = task(controller.signal)
      .catch(() => undefined)
      .finally(() => {
        if (this.speculativePromise === p) {
          this.speculativePromise = null
          this.speculativeAbortController = null
        }
      })
    this.speculativePromise = p
  }

  cancelSpeculativeCompaction(): void {
    this.speculativeAbortController?.abort()
    this.speculativeAbortController = null
    this.speculativePromise = null
  }

  private pruneReservoir(countTurnChars: (turn: AgentTurn) => number): void {
    const maxEntries = 24
    const maxChars = 2_500_000
    const entries = this.stateProvider.getContextReservoir()
      .slice()
      .sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0))
    const kept: ContextReservoirEntry[] = []
    let totalChars = 0
    for (const entry of entries) {
      const chars = entry.originalCharCount || entry.turns.reduce((sum, turn) => sum + countTurnChars(turn), 0)
      if (kept.length >= maxEntries || totalChars + chars > maxChars) continue
      kept.push(entry)
      totalChars += chars
    }
    this.stateProvider.setContextReservoir(kept.sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0)))
  }

  getCompactionState(): ContextCompactionState | null {
    const persisted = this.stateProvider.getContextCompactionState?.()
    const state = persisted ?? this.compactionState
    return state ? { ...state } : null
  }

  setCompactionState(state: ContextCompactionState | null): void {
    this.compactionState = state ? { ...state } : null
    this.stateProvider.setContextCompactionState?.(state ? { ...state } : null)
    this.forceCompactionBeforeNextCall = state?.phase === 'interrupted' && state.recoverable
  }

  async runCompaction(operation: () => Promise<boolean>): Promise<boolean> {
    if (this.compactionPromise) return this.compactionPromise
    const promise = operation()
    this.compactionPromise = promise
    try {
      return await promise
    } finally {
      if (this.compactionPromise === promise) this.compactionPromise = null
    }
  }

  beginCompaction(
    initialState: ContextCompactionState,
    linkOperation?: (controller: AbortController) => () => void,
  ): ContextCompactionScope {
    this.compactionAbortController = new AbortController()
    const unlinkOperation = linkOperation?.(this.compactionAbortController) ?? (() => undefined)
    this.compactionState = { ...initialState }
    this.stateProvider.setContextCompactionState?.({ ...initialState })
    try {
      this.options.onCompactionEvent?.('context:compaction_started', { ...initialState })
    } catch (error) {
      unlinkOperation()
      this.compactionAbortController = null
      this.setCompactionState({ ...initialState, phase: 'failed', error: error instanceof Error ? error.message : String(error) })
      throw error
    }
    this.startHeartbeat()
    return {
      signal: this.compactionAbortController.signal,
      close: () => {
        unlinkOperation()
        this.stopHeartbeat()
        this.compactionAbortController = null
      },
    }
  }

  updateCompactionState(
    phase: ContextCompactionState['phase'],
    patch: Partial<ContextCompactionState>,
    eventType: ContextCompactionEventType,
    beforePublish?: (state: ContextCompactionState) => void,
  ): void {
    const current = this.compactionState
    if (!current) return
    const updatedAt = this.now()
    const next: ContextCompactionState = {
      ...current,
      ...patch,
      phase,
      updatedAt,
      elapsedMs: Math.max(0, updatedAt - current.startedAt),
    }
    beforePublish?.(next)
    this.compactionState = next
    this.stateProvider.setContextCompactionState?.({ ...next })
    this.options.onCompactionEvent?.(eventType, { ...next })
  }

  abortCompaction(): void {
    this.compactionAbortController?.abort()
  }

  getCompactionSignal(): AbortSignal | undefined {
    return this.compactionAbortController?.signal
  }

  createCompactionAbortError(): Error & { aborted: boolean } {
    const error = new Error('Context compaction aborted') as Error & { aborted: boolean }
    error.aborted = true
    return error
  }

  resetSessionState(): void {
    this.cancelSpeculativeCompaction()
    this.speculativeArtifact = null
    this.consecutiveModelSummaryFailures = 0
    this.lastModelResponseTimestamp = 0
    this.setCompactionState(null)
    this.forceCompactionBeforeNextCall = false
    this.contextLimitRetry = false
    this.preparedTurnCount = 0
    this.pendingCompactionFiles = undefined
  }

  destroy(): void {
    this.cancelSpeculativeCompaction()
    this.speculativeArtifact = null
    this.compactionAbortController?.abort()
    if (this.compactionHeartbeat) clearInterval(this.compactionHeartbeat)
    this.compactionHeartbeat = null
    this.compactionAbortController = null
    // runCompaction releases ownership when the cancelled operation actually settles.
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.compactionHeartbeat = setInterval(() => {
      const phase = this.compactionState?.phase
      if (!phase || ['completed', 'interrupted', 'failed'].includes(phase)) return
      this.updateCompactionState(phase, {}, 'context:compaction_progress')
    }, this.heartbeatMs)
  }

  private stopHeartbeat(): void {
    if (this.compactionHeartbeat) clearInterval(this.compactionHeartbeat)
    this.compactionHeartbeat = null
  }

  get compressionPreparedTurnCount(): number {
    return this.preparedTurnCount
  }

  set compressionPreparedTurnCount(value: number) {
    this.preparedTurnCount = value
  }

  get forceContextCompactionBeforeNextCall(): boolean {
    return this.forceCompactionBeforeNextCall
  }

  set forceContextCompactionBeforeNextCall(value: boolean) {
    this.forceCompactionBeforeNextCall = value
  }

  get contextLimitRetryInProgress(): boolean {
    return this.contextLimitRetry
  }

  set contextLimitRetryInProgress(value: boolean) {
    this.contextLimitRetry = value
  }

  get contextCompactionState(): ContextCompactionState | null {
    return this.compactionState
  }

  set contextCompactionState(state: ContextCompactionState | null) {
    this.compactionState = state
  }

  get contextCompactionPromise(): Promise<boolean> | null {
    return this.compactionPromise
  }

  set contextCompactionPromise(promise: Promise<boolean> | null) {
    this.compactionPromise = promise
  }

  get contextCompactionAbortController(): AbortController | null {
    return this.compactionAbortController
  }

  set contextCompactionAbortController(controller: AbortController | null) {
    this.compactionAbortController = controller
  }

  get contextCompactionHeartbeat(): ReturnType<typeof setInterval> | null {
    return this.compactionHeartbeat
  }

  set contextCompactionHeartbeat(heartbeat: ReturnType<typeof setInterval> | null) {
    this.compactionHeartbeat = heartbeat
  }
}
