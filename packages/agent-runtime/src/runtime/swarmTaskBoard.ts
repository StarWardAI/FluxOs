import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { writeFileAtomicSync } from '@fluxos/platform/fileIO'

export const DEFAULT_MAX_SWARM_PEER_MESSAGES = 64
export const DEFAULT_MAX_SWARM_TASK_RECLAIMS = 2
export const DEFAULT_SWARM_LEASE_DURATION_MS = 5 * 60_000
export const MAX_SWARM_BOARD_BRIEFING_CHARS = 4_000
const STALE_FILE_LOCK_MS = 15_000

export type SwarmTaskStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'blocked'
export type SwarmTaskMode = 'read-only' | 'workspace-write'
export type SwarmWorkspaceIsolation = 'shared' | 'worktree'
export type SwarmVerificationStatus = 'verified' | 'failed' | 'unverified'

export interface SwarmArtifactReceipt {
  summary: string
  changedFiles: string[]
  verificationStatus: SwarmVerificationStatus
  worktreeBranch?: string
  worktreePath?: string
  headSha?: string
}

export interface SwarmTask {
  id: string
  title: string
  description: string
  status: SwarmTaskStatus
  ownerAgentId?: string
  blockedBy: string[]
  artifacts: string[]
  createdAt: number
  updatedAt: number
  completedAt?: number
  error?: string
  leaseExpiresAt?: number
  attemptCount: number
  role?: string
  mode?: SwarmTaskMode
  isolation?: SwarmWorkspaceIsolation
  receipt?: SwarmArtifactReceipt
}

export interface CreateSwarmTaskInput {
  id?: string
  title: string
  description?: string
  blockedBy?: string[]
  artifacts?: string[]
  role?: string
  mode?: SwarmTaskMode
  isolation?: SwarmWorkspaceIsolation
}

export interface SwarmPeerMessage {
  id: string
  fromAgentId: string
  toName: string
  content: string
  createdAt: number
}

export interface SwarmWave {
  index: number
  taskIds: string[]
}

export interface ClaimSwarmTaskOptions {
  leaseDurationMs?: number
  now?: number
}

export interface SwarmTaskBoardOptions {
  storagePath?: string
  maxPeerMessages?: number
  defaultLeaseDurationMs?: number
  maxReclaims?: number
}

interface PersistedSwarmBoard {
  schemaVersion: 1
  tasks: SwarmTask[]
  peerMessages: SwarmPeerMessage[]
}

/**
 * Shared DAG dependency task board & cursor-safe peer mailbox (`SPEC-06` §2.3, `SPEC-11` §3.1).
 *
 * Guarantees atomic batch DAG creation with full cycle rejection, single-winner
 * lease-backed `claimNextReadyTask` with zombie reclamation, upstream failure cascading
 * to `'blocked'`, deterministic topological wave planning, and cursor-safe peer messaging.
 */
export class SwarmTaskBoard {
  private readonly tasks = new Map<string, SwarmTask>()
  private readonly peerMessages: SwarmPeerMessage[] = []
  private readonly storagePath?: string
  private readonly maxPeerMessages: number
  private readonly defaultLeaseDurationMs: number
  private readonly maxReclaims: number
  private mutexTail: Promise<void> = Promise.resolve()

  constructor(options: SwarmTaskBoardOptions = {}) {
    this.storagePath = options.storagePath ? resolve(options.storagePath) : undefined
    this.maxPeerMessages = options.maxPeerMessages ?? DEFAULT_MAX_SWARM_PEER_MESSAGES
    this.defaultLeaseDurationMs = options.defaultLeaseDurationMs ?? DEFAULT_SWARM_LEASE_DURATION_MS
    this.maxReclaims = options.maxReclaims ?? DEFAULT_MAX_SWARM_TASK_RECLAIMS
    if (this.storagePath) {
      mkdirSync(dirname(this.storagePath), { recursive: true, mode: 0o700 })
      this.reloadFromDisk()
    }
  }

  private async withExclusiveLock<T>(operation: () => T | Promise<T>): Promise<T> {
    let releaseMutex!: () => void
    const prev = this.mutexTail
    this.mutexTail = new Promise<void>(resolveLock => {
      releaseMutex = resolveLock
    })
    await prev
    let releaseFileLock: (() => void) | undefined
    try {
      if (this.storagePath) {
        releaseFileLock = await acquireAdvisoryFileLock(`${this.storagePath}.lock`)
        this.reloadFromDisk()
      }
      const result = await operation()
      if (this.storagePath) {
        this.saveToDisk()
      }
      return result
    } finally {
      releaseFileLock?.()
      releaseMutex()
    }
  }

  private reloadFromDisk(): void {
    if (!this.storagePath || !existsSync(this.storagePath)) return
    try {
      const raw = JSON.parse(readFileSync(this.storagePath, 'utf-8')) as PersistedSwarmBoard
      if (raw.schemaVersion !== 1 || !Array.isArray(raw.tasks)) return
      this.tasks.clear()
      for (const task of raw.tasks) {
        const cloned = structuredClone(task)
        if (typeof cloned.attemptCount !== 'number') {
          cloned.attemptCount = cloned.status === 'pending' || cloned.status === 'blocked' ? 0 : 1
        }
        this.tasks.set(cloned.id, cloned)
      }
      this.peerMessages.length = 0
      if (Array.isArray(raw.peerMessages)) {
        this.peerMessages.push(...raw.peerMessages.map(msg => structuredClone(msg)))
      }
    } catch {
      // Ignore empty/corrupt transient state
    }
  }

  private saveToDisk(): void {
    if (!this.storagePath) return
    const payload: PersistedSwarmBoard = {
      schemaVersion: 1,
      tasks: [...this.tasks.values()],
      peerMessages: this.peerMessages,
    }
    writeFileAtomicSync(this.storagePath, JSON.stringify(payload), 0o600)
  }

  private assertNoCycleOnCombinedGraph(stagedTasks: ReadonlyMap<string, readonly string[]>): void {
    const adjacency = new Map<string, readonly string[]>()
    for (const [id, task] of this.tasks) {
      adjacency.set(id, task.blockedBy)
    }
    for (const [id, deps] of stagedTasks) {
      adjacency.set(id, deps)
    }

    for (const [taskId, blockedBy] of stagedTasks) {
      for (const depId of blockedBy) {
        if (depId === taskId) {
          throw new Error(`Swarm task "${taskId}" cannot depend on itself`)
        }
        if (!adjacency.has(depId)) {
          throw new Error(`Swarm task "${taskId}" references unknown dependency "${depId}"`)
        }
      }
    }

    const visited = new Set<string>()
    const inStack = new Set<string>()
    const visit = (node: string): string | null => {
      if (inStack.has(node)) return node
      if (visited.has(node)) return null
      visited.add(node)
      inStack.add(node)
      for (const dep of adjacency.get(node) ?? []) {
        const cycleNode = visit(dep)
        if (cycleNode !== null) return cycleNode
      }
      inStack.delete(node)
      return null
    }

    for (const node of adjacency.keys()) {
      const cycleNode = visit(node)
      if (cycleNode !== null) {
        throw new Error(`Dependency cycle detected involving swarm task "${cycleNode}"`)
      }
    }
  }

  private stageAndCommitBatchUnlocked(inputs: readonly CreateSwarmTaskInput[]): SwarmTask[] {
    if (inputs.length === 0) return []
    const planned = inputs.map(input => {
      const id = input.id?.trim() || `task-${randomUUID().slice(0, 8)}`
      const title = input.title.trim()
      const blockedBy = [...new Set((input.blockedBy ?? []).map(dep => dep.trim()).filter(Boolean))]
      const role = input.role?.trim() || undefined
      if (input.mode !== undefined && input.mode !== 'read-only' && input.mode !== 'workspace-write') {
        throw new Error(`Invalid mode "${String(input.mode)}" for swarm task "${id}"`)
      }
      if (input.isolation !== undefined && input.isolation !== 'shared' && input.isolation !== 'worktree') {
        throw new Error(`Invalid isolation "${String(input.isolation)}" for swarm task "${id}"`)
      }
      return {
        id,
        title,
        description: input.description?.trim() ?? '',
        blockedBy,
        artifacts: [...(input.artifacts ?? [])],
        role,
        mode: input.mode,
        isolation: input.isolation,
      }
    })

    const stagedGraph = new Map<string, readonly string[]>()
    for (const item of planned) {
      if (stagedGraph.has(item.id)) {
        throw new Error(`Duplicate task ID "${item.id}" in swarm task batch`)
      }
      if (this.tasks.has(item.id)) {
        throw new Error(`Swarm task "${item.id}" already exists`)
      }
      if (!item.title) {
        throw new Error(`Swarm task "${item.id}" must have a non-empty title`)
      }
      stagedGraph.set(item.id, item.blockedBy)
    }

    // Validate self-dependencies, unknown dependencies, and full combined graph acyclicity before mutating state
    this.assertNoCycleOnCombinedGraph(stagedGraph)

    const now = Date.now()
    const created: SwarmTask[] = []
    for (const item of planned) {
      const task: SwarmTask = {
        id: item.id,
        title: item.title,
        description: item.description,
        status: 'pending',
        blockedBy: item.blockedBy,
        artifacts: item.artifacts,
        createdAt: now,
        updatedAt: now,
        attemptCount: 0,
        ...(item.role !== undefined ? { role: item.role } : {}),
        ...(item.mode !== undefined ? { mode: item.mode } : {}),
        ...(item.isolation !== undefined ? { isolation: item.isolation } : {}),
      }
      this.tasks.set(task.id, task)
      created.push(task)
    }

    // Cascade 'blocked' immediately if any existing parent dependency is already failed/blocked
    this.propagateBlockedDependents(now)

    return created.map(t => structuredClone(this.tasks.get(t.id)!))
  }

  addTask(input: CreateSwarmTaskInput): SwarmTask {
    const [created] = this.stageAndCommitBatchUnlocked([input])
    this.saveToDisk()
    return created!
  }

  addTasks(inputs: readonly CreateSwarmTaskInput[]): SwarmTask[] {
    const created = this.stageAndCommitBatchUnlocked(inputs)
    if (created.length > 0) {
      this.saveToDisk()
    }
    return created
  }

  /**
   * Atomically validates ID uniqueness and full-graph acyclicity across existing + batch tasks
   * under a single exclusive lock acquisition. Commits all tasks or adds zero tasks.
   */
  async createTasksBatch(inputs: readonly CreateSwarmTaskInput[]): Promise<SwarmTask[]> {
    return this.withExclusiveLock(() => this.stageAndCommitBatchUnlocked(inputs))
  }

  private propagateBlockedDependents(now: number): string[] {
    const newlyBlocked: string[] = []
    let changed = true
    while (changed) {
      changed = false
      for (const task of this.tasks.values()) {
        if (task.status !== 'pending') continue
        const brokenDepId = task.blockedBy.find(depId => {
          const dep = this.tasks.get(depId)
          return dep?.status === 'failed' || dep?.status === 'blocked'
        })
        if (!brokenDepId) continue
        const depStatus = this.tasks.get(brokenDepId)?.status
        task.status = 'blocked'
        task.ownerAgentId = undefined
        task.leaseExpiresAt = undefined
        task.error = `Blocked by upstream dependency "${brokenDepId}" (${depStatus})`
        task.updatedAt = now
        newlyBlocked.push(task.id)
        changed = true
      }
    }
    return newlyBlocked
  }

  private reclaimExpiredLeasesUnlocked(now: number): void {
    for (const task of this.tasks.values()) {
      if (task.status !== 'in_progress') continue
      if (task.leaseExpiresAt === undefined || task.leaseExpiresAt > now) continue

      if (task.attemptCount <= this.maxReclaims) {
        task.status = 'pending'
        task.ownerAgentId = undefined
        task.leaseExpiresAt = undefined
        task.updatedAt = now
      } else {
        task.status = 'failed'
        task.leaseExpiresAt = undefined
        task.error = `Task lease expired after maximum reclaims (${this.maxReclaims}): execution timed out`
        task.updatedAt = now
      }
    }
  }

  private isTaskReady(task: SwarmTask): boolean {
    if (task.status !== 'pending' || task.ownerAgentId) return false
    return task.blockedBy.every(depId => this.tasks.get(depId)?.status === 'completed')
  }

  listTasks(): SwarmTask[] {
    return [...this.tasks.values()].map(task => structuredClone(task))
  }

  listReadyTasks(): SwarmTask[] {
    return [...this.tasks.values()]
      .filter(task => this.isTaskReady(task))
      .map(task => structuredClone(task))
  }

  getTask(taskId: string): SwarmTask | undefined {
    const task = this.tasks.get(taskId)
    return task ? structuredClone(task) : undefined
  }

  async claimNextReadyTask(agentId: string, options?: ClaimSwarmTaskOptions | number): Promise<SwarmTask | null> {
    const trimmedAgent = agentId.trim()
    if (!trimmedAgent) throw new Error('agentId must be a non-empty string')
    const resolvedOptions: ClaimSwarmTaskOptions | undefined =
      typeof options === 'number' ? { leaseDurationMs: options } : options
    const leaseDurationMs = resolvedOptions?.leaseDurationMs ?? this.defaultLeaseDurationMs
    if (!Number.isFinite(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new Error('leaseDurationMs must be a positive finite number')
    }

    return this.withExclusiveLock(() => {
      const now = resolvedOptions?.now ?? Date.now()
      this.reclaimExpiredLeasesUnlocked(now)
      this.propagateBlockedDependents(now)

      for (const task of this.tasks.values()) {
        if (!this.isTaskReady(task)) continue
        task.status = 'in_progress'
        task.ownerAgentId = trimmedAgent
        task.attemptCount += 1
        task.leaseExpiresAt = now + leaseDurationMs
        task.updatedAt = now
        return structuredClone(task)
      }
      return null
    })
  }

  async renewTaskLease(taskId: string, agentId: string, leaseDurationMs: number, now?: number): Promise<SwarmTask> {
    const trimmedAgent = agentId.trim()
    if (!trimmedAgent) throw new Error('agentId must be a non-empty string')
    if (!Number.isFinite(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new Error('leaseDurationMs must be a positive finite number')
    }
    return this.withExclusiveLock(() => {
      const task = this.tasks.get(taskId)
      if (!task) throw new Error(`Swarm task not found: ${taskId}`)
      if (task.status !== 'in_progress') {
        throw new Error(`Cannot renew lease for swarm task "${taskId}" in status "${task.status}"`)
      }
      if (task.ownerAgentId !== trimmedAgent) {
        throw new Error(`Swarm task "${taskId}" is owned by "${task.ownerAgentId ?? 'unassigned'}", not "${trimmedAgent}"`)
      }
      const currentNow = now ?? Date.now()
      task.leaseExpiresAt = currentNow + leaseDurationMs
      task.updatedAt = currentNow
      return structuredClone(task)
    })
  }

  async completeTask(
    taskId: string,
    agentId: string,
    artifacts: readonly string[] = [],
    receipt?: SwarmArtifactReceipt,
  ): Promise<SwarmTask> {
    const trimmedAgent = agentId.trim()
    if (!trimmedAgent) throw new Error('agentId must be a non-empty string')
    return this.withExclusiveLock(() => {
      const task = this.tasks.get(taskId)
      if (!task) throw new Error(`Swarm task not found: ${taskId}`)
      if (task.status === 'blocked') {
        throw new Error(`Cannot complete blocked swarm task "${taskId}"`)
      }
      if (task.ownerAgentId && task.ownerAgentId !== trimmedAgent) {
        throw new Error(`Swarm task "${taskId}" is owned by "${task.ownerAgentId}", not "${trimmedAgent}"`)
      }
      const now = Date.now()
      const combinedArtifacts = [...artifacts, ...(receipt?.changedFiles ?? [])]
      task.status = 'completed'
      task.ownerAgentId = trimmedAgent
      task.artifacts = [...new Set([...task.artifacts, ...combinedArtifacts])]
      task.leaseExpiresAt = undefined
      task.updatedAt = now
      task.completedAt = now
      task.error = undefined
      if (receipt) {
        task.receipt = structuredClone(receipt)
      }
      return structuredClone(task)
    })
  }

  async failTask(
    taskId: string,
    agentId: string,
    error: string,
    receipt?: SwarmArtifactReceipt,
  ): Promise<SwarmTask> {
    const trimmedAgent = agentId.trim()
    if (!trimmedAgent) throw new Error('agentId must be a non-empty string')
    return this.withExclusiveLock(() => {
      const task = this.tasks.get(taskId)
      if (!task) throw new Error(`Swarm task not found: ${taskId}`)
      if (task.ownerAgentId && task.ownerAgentId !== trimmedAgent) {
        throw new Error(`Swarm task "${taskId}" is owned by "${task.ownerAgentId}", not "${trimmedAgent}"`)
      }
      const now = Date.now()
      task.status = 'failed'
      task.ownerAgentId = trimmedAgent
      task.error = error
      task.leaseExpiresAt = undefined
      task.updatedAt = now
      if (receipt) {
        task.receipt = structuredClone(receipt)
      }
      this.propagateBlockedDependents(now)
      return structuredClone(task)
    })
  }

  /**
   * Computes deterministic topological execution waves (`SwarmWave[]`).
   * Each wave contains task IDs whose `blockedBy` dependencies all belong to strictly prior waves.
   */
  computeTopologicalWaves(): SwarmWave[] {
    if (this.tasks.size === 0) return []
    const remaining = new Set<string>(this.tasks.keys())
    const placed = new Set<string>()
    const waves: SwarmWave[] = []
    let index = 0

    while (remaining.size > 0) {
      const taskIds: string[] = []
      for (const id of remaining) {
        const task = this.tasks.get(id)!
        if (task.blockedBy.every(depId => placed.has(depId))) {
          taskIds.push(id)
        }
      }
      if (taskIds.length === 0) {
        throw new Error('Cycle or unresolved dependency detected while computing topological waves')
      }
      for (const id of taskIds) {
        remaining.delete(id)
        placed.add(id)
      }
      waves.push({ index, taskIds })
      index += 1
    }

    return waves
  }

  async sendSiblingMessage(input: { fromAgentId: string; toName: string; content: string }): Promise<SwarmPeerMessage> {
    const fromAgentId = input.fromAgentId.trim()
    const toName = input.toName.trim()
    const content = input.content.trim()
    if (!fromAgentId || !toName || !content) {
      throw new Error('fromAgentId, toName, and content are required for sibling messages')
    }
    return this.withExclusiveLock(() => {
      if (this.peerMessages.length >= this.maxPeerMessages) {
        throw new Error(`Swarm peer message limit (${this.maxPeerMessages}) reached for this session`)
      }
      const msg: SwarmPeerMessage = {
        id: `peer-${randomUUID().slice(0, 12)}`,
        fromAgentId,
        toName,
        content,
        createdAt: Date.now(),
      }
      this.peerMessages.push(msg)
      return structuredClone(msg)
    })
  }

  listPeerMessagesFor(toName: string): SwarmPeerMessage[] {
    const target = toName.trim()
    return this.peerMessages
      .filter(msg => msg.toName === target)
      .map(msg => structuredClone(msg))
  }

  /**
   * Non-destructively reads peer messages addressed to `recipientName` or broadcast (`'*'`),
   * optionally advancing strictly past `afterMessageId` so crashes never lose unread mail.
   */
  drainPeerMessages(recipientName: string, afterMessageId?: string): SwarmPeerMessage[] {
    const target = recipientName.trim()
    if (!target) return []
    let sliceStart = 0
    const cursor = afterMessageId?.trim()
    if (cursor) {
      const idx = this.peerMessages.findIndex(msg => msg.id === cursor)
      if (idx >= 0) {
        sliceStart = idx + 1
      }
    }
    return this.peerMessages
      .slice(sliceStart)
      .filter(msg => msg.toName === target || msg.toName === '*')
      .map(msg => structuredClone(msg))
  }

  /**
   * Produces a compact, deterministic `<swarm_board>` briefing (`<= 4,000` characters).
   */
  formatBoardBriefing(forAgentName?: string): string {
    const target = forAgentName?.trim()
    const openTag = target ? `<swarm_board recipient="${escapeAttr(target)}">` : '<swarm_board>'
    const closeTag = '</swarm_board>'

    const allTasks = [...this.tasks.values()]
    const counts: Record<SwarmTaskStatus, number> = {
      completed: 0,
      in_progress: 0,
      pending: 0,
      blocked: 0,
      failed: 0,
    }
    for (const task of allTasks) {
      counts[task.status] += 1
    }

    const lines: string[] = [
      `summary: total=${allTasks.length} completed=${counts.completed} in_progress=${counts.in_progress} pending=${counts.pending} blocked=${counts.blocked} failed=${counts.failed}`,
    ]

    if (allTasks.length > 0) {
      const waves = this.computeTopologicalWaves()
      lines.push(
        `waves: ${waves.map(w => `w${w.index}[${w.taskIds.join(',')}]`).join(' -> ')}`,
        'tasks:',
      )
      for (const task of allTasks) {
        const deps = task.blockedBy.length > 0 ? ` deps=[${task.blockedBy.join(',')}]` : ''
        const owner = task.ownerAgentId ? ` owner=${task.ownerAgentId}` : ''
        const mode = task.mode ? ` mode=${task.mode}` : ''
        const verify = task.receipt ? ` verify=${task.receipt.verificationStatus}` : ''
        const detailRaw = task.error
          ? ` error="${singleLine(task.error, 120)}"`
          : task.receipt?.summary
            ? ` summary="${singleLine(task.receipt.summary, 120)}"`
            : ''
        lines.push(
          `- [${task.status}] ${task.id}: ${singleLine(task.title, 90)}${mode}${owner}${deps}${verify}${detailRaw}`,
        )
      }
    }

    const relevantMessages = target
      ? this.drainPeerMessages(target)
      : this.peerMessages.map(msg => structuredClone(msg))

    if (relevantMessages.length > 0) {
      lines.push('peer_messages:')
      for (const msg of relevantMessages.slice(-12)) {
        lines.push(`- (${msg.id}) ${msg.fromAgentId} -> ${msg.toName}: ${singleLine(msg.content, 160)}`)
      }
    }

    const rawBody = lines.join('\n')
    const full = `${openTag}\n${rawBody}\n${closeTag}`
    if (full.length <= MAX_SWARM_BOARD_BRIEFING_CHARS) {
      return full
    }

    const ellipsis = '\n... (truncated)'
    const maxBodyChars = Math.max(
      0,
      MAX_SWARM_BOARD_BRIEFING_CHARS - openTag.length - closeTag.length - ellipsis.length - 2,
    )
    const truncatedBody = rawBody.slice(0, maxBodyChars)
    return `${openTag}\n${truncatedBody}${ellipsis}\n${closeTag}`
  }
}

function singleLine(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, Math.max(0, maxChars - 3))}...`
}

function escapeAttr(value: string): string {
  return value.replace(/["<>&]/g, ch => {
    switch (ch) {
      case '"': return '&quot;'
      case '<': return '&lt;'
      case '>': return '&gt;'
      default: return '&amp;'
    }
  })
}

async function acquireAdvisoryFileLock(lockPath: string, timeoutMs = 5_000): Promise<() => void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      closeSync(fd)
      return () => {
        try { unlinkSync(lockPath) } catch { /* ignore */ }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'EEXIST') throw error
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > STALE_FILE_LOCK_MS) {
          unlinkSync(lockPath)
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring swarm board lock: ${lockPath}`)
      }
      await new Promise(r => setTimeout(r, 5))
    }
  }
}
