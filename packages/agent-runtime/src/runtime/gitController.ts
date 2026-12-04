import type { AgentConfig } from '@fluxos/contracts/agentTypes'
import type { ToolExecutor } from '@fluxos/contracts/toolExecutor'
import {
  detectGitRepo,
  fetchGitDiff,
  fetchGitLog,
  fetchGitShow,
  fetchGitSnapshot,
  formatGitSnapshotForPrompt,
  formatGitSnapshotForTool,
  gitCommit,
  gitCreateBranch,
  gitPush,
  gitRestorePaths,
  gitRevertCommit,
  gitStagePaths,
  gitStash,
  gitSwitchBranch,
  gitUnstagePaths,
  type GitDiffScope,
  type GitIntegrationState,
  type GitOperationResult,
} from '@fluxos/tools/gitService'
import { toolFailure, type ToolDispatchOutput } from './toolDispatchResult'

const GIT_TOOL_NAMES = new Set([
  'git_status',
  'git_diff',
  'git_log',
  'git_show',
  'git_stage',
  'git_commit',
  'git_create_branch',
  'git_switch_branch',
  'git_stash',
  'git_push',
  'git_restore',
  'git_revert',
])

export interface GitControllerHost {
  getConfig(): AgentConfig
  getToolExecutor(): ToolExecutor
  initializeGit(force?: boolean): Promise<boolean>
  invalidateStaticPromptCache(): void
  emitGitState(state: GitIntegrationState): void
}

export class GitController {
  private cachedGitStatus: string | null = null
  private gitDetected = false
  private gitGeneration = 0
  private gitState: GitIntegrationState

  constructor(private readonly host: GitControllerHost, initialNow = Date.now()) {
    const gitEnabled = host.getConfig().gitEnabled !== false
    this.gitState = {
      enabled: gitEnabled,
      phase: gitEnabled ? 'detecting' : 'disabled',
      snapshot: null,
      updatedAt: initialNow,
    }
  }

  isEnabled(): boolean {
    return this.gitState.enabled
  }

  getCachedGitStatus(): string | null {
    return this.cachedGitStatus
  }

  getGitState(): GitIntegrationState {
    return {
      ...this.gitState,
      snapshot: this.gitState.snapshot
        ? {
            ...this.gitState.snapshot,
            files: [...this.gitState.snapshot.files],
            recentCommits: [...this.gitState.snapshot.recentCommits],
            branches: [...(this.gitState.snapshot.branches || [])],
          }
        : null,
      operation: this.gitState.operation ? { ...this.gitState.operation } : undefined,
    }
  }

  setGitEnabled(enabled: boolean): void {
    this.gitGeneration += 1
    this.host.getConfig().gitEnabled = enabled
    if (!enabled) {
      this.cachedGitStatus = null
      this.updateGitState({ enabled: false, phase: 'disabled', snapshot: null, error: undefined, operation: undefined })
    } else {
      this.gitDetected = false
      this.updateGitState({ enabled: true, phase: 'detecting', snapshot: null, error: undefined })
      void this.host.initializeGit(true)
    }
    this.host.invalidateStaticPromptCache()
  }

  async initializeGit(force = false): Promise<boolean> {
    if (!this.gitState.enabled) return false
    const generation = this.gitGeneration
    const workspacePath = this.host.getConfig().workspacePath
    if (!workspacePath) {
      this.cachedGitStatus = null
      this.updateGitState({ phase: 'unavailable', snapshot: null, error: undefined, operation: undefined })
      return false
    }
    if (this.gitDetected && !force) return this.gitState.phase === 'ready' || this.gitState.phase === 'syncing'
    this.updateGitState({ phase: 'detecting', error: undefined })
    this.gitDetected = true
    const isRepo = await detectGitRepo(workspacePath, this.host.getToolExecutor())
    if (generation !== this.gitGeneration || !this.gitState.enabled) return false
    if (!isRepo) {
      this.cachedGitStatus = null
      this.updateGitState({ phase: 'unavailable', snapshot: null, error: undefined, operation: undefined })
      return false
    }
    await this.refreshGitStatus(generation)
    return this.gitState.phase === 'ready'
  }

  async refreshGitStatus(expectedGeneration = this.gitGeneration): Promise<void> {
    const workspacePath = this.host.getConfig().workspacePath
    if (!this.gitState.enabled || !workspacePath) return
    if (this.gitState.phase === 'unavailable' || this.gitState.phase === 'disabled') return
    const snapshot = await fetchGitSnapshot(workspacePath, this.host.getToolExecutor()).catch(() => null)
    if (expectedGeneration !== this.gitGeneration || !this.gitState.enabled) return
    this.cachedGitStatus = snapshot ? formatGitSnapshotForPrompt(snapshot) : null
    this.updateGitState({
      phase: snapshot ? 'ready' : 'error',
      snapshot,
      error: snapshot ? undefined : 'Unable to read Git repository state',
    })
  }

  private updateGitState(patch: Partial<GitIntegrationState>): void {
    this.gitState = { ...this.gitState, ...patch, updatedAt: Date.now() }
    this.host.emitGitState(this.getGitState())
  }

  async runGitOperation(
    name: string,
    operation: () => Promise<GitOperationResult>,
  ): Promise<GitOperationResult> {
    const workspacePath = this.host.getConfig().workspacePath
    if (!this.gitState.enabled || !workspacePath) {
      return { ok: false, error: 'Git integration is not active for this workspace' }
    }
    if (this.gitState.phase === 'syncing') {
      return { ok: false, error: 'Another Git operation is already running' }
    }
    if (this.gitState.phase !== 'ready' && !await this.host.initializeGit(true)) {
      return { ok: false, error: this.gitState.error || 'Git repository is not ready' }
    }
    this.updateGitState({
      phase: 'syncing',
      error: undefined,
      operation: { name, status: 'running', updatedAt: Date.now() },
    })
    let result: GitOperationResult
    const generation = this.gitGeneration
    try {
      result = await operation()
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    const snapshot = await fetchGitSnapshot(workspacePath, this.host.getToolExecutor()).catch(() => null)
    if (generation !== this.gitGeneration || !this.gitState.enabled) return result
    this.cachedGitStatus = snapshot ? formatGitSnapshotForPrompt(snapshot) : null
    this.updateGitState({
      phase: result.ok ? 'ready' : 'error',
      snapshot,
      error: result.ok ? undefined : result.error || `${name} failed`,
      operation: {
        name,
        status: result.ok ? 'success' : 'error',
        message: result.ok ? result.output : result.error,
        hash: result.hash,
        updatedAt: Date.now(),
      },
    })
    return result
  }

  async stageGitPaths(paths: string[]): Promise<GitOperationResult> {
    const workspacePath = this.host.getConfig().workspacePath
    if (!workspacePath) return { ok: false, error: 'No workspace selected' }
    return this.runGitOperation('stage', () => gitStagePaths(workspacePath, paths, this.host.getToolExecutor()))
  }

  async unstageGitPaths(paths: string[]): Promise<GitOperationResult> {
    const workspacePath = this.host.getConfig().workspacePath
    if (!workspacePath) return { ok: false, error: 'No workspace selected' }
    return this.runGitOperation('unstage', () => gitUnstagePaths(workspacePath, paths, this.host.getToolExecutor()))
  }

  async commitGit(message: string, paths?: string[]): Promise<GitOperationResult> {
    const workspacePath = this.host.getConfig().workspacePath
    if (!workspacePath) return { ok: false, error: 'No workspace selected' }
    return this.runGitOperation('commit', () => gitCommit(workspacePath, message, this.host.getToolExecutor(), paths))
  }

  async createGitBranch(name: string, startPoint?: string): Promise<GitOperationResult> {
    const workspacePath = this.host.getConfig().workspacePath
    if (!workspacePath) return { ok: false, error: 'No workspace selected' }
    return this.runGitOperation('create-branch', () => gitCreateBranch(workspacePath, name, this.host.getToolExecutor(), startPoint))
  }

  async switchGitBranch(name: string): Promise<GitOperationResult> {
    const workspacePath = this.host.getConfig().workspacePath
    if (!workspacePath) return { ok: false, error: 'No workspace selected' }
    return this.runGitOperation('switch-branch', () => gitSwitchBranch(workspacePath, name, this.host.getToolExecutor()))
  }

  async restoreGitPaths(paths: string[], source = 'HEAD'): Promise<GitOperationResult> {
    const workspacePath = this.host.getConfig().workspacePath
    if (!workspacePath) return { ok: false, error: 'No workspace selected' }
    return this.runGitOperation('restore', () => gitRestorePaths(workspacePath, paths, this.host.getToolExecutor(), source))
  }

  async pushGit(options: { remote?: string; branch?: string; setUpstream?: boolean } = {}): Promise<GitOperationResult> {
    const workspacePath = this.host.getConfig().workspacePath
    if (!workspacePath) return { ok: false, error: 'No workspace selected' }
    return this.runGitOperation('push', () => gitPush(workspacePath, this.host.getToolExecutor(), options))
  }

  async readGitDiff(path?: string, scope: GitDiffScope = 'working'): Promise<GitOperationResult> {
    const workspacePath = this.host.getConfig().workspacePath
    if (!workspacePath) return { ok: false, error: 'No workspace selected' }
    return fetchGitDiff(workspacePath, this.host.getToolExecutor(), scope, path)
  }

  handles(name: string): boolean {
    return GIT_TOOL_NAMES.has(name)
  }

  async dispatchGitTool(name: string, args: Record<string, unknown>, basePath: string): Promise<ToolDispatchOutput> {
    const executor = this.host.getToolExecutor()
    switch (name) {
      case 'git_status': {
        if (!basePath) return toolFailure('Error: no workspace selected', 'environment', 'none')
        const ready = await this.host.initializeGit(true)
        if (!ready || !this.gitState.snapshot) {
          return toolFailure(`Error: ${this.gitState.error || 'workspace is not a readable Git repository'}`, 'environment', 'none')
        }
        return {
          isError: false,
          output: formatGitSnapshotForTool(this.gitState.snapshot),
          data: { kind: 'repository', snapshot: structuredClone(this.gitState.snapshot) },
        }
      }
      case 'git_diff': {
        if (!basePath) return toolFailure('Error: no workspace selected', 'environment', 'none')
        const result = await fetchGitDiff(
          basePath,
          executor,
          (args.scope as GitDiffScope | undefined) || 'working',
          args.path as string | undefined,
          args.context_lines as number | undefined,
        )
        return result.ok ? result.output || 'No tracked changes.' : toolFailure(`Error: ${result.error}`, 'execution', 'none')
      }
      case 'git_log': {
        if (!basePath) return toolFailure('Error: no workspace selected', 'environment', 'none')
        const result = await fetchGitLog(basePath, executor, args.limit as number | undefined, args.path as string | undefined)
        return result.ok ? result.output || 'No commits found.' : toolFailure(`Error: ${result.error}`, 'execution', 'none')
      }
      case 'git_show': {
        if (!basePath) return toolFailure('Error: no workspace selected', 'environment', 'none')
        const result = await fetchGitShow(basePath, executor, args.revision as string, args.path as string | undefined)
        return result.ok ? result.output || 'No output.' : toolFailure(`Error: ${result.error}`, 'execution', 'none')
      }
      case 'git_stage': {
        if (!basePath) return toolFailure('Error: no workspace selected', 'environment', 'none')
        const result = await this.runGitOperation('stage', () => gitStagePaths(basePath, args.paths as string[], executor))
        return result.ok ? result.output || 'Paths staged.' : toolFailure(`Error: ${result.error}`, 'execution', 'unknown')
      }
      case 'git_commit': {
        if (!basePath) return toolFailure('Error: no workspace selected', 'environment', 'none')
        const result = await this.runGitOperation('commit', () => gitCommit(basePath, args.message as string, executor, args.paths as string[] | undefined))
        if (!result.ok) return toolFailure(`Error: ${result.error}`, 'execution', 'unknown')
        if (result.nothingToCommit) return 'Nothing to commit.'
        return `${result.hash ? `Commit ${result.hash}` : 'Commit created'}${result.output ? `\n${result.output}` : ''}`
      }
      case 'git_create_branch': {
        if (!basePath) return toolFailure('Error: no workspace selected', 'environment', 'none')
        const result = await this.runGitOperation('create-branch', () => gitCreateBranch(basePath, args.name as string, executor, args.start_point as string | undefined))
        return result.ok ? result.output || 'Branch created.' : toolFailure(`Error: ${result.error}`, 'execution', 'unknown')
      }
      case 'git_switch_branch': {
        if (!basePath) return toolFailure('Error: no workspace selected', 'environment', 'none')
        const result = await this.runGitOperation('switch-branch', () => gitSwitchBranch(basePath, args.name as string, executor))
        return result.ok ? result.output || 'Branch switched.' : toolFailure(`Error: ${result.error}`, 'execution', 'unknown')
      }
      case 'git_stash': {
        if (!basePath) return toolFailure('Error: no workspace selected', 'environment', 'none')
        const action = args.action as 'list' | 'push' | 'apply' | 'pop'
        const operation = () => gitStash(basePath, action, executor, {
          message: args.message as string | undefined,
          includeUntracked: args.include_untracked === true,
          stash: args.stash as string | undefined,
        })
        const result = action === 'list' ? await operation() : await this.runGitOperation(`stash-${action}`, operation)
        return result.ok ? result.output || 'Stash operation completed.' : toolFailure(`Error: ${result.error}`, 'execution', 'unknown')
      }
      case 'git_push': {
        if (!basePath) return toolFailure('Error: no workspace selected', 'environment', 'none')
        const result = await this.runGitOperation('push', () => gitPush(basePath, executor, {
          remote: args.remote as string | undefined,
          branch: args.branch as string | undefined,
          setUpstream: args.set_upstream === true,
        }))
        return result.ok ? result.output || 'Push completed.' : toolFailure(`Error: ${result.error}`, 'execution', 'unknown')
      }
      case 'git_restore': {
        if (!basePath) return toolFailure('Error: no workspace selected', 'environment', 'none')
        const result = await this.runGitOperation('restore', () => gitRestorePaths(
          basePath,
          args.paths as string[],
          executor,
          args.source as string | undefined,
        ))
        return result.ok ? result.output || 'Paths restored.' : toolFailure(`Error: ${result.error}`, 'execution', 'unknown')
      }
      case 'git_revert': {
        if (!basePath) return toolFailure('Error: no workspace selected', 'environment', 'none')
        const result = await this.runGitOperation('revert', () => gitRevertCommit(basePath, args.revision as string, executor))
        if (!result.ok) return toolFailure(`Error: ${result.error}`, 'execution', 'unknown')
        return `${result.hash ? `Revert commit ${result.hash}` : 'Revert commit created'}${result.output ? `\n${result.output}` : ''}`
      }
      default:
        return toolFailure(`Unknown git tool: ${name}`, 'validation', 'none')
    }
  }
}
