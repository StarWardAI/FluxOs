import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { AgentConfig, ToolResult } from '@fluxos/contracts/agentTypes'
import {
  normalizeChildName,
  type ChildCapabilityMode,
  type ChildWorkspaceIsolation,
} from '@fluxos/contracts/childAgentTypes'
import type { RuntimeTask } from '@fluxos/contracts/runtimeTaskTypes'
import type { SubAgentDefinition, SubAgentHandoffReceipt, SubAgentResult } from '@fluxos/contracts/subAgentTypes'
import { toolRecovery } from '@fluxos/contracts/toolResultData'
import {
  checkWorktreePatchThreeWay,
  commitWorktreeChanges,
  exportWorktreePatch,
  integrateWorktreeChanges,
  removeWorktreeDirectory,
} from '@fluxos/platform'
import type { SubAgentBudget } from '../subAgentBudget'
import { getAvailableAgentTypes, getSubAgentDefinition, type SubAgentRegistry } from '../subAgentRegistry'
import type { ChildAgentController, ChildWorktreeHandle } from './childAgentController'
import type { SubAgentTaskManager, WaitSubAgentsResult } from './subAgentTaskManager'
import {
  DEFAULT_MAX_PARALLEL_SWARM_WORKERS,
  SwarmCoordinator,
  type SwarmIntegrableWorkerHost,
  type SwarmWaveWorktreeItem,
  type SwarmWaveWorktreeSettlement,
  type SwarmWorkerSpawnRequest,
  type SwarmWorkerSpawnResult,
} from './swarmCoordinator'
import {
  SwarmTaskBoard,
  type CreateSwarmTaskInput,
  type SwarmArtifactReceipt,
  type SwarmPeerMessage,
  type SwarmVerificationStatus,
  type SwarmWorkspaceIsolation,
} from './swarmTaskBoard'

export const SWARM_RUN_PREFIX = 'swarm-internal:'

export function normalizeParentWorkRunId(workRunId?: string): string | undefined {
  if (!workRunId) return undefined
  if (!workRunId.startsWith(SWARM_RUN_PREFIX)) return workRunId
  const rest = workRunId.slice(SWARM_RUN_PREFIX.length)
  return rest === '__detached__' ? undefined : rest
}

function stripTrailingReceiptTags(text: string): string {
  return text
    .replace(/\n*<worktree_isolation\b[\s\S]*?<\/worktree_isolation>\s*/g, '')
    .replace(/\n*<subagent_receipt\b[\s\S]*?<\/subagent_receipt>\s*/g, '')
    .trim()
}

function toSwarmVerificationStatus(
  receipt: SubAgentHandoffReceipt | undefined,
  ok: boolean,
): SwarmVerificationStatus {
  if (!receipt) return ok ? 'unverified' : 'failed'
  if (receipt.verificationStatus === 'verified') return 'verified'
  if (receipt.verificationStatus === 'failed') return 'failed'
  return ok ? 'unverified' : 'failed'
}

export interface SwarmChildSpawnResult {
  task: RuntimeTask
  agentId: string
  executionId: string
  definition: SubAgentDefinition
  childName: string
  isolation: ChildWorkspaceIsolation
  worktree?: ChildWorktreeHandle
}

export interface SwarmExecutionHostDeps {
  getConfig(): AgentConfig
  getRunId(): string | null
  getRegistry(): SubAgentRegistry
  getTasks(): SubAgentTaskManager
  getBudget(): SubAgentBudget
  getChildAgents(): ChildAgentController | null
  getSwarmTaskBoard(): SwarmTaskBoard
  getObservedSwarmRecipients(): Set<string>
  canSpawn(): boolean
  spawnChildAgent(options: {
    name: unknown
    agentType: string
    objective: string
    mode?: ChildCapabilityMode
    isolation?: ChildWorkspaceIsolation
    joinPolicy?: 'required' | 'detached'
    suppressCompletionDelivery?: boolean
    baselinePatches?: readonly Buffer[]
  }): Promise<SwarmChildSpawnResult>
}

export class SwarmExecutionHost {
  constructor(private readonly deps: SwarmExecutionHostDeps) {}

  acknowledgeSwarmManagedCompletions(ownerSessionId: string | undefined, swarmWorkRunId: string): void {
    const taskMgr = this.deps.getTasks()
    const pending = taskMgr.listPendingCompletions(ownerSessionId, swarmWorkRunId)
    for (const item of pending) {
      if (!item.ownerSessionId || !item.workRunId) continue
      const deliveryId = `swarm-ack-${item.id}`
      try {
        taskMgr.commitCompletionDelivery({
          id: deliveryId,
          ownerSessionId: item.ownerSessionId,
          workRunId: item.workRunId,
          completionIds: [item.id],
          turn: {
            id: deliveryId,
            role: 'user',
            content: '',
            timestamp: Date.now(),
            metadata: {
              internal: true,
              internalKind: 'subagent_completion',
              workRunId: item.workRunId,
              runtimeContext: '<swarm_internal_ack/>',
              subAgentCompletionIds: [item.id],
            },
          },
        })
      } catch {
        // Already acknowledged or raced with session teardown
      }
    }
  }

  private allocateUniqueSwarmChildName(baseName: string, ownerSessionId: string): string {
    const normalized = normalizeChildName(baseName || 'worker-swarm')
    const existingNames = new Set((this.deps.getChildAgents()?.list(ownerSessionId) ?? []).map(agent => agent.name))
    if (!existingNames.has(normalized)) return normalized
    for (let seq = 2; seq < 10_000; seq += 1) {
      const suffix = `-${seq}`
      const candidate = `${normalized.slice(0, Math.max(1, 40 - suffix.length))}${suffix}`
      if (!existingNames.has(candidate)) return candidate
    }
    return `worker-${randomUUID().slice(0, 8)}`
  }

  createSwarmWorkerHost(options: { signal?: AbortSignal } = {}): SwarmIntegrableWorkerHost & {
    cancelActiveWorkers(): Promise<void>
  } {
    const activeExecutionIds = new Set<string>()
    const worktreeMetaByPath = new Map<
      string,
      { repoRoot: string; baseSha: string; branchName: string; sharedSymlinks?: string[] }
    >()
    const integratedWavePatches: Buffer[] = []
    const taskMgr = this.deps.getTasks()

    const cancelActiveWorkers = async (): Promise<void> => {
      const ids = [...activeExecutionIds]
      await Promise.all(
        ids.map(taskId => taskMgr.stopTask(taskId, 'Swarm execution cancelled').catch(() => undefined)),
      )
    }

    const onRunAbort = () => {
      void cancelActiveWorkers()
    }
    if (options.signal) {
      if (options.signal.aborted) onRunAbort()
      else options.signal.addEventListener('abort', onRunAbort, { once: true })
    }

    return {
      cancelActiveWorkers: async () => {
        options.signal?.removeEventListener('abort', onRunAbort)
        await cancelActiveWorkers()
      },
      spawnWorker: async (request: SwarmWorkerSpawnRequest): Promise<SwarmWorkerSpawnResult> => {
        if (request.signal?.aborted || options.signal?.aborted) {
          return {
            ok: false,
            finalText: '',
            error: 'Swarm worker aborted before launch',
            verificationStatus: 'failed',
          }
        }
        const registry = this.deps.getRegistry()
        const def = getSubAgentDefinition(request.agentType, registry)
        if (!def) {
          return {
            ok: false,
            finalText: '',
            error: `Unknown agent_type "${request.agentType}". Available: ${getAvailableAgentTypes(registry).join(', ')}.`,
            verificationStatus: 'failed',
          }
        }
        const ownerSessionId = this.deps.getConfig().conversationId
        const parentWorkRunId = this.deps.getRunId() || undefined
        const swarmWorkRunId = `${SWARM_RUN_PREFIX}${parentWorkRunId || '__detached__'}`
        const uniqueName = this.allocateUniqueSwarmChildName(request.name, ownerSessionId || '')
        const capabilityMode: ChildCapabilityMode = request.mode === 'read-only' ? 'read_only' : 'full'

        let spawned: SwarmChildSpawnResult
        try {
          spawned = await this.deps.spawnChildAgent({
            name: uniqueName,
            agentType: def.id,
            objective: request.objective,
            mode: capabilityMode,
            isolation: request.isolation,
            joinPolicy: 'detached',
            suppressCompletionDelivery: true,
            baselinePatches: integratedWavePatches,
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (
            request.isolation === 'worktree'
            && /not a git repository|Failed to resolve local commit SHA/i.test(message)
          ) {
            spawned = await this.deps.spawnChildAgent({
              name: uniqueName,
              agentType: def.id,
              objective: request.objective,
              mode: capabilityMode,
              isolation: 'shared',
              joinPolicy: 'detached',
              suppressCompletionDelivery: true,
            })
          } else {
            return {
              ok: false,
              finalText: '',
              error: message,
              verificationStatus: 'failed',
            }
          }
        }

        if (spawned.worktree?.repoRoot) {
          worktreeMetaByPath.set(spawned.worktree.worktreePath, {
            repoRoot: spawned.worktree.repoRoot,
            baseSha: spawned.worktree.baseSha,
            branchName: spawned.worktree.branchName,
            sharedSymlinks: spawned.worktree.sharedSymlinks,
          })
        }

        activeExecutionIds.add(spawned.executionId)
        const onRequestAbort = () => {
          void taskMgr.stopTask(spawned.executionId, 'Swarm execution cancelled').catch(() => undefined)
        }
        if (request.signal && request.signal !== options.signal) {
          request.signal.addEventListener('abort', onRequestAbort, { once: true })
        }

        if (request.signal?.aborted || options.signal?.aborted) {
          activeExecutionIds.delete(spawned.executionId)
          request.signal?.removeEventListener('abort', onRequestAbort)
          await taskMgr.stopTask(spawned.executionId, 'Swarm execution cancelled').catch(() => undefined)
          this.acknowledgeSwarmManagedCompletions(ownerSessionId, swarmWorkRunId)
          return {
            ok: false,
            finalText: '',
            error: 'Swarm execution cancelled',
            verificationStatus: 'failed',
          }
        }

        const timeoutMs = this.deps.getBudget().agentTimeoutMs
        let waitResult: WaitSubAgentsResult
        try {
          waitResult = await taskMgr.waitForTasks({
            agentIds: [spawned.executionId],
            mode: 'all',
            timeoutMs,
            includeResults: true,
            ownerSessionId,
            workRunId: swarmWorkRunId,
            signal: request.signal ?? options.signal,
          })
        } catch (error) {
          if (
            request.signal?.aborted
            || options.signal?.aborted
            || (error as { name?: string })?.name === 'AbortError'
          ) {
            await taskMgr.stopTask(spawned.executionId, 'Swarm execution cancelled').catch(() => undefined)
          }
          const message = error instanceof Error ? error.message : String(error)
          return {
            ok: false,
            finalText: '',
            error: message,
            verificationStatus: 'failed',
          }
        } finally {
          activeExecutionIds.delete(spawned.executionId)
          request.signal?.removeEventListener('abort', onRequestAbort)
          this.acknowledgeSwarmManagedCompletions(ownerSessionId, swarmWorkRunId)
        }

        if (waitResult.timedOut) {
          await taskMgr.stopTask(spawned.executionId, 'Swarm worker timed out').catch(() => undefined)
          this.acknowledgeSwarmManagedCompletions(ownerSessionId, swarmWorkRunId)
          return {
            ok: false,
            finalText: '',
            error: `Swarm worker "${uniqueName}" timed out after ${timeoutMs}ms`,
            verificationStatus: 'failed',
          }
        }

        const taskSnapshot = taskMgr.getTask(spawned.executionId)
        const rawResult = taskSnapshot?.result as SubAgentResult | undefined
        const waitSnap = waitResult.agents[0]
        const childAgents = this.deps.getChildAgents()
        const childSnap = childAgents
          ? (() => {
              try { return childAgents.get(spawned.agentId, ownerSessionId || '') } catch { return undefined }
            })()
          : undefined
        const handoffReceipt = rawResult?.receipt ?? waitSnap?.receipt ?? childSnap?.receipt
        const ok = taskSnapshot?.runtimeTask.status === 'completed' && rawResult?.ok !== false
        const rawFinalText = rawResult?.finalText ?? waitSnap?.finalText ?? childSnap?.finalText ?? ''
        const strippedSummary = stripTrailingReceiptTags(rawFinalText)
        const finalText = (strippedSummary || rawFinalText).slice(0, 2_000)
        const error = !ok
          ? (rawResult?.error || taskSnapshot?.runtimeTask.error || waitSnap?.error || 'Swarm worker failed')
          : undefined
        const verificationStatus = toSwarmVerificationStatus(handoffReceipt, ok)
        const dirtyWorktree = handoffReceipt?.worktree && !handoffReceipt.worktree.clean
          ? handoffReceipt.worktree
          : undefined
        if (dirtyWorktree && !worktreeMetaByPath.has(dirtyWorktree.worktreePath)) {
          const fallbackRepoRoot = this.deps.getConfig().workspacePath || dirtyWorktree.worktreePath
          worktreeMetaByPath.set(dirtyWorktree.worktreePath, {
            repoRoot: fallbackRepoRoot,
            baseSha: dirtyWorktree.baseSha,
            branchName: dirtyWorktree.branchName,
          })
        }

        return {
          ok,
          finalText,
          ...(error !== undefined ? { error } : {}),
          changedFiles: handoffReceipt?.changedFiles ? [...handoffReceipt.changedFiles] : [],
          verificationStatus,
          ...(dirtyWorktree?.branchName ? { worktreeBranch: dirtyWorktree.branchName } : {}),
          ...(dirtyWorktree?.worktreePath ? { worktreePath: dirtyWorktree.worktreePath } : {}),
          ...(dirtyWorktree?.headSha ? { headSha: dirtyWorktree.headSha } : {}),
        }
      },

      settleWaveWorktrees: async (
        items: readonly SwarmWaveWorktreeItem[],
        settleOptions: { integrateWorktrees: boolean; signal?: AbortSignal },
      ): Promise<Map<string, SwarmWaveWorktreeSettlement>> => {
        const settlements = new Map<string, SwarmWaveWorktreeSettlement>()
        const prepared: Array<{
          item: SwarmWaveWorktreeItem
          repoRoot: string
          baseSha: string
          branchName?: string
          sharedSymlinks?: string[]
          headSha: string
          changedFiles: string[]
          patch: Buffer
        }> = []

        const fallbackWorkspace = this.deps.getConfig().workspacePath || ''
        for (const item of items) {
          if (!existsSync(item.worktreePath)) continue
          const meta = worktreeMetaByPath.get(item.worktreePath)
          const repoRoot = meta?.repoRoot || fallbackWorkspace
          const baseSha = meta?.baseSha || 'HEAD'
          const branchName = item.worktreeBranch || meta?.branchName
          try {
            const committed = await commitWorktreeChanges({
              repoRoot,
              worktreePath: item.worktreePath,
              baseSha,
              sharedSymlinks: meta?.sharedSymlinks,
            })
            if (committed.empty) continue
            if (!settleOptions.integrateWorktrees) {
              settlements.set(item.taskId, {
                integrated: false,
                changedFiles: committed.changedFiles,
                headSha: committed.headSha,
                worktreeBranch: branchName,
                worktreePath: item.worktreePath,
              })
              continue
            }
            const patch = await exportWorktreePatch({
              worktreePath: item.worktreePath,
              baseSha,
              headRef: committed.headSha,
            })
            prepared.push({
              item,
              repoRoot,
              baseSha,
              branchName,
              sharedSymlinks: meta?.sharedSymlinks,
              headSha: committed.headSha,
              changedFiles: committed.changedFiles,
              patch,
            })
          } catch {
            // Preserve worktree untouched if commit/export fails
          }
        }

        if (!settleOptions.integrateWorktrees || prepared.length === 0) {
          return settlements
        }

        const peerConflicts = new Map<string, string>()
        for (let i = 0; i < prepared.length; i += 1) {
          const left = prepared[i]!
          const leftFiles = new Set(left.changedFiles)
          for (let j = i + 1; j < prepared.length; j += 1) {
            const right = prepared[j]!
            const overlaps = right.changedFiles.some(file => leftFiles.has(file))
            if (!overlaps) continue
            const check = await checkWorktreePatchThreeWay(left.item.worktreePath, right.patch).catch(err => ({
              clean: false,
              conflict: err instanceof Error ? err.message : String(err),
            }))
            if (!check.clean) {
              const reason = check.conflict || 'Conflicting edits across parallel wave workers'
              if (!peerConflicts.has(left.item.taskId)) peerConflicts.set(left.item.taskId, reason)
              if (!peerConflicts.has(right.item.taskId)) peerConflicts.set(right.item.taskId, reason)
            }
          }
        }

        for (const entry of prepared) {
          const peerConflict = peerConflicts.get(entry.item.taskId)
          if (peerConflict) {
            settlements.set(entry.item.taskId, {
              integrated: false,
              changedFiles: entry.changedFiles,
              headSha: entry.headSha,
              worktreeBranch: entry.branchName,
              worktreePath: entry.item.worktreePath,
              conflict: peerConflict,
            })
            continue
          }

          const integrated = await integrateWorktreeChanges({
            repoRoot: entry.repoRoot,
            worktreePath: entry.item.worktreePath,
            baseSha: entry.baseSha,
            sharedSymlinks: entry.sharedSymlinks,
          })
          if (integrated.integrated) {
            integratedWavePatches.push(entry.patch)
            await removeWorktreeDirectory({
              worktreePath: entry.item.worktreePath,
              repoRoot: entry.repoRoot,
              sharedSymlinks: entry.sharedSymlinks,
            }).catch(() => {})
            settlements.set(entry.item.taskId, {
              integrated: true,
              changedFiles: integrated.changedFiles,
              headSha: entry.headSha,
              worktreeBranch: entry.branchName,
              worktreePath: undefined,
            })
          } else {
            settlements.set(entry.item.taskId, {
              integrated: false,
              changedFiles: integrated.changedFiles.length > 0 ? integrated.changedFiles : entry.changedFiles,
              headSha: entry.headSha,
              worktreeBranch: entry.branchName,
              worktreePath: entry.item.worktreePath,
              conflict: integrated.conflict,
            })
          }
        }

        return settlements
      },
    }
  }

  async executeSwarmPlan(
    args: Record<string, unknown>,
    toolCallId: string,
    operationSignal?: AbortSignal,
  ): Promise<ToolResult> {
    const swarmOk = (payload: unknown): ToolResult => ({
      toolCallId,
      name: 'swarm_plan',
      output: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
      isError: false,
    })
    const swarmErr = (
      message: string,
      errorKind: NonNullable<ToolResult['errorKind']> = 'validation',
    ): ToolResult => ({
      toolCallId,
      name: 'swarm_plan',
      output: message.startsWith('Error:') ? message : `Error: ${message}`,
      isError: true,
      errorKind,
      recovery: toolRecovery(errorKind, 'none'),
    })

    if (!Array.isArray(args.tasks) || args.tasks.length === 0) {
      return swarmErr('tasks must be a non-empty array of task definitions', 'validation')
    }

    const inputs: CreateSwarmTaskInput[] = []
    for (let idx = 0; idx < args.tasks.length; idx += 1) {
      const raw = args.tasks[idx]
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return swarmErr(`tasks[${idx}] must be an object`, 'validation')
      }
      const item = raw as Record<string, unknown>
      const title = typeof item.title === 'string' ? item.title.trim() : ''
      if (!title) {
        return swarmErr(`tasks[${idx}].title must be a non-empty string`, 'validation')
      }
      const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : undefined
      const description = typeof item.description === 'string' ? item.description.trim() : undefined
      const rawBlocked = item.blocked_by ?? item.blockedBy
      if (rawBlocked !== undefined && !Array.isArray(rawBlocked)) {
        return swarmErr(`tasks[${idx}].blocked_by must be an array of task IDs`, 'validation')
      }
      const blockedBy = Array.isArray(rawBlocked)
        ? rawBlocked.map(dep => String(dep).trim()).filter(Boolean)
        : undefined
      const artifacts = Array.isArray(item.artifacts)
        ? item.artifacts.map(art => String(art).trim()).filter(Boolean)
        : undefined

      let normalizedMode: 'read-only' | 'workspace-write' | undefined
      if (item.mode !== undefined) {
        const rawMode = String(item.mode).trim()
        if (rawMode === 'read-only' || rawMode === 'read_only') {
          normalizedMode = 'read-only'
        } else if (rawMode === 'workspace-write' || rawMode === 'workspace_write' || rawMode === 'full') {
          normalizedMode = 'workspace-write'
        } else {
          return swarmErr(`tasks[${idx}].mode must be read-only or workspace-write`, 'validation')
        }
      }

      let normalizedIsolation: SwarmWorkspaceIsolation | undefined
      if (item.isolation !== undefined) {
        const rawIso = String(item.isolation).trim()
        if (rawIso === 'shared' || rawIso === 'worktree') {
          normalizedIsolation = rawIso
        } else {
          return swarmErr(`tasks[${idx}].isolation must be shared or worktree`, 'validation')
        }
      }

      const role = typeof item.role === 'string' && item.role.trim() ? item.role.trim() : undefined

      inputs.push({
        ...(id ? { id } : {}),
        title,
        ...(description !== undefined ? { description } : {}),
        ...(blockedBy ? { blockedBy } : {}),
        ...(artifacts ? { artifacts } : {}),
        ...(normalizedMode ? { mode: normalizedMode } : {}),
        ...(normalizedIsolation ? { isolation: normalizedIsolation } : {}),
        ...(role ? { role } : {}),
      })
    }

    const autoExecute = args.auto_execute === true || args.autoExecute === true
    const rawDefaultIsolation = args.default_isolation ?? args.defaultIsolation ?? args.isolation
    if (rawDefaultIsolation !== undefined && rawDefaultIsolation !== 'shared' && rawDefaultIsolation !== 'worktree') {
      return swarmErr('default_isolation must be shared or worktree', 'validation')
    }
    const defaultIsolation = rawDefaultIsolation as SwarmWorkspaceIsolation | undefined
    if (autoExecute && (!this.deps.canSpawn() || !this.deps.getConfig().workspacePath)) {
      return swarmErr('Cannot auto_execute swarm plan: child agent runtime or workspace is unavailable', 'environment')
    }

    const board = this.deps.getSwarmTaskBoard()
    let created: Awaited<ReturnType<SwarmTaskBoard['createTasksBatch']>>
    try {
      created = await board.createTasksBatch(inputs)
    } catch (error) {
      return swarmErr(error instanceof Error ? error.message : String(error), 'validation')
    }

    if (!autoExecute) {
      const tasks = board.listTasks()
      const readyTaskIds = board.listReadyTasks().map(t => t.id)
      const briefing = board.formatBoardBriefing()
      return swarmOk({ created, tasks, readyTaskIds, briefing })
    }

    const rawMaxParallel = args.max_parallel_workers ?? args.maxParallelWorkers
    const budgetMaxParallel = this.deps.getBudget().getConfig().maxParallelPerSession
    const maxParallelWorkers = typeof rawMaxParallel === 'number' && Number.isFinite(rawMaxParallel) && rawMaxParallel > 0
      ? Math.min(Math.max(1, Math.floor(rawMaxParallel)), budgetMaxParallel)
      : Math.min(DEFAULT_MAX_PARALLEL_SWARM_WORKERS, budgetMaxParallel)
    const rawLeaseDuration = args.lease_duration_ms ?? args.leaseDurationMs
    const leaseDurationMs = typeof rawLeaseDuration === 'number' && Number.isFinite(rawLeaseDuration) && rawLeaseDuration > 0
      ? Math.floor(rawLeaseDuration)
      : undefined
    const rawIntegrate =
      args.integrate_worktrees
      ?? args.integrateWorktrees
      ?? args.auto_integrate
      ?? args.autoIntegrate
    const integrateWorktrees = rawIntegrate !== false

    const swarmHost = this.createSwarmWorkerHost({ signal: operationSignal })
    try {
      const coordinator = new SwarmCoordinator(board, swarmHost, {
        maxParallelWorkers,
        ...(leaseDurationMs !== undefined ? { leaseDurationMs } : {}),
        ...(defaultIsolation !== undefined ? { defaultIsolation } : {}),
        integrateWorktrees,
        signal: operationSignal,
      })
      const summary = await coordinator.run()
      if (operationSignal?.aborted) {
        await swarmHost.cancelActiveWorkers()
      }
      const tasks = board.listTasks()
      const readyTaskIds = board.listReadyTasks().map(t => t.id)
      const briefing = board.formatBoardBriefing()
      return swarmOk({
        autoExecuted: true,
        created,
        summary,
        tasks,
        readyTaskIds,
        briefing,
      })
    } catch (error) {
      await swarmHost.cancelActiveWorkers()
      return swarmErr(error instanceof Error ? error.message : String(error), 'execution')
    } finally {
      if (operationSignal?.aborted) {
        await swarmHost.cancelActiveWorkers()
      }
    }
  }

  async dispatchSwarmTool(
    name: string,
    args: Record<string, unknown>,
    ownerSessionId?: string,
    operationSignal?: AbortSignal,
  ): Promise<ToolResult> {
    const toolCallId = typeof args._toolCallId === 'string' && args._toolCallId.trim()
      ? args._toolCallId.trim()
      : 'swarm-' + randomUUID()
    const effectiveOwner = ownerSessionId ?? this.deps.getConfig().conversationId ?? ''
    const board = this.deps.getSwarmTaskBoard()
    const childAgents = this.deps.getChildAgents()
    const observedRecipients = this.deps.getObservedSwarmRecipients()

    const swarmOk = (payload: unknown): ToolResult => ({
      toolCallId,
      name,
      output: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
      isError: false,
    })

    const swarmErr = (
      message: string,
      errorKind: NonNullable<ToolResult['errorKind']> = 'validation',
    ): ToolResult => ({
      toolCallId,
      name,
      output: message.startsWith('Error:') ? message : `Error: ${message}`,
      isError: true,
      errorKind,
      recovery: toolRecovery(errorKind, 'none'),
    })

    const collectPeerMessages = (forRecipient?: string): SwarmPeerMessage[] => {
      const recipients = new Set<string>()
      if (forRecipient?.trim()) {
        const target = forRecipient.trim()
        recipients.add(target)
        recipients.add('*')
        const matchedChild = childAgents?.list(effectiveOwner).find(
          child => child.agentId === target || child.name === target,
        )
        if (matchedChild) {
          recipients.add(matchedChild.agentId)
          recipients.add(matchedChild.name)
        }
      } else {
        recipients.add('*')
        recipients.add('coordinator')
        recipients.add('parent')
        if (effectiveOwner) recipients.add(effectiveOwner)
        for (const roleId of getAvailableAgentTypes(this.deps.getRegistry())) recipients.add(roleId)
        for (const recipient of observedRecipients) recipients.add(recipient)
        for (const child of childAgents?.list(effectiveOwner) ?? []) {
          recipients.add(child.agentId)
          recipients.add(child.name)
        }
        for (const task of board.listTasks()) {
          if (task.ownerAgentId) recipients.add(task.ownerAgentId)
        }
      }
      const seenIds = new Set<string>()
      const collected: SwarmPeerMessage[] = []
      for (const recipient of recipients) {
        for (const msg of board.listPeerMessagesFor(recipient)) {
          if (seenIds.has(msg.id)) continue
          seenIds.add(msg.id)
          collected.push(msg)
        }
      }
      collected.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      return collected
    }

    switch (name) {
      case 'swarm_plan':
        return this.executeSwarmPlan(args, toolCallId, operationSignal)

      case 'swarm_status': {
        const recipient = typeof args.agent_id === 'string'
          ? args.agent_id
          : typeof args.for_agent === 'string'
            ? args.for_agent
            : typeof args.to === 'string'
              ? args.to
              : undefined
        const tasks = board.listTasks()
        const readyTasks = board.listReadyTasks()
        const peerMessages = collectPeerMessages(recipient)
        const briefing = board.formatBoardBriefing(recipient)
        return swarmOk({
          ...(effectiveOwner ? { ownerSessionId: effectiveOwner } : {}),
          counts: {
            total: tasks.length,
            pending: tasks.filter(t => t.status === 'pending').length,
            ready: readyTasks.length,
            in_progress: tasks.filter(t => t.status === 'in_progress').length,
            completed: tasks.filter(t => t.status === 'completed').length,
            failed: tasks.filter(t => t.status === 'failed').length,
            blocked: tasks.filter(t => t.status === 'blocked').length,
          },
          briefing,
          readyTaskIds: readyTasks.map(t => t.id),
          tasks,
          peerMessages,
        })
      }

      case 'swarm_claim': {
        const agentId = typeof args.agent_id === 'string'
          ? args.agent_id.trim()
          : typeof args.agentId === 'string'
            ? args.agentId.trim()
            : ''
        if (!agentId) return swarmErr('agent_id is required', 'validation')
        const rawLease = args.lease_duration_ms ?? args.leaseDurationMs
        const leaseDurationMs = typeof rawLease === 'number' && Number.isFinite(rawLease) && rawLease > 0
          ? Math.floor(rawLease)
          : undefined
        try {
          const task = await board.claimNextReadyTask(
            agentId,
            leaseDurationMs !== undefined ? { leaseDurationMs } : undefined,
          )
          const peerMessages = collectPeerMessages(agentId)
          return swarmOk({
            claimed: task !== null,
            agentId,
            task,
            peerMessages,
          })
        } catch (error) {
          return swarmErr(error instanceof Error ? error.message : String(error), 'execution')
        }
      }

      case 'swarm_complete': {
        const taskId = typeof args.task_id === 'string'
          ? args.task_id.trim()
          : typeof args.taskId === 'string'
            ? args.taskId.trim()
            : ''
        if (!taskId) return swarmErr('task_id is required', 'validation')
        const existing = board.getTask(taskId)
        if (!existing) return swarmErr(`Swarm task not found: ${taskId}`, 'validation')
        const agentId = typeof args.agent_id === 'string' && args.agent_id.trim()
          ? args.agent_id.trim()
          : typeof args.agentId === 'string' && args.agentId.trim()
            ? args.agentId.trim()
            : existing.ownerAgentId || effectiveOwner || 'coordinator'
        const artifacts = Array.isArray(args.artifacts)
          ? args.artifacts.map(art => String(art).trim()).filter(Boolean)
          : []
        const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : undefined
        const errorMsg = typeof args.error === 'string' && args.error.trim() ? args.error.trim() : undefined
        const isFailed = args.status === 'failed' || args.ok === false || (Boolean(errorMsg) && args.status !== 'completed')
        const manualReceipt: SwarmArtifactReceipt | undefined = summary || artifacts.length > 0
          ? {
              summary: summary || errorMsg || (isFailed ? `Failed "${existing.title}"` : `Completed "${existing.title}"`),
              changedFiles: artifacts,
              verificationStatus: isFailed ? 'failed' : 'unverified',
            }
          : undefined
        try {
          const task = isFailed
            ? await board.failTask(taskId, agentId, errorMsg || summary || 'Task marked failed', manualReceipt)
            : await board.completeTask(taskId, agentId, artifacts, manualReceipt)
          return swarmOk({
            task,
            ...(summary ? { summary } : {}),
          })
        } catch (error) {
          return swarmErr(error instanceof Error ? error.message : String(error), 'execution')
        }
      }

      case 'swarm_message': {
        const from = typeof args.from === 'string'
          ? args.from.trim()
          : typeof args.from_agent_id === 'string'
            ? args.from_agent_id.trim()
            : typeof args.fromAgentId === 'string'
              ? args.fromAgentId.trim()
              : ''
        const to = typeof args.to === 'string'
          ? args.to.trim()
          : typeof args.to_name === 'string'
            ? args.to_name.trim()
            : typeof args.toName === 'string'
              ? args.toName.trim()
              : ''
        const content = typeof args.content === 'string'
          ? args.content.trim()
          : typeof args.message === 'string'
            ? args.message.trim()
            : ''
        if (!from || !to || !content) {
          return swarmErr('from, to, and content are required', 'validation')
        }
        try {
          observedRecipients.add(to)
          const message = await board.sendSiblingMessage({ fromAgentId: from, toName: to, content })
          return swarmOk({ sent: true, message })
        } catch (error) {
          return swarmErr(error instanceof Error ? error.message : String(error), 'execution')
        }
      }

      default:
        return swarmErr(`Unknown swarm tool: ${name}`, 'validation')
    }
  }
}
