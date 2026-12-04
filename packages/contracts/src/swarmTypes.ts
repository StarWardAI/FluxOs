export const DEFAULT_MAX_SWARM_PEER_MESSAGES = 64
export const DEFAULT_MAX_SWARM_TASK_RECLAIMS = 2
export const DEFAULT_MAX_PARALLEL_SWARM_WORKERS = 4
export const DEFAULT_SWARM_LEASE_DURATION_MS = 5 * 60_000
export const MAX_SWARM_BOARD_BRIEFING_CHARS = 4_000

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

export interface ExecuteSwarmRunOptions {
  maxParallelWorkers?: number
  leaseDurationMs?: number
  defaultIsolation?: SwarmWorkspaceIsolation
  signal?: AbortSignal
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
