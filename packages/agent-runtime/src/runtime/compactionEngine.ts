import { randomUUID } from 'node:crypto'
import type {
  AgentConfig,
  AgentRunPhase,
  AgentRunState,
  AgentSession,
  AgentTool,
  AgentTurn,
  ToolCall,
  ToolResult,
} from '@fluxos/contracts/agentTypes'
import { redactComputerSegment } from '@fluxos/contracts/computerPrivacy'
import type { HookEventName } from '@fluxos/contracts/hookTypes'
import type {
  AgentStateProvider,
  APIConfig,
  APIModel,
  ContextCompactionCommit,
  ContextHandoff,
  ContextHandoffFacts,
  ContextReservoirEntry,
  ContextSegment,
} from '@fluxos/contracts/stateTypes'
import type { RequestOptions, Result, ToolExecutor } from '@fluxos/contracts/toolExecutor'
import { toolResultExecutionStatus } from '@fluxos/contracts/toolResultData'
import type { HookEngine } from '@fluxos/extensions/hooks/hookEngine'
import { countContextTextTokens } from '@fluxos/models/contextBudgetTokens'
import { orderProtocolsWithCache, recordWorkingProtocol } from '@fluxos/models/endpointCapabilityCache'
import {
  formatProtocolFailure,
  ModelProtocolRequestError,
  planModelProtocols,
  shouldFallbackProtocol,
  toProtocolAttempt,
  type ModelProtocol,
  type ModelProtocolAttempt,
} from '@fluxos/models/modelProtocol'
import { getModelProviderAdapter } from '@fluxos/models/modelProvider'
import { modelSurfaceSnapshotAnchor, type ModelSurface } from '@fluxos/models/modelSurface'
import { estimateFastTextTokens } from '@fluxos/models/tokenCounter'
import type { CacheMonitor } from '../cacheMonitor'
import {
  buildContextHandoff,
  buildContinuationEvidence,
  buildContinuationSummaryAnchors,
  buildContinuationSummaryPrompt,
  buildDeterministicContinuationSummary,
  buildWarmPrefixContinuationSummaryPrompt,
  collectContinuationHandoffFacts,
  CONTINUATION_SUMMARY_SYSTEM_PROMPT,
  continuationSummaryTokenBudget,
  escapeXml,
  validateContinuationSummary,
  type ContinuationWorkspaceSnapshot,
} from '../contextCompaction'
import { planContextCompaction, projectTurnsForModelContext } from '../contextCompactionBoundary'
import type { ContextManager } from '../contextManager'
import { autoCompactThreshold, resolveContextPolicyProfile, speculativeCompactThreshold } from '../contextPolicy'
import { renderFactLedgerSnapshot, type FactLedgerSnapshot } from '../factLedger'
import type { TaskManager } from '../taskManager'
import {
  MICRO_COMPACT_HIGH_WATER_RATIO,
  type AgentContextCoordinator,
  type PreservedContextFile,
} from './agentContextCoordinator'
import type { ObservedFileRegistry } from './observedFileRegistry'
import { createAgentRunInterruption, type AgentRunControl } from './runControl'
import type { ToolCallLifecycle } from './toolCallLifecycle'
import { isWorkspaceRelativeFile, observeWorkspaceFileVersions } from './workspaceFileVersions'

const CONTEXT_COMPACTION_REQUEST_TIMEOUT_MS = 45_000

export interface WarmRequestPrefix {
  protocol: ModelProtocol
  body: Record<string, unknown>
  model?: string
  baseUrl?: string
  capturedAt: number
  capturedTurnIds: Set<string>
}

export interface CompactionEngineHost {
  getConfig(): AgentConfig
  getSession(): AgentSession
  getStateProvider(): AgentStateProvider
  getToolExecutor(): ToolExecutor
  getContextCoordinator(): AgentContextCoordinator
  getContextManager(): ContextManager
  getModelSurface(): ModelSurface
  getCacheMonitor(): CacheMonitor
  getTaskManager(): TaskManager
  getToolCallLifecycle(): ToolCallLifecycle
  getObservedFiles(): ObservedFileRegistry
  getRunControl(): AgentRunControl
  getHookEngine(): HookEngine | null
  hasHookRulesForEvent(event: HookEventName): boolean
  isDestroyed(): boolean
  isPartOfActiveRun(): boolean
  getCurrentRunId(): string | null
  getPendingColdCachePrune(): boolean
  setPendingColdCachePrune(value: boolean): void
  getCachedGitStatus(): string | null
  isGitEnabled(): boolean
  refreshGitStatus(): Promise<void>
  maybeRefreshWorkspaceMemory(signal?: AbortSignal): Promise<void>
  getWorkspaceMemoryText(): string | null
  countTurnChars(turn: AgentTurn): number
  getFactLedgerSnapshot(): FactLedgerSnapshot
  buildWorkExecutionContext(): string
  resolveToolDefinition(name: string): AgentTool | undefined
  validateToolCall(toolCall: ToolCall, tool: AgentTool): ToolResult | undefined
  collectContinuationWorkspaceSnapshot(signal?: AbortSignal): Promise<ContinuationWorkspaceSnapshot>
  generateContinuationSummary(
    oldTurns: AgentTurn[],
    recentTurns: AgentTurn[],
    workspace: ContinuationWorkspaceSnapshot,
    previousHandoff: ContextHandoff | null,
    facts: ContextHandoffFacts,
    customInstructions?: string,
  ): Promise<{ text: string; source: 'model' | 'deterministic' }>
  requestContinuationSummary(
    config: APIConfig,
    prompts: string | { cold: string; warm: string | ((entry: WarmRequestPrefix) => string) },
    maxTokens: number,
  ): Promise<string>
  sendCompactionAttempt(
    requestId: string,
    protocol: ModelProtocol,
    config: APIConfig,
    url: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
    options: RequestOptions,
    purpose?: 'compaction' | 'memory',
  ): Promise<Result<string>>
  commitContextCheckpoint(commit: ContextCompactionCommit): void
  setRunState(phase: AgentRunPhase, options?: Pick<AgentRunState, 'detail' | 'activeTool' | 'recoverable'>): void
  emitNotification(message: string, level: 'info' | 'success' | 'warning' | 'error'): void
  emitSegmentCreated(segment: ContextSegment): void
}

export class CompactionEngine {
  readonly warmRequestPrefixes = new Map<ModelProtocol, WarmRequestPrefix>()

  constructor(private readonly host: CompactionEngineHost) {}

  isContextLimitError(message: string): boolean {
    return /context (?:window|length|limit)|maximum context|prompt is too long|input length .*max_tokens.*context limit|tokens?\s*>\s*\d+/i.test(message)
  }

  currentContextWindowSettings(): { contextWindow: number; maxOutputTokens: number } {
    const stateProvider = this.host.getStateProvider()
    const config = this.host.getConfig()
    const activeConfig = stateProvider.getActiveConfig()
    const activeModel = stateProvider.getActiveModel()
    return {
      contextWindow: activeModel?.contextWindow || activeConfig?.contextWindow || config.contextWindow || 200_000,
      maxOutputTokens: config.maxTokens || activeModel?.maxTokens || activeConfig?.maxTokens || 4096,
    }
  }

  providerContextTokens(): number {
    const usage = this.host.getContextManager().getCurrentContextUsage()
    if (usage.source !== 'provider' || typeof usage.input !== 'number' || usage.input <= 0) {
      return 0
    }
    return typeof usage.total === 'number' && usage.total > 0
      ? usage.total
      : usage.input + Math.max(0, usage.output ?? 0)
  }

  estimateTurnFastTokens(turn: AgentTurn): number {
    let sum = estimateFastTextTokens(turn.content) + 4
    for (const tc of turn.toolCalls ?? []) {
      sum += estimateFastTextTokens(tc.name) + estimateFastTextTokens(JSON.stringify(tc.arguments ?? {}))
    }
    for (const tr of turn.toolResults ?? []) {
      sum += estimateFastTextTokens(tr.output)
    }
    return sum
  }

  shouldCompactFromLocalSize(): boolean {
    const settings = this.currentContextWindowSettings()
    const estimatedTokens = this.host.getSession().turns.reduce((total, turn) => {
      if (total >= Number.MAX_SAFE_INTEGER) return total
      return total + this.estimateTurnFastTokens(turn)
    }, 0)
    return estimatedTokens >= autoCompactThreshold(settings.contextWindow, settings.maxOutputTokens, this.host.getConfig().contextPolicy)
  }

  async shouldCompactFromProviderUsage(): Promise<boolean> {
    const providerTokens = await this.currentContextTokensWithTokenizerTail()
    if (providerTokens <= 0 || !Number.isFinite(providerTokens)) return false
    const settings = this.currentContextWindowSettings()
    return providerTokens >= autoCompactThreshold(settings.contextWindow, settings.maxOutputTokens, this.host.getConfig().contextPolicy)
  }

  private findLastProviderUsageTurnIndex(): number {
    const turns = this.host.getSession().turns
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const tokens = turns[index]?.metadata?.tokens
      if (tokens?.source === 'provider' || typeof tokens?.input === 'number') {
        return index
      }
    }
    return -1
  }

  async currentContextTokensWithTokenizerTail(): Promise<number> {
    const providerTokens = this.providerContextTokens()
    if (providerTokens <= 0) return 0
    const turns = this.host.getSession().turns
    const lastUsageIndex = this.findLastProviderUsageTurnIndex()
    if (lastUsageIndex < 0 || lastUsageIndex >= turns.length - 1) {
      return providerTokens
    }
    const tailTurns = turns.slice(lastUsageIndex + 1)
    const signal = this.host.getRunControl().getOperationSignal()
    const [tailCount] = await countContextTextTokens([JSON.stringify(tailTurns)], signal)
    signal?.throwIfAborted()
    return providerTokens + tailCount!
  }

  async prepareContextWindow(): Promise<void> {
    const coord = this.host.getContextCoordinator()
    const session = this.host.getSession()
    if (coord.forceContextCompactionBeforeNextCall) {
      coord.forceContextCompactionBeforeNextCall = false
      await this.ensureContextWindow(true)
      coord.compressionPreparedTurnCount = session.turns.length
      return
    }

    const currentTurnCount = session.turns.length
    if (currentTurnCount === coord.compressionPreparedTurnCount) return
    const providerTokens = await this.currentContextTokensWithTokenizerTail()
    const settings = this.currentContextWindowSettings()
    const config = this.host.getConfig()
    const hardThreshold = autoCompactThreshold(settings.contextWindow, settings.maxOutputTokens, config.contextPolicy)
    const activeConfig = this.host.getStateProvider().getActiveConfig()
    const cacheTtlOptions = {
      provider: activeConfig?.provider,
      cacheTtl: (activeConfig as { cacheTtl?: '5m' | '1h' } | undefined)?.cacheTtl,
    }
    if ((providerTokens > 0 && providerTokens >= hardThreshold) || this.shouldCompactFromLocalSize()) {
      await this.ensureContextWindow(true)
    } else if (
      providerTokens > 0
      && providerTokens >= speculativeCompactThreshold(settings.contextWindow, settings.maxOutputTokens, config.contextPolicy)
      && coord.isPromptCacheWarm(undefined, cacheTtlOptions)
    ) {
      this.maybeStartSpeculativeCompaction()
    }
    coord.compressionPreparedTurnCount = session.turns.length
  }

  maybeStartSpeculativeCompaction(): void {
    const coord = this.host.getContextCoordinator()
    if (
      coord.isSpeculativeCompactionRunning()
      || coord.isCompacting()
      || coord.isModelSummaryCircuitOpen()
    ) {
      return
    }
    const stateProvider = this.host.getStateProvider()
    const activeConfig = stateProvider.getActiveConfig()
    if (!activeConfig?.apiKey) return
    const keepRecent = resolveContextPolicyProfile(this.host.getConfig().contextPolicy).keepRecentTurns
    const plan = planContextCompaction({
      turns: this.host.getSession().turns,
      keepRecent,
      segments: stateProvider.getContextSegments(),
      countTurnChars: turn => this.host.countTurnChars(turn),
    })
    if (!plan || plan.existingSegment) return
    const existingSpeculative = coord.getSpeculativeArtifact()
    if (
      existingSpeculative
      && existingSpeculative.startMessageId === plan.startMessageId
      && existingSpeculative.endMessageId === plan.endMessageId
    ) {
      return
    }

    const oldTurnsSnapshot = structuredClone(plan.oldTurns)
    const recentTurnsSnapshot = structuredClone(plan.recentTurns)
    const { startMessageId, endMessageId, originalCharCount } = plan

    coord.runSpeculativeCompaction(async signal => {
      const previousHandoff = this.getLatestContextHandoff()
      const workspace = await this.host.collectContinuationWorkspaceSnapshot(signal)
      if (signal.aborted || this.host.isDestroyed()) return
      const facts = collectContinuationHandoffFacts(oldTurnsSnapshot, recentTurnsSnapshot, workspace, previousHandoff?.facts)
      const summaryResult = await this.host.generateContinuationSummary(
        oldTurnsSnapshot,
        recentTurnsSnapshot,
        workspace,
        previousHandoff,
        facts,
      )
      if (signal.aborted || this.host.isDestroyed() || summaryResult.source !== 'model') return
      const segment: ContextSegment = {
        startMessageId,
        endMessageId,
        summary: summaryResult.text,
        isModelGenerated: true,
        kind: 'compact',
        originalCharCount,
        isValid: true,
        createdAt: Date.now(),
        coveredTurnIds: oldTurnsSnapshot.map(turn => turn.id),
        handoff: buildContextHandoff({
          oldTurns: oldTurnsSnapshot,
          recentTurns: recentTurnsSnapshot,
          workspace,
          previous: previousHandoff,
          modelSummary: summaryResult.text,
          startMessageId,
          endMessageId,
          source: 'compact',
          summarySource: 'model',
          facts,
        }),
      }
      const preservedFiles = coord.collectPreservedFiles(oldTurnsSnapshot)
      coord.setSpeculativeArtifact({
        startMessageId,
        endMessageId,
        coveredTurnIds: oldTurnsSnapshot.map(turn => turn.id),
        segment,
        preservedFiles,
        createdAt: Date.now(),
      })
    })
  }

  async ensureContextWindow(force = false): Promise<void> {
    if (!force) return
    const activeConfig = this.host.getStateProvider().getActiveConfig()
    if (activeConfig?.apiKey && this.host.getContextManager().getCurrentContextUsage().source === 'provider') {
      this.host.emitNotification(
        'Context usage is high; compacting older conversation before the next model call.',
        'info',
      )
    }
    await this.performContextCompaction('compact')
  }

  async performContextCompaction(source: ContextReservoirEntry['source']): Promise<boolean> {
    return this.host.getContextCoordinator().runCompaction(() =>
      this.performContextCompactionInternal(source, this.host.isPartOfActiveRun()),
    )
  }

  async performContextCompactionInternal(
    source: ContextReservoirEntry['source'],
    partOfRun: boolean,
  ): Promise<boolean> {
    const config = this.host.getConfig()
    const session = this.host.getSession()
    const stateProvider = this.host.getStateProvider()
    const coord = this.host.getContextCoordinator()
    const modelSurface = this.host.getModelSurface()
    const runControl = this.host.getRunControl()

    const keepRecent = resolveContextPolicyProfile(config.contextPolicy).keepRecentTurns
    const plan = planContextCompaction({
      turns: session.turns,
      keepRecent,
      segments: stateProvider.getContextSegments(),
      countTurnChars: turn => this.host.countTurnChars(turn),
    })
    if (!plan) return false
    coord.cancelSpeculativeCompaction()
    modelSurface.flushSnapshots()
    let {
      oldTurns,
      recentTurns,
      startMessageId,
      endMessageId,
      originalCharCount,
      existingSegment,
    } = plan

    const compactionId = `context-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    let preCompactInstructions: string | undefined
    if (this.host.hasHookRulesForEvent('PreCompact')) {
      try {
        const preCompact = await this.host.getHookEngine()!.evaluate({
          event: 'PreCompact',
          timestamp: Date.now(),
          sessionId: session.id,
          conversationId: config.conversationId,
          workspacePath: config.workspacePath,
          mode: config.mode,
          metadata: { compactionId, source, oldTurnCount: oldTurns.length },
        }, { signal: partOfRun ? runControl.getOperationSignal() : undefined })
        if (preCompact.decision === 'block' || preCompact.decision === 'deny' || preCompact.stopped) {
          return false
        }
        if (preCompact.additionalContext?.trim()) {
          preCompactInstructions = preCompact.additionalContext.trim()
        }
      } catch {
        // Non-fatal lifecycle hook evaluation
      }
    }

    const speculativeHit = !existingSegment && !preCompactInstructions
      ? coord.consumeMatchingSpeculativeArtifact(startMessageId, oldTurns)
      : null
    let speculativePreservedFiles: PreservedContextFile[] | undefined
    if (speculativeHit) {
      const coveredLen = speculativeHit.coveredTurnIds.length
      if (coveredLen < oldTurns.length) {
        const extraTail = oldTurns.slice(coveredLen)
        oldTurns = oldTurns.slice(0, coveredLen)
        recentTurns = [...extraTail, ...recentTurns]
        endMessageId = speculativeHit.endMessageId
        originalCharCount = oldTurns.reduce((sum, turn) => sum + this.host.countTurnChars(turn), 0)
      }
      existingSegment = speculativeHit.segment
      speculativePreservedFiles = speculativeHit.preservedFiles
    }

    const startedAt = Date.now()
    const scope = coord.beginCompaction({
      id: compactionId,
      phase: 'started',
      source,
      startedAt,
      updatedAt: startedAt,
      elapsedMs: 0,
      startMessageId,
      endMessageId,
      oldTurnCount: oldTurns.length,
      originalCharCount,
      progress: 0,
      recoverable: true,
    }, partOfRun ? controller => runControl.linkOperation(controller) : undefined)
    const signal = scope.signal
    let committed = false
    try {
      if (partOfRun) this.host.setRunState('compacting', { detail: 'Preparing a durable context handoff' })
      coord.updateCompactionState('summarizing', {
        progress: 0.12,
        detail: existingSegment && !preCompactInstructions ? 'Restoring the previous handoff' : 'Summarizing older turns',
      }, 'context:compaction_summarizing')
      const previousHandoff = this.getLatestContextHandoff()
      const workspace = await this.host.collectContinuationWorkspaceSnapshot(signal)
      if (signal.aborted) throw coord.createCompactionAbortError()
      const facts = collectContinuationHandoffFacts(oldTurns, recentTurns, workspace, previousHandoff?.facts)
      const summaryResult = existingSegment && !preCompactInstructions
        ? { text: existingSegment.summary, source: 'reused' as const }
        : await this.host.generateContinuationSummary(oldTurns, recentTurns, workspace, previousHandoff, facts, preCompactInstructions)
      if (signal.aborted) throw coord.createCompactionAbortError()
      if (summaryResult.source === 'deterministic') {
        coord.updateCompactionState('fallback', {
          progress: 0.58,
          summarySource: summaryResult.source,
          detail: 'Model summary unavailable; using deterministic handoff',
        }, 'context:compaction_fallback')
      }

      const nextSegment: ContextSegment = existingSegment?.handoff && !preCompactInstructions ? existingSegment : {
        startMessageId,
        endMessageId,
        summary: summaryResult.text,
        isModelGenerated: summaryResult.source === 'model',
        kind: 'compact',
        originalCharCount,
        isValid: true,
        createdAt: Date.now(),
        ...existingSegment,
        coveredTurnIds: oldTurns.map(turn => turn.id),
        handoff: buildContextHandoff({
          oldTurns,
          recentTurns,
          workspace,
          previous: previousHandoff,
          modelSummary: summaryResult.text,
          startMessageId,
          endMessageId,
          source,
          summarySource: summaryResult.source,
          facts,
        }),
      }

      coord.updateCompactionState('committing', {
        progress: 0.72,
        summarySource: summaryResult.source,
        detail: 'Writing the compacted context checkpoint',
      }, 'context:compaction_committing')
      if (signal.aborted) throw coord.createCompactionAbortError()

      const activeTurns = [...session.turns.filter(turn => turn.role === 'system'), ...recentTurns]
      const preservedFiles = speculativePreservedFiles ?? coord.collectPreservedFiles(oldTurns)
      const recordedSegment = redactComputerSegment(nextSegment, oldTurns)
      coord.updateCompactionState('completed', {
        progress: 1,
        summarySource: summaryResult.source,
        detail: 'Context handoff committed; original turns remain in history',
        recoverable: false,
      }, 'context:compaction_completed', state => {
        this.host.commitContextCheckpoint({
          state,
          segment: recordedSegment,
          snapshotAnchor: modelSurfaceSnapshotAnchor(activeTurns),
          runId: partOfRun ? this.host.getCurrentRunId() ?? undefined : undefined,
        })
        committed = true
        if (existingSegment !== nextSegment) {
          stateProvider.setContextSegments(stateProvider.getContextSegments().map(segment =>
            segment.startMessageId === startMessageId && segment.endMessageId === endMessageId ? nextSegment : segment,
          ).concat(existingSegment ? [] : [nextSegment]))
        }
        coord.addReservoirEntry(
          startMessageId,
          endMessageId,
          oldTurns,
          source,
          turn => this.host.countTurnChars(turn),
          originalCharCount,
        )
        coord.pendingCompactionFiles = preservedFiles.length
          ? { compactionId: state.id, files: preservedFiles }
          : undefined
        session.turns = activeTurns
        modelSurface.replaceConversationTurns(activeTurns, 'context_compaction')
        this.host.getToolCallLifecycle().invalidateReadResults()
        this.host.getObservedFiles().retainPreservedFiles(preservedFiles, config.workspacePath)
        session.modelSurface = modelSurface.getState()
        this.host.getContextManager().reset()
        this.host.getCacheMonitor().resetBaseline()
        this.warmRequestPrefixes.clear()
      })
      if (existingSegment !== nextSegment) this.host.emitSegmentCreated(recordedSegment)
      if (this.host.hasHookRulesForEvent('PostCompact')) {
        try {
          await this.host.getHookEngine()!.evaluate({
            event: 'PostCompact',
            timestamp: Date.now(),
            sessionId: session.id,
            conversationId: config.conversationId,
            workspacePath: config.workspacePath,
            mode: config.mode,
            metadata: {
              compactionId,
              source,
              summarySource: summaryResult.source,
              compact_summary: nextSegment.summary,
            },
          }, { signal })
        } catch {
          // Non-fatal lifecycle hook evaluation
        }
      }
      if (partOfRun) this.host.setRunState('thinking', { detail: 'Continuing after context compaction' })
      return true
    } catch (error) {
      if (committed) throw error
      const interrupted = signal.aborted || (error as { aborted?: boolean })?.aborted === true
      const paused = runControl.isPauseSignal(signal) || runControl.isPauseInterruption(error)
      const message = error instanceof Error ? error.message : String(error)
      coord.updateCompactionState(interrupted ? 'interrupted' : 'failed', {
        detail: interrupted ? 'Compaction interrupted; original turns were preserved' : 'Compaction failed; retry is available',
        error: interrupted ? undefined : message.slice(0, 500),
        recoverable: true,
      }, interrupted ? 'context:compaction_interrupted' : 'context:compaction_failed')
      if (interrupted && partOfRun && !paused) {
        this.host.setRunState('aborting', { detail: 'Context compaction interrupted; original turns preserved' })
      }
      if (paused) throw signal.reason instanceof Error ? signal.reason : createAgentRunInterruption('pause')
      if (interrupted) throw coord.createCompactionAbortError()
      throw error
    } finally {
      scope.close()
    }
  }

  getLatestContextHandoff(): ContextHandoff | null {
    return this.host.getStateProvider().getContextSegments()
      .filter(segment => segment.isValid && segment.handoff)
      .sort((a, b) => (b.handoff?.createdAt ?? b.createdAt ?? 0) - (a.handoff?.createdAt ?? a.createdAt ?? 0))[0]?.handoff ?? null
  }

  async collectContinuationWorkspaceSnapshot(signal?: AbortSignal): Promise<ContinuationWorkspaceSnapshot> {
    const workspacePath = this.host.getConfig().workspacePath || ''
    await Promise.all([
      this.host.maybeRefreshWorkspaceMemory(signal),
      this.host.isGitEnabled() ? this.host.refreshGitStatus() : Promise.resolve(),
    ])
    const taskManager = this.host.getTaskManager()
    return {
      workspacePath,
      gitStatus: this.host.getCachedGitStatus(),
      workspaceMemory: this.host.getWorkspaceMemoryText(),
      taskTree: taskManager.getFullTree(),
      activeTask: taskManager.getActiveTaskContext(),
    }
  }

  async generateContinuationSummary(
    oldTurns: AgentTurn[],
    recentTurns: AgentTurn[],
    workspace: ContinuationWorkspaceSnapshot,
    previousHandoff: ContextHandoff | null,
    facts: ContextHandoffFacts,
    customInstructions?: string,
  ): Promise<{ text: string; source: 'model' | 'deterministic' }> {
    const coord = this.host.getContextCoordinator()
    const config = this.host.getConfig()
    const activeConfig = this.host.getStateProvider().getActiveConfig()
    const effectiveFacts: ContextHandoffFacts = customInstructions
      ? {
          ...facts,
          decisions: [
            ...facts.decisions,
            {
              toolCallId: 'pre-compact-hook',
              question: 'PreCompact custom preservation instructions',
              answer: customInstructions,
            },
          ],
        }
      : facts
    const deterministic = (): { text: string; source: 'deterministic' } => ({
      text: buildDeterministicContinuationSummary(effectiveFacts, previousHandoff?.modelSummary, {
        turns: [...oldTurns, ...recentTurns],
        previousHandoff,
        currentRunId: this.host.getCurrentRunId(),
      }),
      source: 'deterministic',
    })

    if (!activeConfig || !activeConfig.apiKey || coord.isModelSummaryCircuitOpen()) {
      return deterministic()
    }

    const evidence = buildContinuationEvidence(oldTurns, recentTurns, workspace, previousHandoff)
    const anchors = buildContinuationSummaryAnchors(effectiveFacts)
    const customBlock = customInstructions
      ? `\n\n<custom_compaction_instructions>\n${customInstructions}\n</custom_compaction_instructions>`
      : ''
    const summaryMaxTokens = continuationSummaryTokenBudget(
      evidence.length + customBlock.length,
      config.contextPolicy,
      config.contextPolicy === 'qualityFirst' ? 8_000 : 6_000,
    )

    const allCompactionTurns = [...oldTurns, ...recentTurns]
    const buildTailTurnsForWarmPrefix = (capturedTurnIds: ReadonlySet<string>): string | undefined => {
      const missingTurns = allCompactionTurns.filter(turn => !capturedTurnIds.has(turn.id))
      if (missingTurns.length === 0) return undefined
      return missingTurns.slice(-12).map(turn => {
        const toolSummary = turn.toolCalls?.length
          ? ` [tools: ${turn.toolCalls.map(tc => tc.name).join(', ')}]`
          : turn.toolResults?.length
            ? ` [results: ${turn.toolResults.map(tr => `${tr.name}:${tr.isError ? 'err' : 'ok'}`).join(', ')}]`
            : ''
        const text = (turn.content || '').slice(0, 1_500)
        return `[${turn.role}:${turn.id}]${toolSummary} ${text}`.trim()
      }).join('\n')
    }

    try {
      const firstCandidate = await this.host.requestContinuationSummary(
        activeConfig,
        {
          cold: `${buildContinuationSummaryPrompt(evidence)}${customBlock}`,
          warm: warmEntry => `${buildWarmPrefixContinuationSummaryPrompt(workspace, anchors, {
            previousHandoff,
            tailTurnsText: buildTailTurnsForWarmPrefix(warmEntry.capturedTurnIds),
          })}${customBlock}`,
        },
        summaryMaxTokens,
      )
      let validation = validateContinuationSummary(firstCandidate, anchors)
      if (!validation.valid) {
        const repairText = `${firstCandidate.slice(0, 20_000)}\nMissing requirements: ${validation.missing.join(', ')}`
        const repaired = await this.host.requestContinuationSummary(
          activeConfig,
          {
            cold: `${buildContinuationSummaryPrompt(evidence, repairText)}${customBlock}`,
            warm: warmEntry => `${buildWarmPrefixContinuationSummaryPrompt(workspace, anchors, {
              previousHandoff,
              repairText,
              tailTurnsText: buildTailTurnsForWarmPrefix(warmEntry.capturedTurnIds),
            })}${customBlock}`,
          },
          summaryMaxTokens,
        )
        validation = validateContinuationSummary(repaired, anchors)
      }
      if (validation.valid) {
        coord.recordModelSummaryOutcome(true)
        return { text: validation.text, source: 'model' }
      }
      coord.recordModelSummaryOutcome(false)
    } catch (error) {
      if (coord.getCompactionSignal()?.aborted || (error as { aborted?: boolean })?.aborted === true) {
        throw coord.createCompactionAbortError()
      }
      coord.recordModelSummaryOutcome(false)
      return deterministic()
    }
    return deterministic()
  }

  getUsableWarmRequestPrefix(protocol: ModelProtocol, config: APIConfig): WarmRequestPrefix | undefined {
    const entry = this.warmRequestPrefixes.get(protocol)
    if (!entry) return undefined
    if (entry.model && config.defaultModel && entry.model !== config.defaultModel) return undefined
    if (entry.baseUrl && config.baseUrl && entry.baseUrl !== config.baseUrl) return undefined
    const cacheTtl = (config as { cacheTtl?: '5m' | '1h' }).cacheTtl
    const ttlMs = config.provider === 'anthropic'
      ? (cacheTtl === '1h' ? 60 * 60_000 : 5 * 60_000)
      : 30 * 60_000
    if (Date.now() - entry.capturedAt >= ttlMs) {
      this.warmRequestPrefixes.delete(protocol)
      return undefined
    }
    return entry
  }

  rememberWarmRequestPrefix(protocol: ModelProtocol, body: Record<string, unknown>, config?: APIConfig): void {
    const activeConfig = config ?? this.host.getStateProvider().getActiveConfig()
    this.warmRequestPrefixes.set(protocol, {
      protocol,
      body: structuredClone(body),
      model: activeConfig?.defaultModel,
      baseUrl: activeConfig?.baseUrl,
      capturedAt: Date.now(),
      capturedTurnIds: new Set(this.host.getSession().turns.filter(turn => turn.role !== 'system').map(turn => turn.id)),
    })
  }

  async requestContinuationSummary(
    config: APIConfig,
    prompts: string | { cold: string; warm: string | ((entry: WarmRequestPrefix) => string) },
    maxTokens: number,
  ): Promise<string> {
    const requestId = randomUUID()
    const protocols = orderProtocolsWithCache(
      config,
      planModelProtocols(
        config.provider,
        config.defaultModel,
        config.modelCapabilities?.supportedEndpoints,
        config.baseUrl,
      ),
    )
    const coord = this.host.getContextCoordinator()
    const runControl = this.host.getRunControl()
    const attempts: ModelProtocolAttempt[] = []
    for (const protocol of protocols) {
      const adapter = getModelProviderAdapter(protocol)
      const warmEntry = this.getUsableWarmRequestPrefix(protocol, config)
      const warmPrefix = warmEntry?.body
      const prompt = typeof prompts === 'string'
        ? prompts
        : (warmEntry
            ? (typeof prompts.warm === 'function' ? prompts.warm(warmEntry) : prompts.warm)
            : prompts.cold)
      const { url, headers, body } = adapter.prepareSummary({
        config,
        prompt,
        maxTokens,
        systemPrompt: CONTINUATION_SUMMARY_SYSTEM_PROMPT,
        warmPrefix,
      })

      const result = await this.host.sendCompactionAttempt(requestId, protocol, config, url, headers, body, {
        signal: coord.getCompactionSignal() || runControl.getRunSignal(),
        timeoutMs: CONTEXT_COMPACTION_REQUEST_TIMEOUT_MS,
      })
      if (result.success && result.data) {
        const text = adapter.readSummary(result.data).text
        if (text.trim()) {
          recordWorkingProtocol(config, protocol)
          return text
        }
        const shapeError = new ModelProtocolRequestError('Continuation summary response omitted text content', {
          protocol,
          url,
          kind: 'response_shape',
        })
        attempts.push(toProtocolAttempt(shapeError))
        continue
      }

      const error = new ModelProtocolRequestError(result.error || 'Continuation summary request failed', {
        protocol,
        url,
        status: result.status,
        retryAfterMs: result.retryAfterMs,
      })
      attempts.push(toProtocolAttempt(error))
      if (!shouldFallbackProtocol(error)) break
    }
    throw new Error(formatProtocolFailure(attempts))
  }

  async buildPreservedFilesContext(sourceFiles: PreservedContextFile[]): Promise<string> {
    const workspace = this.host.getConfig().workspacePath
    const readTool = this.host.resolveToolDefinition('read_file')
    if (!workspace || !readTool) return ''
    const files = sourceFiles.filter(({ path }) => isWorkspaceRelativeFile(workspace, path)
      && !this.host.validateToolCall({ id: 'compaction-file-evidence', name: 'read_file', arguments: { path } }, readTool))
    if (!files.length) return ''
    const signal = this.host.getRunControl().getOperationSignal()
    const versions = await observeWorkspaceFileVersions(
      this.host.getToolExecutor(),
      workspace,
      files.filter(file => file.sourceVersion).map(file => file.path),
      signal,
    )
    signal?.throwIfAborted()

    const currentReads = new Set<string>()
    for (const turn of this.host.getSession().turns) {
      for (const result of turn.toolResults ?? []) {
        if (result.retrieval?.operation !== 'read_file' || toolResultExecutionStatus(result) !== 'completed') continue
        for (const resource of result.retrieval.resources) {
          if (resource.sourceVersion && versions.get(resource.path) === resource.sourceVersion) currentReads.add(resource.path)
        }
      }
    }
    const parts: string[] = []
    for (const file of files) {
      if (currentReads.has(file.path)) continue
      const path = escapeXml(file.path).replaceAll('"', '&quot;')
      const version = versions.get(file.path)
      if (version && version === file.sourceVersion) {
        parts.push(`<file path="${path}" state="verified" source_version="${file.sourceVersion}">\n${escapeXml(file.content)}\n</file>`)
      } else {
        const state = version && file.sourceVersion ? 'changed' : 'unconfirmed'
        parts.push(`<file path="${path}" state="${state}">Earlier excerpt omitted. Use read_file to refresh the evidence.</file>`)
      }
    }
    return parts.length
      ? ['<recent_files>', 'File observations carried from before context compression. Verified excerpts matched at request preparation.', ...parts, '</recent_files>'].join('\n\n')
      : ''
  }

  prepareModelSurfaceForRequest(
    activeConfig: APIConfig,
    activeModel: APIModel | null,
    preservedFilesContext: string | undefined,
    activatedSkills?: Array<{ id: string; content: string }>,
  ): AgentTurn[] {
    const config = this.host.getConfig()
    const session = this.host.getSession()
    const coord = this.host.getContextCoordinator()
    const modelSurface = this.host.getModelSurface()
    const maxOutputTokens = config.maxTokens || activeModel?.maxTokens || 4096
    const contextWindow = activeModel?.contextWindow || activeConfig.contextWindow || config.contextWindow || 200_000
    const coldCacheTtlExpired = coord.shouldColdCachePrune(undefined, {
      provider: activeConfig.provider,
      cacheTtl: (activeConfig as { cacheTtl?: '5m' | '1h' }).cacheTtl,
    })
    const coldCachePrune = this.host.getPendingColdCachePrune() || coldCacheTtlExpired
    this.host.setPendingColdCachePrune(false)
    const hardThreshold = autoCompactThreshold(contextWindow, maxOutputTokens, config.contextPolicy)
    const highWaterMark = Math.floor(hardThreshold * MICRO_COMPACT_HIGH_WATER_RATIO)
    const measuredTokens = this.providerContextTokens()
    const estimatedTokens = measuredTokens > 0
      ? measuredTokens
      : session.turns.reduce((sum, turn) => sum + this.estimateTurnFastTokens(turn), 0)
    const highWaterMicroCompact = estimatedTokens >= highWaterMark
    const hasCompactedHistory = this.host.getStateProvider().getContextSegments().some(segment => segment.isValid)
    const factLedgerContext = renderFactLedgerSnapshot(this.host.getFactLedgerSnapshot(), { hasCompactedHistory })
    const prepared = coord.prepareModelSurface({
      modelSurface,
      candidateTurns: session.turns,
      workExecutionContext: this.host.buildWorkExecutionContext(),
      ...(factLedgerContext || modelSurface.getSnapshotSources().includes('fact_ledger')
        ? { factLedgerContext }
        : {}),
      activatedSkills,
      preservedFilesContext,
      currentRunId: this.host.getCurrentRunId() || undefined,
      supportsVision: activeConfig.modelCapabilities?.vision ?? activeModel?.supportsVision ?? false,
      coldCachePrune,
      microCompact: coldCachePrune || highWaterMicroCompact,
    })
    session.modelSurface = prepared.state
    return prepared.turns
  }

  buildApiMessages(
    systemPrompt: string,
    provider: 'openai' | 'anthropic',
    surfaceTurns: readonly AgentTurn[] = this.host.getModelSurface().projectTurns(),
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>>> {
    const config = this.host.getConfig()
    const stateProvider = this.host.getStateProvider()
    const activeConfig = stateProvider.getActiveConfig()
    const activeModel = stateProvider.getActiveModel()
    const maxOutputTokens = config.maxTokens || activeModel?.maxTokens || 4096
    const contextWindow = activeModel?.contextWindow || activeConfig?.contextWindow || config.contextWindow || 200_000
    const policyProfile = resolveContextPolicyProfile(config.contextPolicy)
    const candidateTurns = projectTurnsForModelContext(surfaceTurns)

    let contextSegments: ContextSegment[] | undefined
    const convId = config.conversationId || stateProvider.getConversationId()
    if (convId) {
      contextSegments = stateProvider.getContextSegments()
    }

    return this.host.getContextManager().buildMessages(
      candidateTurns,
      systemPrompt,
      contextWindow,
      provider,
      maxOutputTokens,
      contextSegments,
      policyProfile,
      activeModel?.id || activeConfig?.defaultModel,
      activeConfig?.modelCapabilities?.vision ?? activeModel?.supportsVision ?? false,
      signal,
    )
  }
}
