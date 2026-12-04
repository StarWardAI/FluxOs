import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, relative, resolve as resolveNativePath } from 'node:path'
import type { AgentTurn, CapabilityProfile } from '@fluxos/contracts/agentTypes'
import type { ContinuumRecallResult } from '@fluxos/contracts/continuumTypes'
import type {
  Memory,
  MemoryConfidence,
  MemoryHistorySource,
  MemoryKind,
  MemoryPolicy,
  MemoryScope,
  MemorySnapshot,
} from '@fluxos/contracts/memoryTypes'
import type { RuntimeTaskPresentation } from '@fluxos/contracts/runtimeTaskTypes'
import {
  DEFAULT_SANDBOX_CONFIG,
  normalizeSandboxConfig,
  type SandboxConfig,
  type SandboxRuntimeStatus,
} from '@fluxos/contracts/sandboxTypes'
import type {
  TerminalBufferResult,
  TerminalSessionInfo,
  TerminalStartCommandResult,
} from '@fluxos/contracts/terminalTypes'
import type {
  CodeNavigationRequest,
  CodeNavigationResult,
  CommandOutput,
  FileByteRangeOptions,
  FileByteRangeResult,
  FileMutationResult,
  FileRangeResult,
  ListTreeOptions,
  PatchPathIdentity,
  RepoMapRequest,
  RepoMapResult,
  RequestOptions,
  Result,
  RunCommandOptions,
  SearchContentBatchRequest,
  SearchContentHit,
  SearchContentOptions,
  SearchContentPage,
  SearchFilesOptions,
  StartBackgroundCommandOptions,
  ToolExecutor,
  WebFetchResponse,
  WebSearchResponse,
} from '@fluxos/contracts/toolExecutor'
import { toolRecovery } from '@fluxos/contracts/toolResultData'
import type { TreeNode } from '@fluxos/contracts/types'
import type { ProcessTerminationReceipt } from '@fluxos/platform/process'
import { SandboxManager } from '@fluxos/platform/sandbox'
import { CapabilityBoundary, type FilesystemAccess } from './capabilityBoundary'
import { CodeNavigationService } from './codeNavigation'
import {
  abortHttpStream,
  createRequestController,
  formatHttpError,
  formatNetworkError,
  retryAfterMs,
  sendHttpMessage,
  streamHttpMessage,
} from './executor/httpStreamTransport'
import { MemoryExecutorFacade } from './executor/memoryExecutorFacade'
import {
  collectChildProcess,
  formatCommandOutput,
  terminateManagedProcessTree,
  type BackgroundTerminalSession,
  type ManagedProcessLike,
  type ReadTerminalOptions,
} from './executor/processCollector'
import {
  createHostPtySession,
  createRuntimeTaskLogPath,
  executeHostCommand,
  getHostPtyBuffer,
  interruptHostPtyCommand,
  killAllHostPtys,
  killHostPty,
  listHostPtys,
  MAX_READ_TERMINAL_WAIT_MS,
  NON_TTY_DEFAULT_SHELL_ENV,
  readHostCommandLog,
  readHostTerminal,
  resizeHostPty,
  runHostCommand,
  runHostProcess,
  startHostBackgroundCommand,
  validateCommandSync,
  writeHostPty,
  type TerminalSessionHost,
} from './executor/terminalSessionManager'
import {
  DEFAULT_READ_RANGE_BYTES,
  DEFAULT_READ_RANGE_LINES,
  deleteWorkspaceFile,
  formatReadFileRange,
  listWorkspaceTree,
  MAX_READ_RANGE_SOURCE_VERSION_BYTES,
  moveWorkspaceFile,
  readWorkspaceFile,
  readWorkspaceFileBytes,
  readWorkspaceFileRange,
  resolveWorkspacePatchPaths,
  writeWorkspaceFile,
  type WorkspaceFileOpsContext,
} from './executor/workspaceFileOps'
import { MemoryService } from './memory/service'
import type { PtyProvider } from './ptyAdapter'
import { generateWorkspaceRepoMap } from './repoMap'
import { RuntimeTaskManager } from './runtimeTaskManager'
import { analyzeShellCommandSecurity } from './shellSecurity'
import { formatCwdNotice, ShellSessionTracker } from './shellSessionTracker'
import {
  DEFAULT_SHELL_SNAPSHOT_TIMEOUT_MS,
  defaultShellSnapshotManager,
  getFastShellExecutionArgs,
  ShellSnapshotManager,
  type ShellSnapshotOptions,
  type ShellSnapshotResult,
} from './shellSnapshot'
import { canonicalizeToolArguments } from './toolArgumentNormalization'
import { WebResearchService } from './webResearchService'
import { WorkspaceCheckpointStore } from './workspaceCheckpointStore'
import { WorkspaceSearch } from './workspaceSearch'

export {
  DEFAULT_READ_RANGE_BYTES,
  DEFAULT_READ_RANGE_LINES,
  DEFAULT_SHELL_SNAPSHOT_TIMEOUT_MS,
  defaultShellSnapshotManager,
  formatCommandOutput,
  formatCwdNotice,
  formatReadFileRange,
  getFastShellExecutionArgs,
  MAX_READ_RANGE_SOURCE_VERSION_BYTES,
  MAX_READ_TERMINAL_WAIT_MS,
  NON_TTY_DEFAULT_SHELL_ENV,
  ShellSnapshotManager,
  type ReadTerminalOptions,
  type ShellSnapshotOptions,
  type ShellSnapshotResult,
}

export interface NodeToolExecutorOptions {
  runtimeTaskManager?: RuntimeTaskManager
  ownerSessionId?: string
  capabilityProfile?: CapabilityProfile
  sandbox?: Partial<SandboxConfig>
  allowedReadRoots?: string[]
  memoryRoot?: string
  globalMemoryRoot?: string
  memoryHistory?: MemoryHistorySource
  memoryWorkspaceId?: string
  runtimeLogsRoot?: string
  ptyProvider?: PtyProvider | null
  ptySearchPaths?: string[]
  shellSessionTracker?: ShellSessionTracker
  shellSnapshotManager?: ShellSnapshotManager
  persistShellCwd?: boolean
}

export class NodeToolExecutor implements ToolExecutor {
  private readonly workspaceSearch = new WorkspaceSearch()
  private readonly codeNavigation = new CodeNavigationService()
  private readonly checkpointStore: WorkspaceCheckpointStore
  private memoryService: MemoryService
  private readonly memoryFacade: MemoryExecutorFacade
  private readonly fileOpsCtx: WorkspaceFileOpsContext
  private readonly terminalHost: TerminalSessionHost
  private workspaceRoot: string
  private capabilityBoundary: CapabilityBoundary
  private sandboxConfig: SandboxConfig
  private readonly sandboxManager = new SandboxManager()
  private backgroundTerminals: Map<string, BackgroundTerminalSession> = new Map()
  private activeStreams: Map<number, AbortController> = new Map()
  private readonly processStops = new WeakMap<ManagedProcessLike, () => Promise<ProcessTerminationReceipt>>()
  private readonly unconfirmedProcesses = new Map<ManagedProcessLike, string | undefined>()
  private runtimeTaskManager: RuntimeTaskManager
  private readonly webResearchService: WebResearchService
  private readonly runtimeLogsRoot?: string
  private readonly readOnlyFallbackLogsRoot: string
  private readonly ownerSessionId?: string
  private readonly ptyProvider?: PtyProvider | null
  private readonly ptySearchPaths?: string[]
  private readonly persistShellCwd: boolean
  private readonly shellSessionTracker: ShellSessionTracker
  private readonly shellSnapshotManager: ShellSnapshotManager

  constructor(private workspacePath: string, options: NodeToolExecutorOptions = {}) {
    this.ownerSessionId = options.ownerSessionId
    this.ptyProvider = options.ptyProvider
    this.ptySearchPaths = options.ptySearchPaths
    this.persistShellCwd = options.persistShellCwd ?? true
    this.shellSnapshotManager = options.shellSnapshotManager ?? defaultShellSnapshotManager
    this.sandboxConfig = normalizeSandboxConfig(options.sandbox ?? DEFAULT_SANDBOX_CONFIG)
    this.capabilityBoundary = new CapabilityBoundary(workspacePath, options.capabilityProfile, this.sandboxConfig)
    for (const readRoot of options.allowedReadRoots ?? []) {
      this.capabilityBoundary.addAllowedReadRoot(readRoot)
    }
    this.workspaceRoot = this.capabilityBoundary.workspaceRoot
    this.checkpointStore = new WorkspaceCheckpointStore(this.workspaceRoot)
    this.shellSessionTracker = options.shellSessionTracker ?? new ShellSessionTracker(this.capabilityBoundary)
    this.shellSessionTracker.setCapabilityBoundary(this.capabilityBoundary)
    this.runtimeLogsRoot = options.runtimeLogsRoot ? resolveNativePath(options.runtimeLogsRoot) : undefined
    this.readOnlyFallbackLogsRoot = join(
      tmpdir(),
      'fluxagent-runtime-logs',
      createHash('sha256').update(this.workspaceRoot).digest('hex').slice(0, 16),
    )
    const sessionBucket = options.ownerSessionId
      ? createHash('sha256').update(options.ownerSessionId).digest('hex').slice(0, 32)
      : 'workspace'
    const webSourceDirectory = this.runtimeLogsRoot
      ? join(this.runtimeLogsRoot, 'web-sources', sessionBucket)
      : options.capabilityProfile === 'read-only'
        ? undefined
        : join(this.workspaceRoot, '.fluxagent', 'web-sources', sessionBucket)
    this.webResearchService = new WebResearchService({ sourceDirectory: webSourceDirectory })
    this.memoryService = new MemoryService(
      options.memoryRoot,
      options.globalMemoryRoot,
      options.memoryHistory,
      options.memoryWorkspaceId,
    )
    this.runtimeTaskManager = options.runtimeTaskManager || new RuntimeTaskManager({
      defaultOwnerSessionId: options.ownerSessionId,
    })
    this.memoryFacade = new MemoryExecutorFacade({
      workspaceRoot: this.workspaceRoot,
      ownerSessionId: this.ownerSessionId,
      getMemoryService: () => this.memoryService,
      resolvePath: (path, access) => this.resolvePath(path, access),
    })
    this.fileOpsCtx = {
      workspaceRoot: this.workspaceRoot,
      resolvePath: (path, access) => this.resolvePath(path, access),
      onFileMutation: (safePath, op, created) => this.memoryFacade.recordFileMutationActivity(safePath, op, created),
    }
    this.terminalHost = this.buildTerminalHost()
  }

  private buildTerminalHost(): TerminalSessionHost {
    return {
      workspaceRoot: this.workspaceRoot,
      ownerSessionId: this.ownerSessionId,
      persistShellCwd: this.persistShellCwd,
      runtimeLogsRoot: this.runtimeLogsRoot,
      readOnlyFallbackLogsRoot: this.readOnlyFallbackLogsRoot,
      ptyProvider: this.ptyProvider,
      ptySearchPaths: this.ptySearchPaths,
      capabilityBoundary: this.capabilityBoundary,
      sandboxManager: this.sandboxManager,
      shellSessionTracker: this.shellSessionTracker,
      shellSnapshotManager: this.shellSnapshotManager,
      codeNavigation: this.codeNavigation,
      runtimeTaskManager: this.runtimeTaskManager,
      backgroundTerminals: this.backgroundTerminals,
      processStops: this.processStops,
      unconfirmedProcesses: this.unconfirmedProcesses,
      getSandboxConfig: () => this.sandboxConfig,
      getCapabilityProfile: () => this.getCapabilityProfile(),
      resolvePath: (path, access) => this.resolvePath(path, access),
      createRuntimeTaskLog: taskId => createRuntimeTaskLogPath(this.terminalHost, taskId),
      terminateProcessTree: proc => this.terminateProcessTree(proc),
      collectProcess: (proc, timeout, taskId, logPath, signal) => this.collectProcess(proc, timeout, taskId, logPath, signal),
      ptyKill: sessionId => this.ptyKill(sessionId),
      ptyWrite: (sessionId, data) => this.ptyWrite(sessionId, data),
      releaseBackgroundTerminal: session => {
        session.releaseOwnership?.()
        this.backgroundTerminals.delete(session.info.id)
      },
      recordCommandActivity: (cmd, cwd, expected, res) => this.memoryFacade.recordCommandActivity(cmd, cwd, expected, res),
      onCommandMaybeMutated: cmd => {
        if (!analyzeShellCommandSecurity(cmd).isReadOnly) {
          this.codeNavigation.clearNegativeLspBinaryCache()
        }
      },
    }
  }

  getShellSessionTracker(): ShellSessionTracker { return this.shellSessionTracker }
  getShellSnapshotManager(): ShellSnapshotManager { return this.shellSnapshotManager }
  getTrackedShellCwd(sessionId?: string): string { return this.shellSessionTracker.getCwd(sessionId || this.ownerSessionId || 'default') }
  getTrackedShellEnv(sessionId?: string): Record<string, string> { return this.shellSessionTracker.getExportedEnv(sessionId || this.ownerSessionId || 'default') }
  getRuntimeTaskManager(): RuntimeTaskManager { return this.runtimeTaskManager }
  getCapabilityProfile(): CapabilityProfile { return this.capabilityBoundary.getProfile() }
  setCapabilityProfile(profile: CapabilityProfile): void { this.capabilityBoundary.setProfile(profile) }
  getSandboxStatus(): SandboxRuntimeStatus { return this.sandboxManager.getStatus(this.workspaceRoot) }
  getSandboxConfig(): SandboxConfig { return normalizeSandboxConfig(this.sandboxConfig) }
  setSandboxConfig(config: SandboxConfig): void {
    this.sandboxConfig = normalizeSandboxConfig(config)
    this.capabilityBoundary.setSandboxConfig(this.sandboxConfig)
  }
  addAllowedReadRoot(dirPath: string): void { this.capabilityBoundary.addAllowedReadRoot(dirPath) }
  getAllowedReadRoots(): string[] { return this.capabilityBoundary.getAllowedReadRoots() }
  getCodeNavigationService(): CodeNavigationService { return this.codeNavigation }

  canonicalizeArgs(toolName: string, args: Readonly<Record<string, unknown>>): Record<string, unknown> {
    return canonicalizeToolArguments(toolName, args)
  }

  private resolvePath(path: string, access: FilesystemAccess = 'read'): string {
    return this.capabilityBoundary.resolvePath(path, access)
  }

  // --- Workspace file & patch operations ---
  resolvePatchPaths(paths: string[], basePath: string, signal?: AbortSignal): Promise<Result<PatchPathIdentity[]>> {
    return resolveWorkspacePatchPaths(this.fileOpsCtx, paths, basePath, signal)
  }
  readFile(path: string, options?: { maxBytes: number }): Promise<Result<string>> {
    return readWorkspaceFile(this.fileOpsCtx, path, options)
  }
  readFileRange(path: string, offset = 0, limit = DEFAULT_READ_RANGE_LINES, maxBytes = DEFAULT_READ_RANGE_BYTES): Promise<Result<FileRangeResult & { totalLines?: number; formattedContent?: string }>> {
    return readWorkspaceFileRange(this.fileOpsCtx, path, offset, limit, maxBytes)
  }
  readFileBytes(path: string, options: FileByteRangeOptions = {}): Promise<Result<FileByteRangeResult>> {
    return readWorkspaceFileBytes(this.fileOpsCtx, path, options)
  }
  writeFile(path: string, content: string, metadata?: Record<string, unknown>): Promise<FileMutationResult> {
    return writeWorkspaceFile(this.fileOpsCtx, path, content, metadata)
  }
  deleteFile(path: string, options?: { recursive?: boolean; expectedHash?: string }): Promise<FileMutationResult> {
    return deleteWorkspaceFile(this.fileOpsCtx, path, options)
  }
  moveFile(sourcePath: string, destinationPath: string, options?: { expectedHash?: string; expectedDestinationHash?: string }): Promise<Result<void>> {
    return moveWorkspaceFile(this.fileOpsCtx, sourcePath, destinationPath, options)
  }
  listTree(path = '.', options: ListTreeOptions = {}): Promise<Result<TreeNode>> {
    return listWorkspaceTree(this.fileOpsCtx, path, options)
  }

  // --- Search, code navigation, repo map, checkpoints & web research ---
  async searchFiles(pattern: string, basePath: string, options: SearchFilesOptions = {}) {
    try {
      return await this.workspaceSearch.files(pattern, this.resolvePath(basePath), options)
    } catch (error) {
      return { success: false, error: String(error), errorKind: 'permission' as const }
    }
  }
  async searchContent(pattern: string, basePath: string, filePattern?: string, caseInsensitive?: boolean): Promise<Result<SearchContentHit[]>> {
    const result = await this.searchContentPage(pattern, basePath, filePattern, caseInsensitive)
    return result.success ? { success: true, data: result.data?.hits || [] } : { success: false, error: result.error }
  }
  searchContentBatch(requests: SearchContentBatchRequest[]): Promise<Array<Result<SearchContentPage>>> {
    return Promise.all(requests.map(req => this.searchContentPage(req.pattern, req.basePath, req.filePattern, req.caseInsensitive, req.options)))
  }
  async searchContentPage(
    pattern: string,
    basePath = '.',
    filePattern?: string,
    caseInsensitive?: boolean,
    options: SearchContentOptions & { contextLines?: number; maxResults?: number } = {},
  ): Promise<Result<SearchContentPage>> {
    try {
      const normalized: SearchContentOptions = {
        ...options,
        limit: options.limit ?? options.maxResults,
        contextBefore: options.contextBefore ?? options.contextLines,
        contextAfter: options.contextAfter ?? options.contextLines,
      }
      return await this.workspaceSearch.content(pattern, this.resolvePath(basePath || '.'), filePattern, caseInsensitive, normalized)
    } catch (error) {
      return { success: false, error: String(error), errorKind: 'permission' as const }
    }
  }
  async navigateCode(request: CodeNavigationRequest): Promise<Result<CodeNavigationResult>> {
    try {
      return await this.codeNavigation.run(this.workspaceRoot, {
        ...request,
        path: this.resolvePath(request.path),
        ...(request.projectPath ? { projectPath: this.resolvePath(request.projectPath) } : {}),
      })
    } catch (error) {
      return { success: false, errorKind: 'permission', error: error instanceof Error ? error.message : String(error) }
    }
  }
  collectPostEditDiagnostics(filePaths: readonly string[], timeoutMs = 450) {
    return this.codeNavigation.collectPostEditDiagnostics(this.workspaceRoot, filePaths, timeoutMs, { warmLspInBackground: true })
  }
  async buildRepoMap(request: RepoMapRequest = {}): Promise<Result<RepoMapResult>> {
    try {
      const safeScope = request.path ? this.resolvePath(request.path) : this.workspaceRoot
      const relPath = relative(this.workspaceRoot, safeScope)
      return await generateWorkspaceRepoMap(this.workspaceRoot, { ...request, path: relPath || '.' }, this.workspaceSearch)
    } catch (error) {
      return { success: false, errorKind: 'permission', error: error instanceof Error ? error.message : String(error) }
    }
  }
  async captureWorkspaceCheckpoint(): Promise<{ treeHash: string; capturedAt: number } | null> {
    if (this.getCapabilityProfile() === 'read-only') return null
    const receipt = await this.checkpointStore.captureCheckpoint()
    return receipt ? { treeHash: receipt.treeHash, capturedAt: receipt.capturedAt } : null
  }
  webSearch(query: Record<string, any>): Promise<Result<WebSearchResponse>> { return this.webResearchService.search(query as any) }
  readWebSource(input: { source_id: string; offset?: number; limit?: number; query?: string }): Promise<Result<Record<string, unknown>>> {
    return Promise.resolve(this.webResearchService.readSource(input))
  }
  webFetch(query: Record<string, any>): Promise<Result<WebFetchResponse>> { return this.webResearchService.fetchPages(query as any) }

  // --- Memory operations ---
  memoryMaintenanceStatus() { return this.memoryFacade.memoryMaintenanceStatus() }
  memorySetPolicy(policy: MemoryPolicy): void { this.memoryFacade.memorySetPolicy(policy) }
  memoryConsolidate(generate: (prompt: string, maxTokens: number, signal: AbortSignal) => Promise<string>, signal: AbortSignal) {
    return this.memoryFacade.memoryConsolidate(generate, signal)
  }
  memorySearchHistory(query: { query: string; limit?: number; from?: number; to?: number }, signal?: AbortSignal) {
    return this.memoryFacade.memorySearchHistory(query, signal)
  }
  memoryReadHistory(query: { conversationId: string; messageId: string; offset?: number }) {
    return this.memoryFacade.memoryReadHistory(query)
  }
  recordSessionTurns(turns: readonly AgentTurn[]): void { this.memoryFacade.recordSessionTurns(turns) }
  memoryMaintainContinuum(
    generate: (prompt: string, maxTokens: number, signal: AbortSignal) => Promise<string>,
    signal: AbortSignal,
    sessionTurns?: { turns?: readonly AgentTurn[]; sessionTurns?: readonly unknown[]; conversationId?: string; title?: string } | readonly unknown[],
  ) {
    return this.memoryFacade.memoryMaintainContinuum(generate, signal, sessionTurns)
  }
  memoryContinuumStatus() { return this.memoryFacade.memoryContinuumStatus() }
  memoryRecall(query: { depth: 'recent' | 'topic' | 'deep'; query?: string; entity?: string; date?: string; limit?: number }, signal?: AbortSignal): Promise<Result<ContinuumRecallResult>> {
    return this.memoryFacade.memoryRecall(query, signal)
  }
  memoryQuery(query: { query?: string; workspacePath: string; kind?: MemoryKind; scope?: MemoryScope; limit?: number }) {
    return this.memoryFacade.memoryQuery(query)
  }
  memoryRemember(data: { content?: string; text?: string; kind?: MemoryKind; scope?: MemoryScope; tags?: string[]; confidence?: MemoryConfidence; workspacePath: string; conversationId?: string; messageId?: string }) {
    return this.memoryFacade.memoryRemember(data)
  }
  memoryForget(data: { id: string; workspacePath: string; reason?: string }) { return this.memoryFacade.memoryForget(data) }
  memoryUpdate(data: { id: string; workspacePath: string; text?: string; scope?: MemoryScope; kind?: MemoryKind; confidence?: MemoryConfidence; tags?: string[]; pinned?: boolean; reviewState?: Memory['reviewState']; status?: Memory['status'] }) {
    return this.memoryFacade.memoryUpdate(data)
  }
  memoryList(workspacePath: string, forceReload = false, includeInactive = false): Promise<Result<{ snapshot: MemorySnapshot; items: Array<{ id: string; content: string; kind: string }> }>> {
    return this.memoryFacade.memoryList(workspacePath, forceReload, includeInactive)
  }
  memoryGetRelevantInjection(params: { workspacePath: string; query: string }, signal?: AbortSignal) {
    return this.memoryFacade.memoryGetRelevantInjection(params, signal)
  }

  // --- Process & terminal execution ---
  runCommand(
    command: string,
    cwd: string,
    env?: Record<string, string>,
    timeout?: number,
    approved?: boolean,
    signal?: AbortSignal,
    expectedExitCodes: number[] = [0],
    presentation?: RuntimeTaskPresentation,
    reporter?: 'pytest' | 'auto-pytest',
    options?: RunCommandOptions,
  ): Promise<Result<CommandOutput>> {
    return runHostCommand(this.terminalHost, command, cwd, env, timeout, approved, signal, expectedExitCodes, presentation, reporter, options)
  }
  executeCommand(
    command: string,
    safeCwd: string,
    env: Record<string, string> | undefined,
    timeout: number | undefined,
    signal?: AbortSignal,
    expectedExitCodes: number[] = [0],
    presentation?: RuntimeTaskPresentation,
    invocation?: { shell: string; shellArgs: string[] },
    execOptions?: RunCommandOptions & { extraWritableRoots?: string[]; previousTrackedCwd?: string; approved?: boolean; trustedEnv?: Record<string, string> },
  ): Promise<Result<CommandOutput>> {
    return executeHostCommand(this.terminalHost, command, safeCwd, env, timeout, signal, expectedExitCodes, presentation, invocation, execOptions)
  }
  readOnlyProcess(command: string, args: string[], cwd: string, env?: Record<string, string>, timeout?: number, signal?: AbortSignal): Promise<Result<CommandOutput>> {
    return this.runProcess(command, args, cwd, env, timeout, signal, 'read')
  }
  runProcess(command: string, args: string[], cwd: string, env?: Record<string, string>, timeout?: number, signal?: AbortSignal, access: FilesystemAccess = 'write'): Promise<Result<CommandOutput>> {
    return runHostProcess(this.terminalHost, command, args, cwd, env, timeout, signal, access)
  }
  protected collectProcess(proc: ChildProcessWithoutNullStreams, timeout: number, runtimeTaskId?: string, logPath?: string, signal?: AbortSignal): Promise<Result<CommandOutput>> {
    return collectChildProcess(this.terminalHost, proc, timeout, runtimeTaskId, logPath, signal)
  }
  protected terminateProcessTree(proc: ManagedProcessLike): Promise<ProcessTerminationReceipt> {
    return terminateManagedProcessTree(this.processStops, proc)
  }
  async validateCommand(command: string, cwd: string, options?: { unsandboxed?: boolean; persistCwd?: boolean; explicitCwd?: boolean; sessionId?: string }): Promise<Result<void>> {
    const validation = validateCommandSync(this.terminalHost, command, cwd, options)
    return validation.success
      ? { success: true }
      : { success: false, error: validation.error, errorKind: validation.errorKind, recovery: toolRecovery(validation.errorKind, 'none') }
  }
  startBackgroundCommand(
    command: string,
    cwd: string,
    env?: Record<string, string>,
    approved?: boolean,
    presentation?: RuntimeTaskPresentation,
    expectedExitCodes: number[] = [0],
    signal?: AbortSignal,
    options?: StartBackgroundCommandOptions,
  ): Promise<Result<TerminalStartCommandResult>> {
    return startHostBackgroundCommand(this.terminalHost, command, cwd, env, approved, presentation, expectedExitCodes, signal, options)
  }
  ptyCreate(options?: { shell?: string; cwd?: string; env?: Record<string, string>; cols?: number; rows?: number; tty?: boolean; presentation?: RuntimeTaskPresentation; expectedExitCodes?: number[]; signal?: AbortSignal; unsandboxed?: boolean }): Promise<Result<{ sessionId: string; session: TerminalSessionInfo }>> {
    return createHostPtySession(this.terminalHost, options)
  }
  ptyWrite(sessionId: string, data: string, options?: { unsandboxed?: boolean }): Promise<Result<void>> {
    return writeHostPty(this.terminalHost, sessionId, data, options)
  }
  ptyResize(sessionId: string, cols: number, rows: number): Promise<Result<{ cols: number; rows: number; tty: boolean }>> {
    return resizeHostPty(this.terminalHost, sessionId, cols, rows)
  }
  readTerminal(rawArgs: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<Result<string>> {
    return readHostTerminal(this.terminalHost, rawArgs, signal)
  }
  ptyGetBuffer(sessionId: string, sinceSeqOrOptions: number | ReadTerminalOptions = 0, waitMsOrExtraOptions?: number | Omit<ReadTerminalOptions, 'sinceSeq'>, signal?: AbortSignal): Promise<Result<string> & TerminalBufferResult> {
    return getHostPtyBuffer(this.terminalHost, sessionId, sinceSeqOrOptions, waitMsOrExtraOptions, signal)
  }
  ptyInterruptCommand(sessionId: string): Promise<Result<void>> { return interruptHostPtyCommand(this.terminalHost, sessionId) }
  ptyKill(sessionId: string): Promise<Result<void>> { return killHostPty(this.terminalHost, sessionId) }
  ptyList(): Promise<Result<TerminalSessionInfo[]>> { return listHostPtys(this.terminalHost) }
  readCommandLog(taskId: string, conversationId: string, offset: number, maxBytes: number, authorize: (command: string, cwd: string) => void) {
    return readHostCommandLog(this.terminalHost, taskId, conversationId, offset, maxBytes, authorize)
  }
  ptyKillAll(): Promise<Result<void>> { return killAllHostPtys(this.terminalHost) }

  // --- HTTP & streaming transport ---
  sendMessage(url: string, headers: Record<string, string>, body: string, options: RequestOptions = {}): Promise<Result<string>> {
    return sendHttpMessage(url, headers, body, options)
  }
  streamMessage(url: string, headers: Record<string, string>, body: string, onLine: (line: string) => void, options: RequestOptions = {}): Promise<Result<string>> {
    return streamHttpMessage(this.activeStreams, url, headers, body, onLine, options)
  }
  streamAbort(streamId: number): Promise<void> { return abortHttpStream(this.activeStreams, streamId) }
  protected createRequestController(options: RequestOptions) { return createRequestController(options) }
  protected formatHttpError(url: string, status: number, text: string) { return formatHttpError(url, status, text) }
  protected retryAfterMs(value: string | null) { return retryAfterMs(value) }
  protected formatNetworkError(url: string, error: unknown) { return formatNetworkError(url, error) }
}
