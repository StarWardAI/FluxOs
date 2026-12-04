import { createHash, randomUUID } from 'node:crypto'
import type { AgentAttachment, AgentTurn, ToolResult } from '@fluxos/contracts/agentTypes'
import {
  MODEL_SURFACE_SCHEMA_VERSION,
  type ModelSurfaceDifference,
  type ModelSurfaceReplacementReason,
  type ModelSurfaceSnapshot,
  type ModelSurfaceSnapshotAnchor,
  type ModelSurfaceSnapshotEvent,
  type ModelSurfaceSnapshotPlacement,
  type ModelSurfaceSnapshotSource,
  type ModelSurfaceSnapshotUpdate,
  type ModelSurfaceState,
} from '@fluxos/contracts/modelSurfaceTypes'

const MODEL_SNAPSHOT_TURN_PREFIX = 'model-surface-snapshot:'
const STALE_TOOL_RESULT_PREVIEW_CHARS = 80
const DEFAULT_MAX_DIRECT_IMAGE_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 3 * 1024 * 1024
const DEFAULT_MAX_REQUEST_IMAGES = 3

export interface PruneStaleToolResultsOptions {
  activeWorkRunId?: string
  keepRecentToolTurns?: number
  minCharsToPrune?: number
  deduplicateReads?: boolean
}

export interface ProjectTurnsOptions {
  deduplicateHistoricalSnapshots?: boolean
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, normalize(entry)]))
  }
  return value
}

export function modelSurfaceFingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(normalize(value))).digest('hex')
}

function surfaceMetadataForFingerprint(metadata: AgentTurn['metadata']): AgentTurn['metadata'] {
  if (!metadata || !Object.prototype.hasOwnProperty.call(metadata, 'workspaceCheckpointTree')) {
    return metadata
  }
  const { workspaceCheckpointTree: _ignored, ...rest } = metadata
  return Object.keys(rest).length > 0 ? (rest as AgentTurn['metadata']) : undefined
}

function turnFingerprint(turn: AgentTurn): string {
  return modelSurfaceFingerprint({
    id: turn.id,
    role: turn.role,
    content: turn.content,
    toolCalls: turn.toolCalls,
    toolResults: turn.toolResults,
    metadata: surfaceMetadataForFingerprint(turn.metadata),
  })
}

function projectedFingerprint(turns: readonly AgentTurn[]): string {
  return modelSurfaceFingerprint(turns.map(turnFingerprint))
}

type TurnMetadataWithSynthetic = NonNullable<AgentTurn['metadata']> & {
  isSyntheticContext?: boolean
  isCompactedStub?: boolean
}

type ToolResultWithCompactedStub = ToolResult & {
  isCompactedStub?: boolean
}

function withSyntheticContextMetadata(metadata?: AgentTurn['metadata']): AgentTurn['metadata'] {
  return { ...(metadata ?? {}), isSyntheticContext: true } as AgentTurn['metadata']
}

function hasSyntheticContextMetadata(turn: AgentTurn): boolean {
  return (turn.metadata as TurnMetadataWithSynthetic | undefined)?.isSyntheticContext === true
}

function snapshotTurn(event: ModelSurfaceSnapshotEvent): AgentTurn {
  return {
    id: `${MODEL_SNAPSHOT_TURN_PREFIX}${event.source}:${event.revision}:${event.sequence}`,
    role: 'user',
    content: event.cleared
      ? `<model_context source="${event.source}" revision="${event.revision}" state="cleared" />`
      : [
          `<model_context source="${event.source}" revision="${event.revision}" state="current">`,
          'This snapshot supersedes earlier snapshots with the same source.',
          event.content,
          '</model_context>',
        ].join('\n'),
    timestamp: event.createdAt,
    metadata: withSyntheticContextMetadata(),
  }
}

function isSnapshotTurn(turn: AgentTurn): boolean {
  return turn.id.startsWith(MODEL_SNAPSHOT_TURN_PREFIX)
}

function extractSnapshotTurnSource(turn: AgentTurn): string | null {
  if (!turn.id.startsWith(MODEL_SNAPSHOT_TURN_PREFIX)) return null
  const rest = turn.id.slice(MODEL_SNAPSHOT_TURN_PREFIX.length)
  const match = rest.match(/^(.*):\d+:\d+$/)
  return match?.[1] ?? null
}

function isClearedSnapshotTurn(turn: AgentTurn): boolean {
  return turn.content.trimEnd().endsWith('state="cleared" />')
}

function deduplicateProjectedSnapshots(
  turns: AgentTurn[],
  options?: ProjectTurnsOptions,
): AgentTurn[] {
  if (!options?.deduplicateHistoricalSnapshots) {
    let needsSyntheticStamp = false
    for (let index = 0; index < turns.length; index += 1) {
      const turn = turns[index]!
      if (isSnapshotTurn(turn) && !hasSyntheticContextMetadata(turn)) {
        needsSyntheticStamp = true
        break
      }
    }
    if (!needsSyntheticStamp) return turns
    return turns.map(turn =>
      isSnapshotTurn(turn) && !hasSyntheticContextMetadata(turn)
        ? { ...turn, metadata: withSyntheticContextMetadata(turn.metadata) }
        : turn,
    )
  }

  const latestCurrentBySource = new Map<string, number>()
  const latestClearedBySource = new Map<string, number>()
  let sawSnapshot = false
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]!
    const source = extractSnapshotTurnSource(turn)
    if (source === null) continue
    sawSnapshot = true
    if (isClearedSnapshotTurn(turn)) {
      latestClearedBySource.set(source, index)
      latestCurrentBySource.delete(source)
    } else {
      latestCurrentBySource.set(source, index)
      latestClearedBySource.delete(source)
    }
  }
  if (!sawSnapshot) return turns
  const deduplicated: AgentTurn[] = []
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]!
    const source = extractSnapshotTurnSource(turn)
    if (source === null) {
      deduplicated.push(turn)
      continue
    }
    if (
      latestCurrentBySource.get(source) !== index
      && latestClearedBySource.get(source) !== index
    ) {
      continue
    }
    deduplicated.push(
      hasSyntheticContextMetadata(turn)
        ? turn
        : { ...turn, metadata: withSyntheticContextMetadata(turn.metadata) },
    )
  }
  return deduplicated
}

function turnAnchor(turn: AgentTurn, assistantId: string | undefined): ModelSurfaceSnapshotAnchor | null {
  // A restored tool result gets a new turn ID. Its assistant turn remains stable.
  if (turn.role === 'tool_result') return assistantId ? { turnId: assistantId, afterToolResults: true } : null
  // Child completion messages are replayed by the separate delivery inbox;
  // world_state_delta turns co-locate immediately after their preceding user turn.
  if (
    turn.role === 'system'
    || turn.metadata?.internalKind === 'subagent_completion'
    || turn.metadata?.internalKind === 'world_state_delta'
  ) {
    return null
  }
  return { turnId: turn.id }
}

export function modelSurfaceSnapshotAnchor(turns: readonly AgentTurn[]): ModelSurfaceSnapshotAnchor | null {
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]!
    const previous = turns[index - 1]
    const anchor = turnAnchor(turn, previous?.role === 'assistant' ? previous.id : undefined)
    if (anchor) return anchor
  }
  return null
}

function anchorKey(anchor: ModelSurfaceSnapshotAnchor | null): string {
  return !anchor ? '' : `${anchor.afterToolResults ? 'result' : 'turn'}:${anchor.turnId}`
}

function appendOmission(content: string, line: string): string {
  if (content.includes(line)) return content
  return content ? `${content}\n\n${line}` : line
}

function isCompactedToolOutputStub(output: string): boolean {
  if (output.startsWith('[older ') && output.includes('result omitted from model context')) return true
  if (output.startsWith('[superseded by newer read_file of ')) return true
  return false
}

function isCompactedToolResult(result: ToolResult): boolean {
  if ((result as ToolResultWithCompactedStub).isCompactedStub === true) return true
  return isCompactedToolOutputStub(result.output)
}

function omittedToolResult(result: ToolResult, minChars = STALE_TOOL_RESULT_PREVIEW_CHARS): ToolResult {
  if (isCompactedToolResult(result)) {
    return result
  }
  const hasAttachments = Boolean(result.attachments && result.attachments.length > 0)
  if (result.output.length <= minChars && !hasAttachments) {
    return result
  }
  const details: string[] = []
  const fileResource = result.retrieval?.operation === 'read_file' ? result.retrieval.resources?.[0] : undefined
  if (fileResource?.path) {
    details.push(`path=${fileResource.path}${fileResource.sourceVersion ? ` version=${fileResource.sourceVersion.slice(0, 12)}` : ''}`)
  } else if (result.changeSummary?.path) {
    details.push(`path=${result.changeSummary.path}${result.changeSummary.afterVersion ? ` afterVersion=${result.changeSummary.afterVersion.slice(0, 12)}` : ''}`)
  }
  if (result.retrieval?.snapshot) {
    details.push(`snapshot=${result.retrieval.snapshot}${typeof result.retrieval.total === 'number' ? ` total=${result.retrieval.total}` : ''}`)
  }
  if (result.outputSource?.id) {
    details.push(`outputSource=${result.outputSource.id}`)
  }
  if (result.data?.kind === 'command' && result.data.process && 'exitCode' in result.data.process && typeof result.data.process.exitCode === 'number') {
    details.push(`exitCode=${result.data.process.exitCode}`)
  }
  const detailSuffix = details.length > 0 ? ` (${details.join(', ')})` : ''
  return {
    ...result,
    output: result.output.length > minChars
      ? `[older ${result.name} result omitted from model context${detailSuffix}; ${result.output.length} chars remain available in conversation history]`
      : result.output,
    attachments: undefined,
    isCompactedStub: true,
  } as ToolResult
}

function extractReadFileCallMetadata(
  call: { name: string; arguments: Record<string, unknown> } | undefined,
  result: ToolResult,
): {
  rawPath: string
  normalizedPath: string
  isSliced: boolean
  sliceKey: string
  sourceVersion?: string
} | null {
  let args: Record<string, unknown> = call?.arguments ?? {}
  if (call?.name === 'call_tool' && typeof args.name === 'string' && args.name === 'read_file' && typeof args.arguments_json === 'string') {
    try {
      const parsed: unknown = JSON.parse(args.arguments_json)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>
      }
    } catch { /* ignore malformed gateway args */ }
  }
  const argPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined
  const retrievalPath = result.retrieval?.operation === 'read_file' && typeof result.retrieval.resources?.[0]?.path === 'string' && result.retrieval.resources[0].path.trim()
    ? result.retrieval.resources[0].path.trim()
    : undefined
  const rawPath = argPath ?? retrievalPath
  if (!rawPath) return null

  const normalizedPath = rawPath.replace(/\\/g, '/').replace(/^\.\//, '')
  const offset = typeof args.offset === 'number' ? args.offset : undefined
  const limit = typeof args.limit === 'number' ? args.limit : undefined
  const byteOffset = typeof args.byte_offset === 'number' ? args.byte_offset : undefined
  const byteLimit = typeof args.byte_limit === 'number' ? args.byte_limit : undefined
  const isSliced = (offset !== undefined && offset > 1)
    || limit !== undefined
    || byteOffset !== undefined
    || byteLimit !== undefined
    || Boolean(result.retrieval?.byteRange)
  const sliceKey = `${normalizedPath}|o=${offset ?? 1}|l=${limit ?? ''}|bo=${byteOffset ?? ''}|bl=${byteLimit ?? ''}`
  const sourceVersion = result.retrieval?.operation === 'read_file'
    ? result.retrieval.resources?.[0]?.sourceVersion
    : undefined
  return { rawPath, normalizedPath, isSliced, sliceKey, sourceVersion }
}

function applySupersededFileReadDeduplication(turns: AgentTurn[]): boolean {
  const toolCallById = new Map<string, { name: string; arguments: Record<string, unknown> }>()
  for (const turn of turns) {
    if (turn.role !== 'assistant' || !turn.toolCalls) continue
    for (const tc of turn.toolCalls) {
      toolCallById.set(tc.id, tc)
      if (tc.operationIdentity?.callId) {
        toolCallById.set(tc.operationIdentity.callId, tc)
      }
    }
  }

  const seenFullReads = new Map<string, { sourceVersion?: string }>()
  const seenSlicedReads = new Map<string, { output: string; sourceVersion?: string }>()
  let changed = false

  for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = turns[turnIndex]!
    if (turn.role !== 'tool_result' || !turn.toolResults?.length) continue

    let nextResults: ToolResult[] | undefined
    for (let resultIndex = turn.toolResults.length - 1; resultIndex >= 0; resultIndex -= 1) {
      const result = turn.toolResults[resultIndex]!
      if (result.name !== 'read_file' || result.isError) continue
      if (isCompactedToolResult(result) || result.output.length === 0) continue

      const matchedCall = toolCallById.get(result.toolCallId)
        ?? (result.operationIdentity?.callId ? toolCallById.get(result.operationIdentity.callId) : undefined)
      const meta = extractReadFileCallMetadata(matchedCall, result)
      if (!meta) continue

      if (!meta.isSliced) {
        if (seenFullReads.has(meta.normalizedPath)) {
          nextResults ??= [...turn.toolResults]
          nextResults[resultIndex] = {
            ...result,
            output: `[superseded by newer read_file of ${meta.rawPath}]`,
            attachments: undefined,
            isCompactedStub: true,
          } as ToolResult
          changed = true
        } else {
          seenFullReads.set(meta.normalizedPath, { sourceVersion: meta.sourceVersion })
        }
      } else {
        const newerFull = seenFullReads.get(meta.normalizedPath)
        const newerSlice = seenSlicedReads.get(meta.sliceKey)
        const supersededBySameVersionFull = Boolean(
          newerFull?.sourceVersion && meta.sourceVersion && newerFull.sourceVersion === meta.sourceVersion,
        )
        const supersededByIdenticalSlice = Boolean(
          newerSlice && (
            newerSlice.output === result.output
            || (newerSlice.sourceVersion && meta.sourceVersion && newerSlice.sourceVersion === meta.sourceVersion)
          ),
        )
        if (supersededBySameVersionFull || supersededByIdenticalSlice) {
          nextResults ??= [...turn.toolResults]
          nextResults[resultIndex] = {
            ...result,
            output: `[superseded by newer read_file of ${meta.rawPath}]`,
            attachments: undefined,
            isCompactedStub: true,
          } as ToolResult
          changed = true
        } else if (!newerSlice) {
          seenSlicedReads.set(meta.sliceKey, { output: result.output, sourceVersion: meta.sourceVersion })
        }
      }
    }

    if (nextResults) {
      turns[turnIndex] = { ...turn, toolResults: nextResults }
    }
  }

  return changed
}

function attachmentCandidates(turns: readonly AgentTurn[]): Array<{ attachment: AgentAttachment; turnIndex: number; resultIndex?: number }> {
  const candidates: Array<{ attachment: AgentAttachment; turnIndex: number; resultIndex?: number }> = []
  turns.forEach((turn, turnIndex) => {
    for (const attachment of turn.metadata?.attachments ?? []) {
      if (attachment.type === 'image') candidates.push({ attachment, turnIndex })
    }
    turn.toolResults?.forEach((result, resultIndex) => {
      for (const attachment of result.attachments ?? []) {
        if (attachment.type === 'image') candidates.push({ attachment, turnIndex, resultIndex })
      }
    })
  })
  return candidates
}

export class ModelSurface {
  private state: ModelSurfaceState = this.createEmptyState()
  private snapshotRecorder?: (id: string, update: ModelSurfaceSnapshotUpdate) => void
  private snapshotAnchor: ModelSurfaceSnapshotAnchor | null = null
  private snapshotUpdate: ModelSurfaceSnapshotUpdate = { appended: [] }
  private snapshotCommit?: { id: string; update: ModelSurfaceSnapshotUpdate }

  constructor(state?: ModelSurfaceState, fallbackTurns: readonly AgentTurn[] = []) {
    this.restore(state, fallbackTurns)
  }

  restore(state: ModelSurfaceState | undefined, fallbackTurns: readonly AgentTurn[] = []): void {
    this.snapshotAnchor = null
    this.snapshotUpdate = { appended: [] }
    this.snapshotCommit = undefined
    const restoredPersistedState = state?.schemaVersion === MODEL_SURFACE_SCHEMA_VERSION && Array.isArray(state.events)
    if (restoredPersistedState) {
      this.state = clone({
        ...state,
        replacementHistory: state.replacementHistory ?? [],
        sourceTurnIds: state.sourceTurnIds ?? [],
        sourceTurnFingerprints: state.sourceTurnFingerprints ?? [],
      })
    } else {
      this.state = this.createEmptyState()
    }
    if (!restoredPersistedState || fallbackTurns.length > 0) this.syncTurns(fallbackTurns, 'restore')
  }

  reset(turns: readonly AgentTurn[] = []): void {
    this.restore(undefined, turns)
  }

  setSnapshotRecorder(recorder: ((id: string, update: ModelSurfaceSnapshotUpdate) => void) | undefined): void {
    this.snapshotRecorder = recorder
  }

  flushSnapshots(): void {
    if (!this.snapshotRecorder) return
    if (this.snapshotCommit) {
      this.snapshotRecorder(this.snapshotCommit.id, this.snapshotCommit.update)
      this.snapshotCommit = undefined
    }
    if (this.snapshotUpdate.relocate === undefined && this.snapshotUpdate.appended.length === 0
      && this.snapshotUpdate.preparedCompactionFilesFor === undefined) return
    this.snapshotCommit = { id: randomUUID(), update: this.snapshotUpdate }
    this.snapshotUpdate = { appended: [] }
    this.snapshotRecorder(this.snapshotCommit.id, this.snapshotCommit.update)
    this.snapshotCommit = undefined
  }

  hasPreparedCompactionFiles(compactionId: string): boolean {
    return this.state.preparedCompactionFilesFor === compactionId
  }

  markCompactionFilesPrepared(compactionId: string): void {
    this.state.preparedCompactionFilesFor = compactionId
    if (this.snapshotRecorder) this.snapshotUpdate.preparedCompactionFilesFor = compactionId
  }

  restoreSnapshots(placements: readonly ModelSurfaceSnapshotPlacement[], turns: readonly AgentTurn[], preparedCompactionFilesFor?: string): void {
    this.reset()
    this.state.preparedCompactionFilesFor = preparedCompactionFilesFor
    const byAnchor = new Map<string, ModelSurfaceSnapshot[]>()
    for (const placement of placements) {
      const key = anchorKey(placement.after)
      const snapshots = byAnchor.get(key) ?? []
      snapshots.push(placement.snapshot)
      byAnchor.set(key, snapshots)
    }
    const replay = (anchor: ModelSurfaceSnapshotAnchor | null) => {
      const key = anchorKey(anchor)
      for (const snapshot of byAnchor.get(key) ?? []) this.addSnapshot(snapshot)
      byAnchor.delete(key)
    }
    replay(null)
    for (let index = 0; index < turns.length; index++) {
      const turn = turns[index]!
      const previous = turns[index - 1]
      const anchor = turnAnchor(turn, previous?.role === 'assistant' ? previous.id : undefined)
      this.appendSourceTurn(turn)
      while (turns[index + 1]?.metadata?.internalKind === 'world_state_delta') {
        index += 1
        this.appendSourceTurn(turns[index]!)
      }
      replay(anchor)
    }
    this.snapshotAnchor = modelSurfaceSnapshotAnchor(turns)
  }

  getState(): ModelSurfaceState {
    return clone(this.state)
  }

  getSnapshotSources(): ModelSurfaceSnapshotSource[] {
    return Object.keys(this.state.snapshotHeads) as ModelSurfaceSnapshotSource[]
  }

  projectTurns(options?: ProjectTurnsOptions): AgentTurn[] {
    return clone(this.readProjectedTurns(options))
  }

  /** Internal read view. Replacements copy changed turns; callers never mutate stored turns. */
  private readProjectedTurns(options?: ProjectTurnsOptions): AgentTurn[] {
    let projected: AgentTurn[] = []
    for (const event of this.state.events) {
      if (event.kind === 'replacement') {
        projected = [...event.turns]
      } else if (event.kind === 'turn') {
        projected.push(event.turn)
      } else {
        projected.push(snapshotTurn(event))
      }
    }
    return deduplicateProjectedSnapshots(projected, options)
  }

  projectConversationTurns(): AgentTurn[] {
    return this.projectTurns().filter(turn => !isSnapshotTurn(turn))
  }

  syncTurns(turns: readonly AgentTurn[], reason: ModelSurfaceReplacementReason = 'turn_divergence'): boolean {
    this.snapshotAnchor = modelSurfaceSnapshotAnchor(turns)
    const currentFingerprints = this.state.sourceTurnFingerprints
    const currentLength = currentFingerprints.length
    const shared = Math.min(currentFingerprints.length, turns.length)
    for (let index = 0; index < shared; index += 1) {
      if (currentFingerprints[index] !== turnFingerprint(turns[index]!)) {
        this.replaceConversationTurns(turns, reason)
        return true
      }
    }
    if (turns.length < currentFingerprints.length) {
      this.replaceConversationTurns(turns, reason)
      return true
    }
    for (let index = currentFingerprints.length; index < turns.length; index += 1) {
      this.appendSourceTurn(turns[index]!)
    }
    return turns.length > currentLength
  }

  private appendSourceTurn(source: AgentTurn): void {
    const turn = clone(source)
    const fingerprint = turnFingerprint(turn)
    this.state.events.push({ kind: 'turn', sequence: this.nextSequence(), fingerprint, turn })
    this.state.sourceTurnIds.push(turn.id)
    this.state.sourceTurnFingerprints.push(fingerprint)
  }

  appendSnapshot(source: ModelSurfaceSnapshotSource, content: string | null | undefined, createdAt = Date.now()): boolean {
    const normalizedContent = content?.trim() ?? ''
    const cleared = normalizedContent.length === 0
    const fingerprint = modelSurfaceFingerprint({ source, content: normalizedContent, cleared })
    const previous = Object.hasOwn(this.state.snapshotHeads, source) ? this.state.snapshotHeads[source] : undefined
    if (previous?.fingerprint === fingerprint) return false
    if (!previous && cleared) return false

    const snapshot = { source, revision: (previous?.revision ?? 0) + 1, content: normalizedContent, createdAt }
    this.addSnapshot(snapshot, fingerprint)
    if (this.snapshotRecorder) this.snapshotUpdate.appended.push({ after: this.snapshotAnchor, snapshot })
    return true
  }

  private addSnapshot(snapshot: ModelSurfaceSnapshot, fingerprint = modelSurfaceFingerprint({
    source: snapshot.source, content: snapshot.content, cleared: snapshot.content.length === 0,
  })): void {
    const cleared = snapshot.content.length === 0
    this.state.events.push({
      ...snapshot,
      kind: 'snapshot',
      sequence: this.nextSequence(),
      fingerprint,
      cleared,
    })
    Object.defineProperty(this.state.snapshotHeads, snapshot.source, {
      value: { fingerprint, revision: snapshot.revision, cleared }, writable: true, enumerable: true, configurable: true,
    })
  }

  replaceConversationTurns(turns: readonly AgentTurn[], reason: ModelSurfaceReplacementReason): void {
    this.snapshotAnchor = modelSurfaceSnapshotAnchor(turns)
    this.state.sourceTurnIds = turns.map(turn => turn.id)
    this.state.sourceTurnFingerprints = turns.map(turnFingerprint)
    const snapshots = clone(this.readProjectedTurns().filter(isSnapshotTurn))
    // V2 applies compaction relocation with the durable compacted-window event.
    if (this.snapshotRecorder && snapshots.length && reason !== 'context_compaction') {
      this.snapshotUpdate.relocate = this.snapshotAnchor
      for (const placement of this.snapshotUpdate.appended) placement.after = this.snapshotAnchor
    }
    this.replaceProjectedTurns([...clone(turns), ...snapshots], reason)
  }

  private replaceProjectedTurns(turns: readonly AgentTurn[], reason: ModelSurfaceReplacementReason): void {
    const previous = this.projectTurns()
    const next = clone([...turns])
    this.state.generation += 1
    const replacement = {
      kind: 'replacement',
      sequence: this.nextSequence(),
      generation: this.state.generation,
      reason,
      previousFingerprint: projectedFingerprint(previous),
      nextFingerprint: projectedFingerprint(next),
      turns: next,
      createdAt: Date.now(),
    } as const
    this.state.events = [replacement]
    this.state.replacementHistory.push({
      sequence: replacement.sequence,
      generation: replacement.generation,
      reason: replacement.reason,
      previousFingerprint: replacement.previousFingerprint,
      nextFingerprint: replacement.nextFingerprint,
      createdAt: replacement.createdAt,
    })
    if (this.state.replacementHistory.length > 64) {
      this.state.replacementHistory = this.state.replacementHistory.slice(-64)
    }
  }

  deduplicateSupersededFileReads(): boolean {
    const turns = [...this.readProjectedTurns()]
    if (turns.length < 2) return false
    const changed = applySupersededFileReadDeduplication(turns)
    if (changed) this.replaceProjectedTurns(turns, 'tool_result_pruning')
    return changed
  }

  pruneStaleToolResults(optionsOrWorkRunId?: string | PruneStaleToolResultsOptions): boolean {
    const beforeHistoricalDedup = this.readProjectedTurns()
    const turns = [...this.readProjectedTurns({ deduplicateHistoricalSnapshots: true })]
    const usingOptionsObject = typeof optionsOrWorkRunId === 'object' && optionsOrWorkRunId !== null
    const activeWorkRunId = usingOptionsObject ? optionsOrWorkRunId.activeWorkRunId : optionsOrWorkRunId
    const keepRecentToolTurns = usingOptionsObject ? Math.max(0, optionsOrWorkRunId.keepRecentToolTurns ?? 0) : 0
    const minCharsToPrune = usingOptionsObject
      ? Math.max(0, optionsOrWorkRunId.minCharsToPrune ?? STALE_TOOL_RESULT_PREVIEW_CHARS)
      : STALE_TOOL_RESULT_PREVIEW_CHARS
    const deduplicateReads = usingOptionsObject ? optionsOrWorkRunId.deduplicateReads !== false : true

    let changed = turns.length !== beforeHistoricalDedup.length
    if (deduplicateReads && turns.length >= 2 && applySupersededFileReadDeduplication(turns)) {
      changed = true
    }

    let latestUserIndex = -1
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const candidate = turns[index]
      if (
        candidate?.role === 'user'
        && !isSnapshotTurn(candidate)
        && !hasSyntheticContextMetadata(candidate)
        && !candidate.metadata?.internal
      ) {
        latestUserIndex = index
        break
      }
    }

    if (keepRecentToolTurns > 0) {
      const toolTurnIndices: number[] = []
      for (let index = 0; index < turns.length; index += 1) {
        if (turns[index]?.role === 'tool_result' && turns[index]?.toolResults?.length) {
          toolTurnIndices.push(index)
        }
      }
      const protectedIndices = new Set(toolTurnIndices.slice(-keepRecentToolTurns))
      if (turns.at(-1)?.role === 'tool_result') protectedIndices.add(turns.length - 1)
      const firstProtectedTurnIndex = toolTurnIndices.length >= keepRecentToolTurns
        ? (toolTurnIndices[toolTurnIndices.length - keepRecentToolTurns] ?? turns.length)
        : 0

      for (const index of toolTurnIndices) {
        if (protectedIndices.has(index)) continue
        const turn = turns[index]!
        if (!turn.toolResults) continue
        if (activeWorkRunId && turn.metadata?.workRunId === activeWorkRunId) continue

        const hasActiveReference = turns.slice(Math.max(index + 1, firstProtectedTurnIndex)).some(laterTurn => {
          if (laterTurn.role !== 'assistant') return false
          const content = laterTurn.content.toLowerCase()
          return turn.toolResults!.some(result => {
            if (content.includes(result.toolCallId.toLowerCase())) return true
            if (result.output.length > 40 && content.includes(result.output.slice(0, 40).toLowerCase())) return true
            return false
          })
        })
        if (hasActiveReference) continue

        const nextResults = turn.toolResults.map(result => omittedToolResult(result, minCharsToPrune))
        if (nextResults.some((result, resultIndex) => result !== turn.toolResults![resultIndex])) {
          turns[index] = { ...turn, toolResults: nextResults }
          changed = true
        }
      }
    } else if (turns.length >= 4 && latestUserIndex >= 0) {
      for (let index = turns.length - 3; index >= 0; index -= 1) {
        const turn = turns[index]!
        if (turn.role !== 'tool_result' || !turn.toolResults || index > latestUserIndex) continue
        if (activeWorkRunId && turn.metadata?.workRunId === activeWorkRunId) continue

        const hasActiveReference = turns.slice(index + 1).some(laterTurn => {
          if (laterTurn.role !== 'assistant') return false
          const content = laterTurn.content.toLowerCase()
          return turn.toolResults!.some(result => {
            if (content.includes(result.toolCallId.toLowerCase())) return true
            if (result.output.length > 40 && content.includes(result.output.slice(0, 40).toLowerCase())) return true
            const path = result.changeSummary?.path
            return Boolean(path && content.includes(path.toLowerCase()))
          })
        })
        if (hasActiveReference) continue

        const nextResults = turn.toolResults.map(result => omittedToolResult(result, minCharsToPrune))
        if (nextResults.some((result, resultIndex) => result !== turn.toolResults![resultIndex])) {
          turns[index] = { ...turn, toolResults: nextResults }
          changed = true
        }
      }
    }

    if (changed) this.replaceProjectedTurns(turns, 'tool_result_pruning')
    return changed
  }

  enforceImageBudget(options: { maxImages?: number; maxImageBytes?: number; maxTotalBytes?: number } = {}): boolean {
    const maxImages = options.maxImages ?? DEFAULT_MAX_REQUEST_IMAGES
    const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_DIRECT_IMAGE_BYTES
    const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_REQUEST_IMAGE_BYTES
    const turns = this.readProjectedTurns()
    const candidates = attachmentCandidates(turns)
    const selected = new Set<string>()
    let totalBytes = 0
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const attachment = candidates[index]!.attachment
      if (selected.size >= maxImages) break
      if (attachment.size <= 0 || attachment.size > maxImageBytes || totalBytes + attachment.size > maxTotalBytes) continue
      selected.add(attachment.id)
      totalBytes += attachment.size
    }

    let changed = false
    turns.forEach((turn, turnIndex) => {
      const omittedUserImages = (turn.metadata?.attachments ?? []).filter(attachment => attachment.type === 'image' && !selected.has(attachment.id))
      if (omittedUserImages.length > 0) {
        const kept = (turn.metadata?.attachments ?? []).filter(attachment => attachment.type !== 'image' || selected.has(attachment.id))
        const lines = omittedUserImages.map(attachment => `[Earlier image omitted by an explicit model-context replacement: ${attachment.filename} (${attachment.mime})]`)
        turns[turnIndex] = {
          ...turn,
          content: lines.reduce(appendOmission, turn.content),
          metadata: { ...turn.metadata, attachments: kept.length > 0 ? kept : undefined, isCompactedStub: true } as AgentTurn['metadata'],
        }
        changed = true
      }

      const current = turns[turnIndex]!
      if (!current.toolResults) return
      const nextResults = current.toolResults.map(result => {
        const omitted = (result.attachments ?? []).filter(attachment => attachment.type === 'image' && !selected.has(attachment.id))
        if (omitted.length === 0) return result
        changed = true
        const kept = (result.attachments ?? []).filter(attachment => attachment.type !== 'image' || selected.has(attachment.id))
        return {
          ...result,
          output: omitted.reduce(
            (output, attachment) => appendOmission(output, `[Earlier visual evidence omitted by an explicit model-context replacement: ${attachment.filename} (${attachment.mime})]`),
            result.output,
          ),
          attachments: kept.length > 0 ? kept : undefined,
          isCompactedStub: true,
        } as ToolResult
      })
      if (nextResults.some((result, resultIndex) => result !== current.toolResults![resultIndex])) {
        turns[turnIndex] = { ...current, toolResults: nextResults }
      }
    })

    if (changed) this.replaceProjectedTurns(turns, 'image_budget')
    return changed
  }

  firstDifference(previous: readonly AgentTurn[]): ModelSurfaceDifference | null {
    const next = this.projectTurns()
    const length = Math.max(previous.length, next.length)
    for (let index = 0; index < length; index += 1) {
      const previousTurn = previous[index]
      const nextTurn = next[index]
      const previousFingerprint = previousTurn ? turnFingerprint(previousTurn) : undefined
      const nextFingerprint = nextTurn ? turnFingerprint(nextTurn) : undefined
      if (previousFingerprint !== nextFingerprint) {
        return {
          index,
          previousFingerprint,
          nextFingerprint,
          previousTurnId: previousTurn?.id,
          nextTurnId: nextTurn?.id,
        }
      }
    }
    return null
  }

  private createEmptyState(): ModelSurfaceState {
    return {
      schemaVersion: MODEL_SURFACE_SCHEMA_VERSION,
      generation: 0,
      nextSequence: 1,
      events: [],
      snapshotHeads: {},
      replacementHistory: [],
      sourceTurnIds: [],
      sourceTurnFingerprints: [],
    }
  }

  private nextSequence(): number {
    const sequence = this.state.nextSequence
    this.state.nextSequence += 1
    return sequence
  }
}
