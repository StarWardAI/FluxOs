import { randomUUID } from 'node:crypto'
import {
  generateTurnId,
  type AgentConfig,
  type AgentMode,
  type AgentRunInterruption,
  type AgentRunPhase,
  type AgentRunState,
  type AgentSession,
  type AgentTool,
  type AgentTurn,
  type ModelRequestRecord,
  type TokenUsage,
  type ToolCall,
  type ToolResult,
} from '@fluxos/contracts/agentTypes'
import type { AgentStateProvider, APIConfig, APIModel } from '@fluxos/contracts/stateTypes'
import type { SubAgentDefinition } from '@fluxos/contracts/subAgentTypes'
import { stripTextToolCallMarkup } from '@fluxos/contracts/toolCallMarkup'
import type { RequestOptions, Result, ToolExecutor } from '@fluxos/contracts/toolExecutor'
import { orderProtocolsWithCache, recordWorkingProtocol } from '@fluxos/models/endpointCapabilityCache'
import {
  buildModelProtocolUrl,
  ModelProtocolRequestError,
  planModelProtocols,
  protocolLabel,
  type ModelProtocol,
} from '@fluxos/models/modelProtocol'
import { exchangeModelRequest, getModelProviderAdapter } from '@fluxos/models/modelProvider'
import { runModelRequest } from '@fluxos/models/modelRequestOrchestrator'
import type { ModelSurface } from '@fluxos/models/modelSurface'
import { getResidentToolsForMode } from '@fluxos/tools/toolRegistry'
import type { CacheBreakResult, CacheMonitor } from '../cacheMonitor'
import type { ContextManager } from '../contextManager'
import { StreamingProseLoopDetector } from '../loopDetector'
import { observeModelCache } from '../modelRequestCache'
import { buildActivatedSkillsContext, buildSystemPrompt } from '../systemPrompt'
import type { AgentContextCoordinator, PreservedContextFile } from './agentContextCoordinator'
import { prepareModelRequestTracking, type ModelRequestHandle, type ModelRequestTracker } from './modelRequestTracker'
import type { ModelStreamControl } from './modelStreamControl'
import { interruptionMetadata, resolveAgentRunInterruption, type AgentRunControl } from './runControl'
import { StreamingToolScheduler } from './streamingToolScheduler'
import type { WorldStateDeltaTracker } from './worldStateDelta'

const MODEL_TRANSIENT_RETRY_DELAYS_MS = [1_500, 5_000, 15_000]
const MODEL_TRANSIENT_RETRYABLE_STATUSES = new Set([408, 409, 425, 429])
const MAX_MODEL_TRANSIENT_RETRY_DELAY_MS = 120_000
const MODEL_TRANSIENT_RETRY_BUDGET_MS = 120_000
const MAX_STREAM_TOOL_ARGUMENT_PREVIEW_CHARS = 2_048

function streamToolArgumentPreview(value: string): string {
  if (value.length <= MAX_STREAM_TOOL_ARGUMENT_PREVIEW_CHARS) return value
  return value.slice(-MAX_STREAM_TOOL_ARGUMENT_PREVIEW_CHARS)
}

export type PromptModuleSnapshot = {
  id: string
  label: string
  hash: string
  chars: number
  stable: boolean
}

export function stableHash(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize)
    if (input && typeof input === 'object') {
      const record = input as Record<string, unknown>
      const output: Record<string, unknown> = {}
      for (const key of Object.keys(record).sort()) output[key] = normalize(record[key])
      return output
    }
    return input
  }
  const text = JSON.stringify(normalize(value))
  let hash = 5381
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash) + text.charCodeAt(i)
  }
  return (hash >>> 0).toString(36)
}

export interface ModelTurnRunnerHost {
  getConfig(): AgentConfig
  getSession(): AgentSession
  getStateProvider(): AgentStateProvider
  getToolExecutor(): ToolExecutor
  getContextCoordinator(): AgentContextCoordinator
  getContextManager(): ContextManager
  getModelSurface(): ModelSurface
  getCacheMonitor(): CacheMonitor
  getModelStreams(): ModelStreamControl
  getModelRequestTracker(): ModelRequestTracker
  getWorldStateDelta(): WorldStateDeltaTracker
  getRunControl(): AgentRunControl
  isRunning(): boolean
  getCurrentRunId(): string | null
  getSpeculativeToolExecutionEnabled(): boolean
  getActiveSpeculativeScheduler(): StreamingToolScheduler | null
  setActiveSpeculativeScheduler(scheduler: StreamingToolScheduler | null): void
  getModelRequestGuard(): (() => void) | undefined
  getActivatedRunSkills(): Map<string, NonNullable<AgentConfig['enabledSkills']>[number]>
  getAgentDefinitions(): SubAgentDefinition[]
  getWireDisabledToolNames(): string[]
  resolvePromotedExternalTools(residentTools: readonly AgentTool[]): AgentTool[]
  resolveToolDefinition(name: string): AgentTool | undefined
  decodeModelToolCall(call: ToolCall): ToolCall
  canSpeculativelyExecuteTool(toolCall: ToolCall, tool: AgentTool): boolean
  executeSpeculativeReadOnlyTool(toolCall: ToolCall, signal: AbortSignal): Promise<ToolResult>
  ensureScheduledWorkStep(): void
  maybeRefreshWorkspaceMemory(signal?: AbortSignal): Promise<void>
  getWorkspaceMemoryText(): string | null
  refreshGitStatus(): Promise<void>
  recordUserRuntimeContext(turnId: string, runtimeContext: string): void
  buildPreservedFilesContext(sourceFiles: PreservedContextFile[]): Promise<string>
  prepareModelSurfaceForRequest(
    activeConfig: APIConfig,
    activeModel: APIModel | null,
    preservedFilesContext: string | undefined,
    activatedSkills?: Array<{ id: string; content: string }>,
  ): AgentTurn[]
  buildApiMessages(
    systemPrompt: string,
    provider: 'openai' | 'anthropic',
    surfaceTurns: readonly AgentTurn[],
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>>>
  rememberWarmRequestPrefix(protocol: ModelProtocol, body: Record<string, unknown>, config?: APIConfig): void
  isContextLimitError(message: string): boolean
  prepareContextWindow(): Promise<void>
  callModel(): Promise<AgentTurn>
  callModelProvider(
    protocol: ModelProtocol,
    config: APIConfig,
    model: APIModel | null,
    messages: Array<Record<string, unknown>>,
    startTime: number,
  ): Promise<AgentTurn>
  createAssistantTurn(content: string, toolCalls?: ToolCall[], metadata?: AgentTurn['metadata']): AgentTurn
  createMockTurn(): AgentTurn
  consumeOrEnsurePendingAssistantMessageId(): string
  setRunState(phase: AgentRunPhase, options?: Pick<AgentRunState, 'detail' | 'activeTool' | 'recoverable'>): void
  emitEvent(event: unknown): void
}

export class ModelTurnRunner {
  lastWorldStateTurnAnchor = ''
  lastWorldStateMode: AgentMode | null = null
  lastWorldStateWorkflow = ''
  emittedFinalDeliveryContractForTurn = false
  finalDeliveryRetryAttempts = 0
  providerTransientRetryAttempt = 0
  providerTransientRetryStartedAt = 0
  activeModelAttempt: ModelRequestHandle | undefined
  lastModelAttempt: ModelRequestRecord | undefined
  modelRequestId = ''
  currentModelRequestRound = 0
  lastTruncatedToolCalls: Array<{ id: string; name: string }> = []

  constructor(private readonly host: ModelTurnRunnerHost) {}

  resetWorldStateTracking(): void {
    this.lastWorldStateTurnAnchor = ''
    this.lastWorldStateMode = null
    this.lastWorldStateWorkflow = ''
    this.emittedFinalDeliveryContractForTurn = false
  }

  resetRunCounters(): void {
    this.finalDeliveryRetryAttempts = 0
    this.providerTransientRetryAttempt = 0
    this.providerTransientRetryStartedAt = 0
    this.currentModelRequestRound = 0
    this.lastTruncatedToolCalls = []
  }

  shouldRetryModelTransient(error: ModelProtocolRequestError): boolean {
    if (error.receivedStreamData || error.kind === 'stream' || error.kind === 'response_shape') return false
    const retryStartedAt = this.providerTransientRetryStartedAt
    const withinBudget = retryStartedAt > 0 && Date.now() - retryStartedAt < MODEL_TRANSIENT_RETRY_BUDGET_MS
    if (!withinBudget) return false
    if (error.kind === 'network') {
      return this.providerTransientRetryAttempt < MODEL_TRANSIENT_RETRY_DELAYS_MS.length
    }
    const transientStatus = error.status !== undefined && (
      MODEL_TRANSIENT_RETRYABLE_STATUSES.has(error.status)
      || (error.status >= 500 && error.status <= 599)
    )
    const remainingBudgetMs = MODEL_TRANSIENT_RETRY_BUDGET_MS - (Date.now() - retryStartedAt)
    if (error.retryAfterMs !== undefined && error.retryAfterMs >= remainingBudgetMs) return false
    return transientStatus && this.providerTransientRetryAttempt < MODEL_TRANSIENT_RETRY_DELAYS_MS.length
  }

  async waitForModelTransientRetry(error: ModelProtocolRequestError): Promise<void> {
    const retryAttempt = this.providerTransientRetryAttempt + 1
    this.providerTransientRetryAttempt = retryAttempt
    const configuredDelay = MODEL_TRANSIENT_RETRY_DELAYS_MS[retryAttempt - 1]
      ?? MODEL_TRANSIENT_RETRY_DELAYS_MS.at(-1)
      ?? 1_000
    const delayMs = Math.min(
      MAX_MODEL_TRANSIENT_RETRY_DELAY_MS,
      Math.max(configuredDelay, error.retryAfterMs ?? 0),
    )
    const retryStartedAt = this.providerTransientRetryStartedAt || Date.now()
    const remainingBudgetMs = Math.max(0, MODEL_TRANSIENT_RETRY_BUDGET_MS - (Date.now() - retryStartedAt))
    const boundedDelayMs = Math.min(delayMs, Math.max(0, remainingBudgetMs - 1))
    const maxRetries = MODEL_TRANSIENT_RETRY_DELAYS_MS.length
    const runControl = this.host.getRunControl()
    const signal = runControl.getOperationSignal()
    const protocol = protocolLabel(error.protocol)
    const reason = error.status !== undefined
      ? `HTTP ${error.status}`
      : error.kind === 'network' ? 'network interruption' : 'temporary provider failure'

    return new Promise<void>((resolve, reject) => {
      const startedAt = Date.now()
      let timer: ReturnType<typeof setTimeout> | null = null
      let settled = false
      let notified = false
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        timer = null
        signal?.removeEventListener('abort', onAbort)
      }
      const abort = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(runControl.isPauseInterruption(signal?.reason) ? signal!.reason : runControl.createStopInterruption())
      }
      const onAbort = () => abort()
      const tick = () => {
        if (settled) return
        if (signal?.aborted) {
          abort()
          return
        }
        const remainingMs = Math.max(0, boundedDelayMs - (Date.now() - startedAt))
        if (remainingMs === 0) {
          settled = true
          cleanup()
          resolve()
          return
        }
        const remainingSeconds = Math.max(1, Math.ceil(remainingMs / 1_000))
        const detail = error.status === 429
          ? `Provider rate limited ${protocol}; retrying the same protocol in ${remainingSeconds}s (attempt ${retryAttempt}/${maxRetries}).`
          : `Provider returned ${reason} from ${protocol}; retrying the same protocol in ${remainingSeconds}s (attempt ${retryAttempt}/${maxRetries}).`
        this.host.setRunState('thinking', { detail })
        if (!notified) {
          notified = true
          this.host.emitEvent({ type: 'notification', message: detail, level: 'warning' })
        }
        timer = setTimeout(tick, Math.min(1_000, remainingMs))
      }

      signal?.addEventListener('abort', onAbort, { once: true })
      tick()
    })
  }

  createPausedAssistantTurn(
    textContent: string,
    reasoningContent: string,
    model: APIModel | null,
    startTime: number,
    thinkingStartedAt?: number,
  ): AgentTurn {
    const interruptedTurn = this.finishInterruptedStream(textContent, reasoningContent, model, startTime, undefined, thinkingStartedAt)
      || this.host.createAssistantTurn('', undefined, {
        model: model?.name,
        duration: Date.now() - startTime,
        mode: this.host.getConfig().mode,
        interrupted: true,
      })
    interruptedTurn.metadata = {
      ...interruptedTurn.metadata,
      interrupted: true,
      interruption: interruptionMetadata('pause'),
    }
    return interruptedTurn
  }

  finishInterruptedStream(
    textContent: string,
    reasoningContent: string,
    model: APIModel | null,
    startTime: number,
    interruption?: AgentRunInterruption,
    thinkingStartedAt?: number,
  ): AgentTurn | null {
    const visibleText = stripTextToolCallMarkup(textContent, { stripIncomplete: true })
    const thinkingEndedAt = Date.now()
    this.host.emitEvent({ type: 'stream:end', interrupted: true })
    if (!visibleText && !reasoningContent.trim()) return null
    return this.host.createAssistantTurn(visibleText, undefined, {
      model: model?.name,
      duration: Date.now() - startTime,
      mode: this.host.getConfig().mode,
      interrupted: true,
      ...(interruption ? { interruption } : {}),
      thinking: reasoningContent ? {
        content: reasoningContent,
        source: 'provider',
        status: 'interrupted',
        ...(thinkingStartedAt !== undefined ? { startedAt: thinkingStartedAt, durationMs: Math.max(0, thinkingEndedAt - thinkingStartedAt) } : {}),
        tokenCount: Math.max(1, Math.ceil(reasoningContent.length / 4)),
      } : undefined,
    })
  }

  async callModel(): Promise<AgentTurn> {
    const stateProvider = this.host.getStateProvider()
    const activeConfig = stateProvider.getActiveConfig()
    const activeModel = stateProvider.getActiveModel()

    if (!activeConfig || !activeConfig.apiKey) {
      return this.host.createMockTurn()
    }

    this.host.ensureScheduledWorkStep()

    const session = this.host.getSession()
    const config = this.host.getConfig()
    const runControl = this.host.getRunControl()
    const coord = this.host.getContextCoordinator()
    const modelSurface = this.host.getModelSurface()
    const worldStateDelta = this.host.getWorldStateDelta()

    const currentUserTurn = [...session.turns].reverse().find(
      turn => turn.role === 'user'
        && !turn.metadata?.internal
        && !(turn.metadata as Record<string, unknown> | undefined)?.isSyntheticContext
        && !turn.id.startsWith('model-surface-snapshot:'),
    )
    const turnAnchor = currentUserTurn?.id ?? '__initial__'
    const hasLegacyPersistedRuntimeContext = Boolean(
      currentUserTurn && typeof currentUserTurn.metadata?.runtimeContext === 'string',
    )
    const isEphemeralBootHandshake = Boolean(
      (currentUserTurn?.metadata as { ephemeralBoot?: boolean } | undefined)?.ephemeralBoot === true,
    )
    const isNewTurnAnchor = turnAnchor !== this.lastWorldStateTurnAnchor
    const currentWorkflowContext = currentUserTurn?.metadata?.workflowContext || ''
    const needsRetryContract = this.finalDeliveryRetryAttempts > 0 && !this.emittedFinalDeliveryContractForTurn
    const needsWorldStateEvaluation = !hasLegacyPersistedRuntimeContext && !isEphemeralBootHandshake && (
      isNewTurnAnchor
      || this.lastWorldStateMode !== config.mode
      || this.lastWorldStateWorkflow !== currentWorkflowContext
      || needsRetryContract
    )

    try {
      if (isNewTurnAnchor && !hasLegacyPersistedRuntimeContext && !isEphemeralBootHandshake) {
        await Promise.all([
          this.host.maybeRefreshWorkspaceMemory(),
          this.host.refreshGitStatus(),
        ])
        runControl.getOperationSignal()?.throwIfAborted()
      }
    } catch (prepError) {
      if (runControl.isPauseInterruption(prepError)) {
        return this.createPausedAssistantTurn('', '', activeModel, Date.now())
      }
      throw prepError
    }

    if (hasLegacyPersistedRuntimeContext) {
      this.lastWorldStateTurnAnchor = turnAnchor
      this.lastWorldStateMode = config.mode
      this.lastWorldStateWorkflow = currentWorkflowContext
    } else if (needsWorldStateEvaluation) {
      const wsPath = config.workspacePath || stateProvider.getWorkspace()?.path || ''
      const shellId = config.shell || (process.platform === 'win32' ? 'powershell' : 'zsh')
      const subagentsText = this.host.getAgentDefinitions()
        .map(agent => `${agent.id}: ${agent.description}`)
        .join('\n')
      const workspaceEnvParts = [
        `workspace: ${wsPath || '(none)'}`,
        `shell: ${shellId}`,
        subagentsText ? `available_subagents:\n${subagentsText}` : '',
        config.appendSystemPrompt?.trim() || '',
      ].filter(Boolean)

      const selectedCapabilities = currentUserTurn?.metadata?.capabilities?.items || []
      const emphasizedParts = [
        selectedCapabilities.length > 0
          ? [
              'All installed Skills and connected plugins remain available. Prefer these emphasized capabilities when relevant:',
              ...selectedCapabilities.map(item => `- ${item.type === 'skill' ? 'Skill' : 'Plugin'}: ${item.name} (${item.id})`),
            ].join('\n')
          : '',
        currentWorkflowContext ? `<workflow_checkpoint>\n${currentWorkflowContext}\n</workflow_checkpoint>` : '',
      ].filter(Boolean)

      const availableSkillsText = (config.enabledSkills ?? [])
        .map(skill => `${skill.id}: ${skill.description}`)
        .join('\n')

      const transientBlocks: string[] = []
      if (needsRetryContract) {
        transientBlocks.push(
          '<final_delivery_contract>\nThe previous model response was empty. Return one visible, self-contained final answer now. Do not call tools unless new work is strictly required.\n</final_delivery_contract>',
        )
        this.emittedFinalDeliveryContractForTurn = true
      }

      const priorDigests = worldStateDelta.getDigests()
      const delta = worldStateDelta.consumeDelta({
        workspaceEnv: workspaceEnvParts.join('\n\n'),
        workspaceInstructions: this.host.getWorkspaceMemoryText(),
        collaborationMode: `mode: ${config.mode}`,
        availableSkills: availableSkillsText,
        emphasizedCapabilities: emphasizedParts.join('\n\n'),
      }, transientBlocks)

      if (delta.byteLength > 0) {
        if (currentUserTurn) {
          try {
            this.host.recordUserRuntimeContext(currentUserTurn.id, delta.deltaText)
          } catch (recordError) {
            worldStateDelta.restoreDigests(priorDigests)
            if (needsRetryContract) this.emittedFinalDeliveryContractForTurn = false
            throw recordError
          }
        }
        const workRunId = this.host.getCurrentRunId()
        const deltaTurnId = currentUserTurn && this.lastWorldStateTurnAnchor !== turnAnchor
          ? `world-state-delta:${currentUserTurn.id}`
          : `world-state-delta:${generateTurnId()}`
        const deltaTurn: AgentTurn = {
          id: deltaTurnId,
          role: 'user',
          content: delta.deltaText,
          timestamp: Date.now(),
          metadata: {
            internal: true,
            internalKind: 'world_state_delta',
            isSyntheticContext: true,
            ...(workRunId ? { workRunId } : {}),
          } as unknown as AgentTurn['metadata'],
        }
        session.turns.push(deltaTurn)
      }

      this.lastWorldStateTurnAnchor = turnAnchor
      this.lastWorldStateMode = config.mode
      this.lastWorldStateWorkflow = currentWorkflowContext
    }

    const sessionAnchorDate = (() => {
      const d = new Date(session.createdAt || Date.now())
      const yyyy = d.getFullYear()
      const mm = String(d.getMonth() + 1).padStart(2, '0')
      const dd = String(d.getDate()).padStart(2, '0')
      return `${yyyy}-${mm}-${dd}`
    })()
    const systemPrompt = buildSystemPrompt(config.mode, {
      workspacePath: config.workspacePath,
      workspaceName: config.workspaceName,
      systemPromptOverride: config.systemPromptOverride,
      profileSystemPrompt: config.profileSystemPrompt,
      enabledSkills: config.enabledSkills,
      provider: activeConfig.provider,
      modelId: activeConfig.defaultModel,
      shell: config.shell,
      sessionDate: sessionAnchorDate,
    })

    const startTime = Date.now()
    this.providerTransientRetryAttempt = 0
    this.providerTransientRetryStartedAt = startTime
    const protocolCandidates = orderProtocolsWithCache(
      activeConfig,
      planModelProtocols(
        activeConfig.provider,
        activeConfig.defaultModel,
        activeConfig.modelCapabilities?.supportedEndpoints,
        activeConfig.baseUrl,
      ),
    )
    const pendingCompactionFiles = coord.pendingCompactionFiles
    const operationSignal = runControl.getOperationSignal()
    let preservedFilesContext: string | undefined
    try {
      preservedFilesContext = pendingCompactionFiles && await this.host.buildPreservedFilesContext(pendingCompactionFiles.files)
      operationSignal?.throwIfAborted()
    } catch (prepError) {
      if (runControl.isPauseInterruption(prepError)) {
        return this.createPausedAssistantTurn('', '', activeModel, startTime)
      }
      throw prepError
    }
    const activatedSkills = [...this.host.getActivatedRunSkills().values()].map(skill => ({
      id: skill.id,
      content: buildActivatedSkillsContext([skill]),
    }))
    const requestSurfaceTurns = this.host.prepareModelSurfaceForRequest(activeConfig, activeModel, preservedFilesContext, activatedSkills)
    const messagesByProvider = new Map<'openai' | 'anthropic', Array<Record<string, unknown>>>()
    const messagesFor = async (provider: 'openai' | 'anthropic') => {
      operationSignal?.throwIfAborted()
      const cached = messagesByProvider.get(provider)
      if (cached) return cached
      const messages = await this.host.buildApiMessages(systemPrompt, provider, requestSurfaceTurns, operationSignal)
      operationSignal?.throwIfAborted()
      messagesByProvider.set(provider, messages)
      return messages
    }
    if (pendingCompactionFiles) {
      modelSurface.appendSnapshot('compaction_files', null)
      modelSurface.markCompactionFilesPrepared(pendingCompactionFiles.compactionId)
      session.modelSurface = modelSurface.getState()
    }
    modelSurface.flushSnapshots()
    if (pendingCompactionFiles) coord.pendingCompactionFiles = undefined

    this.modelRequestId = randomUUID()
    this.lastModelAttempt = undefined
    try {
      const turn = await runModelRequest({
        protocols: protocolCandidates,
        urlFor: protocol => buildModelProtocolUrl(activeConfig.baseUrl, protocol, activeConfig.provider),
        invoke: async protocol => {
          const messages = await messagesFor(getModelProviderAdapter(protocol).messageFormat)
          operationSignal?.throwIfAborted()
          return this.host.callModelProvider(protocol, activeConfig, activeModel, messages, startTime)
        },
        isAborted: error => (error as { aborted?: boolean })?.aborted === true
          || runControl.getRunSignal()?.aborted === true
          || runControl.isPauseInterruption(error),
        shouldRetry: error => this.shouldRetryModelTransient(error),
        waitForRetry: error => this.waitForModelTransientRetry(error),
        onAttempt: (protocol, url) => {
          this.host.emitEvent({ type: 'model:protocol', phase: 'attempt', protocol, url })
        },
        onSuccess: (protocol, url) => {
          recordWorkingProtocol(activeConfig, protocol)
          this.host.emitEvent({ type: 'model:protocol', phase: 'success', protocol, url })
          this.providerTransientRetryAttempt = 0
          this.providerTransientRetryStartedAt = 0
        },
        onFallback: ({ nextProtocol, nextUrl, message }) => {
          this.host.emitEvent({ type: 'stream:end' })
          this.host.emitEvent({
            type: 'model:protocol',
            phase: 'fallback',
            protocol: nextProtocol,
            url: nextUrl,
            message,
          })
        },
      })
      const measuredAttempt = this.lastModelAttempt as ModelRequestRecord | undefined
      if (measuredAttempt) {
        turn.metadata = {
          ...turn.metadata,
          modelRequestId: measuredAttempt.requestId,
          modelAttemptId: measuredAttempt.id,
          tokens: { ...measuredAttempt.usage },
        }
      }
      return turn
    } catch (error) {
      if (runControl.isPauseInterruption(error)) {
        return this.createPausedAssistantTurn('', '', activeModel, startTime)
      }
      const errAborted = (error as { aborted?: boolean })?.aborted === true
        || runControl.getRunSignal()?.aborted === true
      if (errAborted) {
        throw error
      }
      const errorMsg = error instanceof Error ? error.message : 'API call failed'
      if (this.host.isContextLimitError(errorMsg) && !coord.contextLimitRetryInProgress) {
        coord.contextLimitRetryInProgress = true
        coord.forceContextCompactionBeforeNextCall = true
        this.host.emitEvent({
          type: 'notification',
          message: 'Provider reported context limit; compacting conversation and retrying once.',
          level: 'warning',
        })
        await runControl.runAcrossPause(() => this.host.prepareContextWindow(), runControl.getRunSignal())
        if (runControl.getRunSignal()?.aborted) throw runControl.createStopInterruption()
        return await this.host.callModel()
      }
      this.host.emitEvent({ type: 'error', error: errorMsg })
      return this.host.createAssistantTurn(`**Request Error**\n\n${errorMsg}`, undefined, {
        internal: true,
        internalKind: 'request_error',
        internalError: errorMsg,
      })
    }
  }

  publishModelUsage(usage: TokenUsage): void {
    this.activeModelAttempt?.usage(usage)
    this.host.emitEvent({
      type: 'stream:usage',
      usage,
      ...(this.activeModelAttempt ? { requestId: this.activeModelAttempt.record.requestId, attemptId: this.activeModelAttempt.record.id } : {}),
    })
  }

  publishCacheDiagnostic(result: CacheBreakResult): void {
    if (this.lastModelAttempt) {
      this.lastModelAttempt = {
        ...this.lastModelAttempt,
        cacheDiagnostic: {
          broken: result.broken,
          reason: result.reason,
          tokenDrop: result.tokenDrop,
          likelyTtlExpiry: result.likelyTtlExpiry,
          ...(result.requestTiming ? { requestTiming: result.requestTiming } : {}),
        },
        updatedAt: Date.now(),
      }
      this.host.emitEvent({ type: 'model:request', request: structuredClone(this.lastModelAttempt) })
    }
    this.host.emitEvent({ type: 'cache:diagnostic', result })
  }

  async streamModelAttempt(
    protocol: ModelProtocol,
    config: APIConfig,
    url: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
    serializedBody: string,
    onLine: (line: string) => void,
    options: RequestOptions,
    state: () => { sawTerminalEvent: boolean; interrupted?: boolean; streamFailure?: string },
  ): Promise<Result<string>> {
    const previous = this.activeModelAttempt
    const tracking = prepareModelRequestTracking(body, serializedBody)
    const tracker = this.host.getModelRequestTracker()
    const beginAttempt = () => tracker.begin({
      requestId: this.modelRequestId || randomUUID(),
      runId: this.host.getCurrentRunId() || undefined,
      protocol,
      provider: config.provider,
      model: config.defaultModel,
      purpose: 'turn',
      tracking,
    })
    let attempt = beginAttempt()
    this.activeModelAttempt = attempt
    try {
      this.host.getModelRequestGuard()?.()
      const result = await this.host.getToolExecutor().streamMessage(url, headers, serializedBody, onLine, {
        ...options,
        onAttempt: index => {
          if (index > 0) {
            attempt.finish('failed')
            attempt = beginAttempt()
            this.activeModelAttempt = attempt
            this.host.getModelRequestGuard()?.()
          }
          options.onAttempt?.(index)
        },
        onRetry: httpStatus => {
          this.lastModelAttempt = attempt.finish('failed', httpStatus)
          options.onRetry?.(httpStatus)
        },
      })
      const stream = state()
      const status = options.signal?.aborted ? 'interrupted'
        : !result.success || stream.streamFailure ? 'failed'
        : !stream.sawTerminalEvent || stream.interrupted ? 'interrupted' : 'completed'
      this.lastModelAttempt = attempt.finish(status, result.status)
      return result
    } catch (error) {
      this.lastModelAttempt = attempt.finish(options.signal?.aborted ? 'interrupted' : 'failed')
      throw error
    } finally {
      this.activeModelAttempt = previous
    }
  }

  async sendCompactionAttempt(
    requestId: string,
    protocol: ModelProtocol,
    config: APIConfig,
    url: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
    options: RequestOptions,
    purpose: 'compaction' | 'memory' = 'compaction',
  ): Promise<Result<string>> {
    const serializedBody = JSON.stringify(body)
    const tracking = prepareModelRequestTracking(body, serializedBody)
    const tracker = this.host.getModelRequestTracker()
    const beginAttempt = () => tracker.begin({
      requestId,
      protocol,
      provider: config.provider,
      model: config.defaultModel,
      runId: this.host.getCurrentRunId() || undefined,
      purpose,
      tracking,
    })
    let attempt = beginAttempt()
    let attemptSettled = false
    const settleAttempt = (status: ModelRequestRecord['status'], httpStatus?: number) => {
      if (attemptSettled) return
      attemptSettled = true
      attempt.finish(status, httpStatus)
    }
    const onUsage = (usage: TokenUsage) => {
      attempt.usage(usage)
      this.host.emitEvent({ type: 'stream:usage', usage, requestId, attemptId: attempt.record.id })
    }
    try {
      this.host.getModelRequestGuard()?.()
      const result = await this.host.getToolExecutor().sendMessage(url, headers, serializedBody, {
        ...options,
        onAttempt: index => {
          if (index > 0) {
            settleAttempt('failed')
            attempt = beginAttempt()
            attemptSettled = false
            this.host.getModelRequestGuard()?.()
          }
          options.onAttempt?.(index)
        },
        onRetry: httpStatus => {
          settleAttempt('failed', httpStatus)
          options.onRetry?.(httpStatus)
        },
      })
      let status: ModelRequestRecord['status'] = options.signal?.aborted ? 'interrupted' : result.success ? 'completed' : 'failed'
      if (result.success && result.data) {
        try {
          const response = getModelProviderAdapter(protocol).readSummary(result.data)
          if (response.responseId) attempt.responseId(response.responseId)
          for (const usage of response.usage) onUsage(usage)
          if (!response.structured || !response.text.trim()) status = 'failed'
        } catch {
          status = 'failed'
        }
      }
      settleAttempt(status, result.status)
      return result
    } catch (error) {
      settleAttempt(options.signal?.aborted ? 'interrupted' : 'failed')
      throw error
    }
  }

  nextModelRequestTraceHeaders(protocol: ModelProtocol): Record<string, string> {
    this.currentModelRequestRound += 1
    const conversationId = this.host.getConfig().conversationId || this.host.getStateProvider().getConversationId()
    const workRunId = this.host.getCurrentRunId()
    return {
      ...(conversationId ? { 'x-fluxagent-conversation-id': conversationId } : {}),
      ...(workRunId ? { 'x-fluxagent-run-id': workRunId } : {}),
      'x-fluxagent-round': String(this.currentModelRequestRound),
      'x-fluxagent-protocol': protocol,
    }
  }

  buildPromptCacheKey(model: string, tools: unknown[]): string {
    const workspaceKey = stableHash(this.host.getConfig().workspacePath || '')
    const toolHash = stableHash(tools)
    return `tf:${model}:${workspaceKey}:${toolHash}`.slice(0, 240)
  }

  emitPromptModuleSnapshot(systemPrompt: string, tools: unknown[], messages: Array<Record<string, unknown>>): void {
    const segments = this.host.getStateProvider().getContextSegments()
    const contextChars = segments.reduce((sum, segment) => sum + segment.summary.length, 0)
    const workspaceMemoryText = this.host.getWorkspaceMemoryText()
    const moduleText = (value: unknown) => {
      try {
        return typeof value === 'string' ? value : JSON.stringify(value)
      } catch {
        return ''
      }
    }
    const modules: PromptModuleSnapshot[] = [
      {
        id: 'system',
        label: 'System',
        hash: stableHash(systemPrompt),
        chars: systemPrompt.length,
        stable: true,
      },
      {
        id: 'tools',
        label: 'Tools',
        hash: stableHash(tools),
        chars: moduleText(tools).length,
        stable: true,
      },
      {
        id: 'workspace',
        label: 'Workspace',
        hash: stableHash({
          workspace: this.host.getConfig().workspacePath,
          memory: workspaceMemoryText,
        }),
        chars: workspaceMemoryText?.length || 0,
        stable: true,
      },
      {
        id: 'context',
        label: 'Context',
        hash: stableHash(segments.map(segment => ({
          start: segment.startMessageId,
          end: segment.endMessageId,
          summary: segment.summary,
        }))),
        chars: contextChars,
        stable: false,
      },
      {
        id: 'tail',
        label: 'Tail',
        hash: stableHash(messages.slice(-4)),
        chars: moduleText(messages.slice(-4)).length,
        stable: false,
      },
    ]
    this.host.emitEvent({ type: 'cache:modules', modules })
  }

  async callModelProvider(
    protocol: ModelProtocol,
    config: APIConfig,
    model: APIModel | null,
    messages: Array<Record<string, unknown>>,
    startTime: number,
  ): Promise<AgentTurn> {
    this.host.getActiveSpeculativeScheduler()?.discard()
    this.host.setActiveSpeculativeScheduler(null)
    const engineConfig = this.host.getConfig()
    const runControl = this.host.getRunControl()
    const adapter = getModelProviderAdapter(protocol)
    const residentTools = getResidentToolsForMode(engineConfig.mode, { disabledTools: this.host.getWireDisabledToolNames() })
    const externalTools = this.host.resolvePromotedExternalTools(residentTools)
    const request = adapter.prepare({
      config,
      model,
      settings: engineConfig,
      messages,
      systemPrompt: (messages.find(message => message.role === 'system' && typeof message.content === 'string')?.content as string) || '',
      tools: residentTools,
      externalTools,
      traceHeaders: this.nextModelRequestTraceHeaders(protocol),
      promptCacheKey: (name, tools) => this.buildPromptCacheKey(name, tools.slice(0, residentTools.length)),
    })
    this.emitPromptModuleSnapshot(request.prompt.system, request.prompt.tools, request.prompt.messages)
    this.host.emitEvent({ type: 'stream:start' })
    const operationSignal = runControl.getOperationSignal()
    const proseLoopGuard = new StreamingProseLoopDetector()
    let streamLoopAborted = false
    const streamAbortController = new AbortController()
    const onParentAbort = () => streamAbortController.abort(operationSignal?.reason)
    if (operationSignal) {
      if (operationSignal.aborted) streamAbortController.abort(operationSignal.reason)
      else operationSignal.addEventListener('abort', onParentAbort, { once: true })
    }
    const shouldSpeculate = this.host.isRunning() || this.host.getSpeculativeToolExecutionEnabled()
    const speculativeScheduler = shouldSpeculate
      ? new StreamingToolScheduler({
          maxParallelToolCalls: engineConfig.maxParallelToolCalls,
          parentSignal: streamAbortController.signal,
          resolveTool: name => this.host.resolveToolDefinition(name),
          canSpeculativelyExecute: (tc, tool) => this.host.canSpeculativelyExecuteTool(tc, tool),
          executeSpeculative: (tc, signal) => this.host.executeSpeculativeReadOnlyTool(tc, signal),
        })
      : null
    this.lastTruncatedToolCalls = []
    let thinkingStartedAt: number | undefined
    let exchange: Awaited<ReturnType<typeof exchangeModelRequest>>
    try {
      exchange = await this.host.getModelStreams().run(streamAbortController.signal, streamId => exchangeModelRequest(adapter, request, {
        signal: streamAbortController.signal,
        streamId,
        callbacks: {
          onTextDelta: text => {
            this.activeModelAttempt?.outputChunk('answer', text.length > 0)
            if (!text) return
            const turnId = this.host.consumeOrEnsurePendingAssistantMessageId()
            this.host.emitEvent({ type: 'stream:delta', text, turnId })
            if (!streamLoopAborted && proseLoopGuard.feed(text)) {
              streamLoopAborted = true
              this.host.emitEvent({
                type: 'notification',
                level: 'warning',
                message: 'Detected repetitive streaming loop; interrupting runaway generation while preserving valid output.',
              })
              streamAbortController.abort(new Error('Streaming prose repetition loop halted'))
            }
          },
          onReasoningDelta: text => {
            if (text) thinkingStartedAt ??= Date.now()
            this.activeModelAttempt?.outputChunk('reasoning', text.length > 0)
            this.host.emitEvent({ type: 'stream:thinking_delta', text })
          },
          onToolCallDelta: call => {
            this.activeModelAttempt?.outputChunk('tool', Boolean(call.name || call.argumentsJson))
            this.host.emitEvent({
              type: 'stream:tool_call_delta',
              toolCallId: call.id,
              toolName: call.name,
              partialJson: call.name === 'call_tool' ? '{}' : streamToolArgumentPreview(call.argumentsJson),
            })
          },
          onToolCallReady: completed => {
            speculativeScheduler?.onToolCallReady(completed)
          },
          onUsage: usage => this.publishModelUsage(usage),
          onResponseId: id => this.activeModelAttempt?.responseId(id),
        },
        notify: message => this.host.emitEvent({ type: 'notification', level: 'warning', message }),
        send: (prepared, serialized, onLine, options, state) => this.streamModelAttempt(
          protocol,
          config,
          prepared.url,
          prepared.headers,
          prepared.body,
          serialized,
          onLine,
          options,
          state,
        ),
      }))
    } catch (streamError) {
      speculativeScheduler?.discard()
      if (operationSignal) operationSignal.removeEventListener('abort', onParentAbort)
      throw streamError
    }
    if (operationSignal) operationSignal.removeEventListener('abort', onParentAbort)
    const { stream, result } = exchange
    if (streamLoopAborted) {
      speculativeScheduler?.discard()
      this.host.emitEvent({ type: 'stream:end', interrupted: true })
      const halted = this.finishInterruptedStream(stream.text, stream.reasoning, model, startTime, interruptionMetadata('stop'), thinkingStartedAt)
      if (halted) {
        halted.metadata = { ...halted.metadata, interrupted: true, interruption: undefined }
        return halted
      }
    }
    if (!result.success) {
      speculativeScheduler?.discard()
      if (runControl.isPauseSignal(operationSignal)) {
        return this.createPausedAssistantTurn(stream.text, stream.reasoning, model, startTime, thinkingStartedAt)
      }
      if (runControl.getRunSignal()?.aborted) {
        const turn = this.finishInterruptedStream(
          stream.text,
          stream.reasoning,
          model,
          startTime,
          resolveAgentRunInterruption(operationSignal) || interruptionMetadata('stop'),
          thinkingStartedAt,
        )
        if (turn) return turn
        const error = new Error('aborted') as Error & { aborted?: boolean }
        error.aborted = true
        throw error
      }
    }
    const completion = adapter.complete(exchange)
    if (completion.truncatedToolCalls?.length) {
      this.lastTruncatedToolCalls = completion.truncatedToolCalls.map(item => ({ ...item }))
    }
    if (completion.rememberRequest) this.host.rememberWarmRequestPrefix(protocol, request.body, config)
    if (completion.failure) {
      speculativeScheduler?.discard()
      const { error, reportAsRequestError, preservePartial } = completion.failure
      const turn = preservePartial
        ? (this.finishInterruptedStream(completion.text, completion.reasoning, model, startTime, undefined, thinkingStartedAt)
            ?? (!reportAsRequestError && completion.truncatedToolCalls?.length
              ? this.host.createAssistantTurn('', undefined, {
                  model: model?.name,
                  tokens: completion.tokens,
                  duration: Date.now() - startTime,
                  mode: engineConfig.mode,
                  interrupted: true,
                })
              : null))
        : null
      if (turn) {
        if (reportAsRequestError) turn.metadata = { ...turn.metadata, internalKind: 'request_error', internalError: error.message }
        return turn
      }
      throw error
    }
    const { tokens, interrupted, reasoning, toolCalls, text } = completion
    if (interrupted || toolCalls.length === 0) {
      speculativeScheduler?.discard()
    } else if (speculativeScheduler) {
      this.host.setActiveSpeculativeScheduler(speculativeScheduler)
    }
    this.host.getContextCoordinator().recordModelResponseTimestamp(exchange.responseReceivedAt || Date.now())
    const session = this.host.getSession()
    session.totalTokens.input += tokens.input
    session.totalTokens.output += tokens.output
    this.host.getContextManager().updateCurrentContextUsage(tokens.input, tokens.output, tokens.cached)
    if (completion.shouldRecordUsage) {
      this.host.getStateProvider().recordTokenUsage({ provider: config.provider, model: config.defaultModel, ...completion.usage })
    }
    const cacheDiagnosis = observeModelCache(
      this.host.getCacheMonitor(),
      {
        protocol,
        provider: config.provider,
        serializedBody: exchange.serializedBody,
        headers: request.headers,
        strategy: 'model_decides',
        requestStartedAt: exchange.requestStartedAt,
        responseReceivedAt: exchange.responseReceivedAt,
      },
      completion.cache,
    )
    if (cacheDiagnosis?.broken) this.publishCacheDiagnostic(cacheDiagnosis)
    const thinkingEndedAt = Date.now()
    this.host.emitEvent(interrupted ? { type: 'stream:end', interrupted: true } : { type: 'stream:end' })
    const effort = request.reasoning?.reasoningEffort ?? request.reasoning?.outputConfig?.effort
    return this.host.createAssistantTurn(
      text,
      toolCalls.map(call => this.host.decodeModelToolCall(call)),
      {
        model: model?.name,
        tokens,
        duration: Date.now() - startTime,
        mode: engineConfig.mode,
        ...(interrupted ? { interrupted: true } : {}),
        reasoningEnabled: request.reasoning?.enabled,
        reasoningEffort: effort,
        thinking: reasoning ? {
          content: reasoning,
          source: 'provider',
          status: interrupted ? 'interrupted' : 'complete',
          ...(thinkingStartedAt !== undefined ? { startedAt: thinkingStartedAt, durationMs: Math.max(0, thinkingEndedAt - thinkingStartedAt) } : {}),
          tokenCount: completion.reasoningTokenCount,
          effort,
        } : undefined,
        rawReasoningPayload: completion.rawReasoningPayload,
      },
    )
  }
}
