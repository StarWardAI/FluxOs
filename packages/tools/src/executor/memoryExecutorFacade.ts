import type {
  Memory,
  MemoryConfidence,
  MemoryKind,
  MemoryPolicy,
  MemoryScope,
  MemorySnapshot,
} from '@fluxos/contracts/memoryTypes'
import type { Result } from '@fluxos/contracts/toolExecutor'
import type { FilesystemAccess } from '../capabilityBoundary'
import type { MemoryService } from '../memory/service'

export interface MemoryExecutorDeps {
  readonly workspaceRoot: string
  readonly ownerSessionId?: string
  getMemoryService(): MemoryService
  resolvePath(path: string, access?: FilesystemAccess): string
}

export class MemoryExecutorFacade {
  constructor(private readonly deps: MemoryExecutorDeps) {}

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
