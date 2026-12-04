import {
  DEFAULT_SWARM_LEASE_DURATION_MS,
  type SwarmArtifactReceipt,
  type SwarmPeerMessage,
  type SwarmTask,
  type SwarmTaskBoard,
  type SwarmTaskMode,
  type SwarmVerificationStatus,
  type SwarmWorkspaceIsolation,
} from './swarmTaskBoard'

export { DEFAULT_SWARM_LEASE_DURATION_MS }
export const DEFAULT_MAX_PARALLEL_SWARM_WORKERS = 4
const MIN_LEASE_HEARTBEAT_MS = 10

export interface SwarmWorkerSpawnRequest {
  name: string
  agentType: string
  mode: SwarmTaskMode
  isolation: SwarmWorkspaceIsolation
  objective: string
  signal?: AbortSignal
}

export interface SwarmWorkerSpawnResult {
  ok: boolean
  finalText: string
  error?: string
  changedFiles?: string[]
  verificationStatus?: SwarmVerificationStatus
  worktreeBranch?: string
  worktreePath?: string
  headSha?: string
}

export interface SwarmWorkerHost {
  spawnWorker(request: SwarmWorkerSpawnRequest): Promise<SwarmWorkerSpawnResult>
}

export interface SwarmWaveWorktreeItem {
  taskId: string
  workerName: string
  worktreePath: string
  worktreeBranch?: string
  headSha?: string
  changedFiles: string[]
}

export interface SwarmWaveWorktreeSettlement {
  integrated: boolean
  changedFiles?: string[]
  headSha?: string
  worktreeBranch?: string
  worktreePath?: string
  conflict?: string
}

export interface SwarmIntegrableWorkerHost extends SwarmWorkerHost {
  settleWaveWorktrees?(
    items: readonly SwarmWaveWorktreeItem[],
    options: { integrateWorktrees: boolean; signal?: AbortSignal },
  ): Promise<Map<string, SwarmWaveWorktreeSettlement>>
}

export interface ExecuteSwarmRunOptions {
  maxParallelWorkers?: number
  leaseDurationMs?: number
  defaultIsolation?: SwarmWorkspaceIsolation
  signal?: AbortSignal
}

export interface SwarmCoordinatorRunOptions extends ExecuteSwarmRunOptions {
  integrateWorktrees?: boolean
}

export interface SwarmRunSummary {
  completedIds: string[]
  failedIds: string[]
  blockedIds: string[]
  wavesExecuted: number
  elapsedMs: number
  receipts: Record<string, SwarmArtifactReceipt>
  aborted?: boolean
}

export function resolveEffectiveTaskMode(task: Pick<SwarmTask, 'mode' | 'role'>): SwarmTaskMode {
  if (task.mode === 'read-only' || task.mode === 'workspace-write') {
    return task.mode
  }
  const normalizedRole = task.role?.trim().toLowerCase()
  if (normalizedRole === 'explorer' || normalizedRole === 'research') {
    return 'read-only'
  }
  return 'workspace-write'
}

export function buildSwarmWorkerName(taskId: string, attemptCount: number): string {
  const sanitized =
    taskId
      .normalize('NFKC')
      .replace(/[\u0000-\u001f\u007f\s]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'task'
  const base = sanitized.startsWith('worker-') ? sanitized : `worker-${sanitized}`
  if (attemptCount <= 1) {
    return base.slice(0, 40)
  }
  const suffix = `-r${attemptCount - 1}`
  return `${base.slice(0, Math.max(1, 40 - suffix.length))}${suffix}`
}

export function formatUpstreamReceiptsBlock(
  board: SwarmTaskBoard,
  task: SwarmTask,
  unreadMessages: readonly SwarmPeerMessage[],
): string {
  if (task.blockedBy.length === 0 && unreadMessages.length === 0) {
    return ''
  }

  const lines: string[] = ['<upstream_receipts>']
  for (const depId of task.blockedBy) {
    const parent = board.getTask(depId)
    if (!parent) continue
    const receipt = parent.receipt
    const verifyStatus = receipt?.verificationStatus ?? 'unverified'
    lines.push(`<receipt task_id="${escapeXmlAttr(depId)}" status="${verifyStatus}">`)
    if (receipt?.summary) {
      lines.push(`summary: ${receipt.summary.trim()}`)
    } else {
      lines.push(`summary: Completed "${parent.title}"`)
    }
    const changedFiles = receipt?.changedFiles?.length ? receipt.changedFiles : parent.artifacts
    lines.push(`changed_files: ${changedFiles.length > 0 ? changedFiles.join(', ') : '(none)'}`)
    if (receipt?.worktreeBranch) {
      lines.push(`worktree_branch: ${receipt.worktreeBranch}`)
    }
    if (receipt?.worktreePath) {
      lines.push(`worktree_path: ${receipt.worktreePath}`)
    }
    if (receipt?.headSha) {
      lines.push(`head_sha: ${receipt.headSha}`)
    }
    lines.push('</receipt>')
  }

  if (unreadMessages.length > 0) {
    lines.push('<peer_messages>')
    for (const msg of unreadMessages) {
      lines.push(`- [${msg.fromAgentId} -> ${msg.toName}]: ${msg.content}`)
    }
    lines.push('</peer_messages>')
  }

  lines.push('</upstream_receipts>')
  return lines.join('\n')
}

function collectUnreadMessagesForWorker(
  board: SwarmTaskBoard,
  task: SwarmTask,
  workerName: string,
  cursorsByWorker: Map<string, string>,
): SwarmPeerMessage[] {
  const afterMessageId = cursorsByWorker.get(workerName)
  const recipientAliases = new Set<string>([workerName, task.id])
  if (task.role?.trim()) {
    recipientAliases.add(task.role.trim())
  }

  const byId = new Map<string, { index: number; msg: SwarmPeerMessage }>()
  let order = 0
  for (const alias of recipientAliases) {
    for (const msg of board.drainPeerMessages(alias, afterMessageId)) {
      if (!byId.has(msg.id)) {
        byId.set(msg.id, { index: order++, msg })
      }
    }
  }

  const collected = [...byId.values()]
    .sort((a, b) => (a.msg.createdAt !== b.msg.createdAt ? a.msg.createdAt - b.msg.createdAt : a.index - b.index))
    .map(entry => entry.msg)

  if (collected.length > 0) {
    cursorsByWorker.set(workerName, collected[collected.length - 1]!.id)
  }
  return collected
}

/**
 * Executes a deterministic multi-agent DAG swarm run (`SPEC-11` §3.2):
 * - Claims ready tasks up to `maxParallelWorkers`
 * - Promotes multi-writer batches (`writeCount >= 2`) to isolated Git worktrees automatically
 * - Injects `<upstream_receipts>` from `blockedBy` parents + unread peer messages
 * - Maintains active leases via periodic heartbeat renewal (`leaseDurationMs / 3`)
 * - Cascades `'blocked'` status to downstream dependents when any parent fails
 */
export async function executeSwarmRun(
  board: SwarmTaskBoard,
  host: SwarmIntegrableWorkerHost,
  options: SwarmCoordinatorRunOptions = {},
): Promise<SwarmRunSummary> {
  const startedAt = Date.now()
  const maxParallelWorkers = Math.max(
    1,
    Math.floor(options.maxParallelWorkers ?? DEFAULT_MAX_PARALLEL_SWARM_WORKERS),
  )
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_SWARM_LEASE_DURATION_MS
  if (!Number.isFinite(leaseDurationMs) || leaseDurationMs <= 0) {
    throw new Error('leaseDurationMs must be a positive finite number')
  }
  const heartbeatIntervalMs = Math.max(MIN_LEASE_HEARTBEAT_MS, Math.floor(leaseDurationMs / 3))
  const signal = options.signal
  const cursorsByWorker = new Map<string, string>()

  let wavesExecuted = 0

  while (!signal?.aborted) {
    const nextWaveNumber = wavesExecuted + 1
    const claimedBatch: Array<{
      task: SwarmTask
      ownerAgentId: string
      effectiveMode: SwarmTaskMode
    }> = []

    for (let slot = 0; slot < maxParallelWorkers; slot += 1) {
      if (signal?.aborted) break
      const ownerAgentId = `swarm-w${nextWaveNumber}-s${slot}`
      const claimed = await board.claimNextReadyTask(ownerAgentId, { leaseDurationMs })
      if (!claimed) break
      claimedBatch.push({
        task: claimed,
        ownerAgentId,
        effectiveMode: resolveEffectiveTaskMode(claimed),
      })
    }

    if (claimedBatch.length === 0) {
      if (signal?.aborted) break
      const snapshot = board.listTasks()
      const reclaimableExpiries = snapshot
        .filter(t => t.status === 'in_progress' && t.leaseExpiresAt !== undefined)
        .map(t => t.leaseExpiresAt!)
      if (reclaimableExpiries.length === 0) {
        break
      }
      const nextExpiry = Math.min(...reclaimableExpiries)
      const waitMs = Math.min(Math.max(1, nextExpiry - Date.now() + 1), 1_000)
      const abortedDuringWait = await sleepWithAbort(waitMs, signal)
      if (abortedDuringWait) break
      continue
    }

    wavesExecuted += 1

    const writeCount = claimedBatch.filter(item => item.effectiveMode === 'workspace-write').length

    const waveExecutions = await Promise.all(
      claimedBatch.map(async ({ task, ownerAgentId, effectiveMode }) => {
        const workerName = buildSwarmWorkerName(task.id, task.attemptCount)
        const agentType = task.role?.trim() || 'worker'
        const callerRequestedWorktree =
          task.isolation === 'worktree' || options.defaultIsolation === 'worktree'
        const isolation: SwarmWorkspaceIsolation =
          effectiveMode === 'workspace-write'
            ? writeCount >= 2 || callerRequestedWorktree
              ? 'worktree'
              : 'shared'
            : task.isolation === 'worktree'
              ? 'worktree'
              : 'shared'

        const unreadMessages = collectUnreadMessagesForWorker(board, task, workerName, cursorsByWorker)
        const upstreamBlock = formatUpstreamReceiptsBlock(board, task, unreadMessages)
        const baseDescription = task.description.trim() || task.title
        const objective = upstreamBlock ? `${upstreamBlock}\n\n${baseDescription}` : baseDescription

        let settled = false
        let inFlightRenewal: Promise<unknown> | undefined
        const heartbeatTimer = setInterval(() => {
          if (settled || signal?.aborted) return
          inFlightRenewal = board
            .renewTaskLease(task.id, ownerAgentId, leaseDurationMs)
            .catch(() => undefined)
        }, heartbeatIntervalMs)
        heartbeatTimer.unref?.()

        let result: SwarmWorkerSpawnResult
        try {
          result = await host.spawnWorker({
            name: workerName,
            agentType,
            mode: effectiveMode,
            isolation,
            objective,
            signal,
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          result = {
            ok: false,
            finalText: '',
            error: message,
            verificationStatus: 'failed',
          }
        } finally {
          settled = true
          clearInterval(heartbeatTimer)
          if (inFlightRenewal) {
            await inFlightRenewal
          }
        }

        return { task, ownerAgentId, workerName, result }
      }),
    )

    if (!signal?.aborted && typeof host.settleWaveWorktrees === 'function') {
      const worktreeItems: SwarmWaveWorktreeItem[] = waveExecutions
        .filter(entry => entry.result.ok && Boolean(entry.result.worktreePath))
        .map(entry => ({
          taskId: entry.task.id,
          workerName: entry.workerName,
          worktreePath: entry.result.worktreePath!,
          ...(entry.result.worktreeBranch ? { worktreeBranch: entry.result.worktreeBranch } : {}),
          ...(entry.result.headSha ? { headSha: entry.result.headSha } : {}),
          changedFiles: [...(entry.result.changedFiles ?? [])],
        }))

      if (worktreeItems.length > 0) {
        const settlements = await host.settleWaveWorktrees(worktreeItems, {
          integrateWorktrees: options.integrateWorktrees !== false,
          signal,
        })
        for (const entry of waveExecutions) {
          const settlement = settlements.get(entry.task.id)
          if (!settlement) continue
          const nextResult: SwarmWorkerSpawnResult = { ...entry.result }
          if (settlement.changedFiles !== undefined) {
            nextResult.changedFiles = settlement.changedFiles
          }
          if (settlement.headSha !== undefined) {
            nextResult.headSha = settlement.headSha
          }
          if (settlement.worktreeBranch !== undefined) {
            nextResult.worktreeBranch = settlement.worktreeBranch
          }
          if (settlement.integrated && settlement.worktreePath === undefined) {
            delete nextResult.worktreePath
          } else if (settlement.worktreePath !== undefined) {
            nextResult.worktreePath = settlement.worktreePath
          }
          entry.result = nextResult
        }
      }
    }

    await Promise.all(
      waveExecutions.map(async ({ task, ownerAgentId, result }) => {
        const receipt: SwarmArtifactReceipt = {
          summary: (
            result.ok
              ? result.finalText || `Completed "${task.title}"`
              : result.error || result.finalText || `Failed "${task.title}"`
          ).trim(),
          changedFiles: [...(result.changedFiles ?? [])],
          verificationStatus: result.verificationStatus ?? (result.ok ? 'unverified' : 'failed'),
          ...(result.worktreeBranch !== undefined ? { worktreeBranch: result.worktreeBranch } : {}),
          ...(result.worktreePath !== undefined ? { worktreePath: result.worktreePath } : {}),
          ...(result.headSha !== undefined ? { headSha: result.headSha } : {}),
        }

        if (result.ok) {
          await board.completeTask(task.id, ownerAgentId, receipt.changedFiles, receipt)
        } else {
          const errorMessage = (result.error || result.finalText || 'Worker task execution failed').trim()
          await board.failTask(task.id, ownerAgentId, errorMessage, receipt)
        }
      }),
    )
  }

  const finalTasks = board.listTasks()
  const completedIds: string[] = []
  const failedIds: string[] = []
  const blockedIds: string[] = []
  const receipts: Record<string, SwarmArtifactReceipt> = {}

  for (const task of finalTasks) {
    if (task.status === 'completed') completedIds.push(task.id)
    else if (task.status === 'failed') failedIds.push(task.id)
    else if (task.status === 'blocked') blockedIds.push(task.id)

    if (task.receipt) {
      receipts[task.id] = task.receipt
    }
  }

  return {
    completedIds,
    failedIds,
    blockedIds,
    wavesExecuted,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    receipts,
    ...(signal?.aborted ? { aborted: true } : {}),
  }
}

export class SwarmCoordinator {
  constructor(
    private readonly board: SwarmTaskBoard,
    private readonly host: SwarmIntegrableWorkerHost,
    private readonly defaultOptions: SwarmCoordinatorRunOptions = {},
  ) {}

  async run(options: SwarmCoordinatorRunOptions = {}): Promise<SwarmRunSummary> {
    return executeSwarmRun(this.board, this.host, {
      ...this.defaultOptions,
      ...options,
    })
  }
}

function escapeXmlAttr(value: string): string {
  return value.replace(/["<>&]/g, ch => {
    switch (ch) {
      case '"': return '&quot;'
      case '<': return '&lt;'
      case '>': return '&gt;'
      default: return '&amp;'
    }
  })
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(true)
  return new Promise<boolean>(resolve => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(false)
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
