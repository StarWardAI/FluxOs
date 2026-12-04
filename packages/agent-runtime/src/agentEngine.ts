import type {
  AgentAttachment,
  AgentConfig,
  AgentMode,
  AgentRunInterruption,
  AgentRunPhase,
  AgentRunState,
  AgentSession,
  AgentTool,
  AgentTurn,
  ContextPolicyMode,
  ModelRequestRecord,
  TokenUsage,
  ToolCall,
  ToolResult,
} from '@fluxos/contracts/agentTypes'
import { generateSessionId, generateTurnId } from '@fluxos/contracts/agentTypes'
import { isBuiltInBrowserTool } from '@fluxos/contracts/browserToolPresentation'
import type { ChildAgentSnapshot } from '@fluxos/contracts/childAgentTypes'
import {
  COMPUTER_ERROR_REDACTED,
  COMPUTER_RESULT_REDACTED,
  redactComputerContextSegments,
  redactComputerReservoir,
  redactComputerTurns,
} from '@fluxos/contracts/computerPrivacy'
import { isBuiltInComputerTool } from '@fluxos/contracts/computerToolPresentation'
import type { HookEventName } from '@fluxos/contracts/hookTypes'
import type {
  ModelSurfaceSnapshotPlacement,
  ModelSurfaceSnapshotUpdate,
  ModelSurfaceState,
} from '@fluxos/contracts/modelSurfaceTypes'
import type { RuntimeTask, RuntimeTaskEvent } from '@fluxos/contracts/runtimeTaskTypes'
import { normalizeSandboxConfig } from '@fluxos/contracts/sandboxTypes'
import type {
  AgentStateProvider,
  APIConfig,
  APIModel,
  ContextCompactionCommit,
  ContextCompactionState,
  ContextHandoff,
  ContextHandoffFacts,
  ContextReservoirEntry,
  ContextSegment,
} from '@fluxos/contracts/stateTypes'
import type { SubAgentDefinition, SubAgentEvent } from '@fluxos/contracts/subAgentTypes'
import type { TerminalSessionInfo } from '@fluxos/contracts/terminalTypes'
import type { RequestOptions, Result, ToolExecutor } from '@fluxos/contracts/toolExecutor'
import { toolInvocationKey, toolRecovery, toolResultExecutionStatus } from '@fluxos/contracts/toolResultData'
import type { WorkExecutionSnapshot, WorkStepControlAction } from '@fluxos/contracts/workExecutionTypes'
import type {
  WorkflowCheckpointSpec,
  WorkflowProgressUpdate,
  WorkflowRunContract,
  WorkflowSurfaceSpec,
} from '@fluxos/contracts/workflowSurfaceTypes'
import type { HookEngine } from '@fluxos/extensions/hooks/hookEngine'
import type { McpClient } from '@fluxos/extensions/mcp/client'
import { getMcpAgentTools } from '@fluxos/extensions/mcp/toolBridge'
import type { ModelProtocol } from '@fluxos/models/modelProtocol'
import { ModelSurface } from '@fluxos/models/modelSurface'
import { presentRequestError } from '@fluxos/presentation/requestErrorPresentation'
import { RuntimeTaskManager } from '@fluxos/tools/runtimeTaskManager'
import type { GitDiffScope, GitIntegrationState, GitOperationResult } from '@fluxos/tools/gitService'
import { createDefaultPipeline, type PermissionPipeline } from '@fluxos/tools/permissions'
import { normalizeBuiltInToolArguments } from '@fluxos/tools/toolArgumentNormalization'
import type { ToolOperationStore } from '@fluxos/tools/toolOperationStore'
import { getToolByName, getToolsForMode } from '@fluxos/tools/toolRegistry'
import { formatIncompleteChildNotice } from './agentJoinCoordinator'
import { AgentOrchestrator } from './agentOrchestrator'
import { CacheMonitor, type CacheBreakResult } from './cacheMonitor'
import type { ContinuationWorkspaceSnapshot } from './contextCompaction'
import { ContextManager } from './contextManager'
import { effectiveInputWindow } from './contextPolicy'
import { compileFactLedger, evaluateDeliveryGate, type FactLedgerSnapshot, type RunGateLatch } from './factLedger'
import { PeriodicToolLoopDetector } from './loopDetector'
import { AgentContextCoordinator, type PreservedContextFile } from './runtime/agentContextCoordinator'
import { AgentEventHub } from './runtime/agentEventHub'
import { AgentRunLifecycle } from './runtime/agentRunLifecycle'
import { AgentSessionRehydrator, type PersistedAgentMessage } from './runtime/agentSessionRehydrator'
import { ApprovalCoordinator } from './runtime/approvalCoordinator'
import type { ChildAgentController } from './runtime/childAgentController'
import { CommandTerminalTools, type BackgroundTerminalEntry } from './runtime/commandTerminalTools'
import { CompactionEngine, type WarmRequestPrefix } from './runtime/compactionEngine'
import { ExtensionAndWorkflowTools, type InteractiveRequestEnvelope } from './runtime/extensionAndWorkflowTools'
import { GitController } from './runtime/gitController'
import { ModelRequestTracker } from './runtime/modelRequestTracker'
import { ModelStreamControl } from './runtime/modelStreamControl'
import { ModelTurnRunner, type PromptModuleSnapshot } from './runtime/modelTurnRunner'
import { ObservedFileRegistry } from './runtime/observedFileRegistry'
import type { AgentRunControlSnapshot } from './runtime/runControl'
import type { StreamingToolScheduler } from './runtime/streamingToolScheduler'
import { SubAgentTaskManager } from './runtime/subAgentTaskManager'
import { ToolCallLifecycle } from './runtime/toolCallLifecycle'
import type { ToolDispatchOutput } from './runtime/toolDispatchResult'
import { ToolExecutionCoordinator } from './runtime/toolExecutionCoordinator'
import { getFluxOsSpillRoot, ToolOutputStore } from './runtime/toolOutputStore'
import {
  describeSemanticToolActivity,
  describeSemanticToolPermission,
  ToolPermissionAndHookGate,
} from './runtime/toolPermissionAndHookGate'
import type {
  RuntimeFilesystemRewindReceipt,
  RuntimeRewindOptions,
  WorkspaceCasStoreLike,
} from './runtime/workspaceCasStore'
import { WorkspaceFileTools } from './runtime/workspaceFileTools'
import { WorldStateDeltaTracker } from './runtime/worldStateDelta'
import { type SubAgentBudgetConfig } from './subAgentBudget'
import { injectSubAgentDeliveries } from './subAgentDelivery'
import { getAvailableAgentTypes, SubAgentRegistry, type SubAgentCatalogModel } from './subAgentRegistry'
import { childCompletionBlocker, effectiveRequiredChildren, reconcileSubAgentSteps } from './subAgentStepCoordinator'
import { invalidateStaticPromptCache } from './systemPrompt'
import { TaskManager, type TaskTreeNode } from './taskManager'
import { dispatchTaskTool, type TaskSystemCreationEvent } from './taskToolDispatcher'
import type { ToolCallBatch } from './toolCallOrchestrator'
import { toolCallSignature } from './toolExecutionLedger'
import { WorkExecutionTracker } from './workExecutionTracker'

export {
  extractResponsesReasoningEventDelta,
  extractResponsesReasoningSummary,
} from '@fluxos/models/modelStream'
export {
  appendRuntimeContextToLatestUserMessage,
  normalizeAnthropicToolMessages,
} from '@fluxos/models/modelMessages'
export { splitTurnsForCompaction } from './contextCompactionBoundary'
export { downgradeReasoningEffort } from '@fluxos/models/requestCompatibility'

export function countTurnContextChars(turn: AgentTurn): number {
  let total = turn.content?.length ?? 0
  total += turn.metadata?.runtimeContext?.length ?? 0

  if (turn.toolCalls) {
    for (const toolCall of turn.toolCalls) {
      const invocation = toolCall.modelInvocation ?? toolCall
      total += invocation.name.length + 2
      try {
        total += JSON.stringify(invocation.arguments).length
      } catch {}
    }
  }
  if (turn.toolResults) {
    for (const toolResult of turn.toolResults) {
      total += toolResult.output.length + 1
      const change = toolResult.changeSummary
      if (change) {
        total += change.path.length + change.operation.length
        total += change.preview?.length ?? 0
        total += change.oldPreview?.length ?? 0
        total += change.before?.length ?? 0
        total += change.after?.length ?? 0
      }
    }
  }

  const rawReasoning = turn.metadata?.rawReasoningPayload
  let rawReasoningChars = rawReasoning?.reasoningContent?.length ?? 0
  if (rawReasoning?.blocks) {
    for (const block of rawReasoning.blocks) {
      rawReasoningChars += block.thinking?.length ?? 0
      rawReasoningChars += block.signature?.length ?? 0
      rawReasoningChars += block.data?.length ?? 0
    }
  }
  total += rawReasoningChars > 0
    ? rawReasoningChars
    : (turn.metadata?.thinking?.content.length ?? 0)
  return total
}

const MAX_IDENTICAL_TOOL_FAILURES = 3
const DEFAULT_MAX_TOOL_ROUNDS_PER_RUN = 96
const MAX_OUTPUT_LIMIT_TOOL_CONTINUATIONS = 2

export type AgentEventType =
  | { type: 'run:state'; state: AgentRunState }
  | { type: 'turn:start'; turn: AgentTurn }
  | { type: 'turn:complete'; turn: AgentTurn }
  | { type: 'tool:call'; toolCall: ToolCall }
  | { type: 'tool:result'; toolResult: ToolResult }
  | { type: 'task:update'; taskId: string; status: string; progress: number }
  | { type: 'work:execution'; snapshot: WorkExecutionSnapshot }
  | { type: 'mode:change'; from: AgentMode; to: AgentMode }
  | { type: 'session:complete'; session: AgentSession }
  | { type: 'error'; error: string }
  | { type: 'notification'; message: string; level: 'info' | 'success' | 'warning' | 'error' }
  | { type: 'model:protocol'; phase: 'attempt' | 'fallback' | 'success'; protocol: ModelProtocol; url: string; message?: string }
  | { type: 'stream:delta'; text: string; turnId?: string }
  | { type: 'stream:thinking_delta'; text: string }
  | { type: 'stream:tool_call_delta'; toolCallId: string; toolName: string; partialJson: string }
  | { type: 'stream:start' }
  | { type: 'stream:end'; interrupted?: boolean }
  | { type: 'stream:usage'; usage: TokenUsage; requestId?: string; attemptId?: string }
  | { type: 'model:request'; request: ModelRequestRecord }
  | { type: 'ask:user'; question: string; options?: string[]; reason?: string; command?: string; requestId?: string; toolName?: string; path?: string; queuedCount?: number; ui?: WorkflowSurfaceSpec }
  | { type: 'approval:state'; requestId: string; requestKind: 'permission' | 'input'; state: 'requested' | 'resolved' | 'cancelled'; decision?: string; question: string; options?: string[]; reason?: string; toolName?: string; path?: string; ui?: WorkflowSurfaceSpec }
  | { type: 'input:state'; inputId: string; intent: 'steer'; state: 'accepted' | 'committed' | 'rejected'; text: string; reason?: string }
  | { type: 'active:task'; context: import('./taskManager').ActiveTaskContext | null }
  | { type: 'terminal:sessions'; sessions: TerminalSessionInfo[] }
  | { type: 'runtime-task:created'; task: RuntimeTask }
  | { type: 'runtime-task:updated'; task: RuntimeTask }
  | { type: 'runtime-task:finished'; task: RuntimeTask }
  | {
    type: 'task:system'
    context: import('./taskManager').ActiveTaskContext | null
    tree: TaskTreeNode[]
    creation?: TaskSystemCreationEvent | null
  }
  | { type: 'context:segment_created'; segment: ContextSegment }
  | { type: 'context:compaction_started'; state: ContextCompactionState }
  | { type: 'context:compaction_summarizing'; state: ContextCompactionState }
  | { type: 'context:compaction_fallback'; state: ContextCompactionState }
  | { type: 'context:compaction_committing'; state: ContextCompactionState }
  | { type: 'context:compaction_progress'; state: ContextCompactionState }
  | { type: 'context:compaction_completed'; state: ContextCompactionState }
  | { type: 'context:compaction_interrupted'; state: ContextCompactionState }
  | { type: 'context:compaction_failed'; state: ContextCompactionState }
  | { type: 'git:state'; state: GitIntegrationState }
  | { type: 'child-agent:update'; agent: ChildAgentSnapshot }
  | { type: 'subagent:start'; agentId: string; agentType: string; label: string; objective: string }
  | { type: 'subagent:progress'; agentId: string; agentType: string; label: string; event: SubAgentEvent }
  | { type: 'subagent:end'; agentId: string; agentType: string; ok: boolean; elapsedMs: number }
  | { type: 'cache:diagnostic'; result: CacheBreakResult }
  | { type: 'cache:modules'; modules: PromptModuleSnapshot[] }

export type AgentEventListener = (event: AgentEventType) => void
export type AgentEventRecorder = (event: AgentEventType) => void

export interface AgentRunOptions {
  reuseLastUserTurn?: boolean
  attachments?: AgentAttachment[]
  capabilities?: NonNullable<AgentTurn['metadata']>['capabilities']
  userTurnId?: string
  workflowContext?: string
  workflow?: WorkflowRunContract
  onWorkflowProgress?: (update: WorkflowProgressUpdate) => void
  ephemeralBoot?: boolean
}

export class AgentEngine {
  private session: AgentSession
  private taskManager: TaskManager
  private workExecution: WorkExecutionTracker
  private readonly events = new AgentEventHub<AgentEventType>()
  private readonly sessionRehydrator = new AgentSessionRehydrator()
  private readonly runLifecycle: AgentRunLifecycle<AgentTurn[]>
  private destroyed = false
  private shutdownPromise: Promise<void> | null = null
  private runStopCleanup: Promise<void> | null = null
  private get runControl() { return this.runLifecycle.control }
  private get currentRunPromise(): Promise<AgentTurn[]> | null { return this.runLifecycle.getRunPromise() }
  private get abortController(): AbortController | null { return this.runControl.getRunController() }
  private set abortController(controller: AbortController | null) { this.runControl.setRunController(controller) }
  private get operationAbortController(): AbortController | null { return this.runControl.getOperationController() }
  private set operationAbortController(controller: AbortController | null) { this.runControl.setOperationController(controller) }
  private readonly modelStreams = new ModelStreamControl()
  private unsubscribeTaskManager: (() => void) | null = null
  private readonly contextCoordinator: AgentContextCoordinator
  private get contextManager(): ContextManager { return this.contextCoordinator.manager }
  private get compressionPreparedTurnCount(): number { return this.contextCoordinator.compressionPreparedTurnCount }
  private set compressionPreparedTurnCount(value: number) { this.contextCoordinator.compressionPreparedTurnCount = value }
  private get forceContextCompactionBeforeNextCall(): boolean { return this.contextCoordinator.forceContextCompactionBeforeNextCall }
  private set forceContextCompactionBeforeNextCall(value: boolean) { this.contextCoordinator.forceContextCompactionBeforeNextCall = value }
  private get contextLimitRetryInProgress(): boolean { return this.contextCoordinator.contextLimitRetryInProgress }
  private set contextLimitRetryInProgress(value: boolean) { this.contextCoordinator.contextLimitRetryInProgress = value }
  private readonly interactiveRequests: ApprovalCoordinator<InteractiveRequestEnvelope, string>
  private readonly resolvedAskUserResponses = new Map<string, string>()
  private toolCallTaskMap: Map<string, string> = new Map()
  private commandToolCallSessions = new Map<string, string>()
  private fileBeforeSnapshots: Map<string, string | null> = new Map()
  private agentBackgroundSessions: Map<string, BackgroundTerminalEntry> = new Map()
  private readonly worldStateDelta = new WorldStateDeltaTracker()
  private promoteDiscoveredToolsToTopLevel = false
  private cacheMonitor = new CacheMonitor()
  private modelSurface = new ModelSurface()
  private permissions: PermissionPipeline = createDefaultPipeline()
  private currentRunToolNames: string[] = []
  private currentRunReadFiles: Set<string> = new Set()
  private currentRunSuccessfulReadFiles: Set<string> = new Set()
  private currentRunSearches: Set<string> = new Set()
  private currentRunSuccessfulSearches: Set<string> = new Set()
  private readonly toolCallLifecycle: ToolCallLifecycle
  private readonly agentRegistry = new SubAgentRegistry()
  private readonly toolExecutionCoordinator: ToolExecutionCoordinator
  private disabledToolNames: Set<string> = new Set()
  private wireToolPrefixPolicy: { preserve: boolean; wireDisabledTools?: string[] } = { preserve: false }
  private readonly promotedToolNames: Set<string> = new Set()
  private activeSpeculativeScheduler: StreamingToolScheduler | null = null
  private speculativeToolExecutionEnabled = false
  private readonly observedFiles = new ObservedFileRegistry()
  private strictReadBeforeWrite?: boolean
  private casStore?: WorkspaceCasStoreLike
  private availableModelPresets?: Array<string | SubAgentCatalogModel>
  private readonly toolOutputStore = new ToolOutputStore({
    entries: 32,
    sourceChars: 4_000_000,
    totalChars: 16_000_000,
    ttlMs: 30 * 60_000,
    spillRootDir: getFluxOsSpillRoot(),
    enableDiskSpill: true,
  })
  private pendingColdCachePrune = false
  private pendingAssistantMessageId: string | null = null
  private readonly modelRequestTracker = new ModelRequestTracker(request => this.emit({ type: 'model:request', request }))
  private toolExecutor: ToolExecutor
  private stateProvider: AgentStateProvider
  private subAgentTaskManager: SubAgentTaskManager
  readonly orchestration: AgentOrchestrator
  private mcpClient: McpClient | null = null
  private hookEngine: HookEngine | null = null
  private readonly startedSessionIds = new Set<string>()
  private interruptHookEmittedRunId: string | null = null
  private activatedRunSkills = new Map<string, NonNullable<AgentConfig['enabledSkills']>[number]>()
  private activeWorkflowContract: WorkflowRunContract | null = null
  private completedWorkflowStages = new Set<string>()
  private workflowProgressHandler: ((update: WorkflowProgressUpdate) => void) | null = null
  private recordUserRuntimeContext?: (turnId: string, runtimeContext: string) => void
  private commitContextCheckpoint?: (commit: ContextCompactionCommit) => void
  private modelRequestGuard?: () => void

  private readonly gitController: GitController
  private readonly workspaceFileTools: WorkspaceFileTools
  private readonly commandTerminalTools: CommandTerminalTools
  private readonly extensionTools: ExtensionAndWorkflowTools
  private readonly toolPermissionGate: ToolPermissionAndHookGate
  private readonly compactionEngine: CompactionEngine
  private readonly modelTurnRunner: ModelTurnRunner

  constructor(
    private config: AgentConfig,
    toolExecutor: ToolExecutor,
    stateProvider: AgentStateProvider,
    subAgentTaskManager?: SubAgentTaskManager,
    operationServices?: {
      store?: ToolOperationStore
      memoryRoot?: string
      globalMemoryRoot?: string
      casStore?: WorkspaceCasStoreLike
      strictReadBeforeWrite?: boolean
    },
  ) {
    this.toolExecutor = toolExecutor
    this.stateProvider = stateProvider
    this.casStore = operationServices?.casStore
    this.strictReadBeforeWrite = operationServices?.strictReadBeforeWrite
    this.promoteDiscoveredToolsToTopLevel = (config as { promoteDiscoveredToolsToTopLevel?: boolean }).promoteDiscoveredToolsToTopLevel === true
    this.contextCoordinator = new AgentContextCoordinator(stateProvider, {
      onCompactionEvent: (eventType, state) => {
        this.emit({ type: eventType, state } as AgentEventType)
      },
    })
    this.subAgentTaskManager = subAgentTaskManager || new SubAgentTaskManager({
      workspacePath: config.workspacePath || '',
      runtimeTaskManager: new RuntimeTaskManager({ defaultOwnerSessionId: config.conversationId }),
      ownerSessionId: config.conversationId,
      storageDir: false,
    })
    this.interactiveRequests = new ApprovalCoordinator(
      (request, queuedCount) => {
        const semanticPermission = request.event.toolName
          ? describeSemanticToolPermission(request.event.toolName, {})
          : null
        this.setRunStateAfterPause(request.kind === 'permission' ? 'awaiting_approval' : 'awaiting_input', {
          detail: request.kind === 'permission'
            ? semanticPermission ? `等待确认：${semanticPermission.title}` : `Reviewing ${request.event.toolName || 'tool'}`
            : 'Waiting for your answer',
          activeTool: request.event.toolName,
        })
        this.emit({ ...request.event, queuedCount })
      },
      ({ request, state, decision }) => {
        this.emit({
          type: 'approval:state',
          requestId: request.id,
          requestKind: request.kind,
          state,
          decision,
          question: request.event.question,
          options: request.event.options,
          reason: request.event.reason,
          toolName: request.event.toolName,
          path: request.event.path,
          ui: request.event.ui,
        })
      },
    )
    this.permissions.setApprovalPolicy(config.approvalPolicy || 'agent')
    const now = Date.now()
    this.session = {
      id: config.conversationId || generateSessionId(),
      mode: config.mode,
      turns: [],
      currentTaskId: null,
      createdAt: now,
      updatedAt: now,
      workspacePath: config.workspacePath,
      workspaceName: config.workspaceName,
      totalTokens: { input: 0, output: 0 },
      modelSurface: this.modelSurface.getState(),
    }
    this.taskManager = new TaskManager()
    this.taskManager.setCompletionGuard(task => childCompletionBlocker(
      task,
      this.taskManager,
      this.orchestration.currentRunSubAgents(),
      new Set(
        this.subAgentTaskManager
          .listPendingCompletions(this.config.conversationId, this.workExecution.getCurrentRunId() || undefined)
          .map(result => result.agentId),
      ),
    ))
    this.workExecution = new WorkExecutionTracker(this.session.id)
    this.orchestration = new AgentOrchestrator({
      getConfig: () => this.config,
      getRunId: () => this.workExecution.getCurrentRunId(),
      getParentObjective: () => this.workExecution.getSnapshot(this.taskManager).runs.find(run => run.id === this.workExecution.getCurrentRunId())?.objective,
      getTaskManager: () => this.taskManager,
      getForkableTurns: () => this.getForkableParentTurns(),
      getParentWireDisabledTools: () => this.getWireDisabledToolNames(),
      getParentPromotedTools: () => this.getPromotedToolNames(),
      getAvailableModelPresets: () => this.availableModelPresets,
      stateProvider,
      toolExecutor,
      registry: this.agentRegistry,
      tasks: this.subAgentTaskManager,
      emit: event => this.emit(event),
    })
    this.runLifecycle = new AgentRunLifecycle<AgentTurn[]>({
      onStateChanged: state => {
        this.workExecution.setPhase(state.phase, state.detail)
        this.emit({ type: 'run:state', state })
        this.emitWorkExecution()
      },
      onStateFallback: state => {
        this.workExecution.setPhase(state.phase, state.detail)
      },
      onInputState: (input, state, reason) => {
        this.emit({
          type: 'input:state',
          inputId: input.id,
          intent: 'steer',
          state,
          text: input.text,
          ...(reason ? { reason } : {}),
        })
      },
      onNotification: message => this.emit({ type: 'notification', message, level: 'info' }),
    })

    this.gitController = new GitController({
      getConfig: () => this.config,
      getToolExecutor: () => this.toolExecutor,
      initializeGit: force => this.initializeGit(force),
      invalidateStaticPromptCache: () => invalidateStaticPromptCache(),
      emitGitState: state => this.emit({ type: 'git:state', state }),
    }, now)

    this.workspaceFileTools = new WorkspaceFileTools({
      getConfig: () => this.config,
      getSession: () => this.session,
      getStateProvider: () => this.stateProvider,
      getToolExecutor: () => this.toolExecutor,
      getConversationId: () => this.getConversationId(),
      getCurrentRunId: () => this.workExecution.getCurrentRunId(),
      isRunning: () => this.runLifecycle.isRunning(),
      getStrictReadBeforeWrite: () => this.strictReadBeforeWrite,
      getCasStore: () => this.casStore,
      getObservedFiles: () => this.observedFiles,
      getFileBeforeSnapshots: () => this.fileBeforeSnapshots,
      getToolOutputStore: () => this.toolOutputStore,
      getModelSurface: () => this.modelSurface,
      getHookEngine: () => this.hookEngine,
      hasHookRulesForEvent: event => this.hasHookRulesForEvent(event),
      getFullConversationTurns: () => this.getFullConversationTurns(),
      resolveToolDefinition: name => this.resolveToolDefinition(name),
      validateToolCall: (tc, tool) => this.validateToolCall(tc, tool),
      currentTurnIdForCas: () => this.currentTurnIdForCas(),
      outputSourceScope: () => this.outputSourceScope(),
    })

    this.commandTerminalTools = new CommandTerminalTools({
      getConfig: () => this.config,
      getSession: () => this.session,
      getToolExecutor: () => this.toolExecutor,
      getConversationId: () => this.getConversationId(),
      getCurrentRunId: () => this.workExecution.getCurrentRunId(),
      getRunControl: () => this.runControl,
      getCasStore: () => this.casStore,
      getObservedFiles: () => this.observedFiles,
      getAgentBackgroundSessions: () => this.agentBackgroundSessions,
      getHookEngine: () => this.hookEngine,
      hasHookRulesForEvent: event => this.hasHookRulesForEvent(event),
      currentTurnIdForCas: () => this.currentTurnIdForCas(),
      syncObservedFilesAfterCommand: (base, sig) => this.workspaceFileTools.syncObservedFilesAfterCommand(base, sig),
      emitTerminalSessionsEvent: sessions => this.emit({ type: 'terminal:sessions', sessions }),
    })

    this.extensionTools = new ExtensionAndWorkflowTools({
      getConfig: () => this.config,
      getSession: () => this.session,
      getStateProvider: () => this.stateProvider,
      getToolExecutor: () => this.toolExecutor,
      getMcpClient: () => this.mcpClient,
      getModelSurface: () => this.modelSurface,
      getRunControl: () => this.runControl,
      getCurrentRunId: () => this.workExecution.getCurrentRunId(),
      isRunning: () => this.isRunning(),
      isContextCompacting: () => this.isContextCompacting(),
      getDisabledToolNames: () => this.disabledToolNames,
      modelDisabledToolNames: () => this.modelDisabledToolNames(),
      getPromoteDiscoveredToolsToTopLevel: () => this.promoteDiscoveredToolsToTopLevel,
      getPromotedToolNamesSet: () => this.promotedToolNames,
      getActivatedRunSkills: () => this.activatedRunSkills,
      getActiveWorkflowContract: () => this.activeWorkflowContract,
      getCompletedWorkflowStages: () => this.completedWorkflowStages,
      getWorkflowProgressHandler: () => this.workflowProgressHandler,
      getInteractiveRequests: () => this.interactiveRequests,
      getResolvedAskUserResponses: () => this.resolvedAskUserResponses,
      getObservedFiles: () => this.observedFiles,
      getFullConversationTurns: () => this.getFullConversationTurns(),
      resolveToolDefinition: name => this.resolveToolDefinition(name),
      prepareToolCallWithPreHooks: (tc, tool, sig) => this.prepareToolCallWithPreHooks(tc, tool, sig),
      validateToolCall: (tc, tool) => this.validateToolCall(tc, tool),
      checkToolPermission: (tc, sig) => this.checkToolPermission(tc, sig),
      dispatchValidatedTool: (tc, tool, sig) => this.dispatchValidatedTool(tc, tool, sig),
      requestWorkflowSurface: req => this.requestWorkflowSurface(req),
      sendCompactionAttempt: (reqId, proto, cfg, url, hdrs, body, opts, purpose) =>
        this.sendCompactionAttempt(reqId, proto, cfg, url, hdrs, body, opts, purpose),
      emitNotification: (message, level) => this.emit({ type: 'notification', message, level }),
    })

    this.toolPermissionGate = new ToolPermissionAndHookGate({
      getConfig: () => this.config,
      getSession: () => this.session,
      getStateProvider: () => this.stateProvider,
      getToolExecutor: () => this.toolExecutor,
      getPermissions: () => this.permissions,
      getHookEngine: () => this.hookEngine,
      hasHookRulesForEvent: event => this.hasHookRulesForEvent(event),
      getRunControl: () => this.runControl,
      getCurrentRunId: () => this.workExecution.getCurrentRunId(),
      getDisabledToolNames: () => this.disabledToolNames,
      getFileBeforeSnapshots: () => this.fileBeforeSnapshots,
      getToolOutputStore: () => this.toolOutputStore,
      getInteractiveRequests: () => this.interactiveRequests,
      resolveToolDefinition: name => this.resolveToolDefinition(name),
      workflowBlockedToolMessage: tc => this.workflowBlockedToolMessage(tc),
      outputSourceScope: () => this.outputSourceScope(),
      recordToolUsage: (name, args) => this.recordToolUsage(name, args),
      recordSuccessfulToolUsage: (name, args, out) => this.recordSuccessfulToolUsage(name, args, out),
      buildDiffSnapshot: (before, after) => this.workspaceFileTools.buildDiffSnapshot(before, after),
      dispatchTool: (name, args, id, sig) => this.dispatchTool(name, args, id, sig),
      setRunState: (phase, opts) => this.setRunState(phase, opts),
    })

    this.compactionEngine = new CompactionEngine({
      getConfig: () => this.config,
      getSession: () => this.session,
      getStateProvider: () => this.stateProvider,
      getToolExecutor: () => this.toolExecutor,
      getContextCoordinator: () => this.contextCoordinator,
      getContextManager: () => this.contextManager,
      getModelSurface: () => this.modelSurface,
      getCacheMonitor: () => this.cacheMonitor,
      getTaskManager: () => this.taskManager,
      getToolCallLifecycle: () => this.toolCallLifecycle,
      getObservedFiles: () => this.observedFiles,
      getRunControl: () => this.runControl,
      getHookEngine: () => this.hookEngine,
      hasHookRulesForEvent: event => this.hasHookRulesForEvent(event),
      isDestroyed: () => this.destroyed,
      isPartOfActiveRun: () => Boolean(this.currentRunPromise) && this.runLifecycle.getState().phase !== 'completed',
      getCurrentRunId: () => this.workExecution.getCurrentRunId(),
      getPendingColdCachePrune: () => this.pendingColdCachePrune,
      setPendingColdCachePrune: value => { this.pendingColdCachePrune = value },
      getCachedGitStatus: () => this.gitController.getCachedGitStatus(),
      isGitEnabled: () => this.gitController.isEnabled(),
      refreshGitStatus: () => this.refreshGitStatus(),
      maybeRefreshWorkspaceMemory: sig => this.extensionTools.maybeRefreshWorkspaceMemory(sig),
      getWorkspaceMemoryText: () => this.extensionTools.workspaceMemoryText,
      countTurnChars: turn => countTurnContextChars(turn),
      getFactLedgerSnapshot: () => this.getFactLedgerSnapshot(),
      buildWorkExecutionContext: () => this.buildWorkExecutionContext(),
      resolveToolDefinition: name => this.resolveToolDefinition(name),
      validateToolCall: (tc, tool) => this.validateToolCall(tc, tool),
      collectContinuationWorkspaceSnapshot: sig => this.collectContinuationWorkspaceSnapshot(sig),
      generateContinuationSummary: (oldTurns, recentTurns, ws, prev, facts, custom) =>
        this.generateContinuationSummary(oldTurns, recentTurns, ws, prev, facts, custom),
      requestContinuationSummary: (cfg, prompts, maxTokens) => this.requestContinuationSummary(cfg, prompts, maxTokens),
      sendCompactionAttempt: (reqId, proto, cfg, url, hdrs, body, opts, purpose) =>
        this.sendCompactionAttempt(reqId, proto, cfg, url, hdrs, body, opts, purpose),
      commitContextCheckpoint: commit => this.commitContextCheckpoint?.(commit),
      setRunState: (phase, opts) => this.setRunState(phase, opts),
      emitNotification: (message, level) => this.emit({ type: 'notification', message, level }),
      emitSegmentCreated: segment => this.emit({ type: 'context:segment_created', segment }),
    })

    this.modelTurnRunner = new ModelTurnRunner({
      getConfig: () => this.config,
      getSession: () => this.session,
      getStateProvider: () => this.stateProvider,
      getToolExecutor: () => this.toolExecutor,
      getContextCoordinator: () => this.contextCoordinator,
      getContextManager: () => this.contextManager,
      getModelSurface: () => this.modelSurface,
      getCacheMonitor: () => this.cacheMonitor,
      getModelStreams: () => this.modelStreams,
      getModelRequestTracker: () => this.modelRequestTracker,
      getWorldStateDelta: () => this.worldStateDelta,
      getRunControl: () => this.runControl,
      isRunning: () => this.runLifecycle.isRunning(),
      getCurrentRunId: () => this.workExecution.getCurrentRunId(),
      getSpeculativeToolExecutionEnabled: () => this.speculativeToolExecutionEnabled,
      getActiveSpeculativeScheduler: () => this.activeSpeculativeScheduler,
      setActiveSpeculativeScheduler: s => { this.activeSpeculativeScheduler = s },
      getModelRequestGuard: () => this.modelRequestGuard,
      getActivatedRunSkills: () => this.activatedRunSkills,
      getAgentDefinitions: () => this.getAgentDefinitions(),
      getWireDisabledToolNames: () => this.getWireDisabledToolNames(),
      resolvePromotedExternalTools: resident => this.extensionTools.resolvePromotedExternalTools(resident),
      resolveToolDefinition: name => this.resolveToolDefinition(name),
      decodeModelToolCall: call => this.extensionTools.decodeModelToolCall(call),
      canSpeculativelyExecuteTool: (tc, tool) => this.toolPermissionGate.canSpeculativelyExecuteTool(tc, tool),
      executeSpeculativeReadOnlyTool: (tc, sig) => this.toolPermissionGate.executeSpeculativeReadOnlyTool(tc, sig),
      ensureScheduledWorkStep: () => this.ensureScheduledWorkStep(),
      maybeRefreshWorkspaceMemory: sig => this.extensionTools.maybeRefreshWorkspaceMemory(sig),
      getWorkspaceMemoryText: () => this.extensionTools.workspaceMemoryText,
      refreshGitStatus: () => this.refreshGitStatus(),
      recordUserRuntimeContext: (turnId, ctx) => this.recordUserRuntimeContext?.(turnId, ctx),
      buildPreservedFilesContext: files => this.compactionEngine.buildPreservedFilesContext(files),
      prepareModelSurfaceForRequest: (cfg, model, preserved, skills) =>
        this.prepareModelSurfaceForRequest(cfg, model, preserved, skills),
      buildApiMessages: (sys, prov, turns, sig) => this.buildApiMessages(sys, prov, turns, sig),
      rememberWarmRequestPrefix: (proto, body, cfg) => this.compactionEngine.rememberWarmRequestPrefix(proto, body, cfg),
      isContextLimitError: msg => this.compactionEngine.isContextLimitError(msg),
      prepareContextWindow: () => this.prepareContextWindow(),
      callModel: () => this.callModel(),
      callModelProvider: (proto, cfg, model, msgs, start) => this.callModelProvider(proto, cfg, model, msgs, start),
      createAssistantTurn: (content, calls, meta) => this.createAssistantTurn(content, calls, meta),
      createMockTurn: () => this.createMockTurn(),
      consumeOrEnsurePendingAssistantMessageId: () => (this.pendingAssistantMessageId ??= generateTurnId()),
      setRunState: (phase, opts) => this.setRunState(phase, opts),
      emitEvent: event => this.emit(event as AgentEventType),
    })

    this.toolCallLifecycle = new ToolCallLifecycle({
      runControl: this.runControl,
      resolveTool: name => this.resolveToolDefinition(name),
      beforeValidate: (toolCall, tool, signal) => this.prepareToolCallWithPreHooks(toolCall, tool, signal),
      validate: (toolCall, tool) => this.validateToolCall(toolCall, tool),
      authorize: (toolCall, signal) => this.checkToolPermission(toolCall, signal),
      execute: (toolCall, tool, signal) => this.dispatchValidatedTool(toolCall, tool, signal),
      getPolicySnapshot: () => this.permissions.getApprovalPolicy(),
      writeScope: () => ({
        workspacePath: this.config.workspacePath,
        sessionId: this.session.id,
        memoryRoot: operationServices?.memoryRoot,
        globalMemoryRoot: operationServices?.globalMemoryRoot,
      }),
      ...(operationServices?.store ? {
        operations: {
          store: operationServices.store,
          identity: (call: ToolCall) => {
            if (call.operationIdentity) {
              if (call.operationIdentity.sessionId !== this.session.id) throw new Error('Operation belongs to another session')
              return call.operationIdentity
            }
            const turns = this.session.turns
            for (let index = turns.length - 1; index >= 0; index--) {
              const turn = turns[index]!
              if (turn.role === 'assistant' && turn.toolCalls?.some(candidate => candidate.id === call.id)) {
                call.operationIdentity = { sessionId: this.session.id, turnId: turn.id, callId: call.id }
                return call.operationIdentity
              }
            }
            throw new Error('No assistant turn owns this durable tool operation')
          },
        },
      } : {}),
    })

    this.toolExecutionCoordinator = new ToolExecutionCoordinator({
      maxConcurrency: () => this.config.maxParallelToolCalls,
      resolveTool: name => this.resolveToolDefinition(name),
      isWrite: toolCall => this.isWriteToolCall(toolCall),
      isReadAfterWriteSensitive: toolCall => this.isReadAfterWriteSensitiveToolCall(toolCall),
      execute: (toolCall, signal) => this.executeSingleTool(toolCall, signal),
      onCallsStarted: toolCalls => {
        for (const toolCall of toolCalls) this.linkToolCallToActiveTask(toolCall)
        this.emitActiveTaskContext()
        for (const toolCall of toolCalls) this.emit({ type: 'tool:call', toolCall })
      },
      onResult: (_toolCall, result) => {
        try {
          this.emit({ type: 'tool:result', toolResult: result })
        } finally {
          this.updateTaskToolCallStatus(result)
        }
      },
      onSettled: () => this.emitActiveTaskContext(),
    })

    if (config.workspacePath) {
      this.agentRegistry.reload(config.workspacePath)
    }
    this.unsubscribeTaskManager = this.taskManager.subscribe(event => {
      if (event.type === 'task:created' || event.type === 'task:updated') {
        this.emit({
          type: 'task:update',
          taskId: event.task.id,
          status: event.task.status,
          progress: event.task.progress,
        })
        this.emitActiveTaskContext()
        this.emitWorkExecution()
      }
      if (event.type === 'tasks:cleared') {
        this.emitActiveTaskContext()
        this.emitWorkExecution()
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Collaborator configuration & delegation accessors
  // ---------------------------------------------------------------------------

  setChildAgentController(controller: ChildAgentController): void {
    controller.setHookEngine(this.hookEngine)
    this.orchestration.setChildAgentController(controller)
  }
  getChildAgentController(): ChildAgentController | null { return this.orchestration.getChildAgentController() }
  getSwarmTaskBoard() { return this.orchestration.getSwarmTaskBoard() }
  setSwarmTaskBoard(board: ReturnType<AgentOrchestrator['getSwarmTaskBoard']>): void { this.orchestration.setSwarmTaskBoard(board) }
  publishChildAgentSnapshot(agent: ChildAgentSnapshot): void { this.emit({ type: 'child-agent:update', agent }) }
  followupChildAgent(agentId: string, message: string): string { return this.orchestration.followupChildAgent(agentId, message) }
  closeChildAgent(agentId: string): Promise<void> { return this.orchestration.close(agentId) }
  retrySubAgentTask(taskId: string): RuntimeTask { return this.orchestration.retrySubAgentTask(taskId) }
  getObservedFileRegistry(): ObservedFileRegistry { return this.observedFiles }
  setStrictReadBeforeWrite(strict: boolean | undefined): void { this.strictReadBeforeWrite = strict }
  setWorkspaceCasStore(store: WorkspaceCasStoreLike | undefined): void { this.casStore = store }
  getWorkspaceCasStore(): WorkspaceCasStoreLike | undefined { return this.casStore }
  setAvailableModelPresets(presets?: ReadonlyArray<string | SubAgentCatalogModel>): void {
    this.availableModelPresets = presets ? [...presets] : undefined
  }
  enableSpeculativeToolExecution(enabled = true): void { this.speculativeToolExecutionEnabled = enabled }
  setPromoteDiscoveredToolsToTopLevel(enabled: boolean): void { this.promoteDiscoveredToolsToTopLevel = enabled }
  getPromotedToolNames(): string[] { return [...this.promotedToolNames] }
  clearPromotedTools(): void { this.promotedToolNames.clear() }
  clearObservedFiles(): void { this.observedFiles.clear() }
  setWireToolPrefixPolicy(policy: { preserve: boolean; wireDisabledTools?: string[]; promotedTools?: string[] }): void {
    this.wireToolPrefixPolicy = {
      preserve: policy.preserve,
      ...(policy.wireDisabledTools ? { wireDisabledTools: [...policy.wireDisabledTools] } : {}),
    }
    if (policy.promotedTools) {
      for (const name of policy.promotedTools) {
        if (name && this.promotedToolNames.size < 24) this.promotedToolNames.add(name)
      }
    }
  }
  setMcpClient(client: McpClient): void {
    this.toolOutputStore.clear()
    this.mcpClient = client
  }
  setHookEngine(engine: HookEngine | null): void {
    this.hookEngine = engine
    this.subAgentTaskManager.setHookEngine(engine)
    this.orchestration.getChildAgentController()?.setHookEngine(engine)
  }
  getHookEngine(): HookEngine | null { return this.hookEngine }
  getPermissions(): PermissionPipeline { return this.permissions }
  setEventRecorder(recorder: AgentEventRecorder | null): void { this.events.setRecorder(recorder) }
  setUserRuntimeContextRecorder(recorder: ((turnId: string, runtimeContext: string) => void) | undefined): void {
    this.recordUserRuntimeContext = recorder
  }
  setModelSurfaceSnapshotRecorder(recorder: ((id: string, update: ModelSurfaceSnapshotUpdate) => void) | undefined): void {
    this.modelSurface.setSnapshotRecorder(recorder)
  }
  setContextCompactionRecorder(recorder: ((commit: ContextCompactionCommit) => void) | undefined): void {
    this.commitContextCheckpoint = recorder
  }
  setModelRequestGuard(guard?: () => void): void { this.modelRequestGuard = guard }
  setSubAgentBudget(config: Partial<SubAgentBudgetConfig>): SubAgentBudgetConfig { return this.orchestration.setSubAgentBudget(config) }
  getSubAgentBudget(): SubAgentBudgetConfig { return this.orchestration.getSubAgentBudget() }

  private hasHookRulesForEvent(event: HookEventName): boolean {
    if (!this.hookEngine) return false
    return (
      this.hookEngine.listConfiguredHooks().some(h => h.event === event)
      || this.hookEngine.getRules().some(r => r.event === event)
    )
  }

  // ---------------------------------------------------------------------------
  // Lifecycle, configuration & session state
  // ---------------------------------------------------------------------------

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    const errors: unknown[] = []
    for (const dispose of [
      () => this.activeSpeculativeScheduler?.discard(),
      () => this.unsubscribeTaskManager?.(),
      () => this.runLifecycle.destroy(),
      () => this.contextCoordinator.destroy(),
      () => this.interactiveRequests.cancelAll(),
      () => this.resolvedAskUserResponses.clear(),
      () => this.modelStreams.clear(),
      () => this.toolOutputStore.clear(),
      () => this.observedFiles.clear(),
      () => this.promotedToolNames.clear(),
      () => this.subAgentTaskManager.destroy(),
      () => this.events.clear(),
    ]) {
      try { dispose() } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors, 'Agent destruction failed')
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.shutdownPromise = Promise.resolve().then(async () => {
      const errors: unknown[] = []
      try { this.abort() } catch (error) { errors.push(error) }
      try {
        await this.waitUntilIdle()
        await this.subAgentTaskManager.shutdown()
      } finally {
        this.destroy()
      }
      if (errors.length) throw new AggregateError(errors, 'Agent shutdown failed')
    })
    return this.shutdownPromise
  }

  getMode(): AgentMode { return this.session.mode }
  setMode(mode: AgentMode, options?: { emitRuntimeEvent?: boolean }): void {
    const oldMode = this.session.mode
    this.session.mode = mode
    this.config.mode = mode
    invalidateStaticPromptCache()
    if (options?.emitRuntimeEvent !== false) this.emit({ type: 'mode:change', from: oldMode, to: mode })
  }
  setAppendSystemPrompt(appendSystemPrompt: string | undefined): void { this.config.appendSystemPrompt = appendSystemPrompt }
  setConversationId(conversationId: string): void {
    this.config.conversationId = conversationId
    this.session.id = conversationId
    this.stateProvider.setConversationId?.(conversationId)
    this.workExecution.setConversationId(conversationId)
  }
  getConversationId(): string | undefined { return this.config.conversationId }

  updateRuntimeConfiguration(update: Partial<Pick<AgentConfig,
    'approvalPolicy' | 'capabilityProfile' | 'sandbox' | 'gitEnabled' | 'contextWindow' | 'maxTokens' | 'profileSystemPrompt' | 'maxToolRounds' | 'maxParallelToolCalls'
  >>): void {
    if (update.approvalPolicy !== undefined && update.approvalPolicy !== this.config.approvalPolicy) {
      this.setApprovalPolicy(update.approvalPolicy)
    }
    if (update.gitEnabled !== undefined && update.gitEnabled !== this.gitController.isEnabled()) {
      this.setGitEnabled(update.gitEnabled)
    }
    if (update.capabilityProfile !== undefined) this.config.capabilityProfile = update.capabilityProfile
    if (update.sandbox !== undefined) {
      this.config.sandbox = normalizeSandboxConfig(update.sandbox)
      this.toolExecutor.setSandboxConfig?.(this.config.sandbox)
    }
    if (update.maxToolRounds !== undefined) this.config.maxToolRounds = update.maxToolRounds
    if (update.maxParallelToolCalls !== undefined) this.config.maxParallelToolCalls = update.maxParallelToolCalls
    if (update.contextWindow !== undefined) this.config.contextWindow = update.contextWindow
    if (update.maxTokens !== undefined) this.config.maxTokens = update.maxTokens
    if (update.profileSystemPrompt !== undefined && update.profileSystemPrompt !== this.config.profileSystemPrompt) {
      this.config.profileSystemPrompt = update.profileSystemPrompt
      invalidateStaticPromptCache()
      this.compactionEngine.warmRequestPrefixes.clear()
    }
  }

  setEnabledSkills(skills: AgentConfig['enabledSkills']): void {
    this.config.enabledSkills = skills
    const enabledById = new Map((skills ?? []).map(skill => [skill.id, skill]))
    for (const id of [...this.activatedRunSkills.keys()]) {
      const updated = enabledById.get(id)
      if (updated) this.activatedRunSkills.set(id, updated)
      else this.activatedRunSkills.delete(id)
    }
    this.extensionTools.syncActivatedSkillsFromHistory()
  }

  reloadAgents(): void {
    if (this.config.workspacePath) this.agentRegistry.reload(this.config.workspacePath)
  }
  isRunning(): boolean { return this.runLifecycle.isRunning() }
  getAgentDefinitions(): SubAgentDefinition[] { return this.agentRegistry.definitions() }
  getRunControlSnapshot(): AgentRunControlSnapshot { return this.runLifecycle.getControlSnapshot() }
  isContextCompacting(): boolean { return this.contextCoordinator.isCompacting() }
  setContextPolicy(mode: ContextPolicyMode): void {
    this.config.contextPolicy = mode
    this.compressionPreparedTurnCount = 0
  }
  setApprovalPolicy(policy: NonNullable<AgentConfig['approvalPolicy']>): void {
    this.config.approvalPolicy = policy
    this.permissions.setApprovalPolicy(policy)
  }
  getApprovalPolicy(): NonNullable<AgentConfig['approvalPolicy']> { return this.permissions.getApprovalPolicy() }

  // ---------------------------------------------------------------------------
  // Git forwarding API (preserves white-box spy compatibility)
  // ---------------------------------------------------------------------------

  getGitState(): GitIntegrationState { return this.gitController.getGitState() }
  setGitEnabled(enabled: boolean): void { this.gitController.setGitEnabled(enabled) }
  initializeGit(force = false): Promise<boolean> { return this.gitController.initializeGit(force) }
  refreshGitStatus(): Promise<void> { return this.gitController.refreshGitStatus() }
  stageGitPaths(paths: string[]): Promise<GitOperationResult> { return this.gitController.stageGitPaths(paths) }
  unstageGitPaths(paths: string[]): Promise<GitOperationResult> { return this.gitController.unstageGitPaths(paths) }
  commitGit(message: string, paths?: string[]): Promise<GitOperationResult> { return this.gitController.commitGit(message, paths) }
  createGitBranch(name: string, startPoint?: string): Promise<GitOperationResult> { return this.gitController.createGitBranch(name, startPoint) }
  switchGitBranch(name: string): Promise<GitOperationResult> { return this.gitController.switchGitBranch(name) }
  restoreGitPaths(paths: string[], source = 'HEAD'): Promise<GitOperationResult> { return this.gitController.restoreGitPaths(paths, source) }
  pushGit(options: { remote?: string; branch?: string; setUpstream?: boolean } = {}): Promise<GitOperationResult> { return this.gitController.pushGit(options) }
  readGitDiff(path?: string, scope: GitDiffScope = 'working'): Promise<GitOperationResult> { return this.gitController.readGitDiff(path, scope) }

  // ---------------------------------------------------------------------------
  // Token, context & compaction API
  // ---------------------------------------------------------------------------

  async compactContext(): Promise<void> {
    this.assertAvailable()
    await this.compactionEngine.performContextCompaction('manual')
  }

  getTokenUsage(): { input: number; output: number } { return { ...this.session.totalTokens } }

  getDetailedTokenUsage(): {
    input: number
    output: number
    cached: number
    reasoning: number
    cacheHitRate: number
    turns: number
  } {
    let turnInput = 0
    let turnOutput = 0
    let cached = 0
    let reasoning = 0
    let turns = 0
    for (const turn of this.session.turns) {
      if (turn.role !== 'assistant') continue
      if (!turn.metadata?.internal) turns += 1
      const tok = turn.metadata?.tokens
      if (!tok) continue
      turnInput += tok.input ?? 0
      turnOutput += tok.output ?? 0
      cached += tok.cached ?? 0
      reasoning += tok.reasoning ?? (turn.metadata?.thinking?.tokenCount ?? 0)
    }
    const input = Math.max(this.session.totalTokens.input, turnInput)
    const output = Math.max(this.session.totalTokens.output, turnOutput)
    const cacheHitRate = input > 0 ? Number(((cached / input) * 100).toFixed(2)) : 0
    return { input, output, cached, reasoning, cacheHitRate, turns }
  }

  getContextUsage(): TokenUsage { return this.contextManager.getCurrentContextUsage() }

  getModelSurfaceState(): ModelSurfaceState {
    this.modelSurface.syncTurns(this.session.turns)
    const state = this.modelSurface.getState()
    this.session.modelSurface = state
    return state
  }

  restoreModelSurfaceState(
    state: ModelSurfaceState | undefined,
    snapshots?: readonly ModelSurfaceSnapshotPlacement[],
    preparedCompactionFilesFor?: string,
  ): void {
    if (snapshots) this.modelSurface.restoreSnapshots(snapshots, this.session.turns, preparedCompactionFilesFor)
    else this.modelSurface.restore(state, this.session.turns)
    this.session.modelSurface = this.modelSurface.getState()
    this.extensionTools.syncActivatedSkillsFromHistory()
    this.cacheMonitor.resetBaseline()
  }

  getContextSegments(): ContextSegment[] { return this.contextCoordinator.getSegments() }
  setContextSegments(segments: ContextSegment[]): void { this.contextCoordinator.setSegments(segments) }
  getContextReservoir(): ContextReservoirEntry[] { return this.contextCoordinator.getReservoir() }

  setContextReservoir(entries: ContextReservoirEntry[]): void {
    this.contextCoordinator.setReservoir(entries)
    const allTurns = [...entries.flatMap(entry => entry.turns), ...this.session.turns]
    if (entries.length > 0) {
      this.worldStateDelta.rehydrateFromTurns(allTurns)
      const latestRestoredUserTurn = [...this.session.turns]
        .reverse()
        .find(turn => turn.role === 'user' && !turn.metadata?.internal && !(turn.metadata as Record<string, unknown> | undefined)?.isSyntheticContext)
      if (latestRestoredUserTurn && this.worldStateDelta.hasBaseline()) {
        this.modelTurnRunner.lastWorldStateTurnAnchor = latestRestoredUserTurn.id
        this.modelTurnRunner.lastWorldStateMode = this.config.mode
        this.modelTurnRunner.lastWorldStateWorkflow = latestRestoredUserTurn.metadata?.workflowContext || ''
      }
      this.extensionTools.syncActivatedSkillsFromHistory()
    }
  }

  expireComputerToolPayloads(): void {
    const reservoir = this.stateProvider.getContextReservoir()
    const reservoirTurns = reservoir.flatMap(entry => entry.turns)
    const allTurns = [...this.session.turns, ...reservoirTurns]
    this.stateProvider.setContextSegments(
      redactComputerContextSegments(this.stateProvider.getContextSegments(), allTurns),
    )
    this.stateProvider.setContextReservoir(redactComputerReservoir(reservoir))
    this.session.turns = redactComputerTurns(this.session.turns)
  }

  getContextCompactionState(): ContextCompactionState | null { return this.contextCoordinator.getCompactionState() }

  setContextCompactionState(state: ContextCompactionState | null): void {
    this.contextCoordinator.setCompactionState(state)
    this.contextCoordinator.pendingCompactionFiles = undefined
    if (state?.phase !== 'completed' || this.modelSurface.hasPreparedCompactionFiles(state.id)) return
    const entry = this.contextCoordinator.getReservoir().find(candidate =>
      candidate.startMessageId === state.startMessageId && candidate.endMessageId === state.endMessageId)
    if (!entry) return
    const files = this.contextCoordinator.collectPreservedFiles(entry.turns)
    if (files.length) this.contextCoordinator.pendingCompactionFiles = { compactionId: state.id, files }
  }

  getFullConversationTurns(): AgentTurn[] {
    const systemTurns = this.session.turns.filter(turn => turn.role === 'system')
    const liveTurns = this.session.turns.filter(
      turn => turn.role !== 'system' && turn.metadata?.internalKind !== 'world_state_delta',
    )
    const orderedIds: string[] = []
    const turnsById = new Map<string, AgentTurn>()
    const addTurn = (turn: AgentTurn) => {
      if (turn.metadata?.internalKind === 'world_state_delta') return
      if (!turnsById.has(turn.id)) orderedIds.push(turn.id)
      turnsById.set(turn.id, turn)
    }
    this.stateProvider.getContextReservoir()
      .slice()
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
      .forEach(entry => entry.turns.forEach(addTurn))
    liveTurns.forEach(addTurn)
    return [...systemTurns, ...orderedIds.map(id => turnsById.get(id)!).filter(Boolean)]
  }

  resetSession(): void {
    const now = Date.now()
    this.startedSessionIds.clear()
    this.restoreFromMessages([])
    this.stateProvider.setContextSegments([])
    this.stateProvider.setContextReservoir([])
    this.contextCoordinator.resetSessionState()
    this.session.id = this.config.conversationId || generateSessionId()
    this.workExecution = new WorkExecutionTracker(this.session.id)
    this.session.currentTaskId = null
    this.session.createdAt = now
    this.session.updatedAt = now
    this.session.totalTokens = { input: 0, output: 0 }
    this.modelSurface.reset()
    this.session.modelSurface = this.modelSurface.getState()
    this.fileBeforeSnapshots.clear()
    this.observedFiles.clear()
    this.promotedToolNames.clear()
    this.worldStateDelta.reset()
    this.modelTurnRunner.resetWorldStateTracking()
  }

  restoreFromTurns(turns: AgentTurn[], options?: { emitRunState?: boolean; emitRuntimeEvents?: boolean }): void {
    this.restoreFromMessages(this.sessionRehydrator.messagesFromTurns(turns), {
      emitRuntimeEvents: options?.emitRuntimeEvents,
    })
    this.session.id = this.config.conversationId || generateSessionId()
    this.session.createdAt = turns[0]?.timestamp ?? Date.now()
    this.session.updatedAt = turns[turns.length - 1]?.timestamp ?? Date.now()
    this.session.totalTokens = turns.reduce((total, turn) => ({
      input: total.input + (turn.metadata?.tokens?.input ?? 0),
      output: total.output + (turn.metadata?.tokens?.output ?? 0),
    }), { input: 0, output: 0 })
    this.modelSurface.reset(this.session.turns)
    this.session.modelSurface = this.modelSurface.getState()
    if (options?.emitRunState === false) {
      this.runLifecycle.restoreIdle(false)
      this.workExecution.setPhase('idle')
    } else {
      this.runLifecycle.restoreIdle(true)
    }
  }

  setDisabledTools(toolNames: string[]): void {
    this.disabledToolNames = new Set(toolNames)
    this.config.disabledTools = toolNames
  }
  setAllowedTools(toolNames?: string[]): void { this.config.allowedTools = toolNames ? [...toolNames] : undefined }
  getDisabledTools(): string[] { return [...this.disabledToolNames] }

  getAvailableToolNames(): string[] {
    const names = getToolsForMode(this.config.mode).map(tool => tool.name)
    if (this.mcpClient) names.push(...getMcpAgentTools(this.mcpClient).map(tool => tool.name))
    return [...new Set(names)]
  }

  modelDisabledToolNames(): string[] {
    const disabledTools = new Set(this.disabledToolNames)
    if (this.config.allowedTools) {
      for (const tool of [...getToolsForMode('vibe'), ...(this.mcpClient ? getMcpAgentTools(this.mcpClient) : [])]) {
        if (!this.config.allowedTools.includes(tool.name) && !['tool_search', 'call_tool'].includes(tool.name)) {
          disabledTools.add(tool.name)
        }
      }
    }
    if (this.config.capabilityProfile === 'read-only') {
      for (const tool of [...getToolsForMode('vibe'), ...(this.mcpClient ? getMcpAgentTools(this.mcpClient) : [])]) {
        if (!tool.isReadOnly) disabledTools.add(tool.name)
      }
    }
    if (!this.orchestration.canSpawn() || getAvailableAgentTypes(this.agentRegistry).length === 0) {
      disabledTools.add('spawn_agent')
    }
    return [...disabledTools]
  }

  getWireDisabledToolNames(): string[] {
    if (this.wireToolPrefixPolicy.preserve) {
      return [...(this.wireToolPrefixPolicy.wireDisabledTools ?? [])]
    }
    return this.modelDisabledToolNames()
  }

  getForkableParentTurns(): AgentTurn[] {
    const liveTurns = this.session.turns.filter(turn => turn.role !== 'system')
    if (liveTurns.length === 0) return []
    const cloned = structuredClone(liveTurns)
    const last = cloned[cloned.length - 1]
    if (last?.role === 'assistant' && last.toolCalls?.length) {
      const syntheticResults: ToolResult[] = last.toolCalls.map(tc => ({
        toolCallId: tc.id,
        name: tc.name,
        ...(tc.operationIdentity ? { operationIdentity: structuredClone(tc.operationIdentity) } : {}),
        output: tc.name === 'spawn_agent'
          ? '[Delegated subtask to child agent]'
          : '[Completed in parent turn]',
        isError: false,
      }))
      cloned.push({
        id: `${last.id}:fork-results`,
        role: 'tool_result',
        content: '',
        timestamp: last.timestamp + 1,
        toolResults: syntheticResults,
      })
    } else if (last?.role === 'user') {
      cloned.push({
        id: `${last.id}:fork-ack`,
        role: 'assistant',
        content: 'Delegating focused subtask to child agent.',
        timestamp: last.timestamp + 1,
      })
    }
    return cloned
  }

  rewindFilesystemToTurn(turnId: string, options?: RuntimeRewindOptions): RuntimeFilesystemRewindReceipt {
    if (!this.casStore) throw new Error('Workspace CAS history is not configured for this engine')
    const workspaceRoot = this.config.workspacePath || this.stateProvider.getWorkspace()?.path
    if (!workspaceRoot) throw new Error('Cannot rewind filesystem without an active workspacePath')
    const receipt = this.casStore.rewindToTurn(turnId, workspaceRoot, options)
    this.observedFiles.clear()
    this.fileBeforeSnapshots.clear()
    this.toolCallLifecycle.invalidateReadResults()
    return receipt
  }

  attachPendingAssistantMessageId(messageId: string): void { this.pendingAssistantMessageId = messageId }
  getSession(): AgentSession { return this.session }
  getTaskManager(): TaskManager { return this.taskManager }
  getWorkExecutionSnapshot(): WorkExecutionSnapshot { return this.workExecution.getSnapshot(this.taskManager) }

  restoreWorkExecutionSnapshot(snapshot: WorkExecutionSnapshot | undefined, options?: { emitRuntimeEvent?: boolean }): boolean {
    const restored = this.workExecution.restoreSnapshot(snapshot, this.taskManager)
    if (restored && options?.emitRuntimeEvent !== false) this.emitWorkExecution()
    return restored
  }

  controlWorkStep(taskId: string, action: WorkStepControlAction): boolean {
    const updated = this.taskManager.controlTask(taskId, action)
    if (!updated) return false
    this.emitActiveTaskContext()
    this.emitWorkExecution()
    return true
  }

  resetContextTracking(): void {
    this.contextManager.reset()
    this.cacheMonitor.reset()
    this.compactionEngine.warmRequestPrefixes.clear()
  }

  restoreFromMessages(messages: PersistedAgentMessage[], options?: { emitRuntimeEvents?: boolean; rewindFiles?: boolean }): void {
    const suppressRuntimeEvents = options?.emitRuntimeEvents === false
    const releaseEventSuppression = suppressRuntimeEvents ? this.events.suppress() : null
    try {
      this.activeSpeculativeScheduler?.discard()
      this.activeSpeculativeScheduler = null
      this.toolOutputStore.clear()
      this.contextManager.reset()
      this.cacheMonitor.reset()
      this.compactionEngine.warmRequestPrefixes.clear()
      this.session.turns = this.session.turns.filter(t => t.role === 'system')
      this.taskManager.clear()
      this.toolCallTaskMap.clear()
      this.commandToolCallSessions.clear()
      this.currentRunToolNames = []
      this.currentRunReadFiles.clear()
      this.currentRunSuccessfulReadFiles.clear()
      this.currentRunSearches.clear()
      this.currentRunSuccessfulSearches.clear()
      this.activatedRunSkills.clear()
      this.promotedToolNames.clear()
      this.observedFiles.clear()
      this.worldStateDelta.reset()
      this.modelTurnRunner.resetWorldStateTracking()
      this.contextCoordinator.pendingCompactionFiles = undefined
      this.toolCallLifecycle.beginRun()
      this.modelTurnRunner.finalDeliveryRetryAttempts = 0
      this.compressionPreparedTurnCount = 0
      this.extensionTools.resetMemoryCache()
      this.pendingAssistantMessageId = null
      this.fileBeforeSnapshots.clear()

      this.session.turns = this.sessionRehydrator.rehydrateMessages(messages, {
        systemTurns: this.session.turns,
        taskManager: this.taskManager,
      })

      for (const turn of this.session.turns) {
        if (turn.role === 'user' && turn.metadata?.internal) {
          ;(turn.metadata as Record<string, unknown>).isSyntheticContext = true
        }
      }
      this.worldStateDelta.rehydrateFromTurns(this.session.turns)
      const latestRestoredUserTurn = [...this.session.turns]
        .reverse()
        .find(turn => turn.role === 'user' && !turn.metadata?.internal && !(turn.metadata as Record<string, unknown> | undefined)?.isSyntheticContext)
      if (
        latestRestoredUserTurn
        && (typeof latestRestoredUserTurn.metadata?.runtimeContext === 'string' || this.worldStateDelta.hasBaseline())
      ) {
        this.modelTurnRunner.lastWorldStateTurnAnchor = latestRestoredUserTurn.id
        this.modelTurnRunner.lastWorldStateMode = this.config.mode
        this.modelTurnRunner.lastWorldStateWorkflow = latestRestoredUserTurn.metadata?.workflowContext || ''
      }

      if (options?.rewindFiles && this.casStore && (this.config.workspacePath || this.stateProvider.getWorkspace()?.path)) {
        const survivingIds = new Set(this.session.turns.map(turn => turn.id))
        const firstRemoved = this.casStore.listTurnCheckpoints().find(cp => !survivingIds.has(cp.turnId))
        if (firstRemoved) {
          this.rewindFilesystemToTurn(firstRemoved.turnId, { inclusive: true })
        }
      }

      if (this.promoteDiscoveredToolsToTopLevel) {
        for (const turn of this.session.turns) {
          if (turn.role !== 'tool_result' || !turn.toolResults) continue
          for (const tr of turn.toolResults) {
            if (tr.name !== 'tool_search' || tr.isError) continue
            if (tr.data?.kind === 'items') {
              for (const item of tr.data.items.slice(0, 6)) {
                if (item.title && this.promotedToolNames.size < 24) this.promotedToolNames.add(item.title)
              }
              continue
            }
            try {
              const parsed = JSON.parse(tr.output) as { tools?: Array<{ name?: string }> }
              if (Array.isArray(parsed.tools)) {
                for (const candidate of parsed.tools.slice(0, 6)) {
                  if (typeof candidate?.name === 'string' && candidate.name && this.promotedToolNames.size < 24) {
                    this.promotedToolNames.add(candidate.name)
                  }
                }
              }
            } catch {}
          }
        }
      }

      this.contextManager.restoreBaseline(this.session.turns, '')
      this.workExecution.restoreFromTurns(this.session.turns, this.taskManager)
      this.modelSurface.reset(this.session.turns)
      this.session.modelSurface = this.modelSurface.getState()
      this.extensionTools.syncActivatedSkillsFromHistory()
      this.emitActiveTaskContext()
      this.emitWorkExecution()
    } finally {
      releaseEventSuppression?.()
    }
  }

  subscribe(listener: AgentEventListener): () => void { return this.events.subscribe(listener) }
  getRunState(): AgentRunState { return this.runLifecycle.getState() }
  private setRunState(phase: AgentRunPhase, options?: Pick<AgentRunState, 'detail' | 'activeTool' | 'recoverable'>): void {
    this.runLifecycle.setState(phase, options)
  }
  private setRunStateAfterPause(phase: AgentRunPhase, options?: Pick<AgentRunState, 'detail' | 'activeTool' | 'recoverable'>): void {
    this.runLifecycle.setStateAfterPause(phase, options)
  }

  submitSteeringMessage(message: string, inputId = `steer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`): boolean {
    return this.runLifecycle.submitSteering(message, inputId)
  }

  private consumeSteeringMessages(newTurns: AgentTurn[]): boolean {
    return this.runLifecycle.consumeSteering(message => {
      const userTurn = this.createUserTurn(message.text, undefined, message.id)
      this.appendUserTurn(userTurn, newTurns)
    })
  }

  private appendUserTurn(turn: AgentTurn, newTurns: AgentTurn[]): void {
    this.session.turns.push(turn)
    if (!turn.metadata?.internal && this.casStore) {
      try { this.casStore.beginTurn(turn.id) } catch {}
    }
    try {
      this.emit({ type: 'turn:start', turn })
    } catch (error) {
      const index = this.session.turns.lastIndexOf(turn)
      if (index >= 0) this.session.turns.splice(index, 1)
      throw error
    }
    newTurns.push(turn)
  }

  publishRuntimeTaskEvent(event: RuntimeTaskEvent): void {
    if (event.type === 'runtime-task:removed') return
    if (event.type === 'runtime-task:finished') {
      const sessionId = event.task.metadata?.sessionId
      if (event.task.kind === 'terminal' && typeof sessionId === 'string' && ['completed', 'failed', 'stopped'].includes(event.task.status)) {
        this.agentBackgroundSessions.delete(sessionId)
      }
    }
    this.emit(event)
  }

  publishRuntimeTaskFinished(task: RuntimeTask): void {
    this.publishRuntimeTaskEvent({ type: 'runtime-task:finished', task })
  }

  async stopSubAgentTask(taskId: string): Promise<RuntimeTask> {
    return this.orchestration.stop(taskId, 'Subagent stopped from Desktop')
  }

  private emitInterruptHookOnce(runId?: string, reason = 'Run interrupted'): Promise<void> {
    const effectiveKey = runId || '__active_run__'
    if (this.interruptHookEmittedRunId === effectiveKey) return Promise.resolve()
    this.interruptHookEmittedRunId = effectiveKey
    if (!this.hasHookRulesForEvent('Interrupt')) return Promise.resolve()
    return this.hookEngine!.evaluate({
      event: 'Interrupt',
      timestamp: Date.now(),
      sessionId: this.session.id,
      conversationId: this.config.conversationId,
      ...(runId ? { runId } : {}),
      workspacePath: this.config.workspacePath,
      mode: this.config.mode,
      reason,
    }).then(() => undefined, () => undefined)
  }

  private drainAsyncHookNotifications(newTurns: AgentTurn[], workRunId: string): { injected: boolean; shouldRewake: boolean } {
    if (!this.hookEngine) return { injected: false, shouldRewake: false }
    const notifications = this.hookEngine.consumePendingAsyncNotifications()
    if (notifications.length === 0) return { injected: false, shouldRewake: false }

    const blocks: string[] = []
    let shouldRewake = false
    for (const item of notifications) {
      if (item.rewake || item.blocking) shouldRewake = true
      const body = [item.reason, item.additionalContext].filter(Boolean).join('\n').trim()
      if (!body) continue
      if (item.blocking || item.rewake) {
        blocks.push(`<hook_blocking_feedback event="${item.event}">\n${body}\n</hook_blocking_feedback>`)
      } else {
        blocks.push(`<hook_context event="${item.event}">\n${body}\n</hook_context>`)
      }
    }
    if (blocks.length === 0) return { injected: false, shouldRewake }

    const asyncTurn = this.createUserTurn('')
    asyncTurn.metadata = {
      ...asyncTurn.metadata,
      internal: true,
      internalKind: 'async_hook_notification',
      isSyntheticContext: true,
      workRunId,
      runtimeContext: `<runtime_context>\n${blocks.join('\n')}\n</runtime_context>`,
    } as unknown as AgentTurn['metadata']
    this.session.turns.push(asyncTurn)
    newTurns.push(asyncTurn)
    return { injected: true, shouldRewake }
  }

  abort(): void {
    const wasRunning = this.isRunning()
    const currentRunId = this.workExecution.getCurrentRunId() || undefined
    this.runLifecycle.abort(() => {
      this.contextCoordinator.abortCompaction()
      if (!this.runStopCleanup) {
        const cleanup = Promise.allSettled([
          ...(wasRunning ? [this.emitInterruptHookOnce(currentRunId, 'Run aborted by caller')] : []),
          this.subAgentTaskManager.stopAll('Parent agent run cancelled', {
            ownerSessionId: this.config.conversationId,
            workRunId: currentRunId,
          }),
          ...Array.from(this.agentBackgroundSessions.keys(), async sessionId => {
            await Promise.resolve()
            await this.commandTerminalTools.stopOwnedBackgroundTerminal(sessionId)
          }),
        ]).then(() => undefined)
        if (this.currentRunPromise) this.runStopCleanup = cleanup
      }
      this.modelStreams.abortActive(streamId => this.toolExecutor.streamAbort?.(streamId))
      this.interactiveRequests.cancelAll()
      this.resolvedAskUserResponses.clear()
    })
  }

  submitAskUserResponse(response: string, requestId?: string): boolean {
    const targetId = requestId ?? this.interactiveRequests.getActiveRequest()?.id
    if (!targetId) return false
    return this.interactiveRequests.resolve(targetId, response)
  }

  requestWorkflowSurface(request: { requestId: string; question: string; ui: WorkflowSurfaceSpec }): Promise<string> {
    return this.interactiveRequests.request({
      id: request.requestId,
      kind: 'input',
      event: {
        type: 'ask:user',
        requestId: request.requestId,
        question: request.question,
        options: request.ui.choices?.map(choice => choice.id),
        reason: request.ui.detail,
        ui: request.ui,
      },
    }, { signal: this.abortController?.signal, cancelDecision: 'cancelled' })
  }

  getPendingInteractiveRequests(): { active: InteractiveRequestEnvelope | null; queued: InteractiveRequestEnvelope[]; pendingCount: number } {
    return this.interactiveRequests.getSnapshot()
  }

  pause(): boolean {
    const hasPendingInteractiveRequest = this.interactiveRequests.getSnapshot().pendingCount > 0
    return this.runLifecycle.pause(hasPendingInteractiveRequest, () => {
      this.modelStreams.abortActive(streamId => this.toolExecutor.streamAbort?.(streamId))
    })
  }

  resume(): boolean { return this.runLifecycle.resume() }

  async waitUntilIdle(): Promise<void> {
    while (this.currentRunPromise || this.contextCoordinator.contextCompactionPromise) {
      const pending = [this.currentRunPromise, this.contextCoordinator.contextCompactionPromise].filter(Boolean) as Promise<unknown>[]
      await Promise.allSettled(pending)
    }
  }

  getFactLedgerSnapshot(): FactLedgerSnapshot {
    return compileFactLedger(
      this.session.turns,
      this.compactionEngine.getLatestContextHandoff(),
      this.workExecution.getCurrentRunId(),
    )
  }

  private settleRunFailure(error: unknown, workRunStarted: boolean): void {
    const failure = this.runLifecycle.settleFailure(error)
    if (!failure.aborted && !failure.alreadyReported) {
      try { this.emit({ type: 'error', error: failure.message }) } catch {}
    }
    try { this.expireComputerToolPayloads() } catch {}
    if (workRunStarted) {
      const runError = error instanceof Error ? error.message : String(error)
      try {
        this.workExecution.finishRun(
          failure.aborted ? 'cancelled' : 'failed',
          undefined,
          failure.aborted ? undefined : (error as { userFacing?: boolean })?.userFacing === true ? runError : presentRequestError(runError),
          failure.aborted ? undefined : this.taskManager,
        )
      } catch {}
    }
    this.session.updatedAt = Date.now()
    try { this.taskManager.setCurrentWorkRunId(null) } catch {}
    try { this.subAgentTaskManager.setExecutionContext(null) } catch {}
    try { this.emitWorkExecution() } catch {}
  }

  private prefersChineseUi(): boolean {
    const lang = this.stateProvider.getLanguage?.()
    return typeof lang === 'string' && lang.toLowerCase().startsWith('zh')
  }

  // ---------------------------------------------------------------------------
  // Core execution loop
  // ---------------------------------------------------------------------------

  async run(userMessage: string, options?: AgentRunOptions): Promise<AgentTurn[]> {
    this.assertAvailable()
    if (this.runLifecycle.isRunning()) {
      throw new Error('AgentEngine.run() called while a previous run is still in flight')
    }
    return this.runLifecycle.run(async runAbortController => {
      const lastTurn = this.session.turns[this.session.turns.length - 1]
      const canReuseLastUserTurn = options?.reuseLastUserTurn === true
        && lastTurn?.role === 'user'
        && lastTurn.content === userMessage

      const workRunId = options?.userTurnId || (canReuseLastUserTurn ? lastTurn.id : generateTurnId())
      const newTurns: AgentTurn[] = []
      let workRunStarted = false
      try {
        this.permissions.clearRunGrants()
        this.currentRunToolNames = []
        this.currentRunReadFiles.clear()
        this.currentRunSuccessfulReadFiles.clear()
        this.currentRunSearches.clear()
        this.currentRunSuccessfulSearches.clear()
        this.activeWorkflowContract = options?.workflow ? JSON.parse(JSON.stringify(options.workflow)) as WorkflowRunContract : null
        this.completedWorkflowStages = new Set(options?.workflow?.completedStages || [])
        this.workflowProgressHandler = options?.onWorkflowProgress || null
        this.toolCallLifecycle.beginRun()
        this.modelTurnRunner.resetRunCounters()
        this.contextLimitRetryInProgress = false
        this.orchestration.joinCoordinator.beginRun()
        this.extensionTools.resetMemoryCache()
        this.workExecution.startRun(workRunId, userMessage, Date.now(), { restart: canReuseLastUserTurn })
        workRunStarted = true
        this.taskManager.setCurrentWorkRunId(workRunId)
        this.taskManager.claimRetryTasks(workRunId)
        this.subAgentTaskManager.setExecutionContext({ runId: workRunId })
        this.setRunState('thinking', { detail: 'Preparing the next step' })

        let consecutiveToolErrors = 0
        const MAX_CONSECUTIVE_ERRORS = 3
        const READ_LOOP_NUDGE_THRESHOLDS = new Set([3, 5, 8])
        const MAX_IDENTICAL_READ_CALLS = 12
        const identicalToolFailures = new Map<string, number>()
        const identicalReadCalls = new Map<string, number>()
        const periodicLoopDetector = new PeriodicToolLoopDetector(name => this.resolveToolDefinition(name))
        const isStaticReadOnlyTool = (name: string): boolean => {
          if (name === 'read_terminal' || name === 'list_terminals' || name === 'wait_agents') return false
          return this.resolveToolDefinition(name)?.isReadOnly === true
        }
        const deliveryGateLatch: RunGateLatch = {
          verificationGateFired: false,
          contextAnxietyGateFired: false,
        }
        let stopHookContinuations = 0
        const MAX_STOP_HOOK_CONTINUATIONS = 2
        this.interruptHookEmittedRunId = null
        const activeRunConfig = this.stateProvider.getActiveConfig()
        this.pendingColdCachePrune = this.contextCoordinator.shouldColdCachePrune(undefined, {
          provider: activeRunConfig?.provider,
          cacheTtl: (activeRunConfig as { cacheTtl?: '5m' | '1h' } | undefined)?.cacheTtl,
        }) && this.session.turns.some(turn => turn.role === 'tool_result' && Boolean(turn.toolResults?.length))
        const maxToolRounds = Number.isFinite(this.config.maxToolRounds)
          ? Math.max(1, Math.min(512, Math.floor(this.config.maxToolRounds!)))
          : DEFAULT_MAX_TOOL_ROUNDS_PER_RUN
        let toolRounds = 0
        let outputLimitToolContinuations = 0
        let pendingWorkspaceCheckpoint: Promise<void> | null = null
        const initialHookContexts: string[] = []
        if (!this.startedSessionIds.has(this.session.id)) {
          this.startedSessionIds.add(this.session.id)
          if (this.hasHookRulesForEvent('SessionStart')) {
            try {
              const startHook = await this.hookEngine!.evaluate({
                event: 'SessionStart',
                timestamp: Date.now(),
                sessionId: this.session.id,
                conversationId: this.config.conversationId,
                runId: workRunId,
                workspacePath: this.config.workspacePath,
                mode: this.config.mode,
              }, { signal: runAbortController.signal })
              if (startHook.additionalContext?.trim()) {
                initialHookContexts.push(startHook.additionalContext.trim())
              }
            } catch {
              // Non-fatal lifecycle hook evaluation
            }
          }
        }
        if (!canReuseLastUserTurn) {
          const userTurn = this.createUserTurn(userMessage, options?.attachments, workRunId, options?.capabilities)
          if (options?.workflowContext) {
            userTurn.metadata = { ...userTurn.metadata, workflowContext: options.workflowContext }
          }
          if (options?.ephemeralBoot === true) {
            userTurn.metadata = { ...userTurn.metadata, ephemeralBoot: true } as AgentTurn['metadata']
          }
          if (this.config.mode === 'vibe' && this.toolExecutor.captureWorkspaceCheckpoint) {
            pendingWorkspaceCheckpoint = this.toolExecutor.captureWorkspaceCheckpoint()
              .then(checkpoint => {
                if (checkpoint?.treeHash) {
                  userTurn.metadata = { ...userTurn.metadata, workspaceCheckpointTree: checkpoint.treeHash }
                }
              })
              .catch(() => {})
          }
          if (runAbortController.signal.aborted) throw this.runControl.createStopInterruption()
          let promptBlockedReason: string | null = null
          if (this.hasHookRulesForEvent('UserPromptSubmit')) {
            try {
              const promptHook = await this.hookEngine!.evaluate({
                event: 'UserPromptSubmit',
                timestamp: Date.now(),
                sessionId: this.session.id,
                conversationId: this.config.conversationId,
                runId: workRunId,
                turnId: userTurn.id,
                workspacePath: this.config.workspacePath,
                mode: this.config.mode,
                prompt: userMessage,
              }, { signal: runAbortController.signal })
              if (runAbortController.signal.aborted) throw this.runControl.createStopInterruption()
              if (promptHook.decision === 'deny' || promptHook.decision === 'block' || promptHook.stopped === true) {
                promptBlockedReason = promptHook.reason || 'Prompt rejected'
              } else if (promptHook.additionalContext?.trim()) {
                initialHookContexts.push(promptHook.additionalContext.trim())
              }
            } catch {
              if (runAbortController.signal.aborted) throw this.runControl.createStopInterruption()
            }
          }
          if (!promptBlockedReason && initialHookContexts.length > 0) {
            userTurn.content = `${userTurn.content}\n<hook_context>\n${initialHookContexts.join('\n')}\n</hook_context>`
          }
          this.appendUserTurn(userTurn, newTurns)
          if (promptBlockedReason) {
            const blockedMessage = `Blocked by UserPromptSubmit hook: ${promptBlockedReason}`
            const blockedTurn = this.createAssistantTurn(blockedMessage, undefined, { mode: this.config.mode, interrupted: true })
            this.session.turns.push(blockedTurn)
            newTurns.push(blockedTurn)
            this.emit({ type: 'turn:complete', turn: blockedTurn })
            this.workExecution.finishRun('cancelled', blockedMessage, promptBlockedReason)
            this.setRunState('completed', { detail: blockedMessage })
            this.emit({ type: 'session:complete', session: this.session })
            return redactComputerTurns(newTurns)
          }
        } else {
          if (options?.ephemeralBoot === true) {
            lastTurn.metadata = { ...lastTurn.metadata, ephemeralBoot: true } as AgentTurn['metadata']
          }
          if (initialHookContexts.length > 0) {
            lastTurn.content = `${lastTurn.content}\n<hook_context>\n${initialHookContexts.join('\n')}\n</hook_context>`
          }
          if (this.casStore) {
            try { this.casStore.beginTurn(lastTurn.id) } catch {}
          }
          this.emit({ type: 'turn:start', turn: lastTurn })
        }

        await this.runControl.raceWithStop(this.initializeGit(), runAbortController.signal)
        if (runAbortController.signal.aborted) throw this.runControl.createStopInterruption()

        while (true) {
          if (runAbortController.signal.aborted) throw this.runControl.createStopInterruption()

          if (toolRounds >= maxToolRounds) {
            const stoppedTurn = this.createAssistantTurn(
              `Stopped after ${maxToolRounds} tool rounds in one request to prevent a runaway loop. Send a follow-up message to continue from the saved state.`,
              undefined,
              { mode: this.config.mode, interrupted: true },
            )
            this.session.turns.push(stoppedTurn)
            newTurns.push(stoppedTurn)
            this.emit({ type: 'turn:complete', turn: stoppedTurn })
            break
          }

          await this.runControl.waitIfPaused()
          if (runAbortController.signal.aborted) throw this.runControl.createStopInterruption()
          this.consumeSteeringMessages(newTurns)
          await this.runControl.runAcrossPause(() => this.prepareContextWindow(), runAbortController.signal)
          if (runAbortController.signal.aborted) throw this.runControl.createStopInterruption()

          this.drainAsyncHookNotifications(newTurns, workRunId)
          this.injectPendingSubAgentCompletions(newTurns)
          reconcileSubAgentSteps(this.taskManager, this.orchestration.currentRunSubAgents())
          this.setRunState('thinking', { detail: 'Planning the next step' })
          const assistantTurn = await this.callModel()
          const truncatedToolCalls = this.modelTurnRunner.lastTruncatedToolCalls
          this.modelTurnRunner.lastTruncatedToolCalls = []

          if (assistantTurn.metadata?.interruption?.kind === 'pause') {
            this.activeSpeculativeScheduler?.discard()
            this.activeSpeculativeScheduler = null
            if (assistantTurn.content.trim() || assistantTurn.metadata.thinking?.content.trim()) {
              this.session.turns.push(assistantTurn)
              newTurns.push(assistantTurn)
              this.emit({ type: 'turn:complete', turn: assistantTurn })
            }
            await this.runControl.waitIfPaused()
            if (runAbortController.signal.aborted) throw this.runControl.createStopInterruption()
            continue
          }

          if (assistantTurn.metadata?.internalKind === 'request_error' && assistantTurn.metadata.internalError) {
            this.activeSpeculativeScheduler?.discard()
            this.activeSpeculativeScheduler = null
            const rawError = assistantTurn.metadata.internalError
            const visibleError = presentRequestError(rawError)
            if (assistantTurn.content.trim() || assistantTurn.metadata.thinking?.content.trim()) {
              this.session.turns.push(assistantTurn)
              newTurns.push(assistantTurn)
              this.emit({ type: 'turn:complete', turn: assistantTurn })
            }
            const reported = new Error(visibleError) as Error & { alreadyReported: boolean; userFacing: boolean }
            reported.alreadyReported = true
            reported.userFacing = true
            throw reported
          }

          if (assistantTurn.toolCalls?.length) {
            assistantTurn.toolCalls = this.toolCallsBeforeUserAnswer(assistantTurn.toolCalls)
            assistantTurn.toolCalls = this.extensionTools.toolCallsBeforeWorkflowCheckpoint(assistantTurn.toolCalls)
            this.activeSpeculativeScheduler?.discardUnconsumed(new Set(assistantTurn.toolCalls.map(c => c.id)))
            if (assistantTurn.toolCalls.length > 0 && this.workExecution.getResponseMode() !== 'task') {
              this.workExecution.setResponseMode('task')
              this.emitWorkExecution()
            }
          } else if (this.activeSpeculativeScheduler) {
            this.activeSpeculativeScheduler.discard()
            this.activeSpeculativeScheduler = null
          }

          if (truncatedToolCalls.length > 0 && assistantTurn.metadata?.interruption?.kind !== 'stop') {
            const truncatedNames = [...new Set(truncatedToolCalls.map(item => item.name.trim()).filter(Boolean))].join(', ') || 'tool'
            if (outputLimitToolContinuations < MAX_OUTPUT_LIMIT_TOOL_CONTINUATIONS) {
              outputLimitToolContinuations += 1
              toolRounds += 1
              if (assistantTurn.content.trim()) {
                this.session.turns.push(assistantTurn)
                newTurns.push(assistantTurn)
                this.emit({ type: 'turn:complete', turn: assistantTurn })
              } else {
                const placeholderTurn: AgentTurn = {
                  ...assistantTurn,
                  content: `[truncated ${truncatedNames} tool call]`,
                  metadata: {
                    ...assistantTurn.metadata,
                    internal: true,
                    internalKind: 'truncated_tool_call',
                    interrupted: true,
                  },
                }
                this.session.turns.push(placeholderTurn)
                newTurns.push(placeholderTurn)
              }
              const recoveryTurn = this.createUserTurn('')
              recoveryTurn.metadata = {
                ...recoveryTurn.metadata,
                internal: true,
                internalKind: 'truncated_tool_call',
                isSyntheticContext: true,
                workRunId,
                runtimeContext: `<runtime_context>\n<system-reminder reason="tool.input-incomplete">\nYour previous ${truncatedNames} tool call was cut off by the output token limit (max_tokens) before its JSON arguments finished streaming, so it was NOT executed. Do not re-emit the entire large payload in a single tool call: split large file writes or edits into smaller modular files or incremental steps (e.g., write a concise skeleton first with write_file, then add sections with edit_file or multi_edit), and continue.\n</system-reminder>\n</runtime_context>`,
              } as unknown as AgentTurn['metadata']
              this.session.turns.push(recoveryTurn)
              newTurns.push(recoveryTurn)
              continue
            }
            if (assistantTurn.content.trim()) {
              const prefersChinese = this.prefersChineseUi()
              assistantTurn.content += prefersChinese
                ? `\n\n工具调用（${truncatedNames}）连续达到输出上限被截断，已停止自动重试。请拆分为更小的步骤或提高输出上限后继续。`
                : `\n\nTool call (${truncatedNames}) repeatedly hit the output token limit and was truncated; automatic retry stopped. Split into smaller steps or raise the output limit to continue.`
              assistantTurn.metadata = { ...assistantTurn.metadata, interrupted: true }
              this.session.turns.push(assistantTurn)
              newTurns.push(assistantTurn)
              this.emit({ type: 'turn:complete', turn: assistantTurn })
              break
            }
          } else {
            outputLimitToolContinuations = 0
          }

          if ((!assistantTurn.toolCalls || assistantTurn.toolCalls.length === 0) && !assistantTurn.content.trim()) {
            const hasReasoning = Boolean(assistantTurn.metadata?.thinking?.content.trim())
            if (assistantTurn.metadata?.interruption?.kind === 'stop') {
              if (hasReasoning) {
                this.session.turns.push(assistantTurn)
                newTurns.push(assistantTurn)
                this.emit({ type: 'turn:complete', turn: assistantTurn })
              }
              throw this.runControl.createStopInterruption()
            }
            const prefersChinese = this.prefersChineseUi()
            if (hasReasoning || assistantTurn.metadata?.interrupted) {
              const lastModelAttempt = this.modelTurnRunner.lastModelAttempt
              const outputLimit = lastModelAttempt?.requestSettings?.maxOutputTokens
              const outputTokens = lastModelAttempt?.usage.output ?? assistantTurn.metadata?.tokens?.output ?? 0
              const exhaustedOutput = typeof outputLimit === 'number' && outputLimit > 0 && outputTokens >= outputLimit
              assistantTurn.content = prefersChinese
                ? `${exhaustedOutput ? `模型已达到本次输出上限（${outputLimit} tokens）` : '模型本轮未生成可用的答复或工具调用'}。${hasReasoning ? '仅收到推理，记录已保留。' : '响应已中断。'}已停止自动重试。可降低推理强度或提高输出上限后继续。`
                : `${exhaustedOutput ? `The model reached the output limit for this request (${outputLimit} tokens)` : 'The model returned no usable answer or tool call'}. ${hasReasoning ? 'Only reasoning was received and it was preserved.' : 'The response was interrupted.'} Automatic retry stopped. You can lower reasoning effort or raise the output limit before continuing.`
              assistantTurn.metadata = { ...assistantTurn.metadata, interrupted: true }
              this.session.turns.push(assistantTurn)
              newTurns.push(assistantTurn)
              this.emit({ type: 'turn:complete', turn: assistantTurn })
              break
            }
            if (this.modelTurnRunner.finalDeliveryRetryAttempts === 0) {
              this.modelTurnRunner.finalDeliveryRetryAttempts = 1
              this.modelTurnRunner.emittedFinalDeliveryContractForTurn = false
              continue
            }
            if (
              toolRounds === 0
              && assistantTurn.metadata?.tokens?.source === 'provider'
              && (assistantTurn.metadata.tokens.output ?? 0) === 0
            ) {
              const activeModelId = this.stateProvider.getActiveModel()?.id || this.stateProvider.getActiveConfig()?.defaultModel || 'model'
              const rawEmptyError = `Model "${activeModelId}" returned 0 output tokens across 2 attempts (empty 0-token response)`
              const visibleError = presentRequestError(rawEmptyError)
              const reported = new Error(visibleError) as Error & { alreadyReported: boolean; userFacing: boolean }
              reported.alreadyReported = true
              reported.userFacing = true
              throw reported
            }
            const stoppedTurn = this.createAssistantTurn(
              prefersChinese
                ? '本轮未能生成可用的最终答复。处理过程和已有结果已保留，请重试本轮。'
                : 'This run could not produce a usable final response. The work log and current results were preserved; retry this turn.',
              undefined,
              { mode: this.config.mode, interrupted: true, internalKind: 'empty_conclusion' },
            )
            this.session.turns.push(stoppedTurn)
            newTurns.push(stoppedTurn)
            this.emit({ type: 'turn:complete', turn: stoppedTurn })
            break
          }

          const finalCandidate = !assistantTurn.toolCalls?.length
          const unresolvedChildren = finalCandidate ? this.orchestration.unresolvedRunSubAgents() : []
          if (finalCandidate && unresolvedChildren.length === 0) {
            const failedChildren = effectiveRequiredChildren(this.orchestration.currentRunSubAgents())
              .filter(task => task.runtimeTask.status !== 'completed')
            assistantTurn.content += formatIncompleteChildNotice(failedChildren.map(task => ({
              id: task.id,
              agentType: task.agentType,
              objective: task.objective,
              status: task.runtimeTask.status,
              startedAt: task.startedAt,
              error: task.runtimeTask.error,
            })), this.prefersChineseUi())
          }
          if (unresolvedChildren.length > 0) {
            assistantTurn.metadata = { ...assistantTurn.metadata, internal: true, internalKind: 'subagent_candidate' }
          }
          for (const call of assistantTurn.toolCalls ?? []) {
            call.operationIdentity = { sessionId: this.session.id, turnId: assistantTurn.id, callId: call.id }
          }
          this.session.turns.push(assistantTurn)
          newTurns.push(assistantTurn)
          this.emit({ type: 'turn:complete', turn: assistantTurn })

          if (assistantTurn.metadata?.interruption?.kind === 'stop') {
            this.activeSpeculativeScheduler?.discard()
            this.activeSpeculativeScheduler = null
            throw this.runControl.createStopInterruption()
          }

          if (!assistantTurn.toolCalls || assistantTurn.toolCalls.length === 0) {
            if (unresolvedChildren.length > 0) {
              if (this.orchestration.joinCoordinator.tryBeginContinuation()) {
                const joinTurn = this.createUserTurn('')
                joinTurn.metadata = {
                  ...joinTurn.metadata,
                  internal: true,
                  internalKind: 'subagent_join',
                  isSyntheticContext: true,
                  runtimeContext: '<runtime_context>\n' + this.orchestration.joinCoordinator.formatRequiredContext(unresolvedChildren.map(task => ({
                    id: task.id,
                    agentType: task.agentType,
                    status: task.runtimeTask.status,
                    objective: task.objective,
                    startedAt: task.startedAt,
                  }))) + '\n</runtime_context>',
                } as unknown as AgentTurn['metadata']
                this.session.turns.push(joinTurn)
                newTurns.push(joinTurn)
                continue
              }
              const summary = unresolvedChildren.map(task => task.id + ' (' + task.agentType + ', ' + task.runtimeTask.status + ')').join(', ')
              const partialTurn = this.createAssistantTurn(
                assistantTurn.content + '\n\n' + (this.prefersChineseUi()
                  ? '本轮仅部分完成：以下子任务尚未完成验收或结果汇合：' + summary + '。已有结果已保存，可继续等待或重试。'
                  : 'Partial result: required child work remains unresolved after the join budget: ' + summary + '. Results are persisted; wait, retry or explicitly detach obsolete work before claiming completion.'),
                undefined,
                { mode: this.config.mode, interrupted: true },
              )
              this.session.turns.push(partialTurn)
              newTurns.push(partialTurn)
              this.emit({ type: 'turn:complete', turn: partialTurn })
              break
            }
            if (this.consumeSteeringMessages(newTurns)) continue
            const asyncDrain = this.drainAsyncHookNotifications(newTurns, workRunId)
            if (asyncDrain.shouldRewake) continue
            const settingsForGate = this.compactionEngine.currentContextWindowSettings()
            const gateDecision = evaluateDeliveryGate({
              mode: this.config.mode,
              assistantText: assistantTurn.content,
              userText: userMessage,
              ledger: this.getFactLedgerSnapshot(),
              measuredTokens: this.providerContextTokens(),
              effectiveWindow: effectiveInputWindow(settingsForGate.contextWindow, settingsForGate.maxOutputTokens),
              latch: deliveryGateLatch,
            })
            if (gateDecision.action === 'continue_once') {
              const gateTurn = this.createUserTurn('')
              gateTurn.metadata = {
                ...gateTurn.metadata,
                internal: true,
                internalKind: 'fact_ledger_gate',
                isSyntheticContext: true,
                workRunId,
                runtimeContext: `<runtime_context>\n<fact_ledger_gate reason="${gateDecision.reason}">\n${gateDecision.runtimeReminder}\n</fact_ledger_gate>\n</runtime_context>`,
              } as unknown as AgentTurn['metadata']
              this.session.turns.push(gateTurn)
              newTurns.push(gateTurn)
              continue
            }
            if (!runAbortController.signal.aborted && this.hasHookRulesForEvent('Stop')) {
              try {
                const stopHookActive = stopHookContinuations > 0
                const assistantText = assistantTurn.content
                const stopOutcome = await this.hookEngine!.evaluate({
                  event: 'Stop',
                  timestamp: Date.now(),
                  sessionId: this.session.id,
                  conversationId: this.config.conversationId,
                  runId: workRunId,
                  workspacePath: this.config.workspacePath,
                  mode: this.config.mode,
                  stopHookActive,
                  lastAssistantMessage: assistantText,
                  reason: assistantText,
                  metadata: {
                    stop_hook_active: stopHookActive,
                    last_assistant_message: assistantText,
                    continuation_count: stopHookContinuations,
                  },
                }, { signal: runAbortController.signal })
                if (
                  (stopOutcome.decision === 'block' || stopOutcome.decision === 'deny')
                  && stopHookContinuations < MAX_STOP_HOOK_CONTINUATIONS
                ) {
                  stopHookContinuations += 1
                  const continuationText = `[Stop hook blocked completion]: ${stopOutcome.reason || 'Verification required before finishing.'}${stopOutcome.additionalContext ? `\n${stopOutcome.additionalContext}` : ''}`
                  const stopGateTurn = this.createUserTurn(continuationText)
                  stopGateTurn.metadata = {
                    ...stopGateTurn.metadata,
                    internal: true,
                    internalKind: 'stop_hook_gate',
                    isSyntheticContext: true,
                    workRunId,
                  } as unknown as AgentTurn['metadata']
                  this.session.turns.push(stopGateTurn)
                  newTurns.push(stopGateTurn)
                  continue
                }
              } catch {
                // Non-fatal lifecycle hook evaluation
              }
            }
            break
          }

          const semanticActivities = assistantTurn.toolCalls
            .map(toolCall => describeSemanticToolActivity(toolCall.name, toolCall.arguments, 'running'))
          const allSemanticActivities = semanticActivities.every(Boolean)
          const semanticGroup = assistantTurn.toolCalls.every(toolCall => isBuiltInBrowserTool(toolCall.name))
            ? '网页'
            : assistantTurn.toolCalls.every(toolCall => isBuiltInComputerTool(toolCall.name))
              ? '电脑'
              : '操作'
          this.setRunState('tool_running', {
            detail: allSemanticActivities
              ? semanticActivities.length === 1
                ? semanticActivities[0]!.detail
                : `正在处理 ${semanticActivities.length} 个${semanticGroup}步骤`
              : `Running ${assistantTurn.toolCalls.length} tool${assistantTurn.toolCalls.length === 1 ? '' : 's'}`,
            activeTool: assistantTurn.toolCalls[0]?.name,
          })
          const interactiveCalls = assistantTurn.toolCalls.filter(
            toolCall => toolCall.name === 'ask_user' || toolCall.name === 'present_workflow',
          )
          if (pendingWorkspaceCheckpoint) {
            await pendingWorkspaceCheckpoint
            pendingWorkspaceCheckpoint = null
          }
          let toolResults = await this.executeToolCalls(assistantTurn.toolCalls)

          const errorCount = toolResults.filter(result => toolResultExecutionStatus(result) === 'failed').length
          if (errorCount > 0) {
            consecutiveToolErrors++
            if (consecutiveToolErrors >= MAX_CONSECUTIVE_ERRORS) {
              const toolRetryHint = this.buildToolRetryHint(assistantTurn.toolCalls!, toolResults)
              if (toolRetryHint) {
                toolResults = this.attachToolRetryHint(toolResults, toolRetryHint)
                consecutiveToolErrors = 0
              }
            }
          } else {
            consecutiveToolErrors = Math.max(0, consecutiveToolErrors - 1)
          }

          let repeatedFailure: { toolCall: ToolCall; result: ToolResult; count: number } | null = null
          let repeatedReadLoop: { toolCall: ToolCall; count: number } | null = null
          for (const toolCall of assistantTurn.toolCalls) {
            const result = toolResults.find(item => item.toolCallId === toolCall.id)
            if (!result) continue
            const signature = toolCallSignature(toolCall)
            const resolvedDef = this.resolveToolDefinition(toolCall.name)
            const isMutating = resolvedDef ? !resolvedDef.isReadOnly : true
            if (isMutating && toolCall.name !== 'tool_search') {
              identicalReadCalls.clear()
            }
            if (toolResultExecutionStatus(result) !== 'failed') {
              identicalToolFailures.delete(signature)
              if (isStaticReadOnlyTool(toolCall.name)) {
                const readCount = (identicalReadCalls.get(signature) || 0) + 1
                identicalReadCalls.set(signature, readCount)
                if (readCount >= MAX_IDENTICAL_READ_CALLS) {
                  repeatedReadLoop = { toolCall, count: readCount }
                } else if (READ_LOOP_NUDGE_THRESHOLDS.has(readCount)) {
                  const nudge = `\n[Note: identical ${toolCall.name} call repeated ${readCount} times without intervening changes — reuse the output above or adjust arguments.]`
                  toolResults = toolResults.map(item =>
                    item.toolCallId === toolCall.id ? { ...item, output: `${item.output}${nudge}` } : item,
                  )
                }
              }
              continue
            }
            const transientOrAborted = result.errorKind === 'abort' || result.errorKind === 'timeout'
            if (transientOrAborted) continue
            const count = (identicalToolFailures.get(signature) || 0) + 1
            identicalToolFailures.set(signature, count)
            if (count >= MAX_IDENTICAL_TOOL_FAILURES) repeatedFailure = { toolCall, result, count }
          }

          const rawPeriodicCycle = periodicLoopDetector.recordRound(assistantTurn.toolCalls, toolResults)
          const isSingleConstantReadOnlyRepeat = assistantTurn.toolCalls.length === 1
            && isStaticReadOnlyTool(assistantTurn.toolCalls[0]!.name)
            && identicalReadCalls.size === 1
            && (identicalReadCalls.values().next().value ?? 0) >= 6
          const periodicCycle = isSingleConstantReadOnlyRepeat
            ? { detected: false, period: 0, cycles: 0 }
            : rawPeriodicCycle

          const nextCompletedRounds = toolRounds + 1
          const remainingRounds = maxToolRounds - nextCompletedRounds
          if (
            maxToolRounds >= 6
            && remainingRounds > 0
            && toolResults.length > 0
            && !repeatedFailure
            && !repeatedReadLoop
            && !periodicCycle.detected
          ) {
            const warn80Round = Math.max(1, Math.floor(maxToolRounds * 0.8))
            const finalWarnRound = maxToolRounds - 2
            let budgetNotice = ''
            if (nextCompletedRounds === finalWarnRound) {
              budgetNotice = `\n<turn_budget_warning remaining="${remainingRounds}" max="${maxToolRounds}">Budget notice: ${nextCompletedRounds}/${maxToolRounds} tool rounds used (${remainingRounds} remaining). Wrap up in-flight work and deliver a clear response.</turn_budget_warning>`
            } else if (nextCompletedRounds === warn80Round && warn80Round < finalWarnRound) {
              budgetNotice = `\n<turn_budget_warning remaining="${remainingRounds}" max="${maxToolRounds}">Budget notice: ${nextCompletedRounds}/${maxToolRounds} tool rounds used (${remainingRounds} remaining). Prioritize essential remaining steps so you finish cleanly within budget.</turn_budget_warning>`
            }
            if (budgetNotice) {
              const lastIdx = toolResults.length - 1
              toolResults = toolResults.map((item, idx) =>
                idx === lastIdx ? { ...item, output: `${item.output}${budgetNotice}` } : item,
              )
            }
          }

          const resultTurn = this.createToolResultTurn(toolResults)
          this.session.turns.push(resultTurn)
          newTurns.push(resultTurn)
          toolRounds = nextCompletedRounds

          if (repeatedFailure || repeatedReadLoop || periodicCycle.detected) {
            const message = repeatedFailure
              ? `Stopped a repeated tool-call loop after ${repeatedFailure.count} identical failures of \`${repeatedFailure.toolCall.name}\`. Last error: ${repeatedFailure.result.output.replace(/\s+/g, ' ').slice(0, 300)}`
              : repeatedReadLoop
                ? `Stopped a repeated read-only tool loop after ${repeatedReadLoop.count} identical calls to \`${repeatedReadLoop.toolCall.name}\` without intervening changes.`
                : periodicCycle.summary || 'Stopped a repeating multi-step tool loop without net workspace progress.'
            const stoppedTurn = this.createAssistantTurn(message, undefined, { mode: this.config.mode, interrupted: true })
            this.session.turns.push(stoppedTurn)
            newTurns.push(stoppedTurn)
            this.emit({ type: 'turn:complete', turn: stoppedTurn })
            break
          }

          const automaticCheckpoint = this.extensionTools.triggeredWorkflowCheckpoint(assistantTurn.toolCalls, toolResults)
          if (automaticCheckpoint) {
            if (runAbortController.signal.aborted) throw this.runControl.createStopInterruption()
            await this.extensionTools.presentAutomaticWorkflowCheckpoint(automaticCheckpoint, workRunId)
            continue
          }

          if (interactiveCalls.length > 0) {
            const responses: string[] = []
            for (const interactiveCall of interactiveCalls) {
              const resolved = this.resolvedAskUserResponses.get(interactiveCall.id)
              if (resolved !== undefined) {
                this.resolvedAskUserResponses.delete(interactiveCall.id)
                responses.push(resolved)
              } else if (this.interactiveRequests.has(interactiveCall.id)) {
                responses.push(await this.interactiveRequests.wait(interactiveCall.id))
              } else {
                const toolResult = toolResults.find(result => result.toolCallId === interactiveCall.id)
                responses.push(toolResult?.output.replace(/^\[(?:User response|Workflow response)\]\s*/, '') || 'deny')
              }
              if (interactiveCall.name === 'present_workflow') {
                if (responses[responses.length - 1] === 'cancelled') {
                  this.extensionTools.reportWorkflowCancellation(
                    String(interactiveCall.arguments.workflow || ''),
                    String(interactiveCall.arguments.stage || ''),
                  )
                  throw this.runControl.createStopInterruption()
                }
                this.extensionTools.recordWorkflowStageResponse(
                  String(interactiveCall.arguments.workflow || ''),
                  String(interactiveCall.arguments.stage || ''),
                  responses[responses.length - 1]!,
                  workRunId,
                )
              }
            }
            const responseTurn = this.createUserTurn(responses.join('\n\n'))
            this.appendUserTurn(responseTurn, newTurns)
            continue
          }
        }

        if (pendingWorkspaceCheckpoint) {
          await pendingWorkspaceCheckpoint
          pendingWorkspaceCheckpoint = null
        }
        this.runLifecycle.closeSteering('Current turn finished before guidance was committed')
        this.session.updatedAt = Date.now()
        const lastAssistantTurn = [...newTurns].reverse().find(turn => turn.role === 'assistant')
        const internallyInterrupted = lastAssistantTurn?.metadata?.interrupted === true
        const stopped = runAbortController.signal.aborted
        if (stopped) {
          await this.emitInterruptHookOnce(workRunId, 'Run interrupted')
          if (!internallyInterrupted) throw this.runControl.createStopInterruption()
          if (this.runStopCleanup) await this.runStopCleanup
        }
        reconcileSubAgentSteps(this.taskManager, this.orchestration.currentRunSubAgents())
        const finalized = internallyInterrupted ? [] : this.taskManager.finalizeOrphanedLeaves(workRunId)
        if (finalized.length > 0) {
          this.emit({ type: 'active:task', context: this.taskManager.getActiveTaskContext() })
        }
        this.expireComputerToolPayloads()
        const tasks = this.taskManager.getTasksForWorkRun(workRunId)
        const cancelledTasks = tasks.filter(task => task.metadata?.workControlOutcome === 'cancel')
        const failedTasks = tasks.filter(task => task.status === 'failed' && task.metadata?.workControlOutcome !== 'cancel')
        const unfinishedTasks = tasks.filter(task => task.status === 'pending' || task.status === 'in_progress')
        const successfulTasks = tasks.filter(task => task.status === 'completed')
        const incompleteChildren = effectiveRequiredChildren(this.orchestration.currentRunSubAgents())
          .filter(task => task.runtimeTask.status !== 'completed')
        const workStatus = stopped ? 'cancelled' : incompleteChildren.length > 0 ? 'partial' : cancelledTasks.length > 0
          ? successfulTasks.length > 0 ? 'partial' : 'cancelled'
          : failedTasks.length > 0
          ? successfulTasks.length > 0 ? 'partial' : 'failed'
          : internallyInterrupted || unfinishedTasks.length > 0 ? 'partial' : 'completed'
        this.workExecution.finishRun(workStatus, lastAssistantTurn?.content, failedTasks[0]?.error)
        this.taskManager.setCurrentWorkRunId(null)
        this.subAgentTaskManager.setExecutionContext(null)
        this.setRunState('completed', { detail: stopped ? 'Run stopped' : 'Run completed' })
        this.emit({ type: 'session:complete', session: this.session })
        return redactComputerTurns(newTurns)
      } catch (error) {
        if (
          (runAbortController.signal.aborted || (error as { aborted?: boolean })?.aborted === true)
          && !this.runControl.isPauseInterruption(error)
        ) {
          await this.emitInterruptHookOnce(workRunId, 'Run interrupted')
        }
        if (this.runStopCleanup) await this.runStopCleanup
        this.settleRunFailure(error, workRunStarted)
        throw error
      } finally {
        this.activeSpeculativeScheduler?.discard()
        this.activeSpeculativeScheduler = null
        this.runStopCleanup = null
        try { this.permissions.clearRunGrants() } catch {}
        try { this.runLifecycle.closeSteering('Current run ended before guidance was committed') } catch {}
        try { this.taskManager.setCurrentWorkRunId(null) } catch {}
        try { this.subAgentTaskManager.setExecutionContext(null) } catch {}
        this.activeWorkflowContract = null
        this.completedWorkflowStages.clear()
        this.workflowProgressHandler = null
      }
    })
  }

  private assertAvailable(): void {
    if (this.destroyed || this.shutdownPromise) throw new Error('Agent engine is shutting down or has been destroyed')
  }

  // ---------------------------------------------------------------------------
  // Forwarding methods for collaborators & white-box unit tests
  // ---------------------------------------------------------------------------

  private prepareContextWindow(): Promise<void> { return this.compactionEngine.prepareContextWindow() }
  private providerContextTokens(): number { return this.compactionEngine.providerContextTokens() }
  private collectContinuationWorkspaceSnapshot(signal?: AbortSignal): Promise<ContinuationWorkspaceSnapshot> {
    return this.compactionEngine.collectContinuationWorkspaceSnapshot(signal)
  }
  private generateContinuationSummary(
    oldTurns: AgentTurn[],
    recentTurns: AgentTurn[],
    workspace: ContinuationWorkspaceSnapshot,
    previousHandoff: ContextHandoff | null,
    facts: ContextHandoffFacts,
    customInstructions?: string,
  ): Promise<{ text: string; source: 'model' | 'deterministic' }> {
    return this.compactionEngine.generateContinuationSummary(oldTurns, recentTurns, workspace, previousHandoff, facts, customInstructions)
  }
  private requestContinuationSummary(
    config: APIConfig,
    prompts: string | { cold: string; warm: string | ((entry: WarmRequestPrefix) => string) },
    maxTokens: number,
  ): Promise<string> {
    return this.compactionEngine.requestContinuationSummary(config, prompts, maxTokens)
  }
  private prepareModelSurfaceForRequest(
    activeConfig: APIConfig,
    activeModel: APIModel | null,
    preservedFilesContext: string | undefined,
    activatedSkills?: Array<{ id: string; content: string }>,
  ): AgentTurn[] {
    return this.compactionEngine.prepareModelSurfaceForRequest(activeConfig, activeModel, preservedFilesContext, activatedSkills)
  }
  private buildApiMessages(
    systemPrompt: string,
    provider: 'openai' | 'anthropic',
    surfaceTurns?: readonly AgentTurn[],
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>>> {
    return this.compactionEngine.buildApiMessages(systemPrompt, provider, surfaceTurns, signal)
  }

  private callModel(): Promise<AgentTurn> { return this.modelTurnRunner.callModel() }
  private callModelProvider(
    protocol: ModelProtocol,
    config: APIConfig,
    model: APIModel | null,
    messages: Array<Record<string, unknown>>,
    startTime: number,
  ): Promise<AgentTurn> {
    return this.modelTurnRunner.callModelProvider(protocol, config, model, messages, startTime)
  }
  private sendCompactionAttempt(
    requestId: string,
    protocol: ModelProtocol,
    config: APIConfig,
    url: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
    options: RequestOptions,
    purpose: 'compaction' | 'memory' = 'compaction',
  ): Promise<Result<string>> {
    return this.modelTurnRunner.sendCompactionAttempt(requestId, protocol, config, url, headers, body, options, purpose)
  }
  private nextModelRequestTraceHeaders(protocol: ModelProtocol): Record<string, string> {
    return this.modelTurnRunner.nextModelRequestTraceHeaders(protocol)
  }

  maintainMemory(signal: AbortSignal): Promise<boolean> { return this.extensionTools.maintainMemory(signal) }
  maintainContinuum(signal: AbortSignal): Promise<boolean> { return this.extensionTools.maintainContinuum(signal) }

  private toolCallsBeforeUserAnswer(toolCalls: ToolCall[]): ToolCall[] {
    return this.extensionTools.toolCallsBeforeUserAnswer(toolCalls)
  }
  private workflowCheckpointTriggerMatches(checkpoint: WorkflowCheckpointSpec, toolCall: ToolCall): boolean {
    return this.extensionTools.workflowCheckpointTriggerMatches(checkpoint, toolCall)
  }
  private workflowBlockedToolMessage(toolCall: ToolCall): string | undefined {
    return this.extensionTools.workflowBlockedToolMessage(toolCall)
  }

  private validateToolCall(toolCall: ToolCall, tool: AgentTool): ToolResult | undefined {
    return this.toolPermissionGate.validateToolCall(toolCall, tool)
  }
  private boundToolResult(toolCall: ToolCall, result: ToolResult): ToolResult {
    return this.toolPermissionGate.boundToolResult(toolCall, result)
  }
  private prepareToolCallWithPreHooks(toolCall: ToolCall, tool: AgentTool, signal?: AbortSignal): Promise<ToolResult | undefined> {
    return this.toolPermissionGate.prepareToolCallWithPreHooks(toolCall, tool, signal)
  }
  private checkToolPermission(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult | null> {
    return this.toolPermissionGate.checkToolPermission(toolCall, signal)
  }
  private dispatchValidatedTool(toolCall: ToolCall, tool: AgentTool, signal?: AbortSignal): Promise<ToolResult> {
    return this.toolPermissionGate.dispatchValidatedTool(toolCall, tool, signal)
  }

  private buildToolRetryHint(failedToolCalls: ToolCall[], toolResults: ToolResult[]): string | null {
    const errors = toolResults.filter(result => toolResultExecutionStatus(result) === 'failed')
    if (errors.length === 0) return null
    const toolNames = [...new Set(failedToolCalls.map(tc => tc.name))].join(', ')
    return `<tool_retry_hint>3 consecutive tool calls failed (${toolNames}). Inspect current workspace paths/state and switch to a different approach instead of repeating failing calls, or report environmental blockers directly.</tool_retry_hint>`
  }

  private attachToolRetryHint(results: ToolResult[], guidance: string): ToolResult[] {
    let target = -1
    for (let index = results.length - 1; index >= 0; index--) {
      if (toolResultExecutionStatus(results[index]!) === 'failed') { target = index; break }
    }
    return results.map((result, index) => index === target
      ? { ...result, recovery: { ...(result.recovery ?? toolRecovery(result.errorKind ?? 'execution', 'unknown')), guidance } }
      : result)
  }

  private injectPendingSubAgentCompletions(newTurns: AgentTurn[] = []): void {
    const ownerSessionId = this.config.conversationId
    const workRunId = this.workExecution.getCurrentRunId()
    if (!ownerSessionId || !workRunId) return
    injectSubAgentDeliveries({
      manager: this.subAgentTaskManager,
      ownerSessionId,
      workRunId,
      turns: this.session.turns,
      knownTurns: this.getFullConversationTurns(),
      newTurns,
      compactedTurnIds: this.stateProvider.getContextSegments().filter(segment => segment.isValid).flatMap(segment => segment.coveredTurnIds || []),
    })
    for (const turn of this.session.turns) {
      if (turn.role === 'user' && turn.metadata?.internalKind === 'subagent_completion') {
        ;(turn.metadata as Record<string, unknown>).isSyntheticContext = true
      }
    }
  }

  private ensureScheduledWorkStep(): void {
    const runId = this.workExecution.getCurrentRunId()
    if (!runId) return
    const running = this.taskManager.getActiveTaskContexts().some(task => this.taskManager.getTask(task.taskId)?.metadata?.workRunId === runId)
    if (running) return
    const next = this.taskManager.getFirstPendingLeafTask(runId)
    if (next) this.taskManager.updateTask(next.id, { status: 'in_progress' })
  }

  private buildWorkExecutionContext(): string {
    const runId = this.workExecution.getCurrentRunId()
    if (!runId) return ''
    const tasks = this.taskManager.getTasksForWorkRun(runId)
    if (tasks.length === 0) return ''
    const activeIds = new Set(this.taskManager.getActiveTaskContexts().map(task => task.taskId))
    const lines = [
      '<work_execution>',
      `run_id: ${runId}`,
      'The runtime owns dependency scheduling. Work only on running steps or explicitly start another ready step when genuine parallelism is useful.',
      'A failed tool call is an attempt, not a failed step. Retry or choose another method, then set the final step outcome explicitly.',
    ]
    for (const task of tasks.sort((left, right) => left.order - right.order)) {
      const dependencyState = task.dependencies.length > 0 ? ` deps=[${task.dependencies.join(',')}]` : ''
      lines.push(`- ${task.id} [${activeIds.has(task.id) ? 'running' : task.status}] ${task.title}${dependencyState}`)
    }
    const blocked = this.taskManager.getBlockedTasks(runId)
    if (blocked.length > 0) lines.push(`blocked: ${blocked.map(task => task.id).join(', ')}`)
    lines.push('</work_execution>')
    return lines.join('\n')
  }

  private recordToolUsage(name: string, args: Record<string, unknown>): void {
    this.currentRunToolNames.push(name)
    if (name === 'read_file' && typeof args.path === 'string') {
      this.currentRunReadFiles.add(args.path)
    }
    if (name.startsWith('search_')) {
      const query = (args.query || args.pattern || '') as string
      this.currentRunSearches.add(`${name}:${query}`)
    }
  }

  private recordSuccessfulToolUsage(name: string, args: Record<string, unknown>, output: string): void {
    if (name === 'read_file' && typeof args.path === 'string') {
      this.currentRunSuccessfulReadFiles.add(args.path)
    }
    if (name === 'search_files' || name === 'search_content') {
      if (/No results in this page\./.test(output) || /^(No matches found|No matching files found)$/i.test(output.trim())) return
      const query = (args.query || args.pattern || '') as string
      this.currentRunSuccessfulSearches.add(`${name}:${query}`)
    }
  }

  private async executeToolCalls(toolCalls: ToolCall[]): Promise<ToolResult[]> {
    if (toolCalls.length === 0) {
      this.activeSpeculativeScheduler?.discard()
      this.activeSpeculativeScheduler = null
      return []
    }
    const operationSignal = this.runControl.getOperationSignal()
    for (const toolCall of toolCalls) {
      Object.assign(toolCall, this.extensionTools.decodeModelToolCall(toolCall))
      toolCall.arguments = normalizeBuiltInToolArguments(toolCall.name, toolCall.arguments)
    }
    try {
      return await this.toolExecutionCoordinator.execute(toolCalls, operationSignal)
    } finally {
      this.activeSpeculativeScheduler?.discard()
      this.activeSpeculativeScheduler = null
      this.fileBeforeSnapshots.clear()
    }
  }

  private async executeSingleTool(toolCall: ToolCall, operationSignal = this.runControl.getOperationSignal()): Promise<ToolResult> {
    toolCall = this.extensionTools.decodeModelToolCall(toolCall)
    toolCall.arguments = normalizeBuiltInToolArguments(toolCall.name, toolCall.arguments)
    const speculativePromise = this.activeSpeculativeScheduler?.consume(toolCall)
    if (speculativePromise) return await speculativePromise
    const result = this.boundToolResult(toolCall, await this.toolCallLifecycle.execute(toolCall, operationSignal))
    if (toolResultExecutionStatus(result) === 'completed') {
      this.recordSuccessfulToolUsage(toolCall.name, toolCall.arguments, result.output)
    }
    return result
  }

  private async dispatchTool(
    name: string,
    args: Record<string, unknown>,
    toolCallId: string,
    operationSignal = this.runControl.getOperationSignal(),
  ): Promise<ToolDispatchOutput> {
    if (this.orchestration.handles(name)) return this.orchestration.dispatchTool(name, args, operationSignal)
    if (this.orchestration.handlesSwarmTool(name)) {
      return this.orchestration.dispatchSwarmTool(name, args, this.config.conversationId, operationSignal)
    }
    const basePath = this.stateProvider.getWorkspace()?.path || ''

    const taskResult = dispatchTaskTool(name, args, {
      taskManager: this.taskManager,
      emitTaskSystem: creation => this.emitTaskSystem(creation),
      emitActiveTask: () => this.emit({ type: 'active:task', context: this.taskManager.getActiveTaskContext() }),
    })
    if (taskResult !== undefined) return taskResult

    if (this.gitController.handles(name)) return this.gitController.dispatchGitTool(name, args, basePath)
    if (this.workspaceFileTools.handles(name)) return this.workspaceFileTools.dispatch(name, args, toolCallId, basePath, operationSignal)
    if (this.commandTerminalTools.handles(name)) return this.commandTerminalTools.dispatch(name, args, basePath, operationSignal)
    return this.extensionTools.dispatch(name, args, toolCallId, basePath, operationSignal)
  }

  private linkToolCallToActiveTask(toolCall: ToolCall): void {
    const path = this.toolPermissionGate.extractToolCallPath(toolCall)
    const invocationId = toolInvocationKey(toolCall.id, toolCall.operationIdentity)
    const linkedTaskId = this.taskManager.addToolCallToActiveTask({
      toolCallId: invocationId,
      toolName: toolCall.name,
      status: 'running',
      path,
    })
    if (linkedTaskId) this.toolCallTaskMap.set(invocationId, linkedTaskId)
    this.workExecution.startTool(toolCall, linkedTaskId || undefined, path)
    this.emitWorkExecution()
  }

  private updateTaskToolCallStatus(result: ToolResult): void {
    const { name: toolName } = result
    const toolCallId = toolInvocationKey(result.toolCallId, result.operationIdentity)
    const executionStatus = toolResultExecutionStatus(result)
    const status = executionStatus === 'failed' ? 'error' : executionStatus
    const safeResult = isBuiltInComputerTool(toolName)
      ? status === 'completed' ? COMPUTER_RESULT_REDACTED : COMPUTER_ERROR_REDACTED
      : result.output
    const taskId = this.toolCallTaskMap.get(toolCallId)
    if (result.data?.kind === 'command' && result.data.sessionId) {
      this.commandToolCallSessions.set(toolCallId, result.data.sessionId)
    }
    try {
      if (taskId) {
        this.taskManager.updateToolCallStatus(taskId, toolCallId, status, safeResult)
      } else {
        const activeCtx = this.taskManager.getActiveTaskContext()
        if (activeCtx) this.taskManager.updateToolCallStatus(activeCtx.taskId, toolCallId, status, safeResult)
      }
      if (result.data?.kind === 'command' && result.data.sessionId) {
        for (const [priorId, sessionId] of this.commandToolCallSessions) {
          if (priorId === toolCallId || sessionId !== result.data.sessionId) continue
          const priorTaskId = this.toolCallTaskMap.get(priorId)
          if (priorTaskId) this.taskManager.updateToolCallStatus(priorTaskId, priorId, status, safeResult)
        }
      }
    } finally {
      this.workExecution.finishTool({ ...result, output: safeResult })
      this.emitWorkExecution()
    }
  }

  private emitActiveTaskContext(): void {
    const ctx = this.taskManager.getActiveTaskContext()
    this.emit({ type: 'active:task', context: ctx })
    this.emitTaskSystem()
  }

  private emitWorkExecution(): void {
    this.emit({ type: 'work:execution', snapshot: this.workExecution.getSnapshot(this.taskManager) })
  }

  private emitTaskSystem(creation?: TaskSystemCreationEvent | null): void {
    this.emit({
      type: 'task:system',
      context: this.taskManager.getActiveTaskContext(),
      tree: this.taskManager.getFullTree(),
      creation,
    })
  }

  private isWriteToolCall(toolCall: ToolCall): boolean {
    return this.resolveToolDefinition(toolCall.name)?.isReadOnly === false
  }

  private resolveToolDefinition(name: string): AgentTool | undefined {
    return getToolByName(name) || (this.mcpClient ? getMcpAgentTools(this.mcpClient).find(tool => tool.name === name) : undefined)
  }

  private isReadAfterWriteSensitiveToolCall(toolCall: ToolCall): boolean {
    return ['read_file', 'list_directory', 'search_files', 'search_content', 'web_search', 'web_fetch'].includes(toolCall.name)
  }

  private partitionToolCalls(toolCalls: ToolCall[]): ToolCallBatch[] {
    return this.toolExecutionCoordinator.partition(toolCalls)
  }

  private currentTurnIdForCas(): string {
    for (let index = this.session.turns.length - 1; index >= 0; index -= 1) {
      const turn = this.session.turns[index]!
      if (turn.role === 'user' && !turn.metadata?.internal) return turn.id
    }
    return this.workExecution.getCurrentRunId() || this.session.turns.at(-1)?.id || 'turn-0'
  }

  private outputSourceScope(): string {
    return JSON.stringify([this.session.id, this.stateProvider.getWorkspace()?.path ?? this.config.workspacePath])
  }

  private createUserTurn(
    content: string,
    attachments?: AgentAttachment[],
    id = generateTurnId(),
    capabilities?: NonNullable<AgentTurn['metadata']>['capabilities'],
  ): AgentTurn {
    const metadata: AgentTurn['metadata'] = {}
    if (attachments?.length) metadata.attachments = attachments.map(attachment => ({ ...attachment }))
    if (capabilities?.items.length) metadata.capabilities = { items: capabilities.items.map(item => ({ ...item })) }
    const workRunId = this.workExecution.getCurrentRunId()
    if (workRunId) metadata.workRunId = workRunId
    return {
      id,
      role: 'user',
      content,
      timestamp: Date.now(),
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    }
  }

  private createAssistantTurn(content: string, toolCalls?: ToolCall[], metadata?: AgentTurn['metadata']): AgentTurn {
    const finalMetadata: AgentTurn['metadata'] = { ...metadata }
    const workRunId = this.workExecution.getCurrentRunId()
    if (workRunId) finalMetadata.workRunId = workRunId
    let turnId = generateTurnId()
    if (this.pendingAssistantMessageId) {
      turnId = this.pendingAssistantMessageId
      this.pendingAssistantMessageId = null
    }
    return {
      id: turnId,
      role: 'assistant',
      content,
      timestamp: Date.now(),
      toolCalls,
      metadata: finalMetadata,
    }
  }

  private createToolResultTurn(results: ToolResult[]): AgentTurn {
    const workRunId = this.workExecution.getCurrentRunId()
    return {
      id: generateTurnId(),
      role: 'tool_result',
      content: results.map(r => `${r.name}: [${toolResultExecutionStatus(r)}] ${(r.output || '').slice(0, 500)}`).join('\n\n'),
      timestamp: Date.now(),
      toolResults: results,
      metadata: workRunId ? { workRunId } : undefined,
    }
  }

  private createMockTurn(): AgentTurn {
    return this.createAssistantTurn(
      '**Mock Response** (No API key configured)\n\nPlease configure your API key in the bottom-left corner to enable AI features.',
      undefined,
      { mode: this.config.mode },
    )
  }

  private emit(event: AgentEventType): void {
    this.events.emit(event)
  }
}
