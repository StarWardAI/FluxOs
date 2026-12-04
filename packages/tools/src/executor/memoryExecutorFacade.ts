import { relative } from 'node:path'
import type { AgentTurn } from '@fluxos/contracts/agentTypes'
import type { ContinuumRecallResult } from '@fluxos/contracts/continuumTypes'
import type {
  Memory,
  MemoryConfidence,
  MemoryKind,
  MemoryPolicy,
  MemoryScope,
  MemorySnapshot,
} from '@fluxos/contracts/memoryTypes'
import type { CommandOutput, Result } from '@fluxos/contracts/toolExecutor'
import type { FilesystemAccess } from '../capabilityBoundary'
import { routeRecall } from '../memory/continuumRecall'
import type { MemoryService } from '../memory/service'

export interface MemoryExecutorDeps {
  readonly workspaceRoot: string
  readonly ownerSessionId?: string
  getMemoryService(): MemoryService
  resolvePath(path: string, access?: FilesystemAccess): string
}

export class MemoryExecutorFacade {
  readonly sessionActivityTurns: AgentTurn[] = []
  private sessionActivitySeq = 0

  constructor(private readonly deps: MemoryExecutorDeps) {}

  recordSessionTurns(turns: readonly AgentTurn[]): void {
    for (const turn of turns) {
      this.sessionActivityTurns.push(turn)
    }
    if (this.sessionActivityTurns.length > 240) {
      this.sessionActivityTurns.splice(0, this.sessionActivityTurns.length - 240)
    }
  }

  recordFileMutationActivity(safePath: string, operation: 'write' | 'delete', createdNewFile: boolean): void {
    const relPath = relative(this.deps.workspaceRoot, safePath).replace(/\\/g, '/')
    if (!relPath || relPath.startsWith('..') || relPath.startsWith('.fluxagent/')) return
    const seq = ++this.sessionActivitySeq
    const ts = Date.now()
    const toolName = operation === 'delete' ? 'delete_file' : 'write_file'
    const callId = `exec-file-${seq}`
    this.recordSessionTurns([
      {
        id: `exec-a-${seq}`,
        role: 'assistant',
        content: '',
        timestamp: ts,
        toolCalls: [{ id: callId, name: toolName, arguments: { path: relPath } }],
      },
      {
        id: `exec-tr-${seq}`,
        role: 'tool_result',
        content: '',
        timestamp: ts,
        toolResults: [
          {
            toolCallId: callId,
            name: toolName,
            output: `${operation} ${relPath}`,
            isError: false,
            changeSummary: {
              path: relPath,
              operation,
              ...(operation === 'write' ? { createdNewFile } : {}),
            },
          },
        ],
      },
    ])
  }

  recordCommandActivity(
    command: string,
    safeCwd: string,
    expectedExitCodes: readonly number[],
    result: Result<CommandOutput>,
  ): void {
    if (!result.data || result.data.aborted || result.data.timedOut) return
    const exitCode = result.data.exitCode
    if (typeof exitCode !== 'number') return
    const relCwd = relative(this.deps.workspaceRoot, safeCwd).replace(/\\/g, '/')
    const cwdLabel = relCwd && relCwd !== '.' && !relCwd.startsWith('..') ? relCwd : undefined
    const seq = ++this.sessionActivitySeq
    const ts = Date.now()
    const callId = `exec-cmd-${seq}`
    const isErr = !expectedExitCodes.includes(exitCode)
    this.recordSessionTurns([
      {
        id: `exec-a-${seq}`,
        role: 'assistant',
        content: '',
        timestamp: ts,
        toolCalls: [
          {
            id: callId,
            name: 'run_command',
            arguments: { command, ...(cwdLabel ? { cwd: cwdLabel } : {}) },
          },
        ],
      },
      {
        id: `exec-tr-${seq}`,
        role: 'tool_result',
        content: '',
        timestamp: ts,
        toolResults: [
          {
            toolCallId: callId,
            name: 'run_command',
            output: result.data.stderr || result.data.stdout || '',
            isError: isErr,
            data: {
              kind: 'command',
              command,
              ...(cwdLabel ? { cwd: cwdLabel } : {}),
              stdout: (result.data.stdout ?? '').slice(0, 4_000),
              stderr: (result.data.stderr ?? '').slice(0, 4_000),
              process: { state: 'exited', exitCode },
              expectedExitCodes: [...expectedExitCodes],
            },
          },
        ],
      },
    ])
  }

  memoryMaintenanceStatus() {
    return this.deps.getMemoryService().longTerm?.status()
  }

  memorySetPolicy(policy: MemoryPolicy): void {
    const service = this.deps.getMemoryService()
    if (!service.longTerm) throw new Error('Conversation memory is unavailable for this workspace')
    service.longTerm.setPolicy(policy)
  }

  async memoryConsolidate(
    generate: (prompt: string, maxTokens: number, signal: AbortSignal) => Promise<string>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const service = this.deps.getMemoryService()
    try {
      return await service.longTerm?.consolidate(generate, signal) ?? false
    } catch (error) {
      if (!signal.aborted) service.longTerm?.reportError(error)
      return false
    }
  }

  async memorySearchHistory(
    query: { query: string; limit?: number; from?: number; to?: number },
    signal?: AbortSignal,
  ) {
    const items = await this.deps.getMemoryService().longTerm?.search(
      query.query,
      query.limit,
      query.from,
      query.to,
      signal,
    ) ?? []
    return { success: true as const, data: { items } }
  }

  async memoryReadHistory(query: { conversationId: string; messageId: string; offset?: number }) {
    const item = this.deps.getMemoryService().longTerm?.read(query.conversationId, query.messageId, query.offset)
    return item
      ? { success: true as const, data: { item } }
      : { success: false as const, error: 'Source unavailable, excluded or outside the permitted project history' }
  }

  async memoryMaintainContinuum(
    generate: (prompt: string, maxTokens: number, signal: AbortSignal) => Promise<string>,
    signal: AbortSignal,
    sessionTurns?:
      | { turns?: readonly AgentTurn[]; sessionTurns?: readonly unknown[]; conversationId?: string; title?: string }
      | readonly unknown[],
  ): Promise<boolean> {
    try {
      const isTurnList = (val: unknown): val is readonly unknown[] => Array.isArray(val)
      const effectiveOptions = isTurnList(sessionTurns)
        ? {
            turns: sessionTurns.length > 0 ? (sessionTurns as readonly AgentTurn[]) : this.sessionActivityTurns,
            conversationId: this.deps.ownerSessionId,
          }
        : {
            ...sessionTurns,
            turns:
              sessionTurns?.turns && sessionTurns.turns.length > 0
                ? sessionTurns.turns
                : isTurnList(sessionTurns?.sessionTurns) && sessionTurns.sessionTurns.length > 0
                  ? (sessionTurns.sessionTurns as readonly AgentTurn[])
                  : this.sessionActivityTurns,
            conversationId: sessionTurns?.conversationId ?? this.deps.ownerSessionId,
          }
      return await this.deps.getMemoryService().maintainContinuum(generate, signal, effectiveOptions) ?? false
    } catch {
      return false
    }
  }

  async memoryContinuumStatus() {
    const service = this.deps.getMemoryService()
    const store = service.continuum
    return {
      success: true as const,
      data: {
        ...(store?.status() ?? { dailyCount: 0, entityCount: 0, dirtyEntities: [], callsToday: 0 }),
        enabled: Boolean(store),
        policy: service.getPolicy() ?? null,
      },
    }
  }

  async memoryRecall(
    query: { depth: 'recent' | 'topic' | 'deep'; query?: string; entity?: string; date?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<Result<ContinuumRecallResult>> {
    try {
      signal?.throwIfAborted()
      const service = this.deps.getMemoryService()
      const store = service.continuum
      const longTerm = service.longTerm
      if (!store) return { success: false, error: 'Continuum memory is unavailable for this workspace' }
      let memories: Memory[] = []
      const topicQuery = query.query ?? query.entity
      if (query.depth === 'topic' && topicQuery) {
        memories = await service.query({ workspacePath: this.deps.workspaceRoot, query: topicQuery, limit: 6 })
      }
      const result = await routeRecall(query, {
        store,
        summaries: () => longTerm?.status().summaries ?? [],
        searchMessages: async (text, limit) => await longTerm?.search(text, limit, undefined, undefined, signal) ?? [],
        memories: () => memories,
        validateRefs: refs => service.validateContinuumRefs(refs),
        readRef: ref => {
          const live = longTerm?.read(ref.conversationId, ref.messageId, ref.offset)
          return Boolean(live && live.digest === ref.digest)
        },
      })
      signal?.throwIfAborted()
      return { success: true, data: result }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async memoryQuery(query: {
    query?: string
    workspacePath: string
    kind?: MemoryKind
    scope?: MemoryScope
    limit?: number
  }): Promise<Result<{
    items: Array<{
      id: string
      text: string
      content: string
      kind: string
      confidence: string
      source: string
      tags: string[]
      evidence: Memory['evidence']
      score: number
    }>
  }>> {
    try {
      const safeWorkspacePath = this.deps.resolvePath(query.workspacePath)
      const memories = await this.deps.getMemoryService().query({
        workspacePath: safeWorkspacePath,
        query: query.query,
        kind: query.kind,
        scope: query.scope,
        limit: query.limit,
      })
      const items = memories.map(m => ({
        id: m.id,
        text: m.text,
        content: m.text,
        kind: m.kind,
        confidence: m.confidence,
        source: m.source,
        tags: m.tags,
        evidence: m.evidence,
        score: 1,
      }))
      return { success: true, data: { items } }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async memoryRemember(data: {
    content?: string
    text?: string
    kind?: MemoryKind
    scope?: MemoryScope
    tags?: string[]
    confidence?: MemoryConfidence
    workspacePath: string
    conversationId?: string
    messageId?: string
  }): Promise<Result<{ id: string; deduplicated?: boolean }>> {
    try {
      const safeWorkspacePath = this.deps.resolvePath(data.workspacePath, 'write')
      const result = await this.deps.getMemoryService().remember({
        workspacePath: safeWorkspacePath,
        text: data.content ?? data.text ?? '',
        kind: data.kind,
        scope: data.scope,
        tags: data.tags,
        confidence: data.confidence,
        conversationId: data.conversationId,
        messageId: data.messageId,
      })
      if (!result.success) return { success: false, error: result.error }
      return { success: true, data: { id: result.id || '', deduplicated: result.deduplicated } }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async memoryForget(data: { id: string; workspacePath: string; reason?: string }): Promise<Result<void>> {
    try {
      const safeWorkspacePath = this.deps.resolvePath(data.workspacePath, 'write')
      const result = await this.deps.getMemoryService().forget({
        workspacePath: safeWorkspacePath,
        id: data.id,
        reason: data.reason,
      })
      if (!result.success) return { success: false, error: result.error }
      return { success: true }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async memoryUpdate(data: {
    id: string
    workspacePath: string
    text?: string
    scope?: MemoryScope
    kind?: MemoryKind
    confidence?: MemoryConfidence
    tags?: string[]
    pinned?: boolean
    reviewState?: Memory['reviewState']
    status?: Memory['status']
  }): Promise<Result<void>> {
    try {
      const safeWorkspacePath = this.deps.resolvePath(data.workspacePath, 'write')
      const result = await this.deps.getMemoryService().update({
        workspacePath: safeWorkspacePath,
        id: data.id,
        text: data.text,
        scope: data.scope,
        kind: data.kind,
        confidence: data.confidence,
        tags: data.tags,
        pinned: data.pinned,
        reviewState: data.reviewState,
        status: data.status,
      })
      if (!result.success) return { success: false, error: result.error }
      return { success: true }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async memoryList(
    workspacePath: string,
    forceReload = false,
    includeInactive = false,
  ): Promise<Result<{ snapshot: MemorySnapshot; items: Array<{ id: string; content: string; kind: string }> }>> {
    try {
      const safeWorkspacePath = this.deps.resolvePath(workspacePath)
      const service = this.deps.getMemoryService()
      const snapshot = await service.getSnapshot(safeWorkspacePath, { force: forceReload, includeInactive })
      const memories = await service.query({ workspacePath: safeWorkspacePath, limit: 100 })
      const items = memories.map(m => ({ id: m.id, content: m.text, kind: m.kind }))
      return { success: true, data: { snapshot, items } }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async memoryGetRelevantInjection(
    params: { workspacePath: string; query: string },
    signal?: AbortSignal,
  ): Promise<Result<{ text: string; tokens: number }>> {
    try {
      const safeWorkspacePath = this.deps.resolvePath(params.workspacePath)
      const result = await this.deps.getMemoryService().getRelevantInjection(safeWorkspacePath, params.query, { signal })
      return { success: true, data: { text: result.text, tokens: result.tokens } }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
}
