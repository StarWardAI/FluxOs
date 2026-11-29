import { isModelRequestRecord } from '@fluxos/contracts/modelUsage'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { withFileLockSync } from '@fluxos/platform/fileIO'
import { ConversationEventStoreV2, isModelSurfaceSnapshotPlacement, type ConversationEventAppendReceiptV2 } from './conversationEventStoreV2'
import { createConversationProjector, projectConversationEvents, type ConversationProjectionReducerState } from './conversationProjections'
import { conversationJournalVersion } from './conversationJournalIndex'
import { isConversationV2Id, stableConversationV2Id } from './conversationV2Ids'
import type {
  AnyAppendConversationEventV2Input,
  AnyConversationEventV2,
  ConversationRecordV2,
  ConversationTranscriptProjectionV2,
} from './conversationV2Types'

const CATALOG_SCHEMA_VERSION = 1 as const
const SNAPSHOT_SCHEMA_VERSION = 2 as const
const SEARCH_INDEX_SCHEMA_VERSION = 3 as const
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const MAX_PROJECTION_TAIL_EVENTS = 512
const MAX_PROJECTION_TAIL_BYTES = 32 * 1024 * 1024

interface ConversationCatalogV2File {
  schemaVersion: typeof CATALOG_SCHEMA_VERSION
  records: ConversationRecordV2[]
  updatedAt: number
}

interface ConversationProjectionSnapshotV2 {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION
  conversationId: string
  throughSeq: number
  journalVersion: string
  createdAt: number
  checksum: string
  projection: ConversationTranscriptProjectionV2
  reducer: ConversationProjectionReducerState
}

interface ProjectionWatermark {
  throughSeq: number
  journalVersion: string
  baseSeq?: number
  snapshotChecksum?: string
}

interface CachedProjection {
  conversationId: string
  journalVersion: string
  snapshotVersion: string
  baseSeq: number
  baseJournalBytes: number
  snapshotChecksum: string
  projector: ReturnType<typeof createConversationProjector>
}

interface ProjectionWatermarks {
  schemaVersion: 2
  catalogChecksum: string
  searchIndexChecksum: string
  conversations: Record<string, ProjectionWatermark>
  recovery?: { versions: Record<string, string>; checksum: string }
}

interface ConversationSearchIndexEntryV2 extends ConversationSearchResultV2 {
  text: string
}

interface ConversationSearchIndexV2File {
  schemaVersion: typeof SEARCH_INDEX_SCHEMA_VERSION
  journalVersions: Record<string, string>
  entries: ConversationSearchIndexEntryV2[]
  updatedAt: number
}

interface ConversationCatalogCursorV2 {
  version: 2
  sort: NonNullable<ConversationListQueryV2['sort']>
  queryKey: string
  value: number
  id: string
}

export interface ConversationRepositoryV2Options {
  onRead?: (kind: 'catalog' | 'snapshot' | 'search-index', path: string) => void
  onEventPageRead?: (bytes: number, path: string) => void
  onEventIndexRead?: (bytes: number, path: string) => void
  onProjectionReplay?: (events: number, mode: 'full' | 'delta') => void
}

export interface ConversationListQueryV2 {
  cursor?: string
  limit?: number
  query?: string
  workspaceId?: string
  status?: ConversationRecordV2['status'] | readonly ConversationRecordV2['status'][]
  sort?: 'updated_desc' | 'updated_asc' | 'created_desc' | 'created_asc'
}

export interface ConversationPageV2 {
  conversations: ConversationRecordV2[]
  nextCursor: string | null
  total: number
}

export interface ConversationSearchResultV2 {
  conversationId: string
  itemId?: string
  kind: 'title' | 'message' | 'tool' | 'artifact' | 'command'
  title: string
  excerpt: string
  workspaceId: string | null
  occurredAt: number
  updatedAt: number
}

export interface ConversationSearchQueryV2 {
  query: string
  workspaceId?: string
  from?: number
  to?: number
  kinds?: ConversationSearchResultV2['kind'][]
  limit?: number
}

export interface ConversationSearchRepositoryV2 {
  search(query: ConversationSearchQueryV2): ConversationSearchResultV2[]
}

export interface ConversationRepositoryRecoveryReceiptV2 {
  repairedJournals: string[]
  interruptedRuns: number
  interruptedItems: number
  recoveredConversations: string[]
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function journalVersionBytes(version: string): number {
  return version === 'missing' ? 0 : Number(version.split(':')[2])
}

function recoveryEventId(kind: string, ...parts: Array<string | number>): string {
  return stableConversationV2Id(`recovery-${kind}`, ...parts)
}

function atomicJson(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 })
    // All files written here are rebuildable caches. The event store fsyncs the
    // source journal before these writes; checksums reject incomplete cache commits.
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function validCatalog(value: unknown): value is ConversationCatalogV2File {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const catalog = value as Partial<ConversationCatalogV2File>
  return catalog.schemaVersion === CATALOG_SCHEMA_VERSION
    && Array.isArray(catalog.records)
    && catalog.records.every(record => record?.schemaVersion === 2
      && typeof record.id === 'string'
      && typeof record.profileId === 'string'
      && typeof record.title === 'string'
      && Number.isSafeInteger(record.lastEventSeq))
}

function validSearchIndex(value: unknown): value is ConversationSearchIndexV2File {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const index = value as Partial<ConversationSearchIndexV2File>
  return index.schemaVersion === SEARCH_INDEX_SCHEMA_VERSION
    && Boolean(index.journalVersions && typeof index.journalVersions === 'object' && !Array.isArray(index.journalVersions)
      && Object.values(index.journalVersions).every(version => typeof version === 'string'))
    && Array.isArray(index.entries)
    && index.entries.every(entry => typeof entry?.conversationId === 'string'
      && ['title', 'message', 'tool', 'artifact', 'command'].includes(String(entry.kind))
      && typeof entry.title === 'string'
      && typeof entry.text === 'string'
      && (entry.workspaceId === null || typeof entry.workspaceId === 'string')
      && typeof entry.occurredAt === 'number'
      && typeof entry.updatedAt === 'number')
}

function validProjection(value: unknown): value is ConversationTranscriptProjectionV2 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const projection = value as Partial<ConversationTranscriptProjectionV2>
  return Array.isArray(projection.runs)
    && Array.isArray(projection.turns)
    && Array.isArray(projection.items)
    && Array.isArray(projection.timeline)
    && Array.isArray(projection.artifacts)
    && (projection.workspace === null || typeof projection.workspace === 'object')
    && Array.isArray(projection.queuedInputIds)
    && (projection.modelRequests === undefined || (Array.isArray(projection.modelRequests) && projection.modelRequests.every(isModelRequestRecord)))
    && (projection.modelSurfaceSnapshots === undefined
      || (Array.isArray(projection.modelSurfaceSnapshots) && projection.modelSurfaceSnapshots.every(isModelSurfaceSnapshotPlacement)))
    && (projection.preparedCompactionFilesFor === undefined
      || typeof projection.preparedCompactionFilesFor === 'string' && isConversationV2Id(projection.preparedCompactionFilesFor))
    && Number.isSafeInteger(projection.throughSeq)
}

function validReducer(value: ConversationProjectionReducerState | undefined, projection: ConversationTranscriptProjectionV2): value is ConversationProjectionReducerState {
  return Boolean(value && typeof value.workspaceRequired === 'boolean'
    && (value.conversationUpdatedAt === undefined || Number.isFinite(value.conversationUpdatedAt))
    && Array.isArray(value.itemAliases) && value.itemAliases.every(alias => Array.isArray(alias) && alias.length === 2
      && typeof alias[0] === 'string' && Number.isSafeInteger(alias[1]) && alias[1] >= 0 && alias[1] < projection.items.length))
}

function catalogQueryKey(query: ConversationListQueryV2, sort: NonNullable<ConversationListQueryV2['sort']>): string {
  return digest({
    query: query.query?.trim().toLocaleLowerCase() || null,
    workspaceId: query.workspaceId || null,
    status: query.status || null,
    sort,
  })
}

function decodeCursor(
  cursor: string | undefined,
  sort: NonNullable<ConversationListQueryV2['sort']>,
  queryKey: string,
): ConversationCatalogCursorV2 | null {
  if (!cursor) return null
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<ConversationCatalogCursorV2>
    return value.version === 2
      && value.sort === sort
      && value.queryKey === queryKey
      && Number.isFinite(value.value)
      && typeof value.id === 'string'
      ? value as ConversationCatalogCursorV2
      : null
  } catch {
    return null
  }
}

function encodeCursor(cursor: ConversationCatalogCursorV2): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url')
}

export class ConversationRepositoryV2 implements ConversationSearchRepositoryV2 {
  readonly eventsRoot: string
  readonly snapshotsRoot: string
  private readonly catalogPath: string
  private readonly searchIndexPath: string
  private readonly watermarksPath: string
  private readonly projectionLockPath: string
  private readonly eventStore: ConversationEventStoreV2
  private cachedProjection?: CachedProjection

  constructor(
    root: string,
    private readonly now: () => number = Date.now,
    private readonly options: ConversationRepositoryV2Options = {},
  ) {
    const normalized = resolve(root)
    this.eventsRoot = join(normalized, 'events')
    this.snapshotsRoot = join(normalized, 'snapshots')
    this.catalogPath = join(normalized, 'catalog.json')
    this.searchIndexPath = join(normalized, 'search-index.json')
    this.watermarksPath = join(normalized, 'projection-watermarks.json')
    mkdirSync(this.eventsRoot, { recursive: true, mode: 0o700 })
    mkdirSync(this.snapshotsRoot, { recursive: true, mode: 0o700 })
    this.projectionLockPath = join(realpathSync.native(normalized), '.projections.lock')
    this.eventStore = new ConversationEventStoreV2(this.eventsRoot, now, undefined, { onPageRead: options.onEventPageRead, onIndexRead: options.onEventIndexRead })
  }

  append(events: readonly AnyAppendConversationEventV2Input[], onJournalCommit?: () => void): ConversationEventAppendReceiptV2 {
    return withFileLockSync(this.projectionLockPath, () => {
      const conversationId = events[0]?.conversationId
      if (!conversationId) return this.eventStore.append(events)
      this.snapshotPath(conversationId)
      return withFileLockSync(join(this.eventsRoot, `.${conversationId}.lock`), () => {
        const watermarks = this.loadWatermarks()
        const watermark = watermarks.conversations[conversationId]
        const previous = watermark?.journalVersion === this.journalVersion(conversationId)
          ? this.loadProjection(conversationId, watermark) : undefined
        try {
          let committed: AnyConversationEventV2[] = []
          const receipt = this.eventStore.append(events, previous ? appended => { committed = appended } : undefined, onJournalCommit)
          const removedContent = events.some(event => ['item.redacted', 'conversation.rewritten', 'conversation.archived'].includes(event.type))
          if (removedContent) {
            rmSync(this.searchIndexPath, { force: true })
            watermarks.searchIndexChecksum = ''
          }
          if (receipt.appended === 0) {
            this.ensureProjectionsCurrent(conversationId)
            return receipt
          }
          if (!previous || previous.projector.projection.throughSeq !== receipt.firstSeq - 1) {
            this.rebuildLocked(conversationId)
            return receipt
          }
          previous.projector.apply(committed)
          this.options.onProjectionReplay?.(committed.length, 'delta')
          const journalVersion = this.journalVersion(conversationId)
          if (removedContent || receipt.lastSeq - previous.baseSeq >= MAX_PROJECTION_TAIL_EVENTS
            || journalVersionBytes(journalVersion) - previous.baseJournalBytes >= MAX_PROJECTION_TAIL_BYTES) {
            this.commitProjection(conversationId, previous.projector, watermarks, journalVersion)
          } else this.advanceProjection(previous, watermarks, journalVersion)
          return receipt
        } catch (error) {
          this.cachedProjection = undefined
          throw error
        }
      })
    })
  }

  read(conversationId: string, afterSeq = 0, limit = 200) {
    return this.eventStore.read(conversationId, afterSeq, limit)
  }

  private readJournalRange(conversationId: string, afterSeq: number, throughSeq: number): AnyConversationEventV2[] {
    const events: AnyConversationEventV2[] = []
    for (let cursor = afterSeq; cursor < throughSeq;) {
      const page = this.eventStore.read(conversationId, cursor, Math.min(2000, throughSeq - cursor))
      if (!page.events.length || page.events[0]?.seq !== cursor + 1) throw new Error('Committed conversation events are missing')
      for (const event of page.events) events.push(event)
      cursor = page.events.at(-1)!.seq
    }
    return events
  }

  list(query: ConversationListQueryV2 = {}): ConversationPageV2 {
    this.ensureProjectionsCurrent()
    const catalog = this.loadCatalog()
    const needle = query.query?.trim().toLocaleLowerCase() ?? ''
    const statuses = typeof query.status === 'string' ? [query.status] : query.status
    let records = catalog.records.filter(record => (
      (!query.workspaceId || record.workspaceId === query.workspaceId)
      && (!statuses || statuses.includes(record.status))
      && (!needle || record.title.toLocaleLowerCase().includes(needle) || record.tags.some(tag => tag.toLocaleLowerCase().includes(needle)))
    ))
    const sort = query.sort ?? 'updated_desc'
    const field = sort.startsWith('created') ? 'createdAt' : 'updatedAt'
    const direction = sort.endsWith('asc') ? 1 : -1
    const queryKey = catalogQueryKey(query, sort)
    const compareValues = (leftValue: number, leftId: string, rightValue: number, rightId: string) => (
      direction * (leftValue - rightValue) || leftId.localeCompare(rightId)
    )
    records = records.sort((left, right) => compareValues(left[field], left.id, right[field], right.id))
    const cursor = decodeCursor(query.cursor, sort, queryKey)
    const eligible = cursor
      ? records.filter(record => compareValues(record[field], record.id, cursor.value, cursor.id) > 0)
      : records
    const limit = Math.min(Math.max(1, query.limit ?? DEFAULT_LIMIT), MAX_LIMIT)
    const conversations = eligible.slice(0, limit).map(clone)
    const last = conversations.at(-1)
    const nextCursor = last && eligible.length > limit
      ? encodeCursor({ version: 2, sort, queryKey, value: last[field], id: last.id })
      : null
    return { conversations, nextCursor, total: records.length }
  }

  projection(conversationId: string): ConversationTranscriptProjectionV2 {
    return this.selectProjection(conversationId, projection => projection)
  }

  /** Select while holding the journal lock, copying only the requested data. */
  selectProjection<T>(conversationId: string, select: (projection: ConversationTranscriptProjectionV2) => T): T {
    this.snapshotPath(conversationId)
    return withFileLockSync(this.projectionLockPath, () =>
      withFileLockSync(join(this.eventsRoot, `.${conversationId}.lock`), () => {
        const watermark = this.ensureProjectionsCurrent(conversationId).conversations[conversationId]
        const state = watermark && this.loadProjection(conversationId, watermark)
        return clone(select(state ? state.projector.projection : this.rebuildLocked(conversationId)))
      }))
  }

  rebuild(conversationId: string): ConversationTranscriptProjectionV2 {
    this.snapshotPath(conversationId)
    return withFileLockSync(this.projectionLockPath, () =>
      withFileLockSync(join(this.eventsRoot, `.${conversationId}.lock`), () => this.rebuildLocked(conversationId)))
  }

  private rebuildLocked(conversationId: string): ConversationTranscriptProjectionV2 {
    this.cachedProjection = undefined
    const events = this.eventStore.readAll(conversationId)
    const projector = createConversationProjector()
    const projection = projector.apply(events)
    this.options.onProjectionReplay?.(events.length, 'full')
    this.commitProjection(conversationId, projector)
    return clone(projection)
  }

  private commitProjection(conversationId: string, projector: ReturnType<typeof createConversationProjector>,
    watermarks = this.loadWatermarks(), journalVersion = this.journalVersion(conversationId)): void {
    this.cachedProjection = undefined
    const { projection, reducer } = projector.snapshot()
    const snapshot: ConversationProjectionSnapshotV2 = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      conversationId,
      throughSeq: projection.throughSeq,
      journalVersion,
      createdAt: this.now(),
      checksum: digest({ projection, reducer }),
      projection,
      reducer,
    }
    atomicJson(this.snapshotPath(conversationId), snapshot)
    if (projection.conversation) this.updateCatalog(projection.conversation, watermarks)
    watermarks.conversations[conversationId] = { throughSeq: projection.throughSeq, journalVersion, baseSeq: projection.throughSeq, snapshotChecksum: snapshot.checksum }
    // Publish the checkpoint only after the snapshot and catalog have been committed.
    atomicJson(this.watermarksPath, watermarks)
    this.cacheProjection(conversationId, projector, watermarks.conversations[conversationId]!, journalVersionBytes(journalVersion))
  }

  private advanceProjection(previous: CachedProjection, watermarks: ProjectionWatermarks, journalVersion: string): void {
    this.cachedProjection = undefined
    const conversationId = previous.conversationId
    const projection = previous.projector.projection
    if (projection.conversation) this.updateCatalog(projection.conversation, watermarks)
    watermarks.conversations[conversationId] = {
      throughSeq: projection.throughSeq, journalVersion, baseSeq: previous.baseSeq,
      snapshotChecksum: previous.snapshotChecksum,
    }
    // The durable journal already contains the tail; the watermark only records its extent.
    atomicJson(this.watermarksPath, watermarks)
    this.cacheProjection(conversationId, previous.projector, watermarks.conversations[conversationId]!, previous.baseJournalBytes)
  }

  private cacheProjection(conversationId: string, projector: ReturnType<typeof createConversationProjector>,
    watermark: ProjectionWatermark, baseJournalBytes: number): CachedProjection {
    this.cachedProjection = {
      conversationId, projector, journalVersion: watermark.journalVersion,
      baseSeq: watermark.baseSeq!, baseJournalBytes, snapshotChecksum: watermark.snapshotChecksum!,
      snapshotVersion: conversationJournalVersion(this.snapshotPath(conversationId)),
    }
    return this.cachedProjection
  }

  private loadProjection(conversationId: string, watermark: ProjectionWatermark): CachedProjection | undefined {
    if (!Number.isSafeInteger(watermark.baseSeq) || watermark.baseSeq! < 0 || watermark.baseSeq! > watermark.throughSeq
      || watermark.throughSeq - watermark.baseSeq! >= MAX_PROJECTION_TAIL_EVENTS
      || typeof watermark.snapshotChecksum !== 'string') return undefined
    const cached = this.cachedProjection
    const path = this.snapshotPath(conversationId)
    try {
      if (cached?.conversationId === conversationId && cached.journalVersion === watermark.journalVersion
        && cached.baseSeq === watermark.baseSeq && cached.snapshotChecksum === watermark.snapshotChecksum
        && cached.projector.projection.throughSeq === watermark.throughSeq
        && cached.snapshotVersion === conversationJournalVersion(path)) return cached
      this.cachedProjection = undefined
      this.options.onRead?.('snapshot', path)
      const snapshot = JSON.parse(readFileSync(path, 'utf8')) as ConversationProjectionSnapshotV2
      if (snapshot.schemaVersion !== SNAPSHOT_SCHEMA_VERSION || snapshot.conversationId !== conversationId
        || !validProjection(snapshot.projection) || !validReducer(snapshot.reducer, snapshot.projection)
        || snapshot.throughSeq !== watermark.baseSeq || snapshot.throughSeq !== snapshot.projection.throughSeq
        || snapshot.checksum !== watermark.snapshotChecksum || snapshot.checksum !== digest({ projection: snapshot.projection, reducer: snapshot.reducer })) return undefined
      const projector = createConversationProjector({ projection: snapshot.projection, reducer: snapshot.reducer })
      const baseJournalBytes = journalVersionBytes(snapshot.journalVersion)
      const tailBytes = journalVersionBytes(watermark.journalVersion) - baseJournalBytes
      if (!Number.isSafeInteger(tailBytes) || tailBytes < 0 || tailBytes >= MAX_PROJECTION_TAIL_BYTES) return undefined
      if (watermark.baseSeq !== watermark.throughSeq) {
        const events = this.readJournalRange(conversationId, watermark.baseSeq!, watermark.throughSeq)
        if (snapshot.projection.conversation && events.some(event => event.profileId !== snapshot.projection.conversation!.profileId)) return undefined
        projector.apply(events)
        this.options.onProjectionReplay?.(events.length, 'delta')
      } else if (snapshot.journalVersion !== watermark.journalVersion) return undefined
      return this.cacheProjection(conversationId, projector, watermark, baseJournalBytes)
    } catch {
      this.cachedProjection = undefined
      return undefined
    }
  }

  rebuildCatalog(): ConversationCatalogV2File {
    return withFileLockSync(this.projectionLockPath, () => this.rebuildCatalogLocked())
  }

  private rebuildCatalogLocked(): ConversationCatalogV2File {
    const records: ConversationRecordV2[] = []
    for (const entry of readdirSync(this.eventsRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      const conversationId = entry.name.slice(0, -'.jsonl'.length)
      const projection = withFileLockSync(join(this.eventsRoot, `.${conversationId}.lock`), () =>
        projectConversationEvents(this.eventStore.readAll(conversationId)))
      if (projection.conversation) records.push(projection.conversation)
    }
    return this.writeCatalog(records)
  }

  private writeCatalog(records: ConversationRecordV2[], recoveryVersions?: Record<string, string>): ConversationCatalogV2File {
    const catalog = { schemaVersion: CATALOG_SCHEMA_VERSION, records, updatedAt: this.now() } satisfies ConversationCatalogV2File
    atomicJson(this.catalogPath, catalog)
    const watermarks = this.loadWatermarks()
    watermarks.catalogChecksum = digest(catalog.records)
    if (recoveryVersions) watermarks.recovery = { versions: recoveryVersions, checksum: digest(recoveryVersions) }
    atomicJson(this.watermarksPath, watermarks)
    return clone(catalog)
  }

  rebuildAllProjections(): { conversations: number; events: number; searchEntries: number } {
    return withFileLockSync(this.projectionLockPath, () => this.rebuildAllProjectionsLocked())
  }

  private rebuildAllProjectionsLocked(): { conversations: number; events: number; searchEntries: number } {
    this.cachedProjection = undefined
    const records: ConversationRecordV2[] = []
    const searchEntries: ConversationSearchIndexEntryV2[] = []
    const watermarks: ProjectionWatermarks = { schemaVersion: 2, catalogChecksum: '', searchIndexChecksum: '', conversations: {} }
    let eventCount = 0
    for (const entry of readdirSync(this.eventsRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      const conversationId = entry.name.slice(0, -'.jsonl'.length)
      const { projection, reducer, journalVersion } = withFileLockSync(join(this.eventsRoot, `.${conversationId}.lock`), () => {
        const projector = createConversationProjector()
        projector.apply(this.eventStore.readAll(conversationId))
        return { ...projector.snapshot(), journalVersion: this.journalVersion(conversationId) }
      })
      eventCount += projection.throughSeq
      const snapshot: ConversationProjectionSnapshotV2 = {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        conversationId,
        throughSeq: projection.throughSeq,
        journalVersion,
        createdAt: this.now(),
        checksum: digest({ projection, reducer }),
        projection,
        reducer,
      }
      watermarks.conversations[conversationId] = { throughSeq: projection.throughSeq, journalVersion, baseSeq: projection.throughSeq, snapshotChecksum: snapshot.checksum }
      atomicJson(this.snapshotPath(conversationId), snapshot)
      if (projection.conversation) records.push(projection.conversation)
      searchEntries.push(...this.searchEntries(projection))
    }
    atomicJson(this.catalogPath, { schemaVersion: CATALOG_SCHEMA_VERSION, records, updatedAt: this.now() } satisfies ConversationCatalogV2File)
    watermarks.catalogChecksum = digest(records)
    const journalVersions = Object.fromEntries(Object.entries(watermarks.conversations).map(([id, value]) => [id, value.journalVersion]))
    this.writeSearchIndex(journalVersions, searchEntries, watermarks)
    atomicJson(this.watermarksPath, watermarks)
    return { conversations: records.length, events: eventCount, searchEntries: searchEntries.length }
  }

  search(request: ConversationSearchQueryV2): ConversationSearchResultV2[] {
    const needle = request.query.trim().toLocaleLowerCase()
    if (!needle) return []
    if (request.from !== undefined && !Number.isFinite(request.from)) throw new Error('Invalid Conversation search start time')
    if (request.to !== undefined && !Number.isFinite(request.to)) throw new Error('Invalid Conversation search end time')
    if (request.from !== undefined && request.to !== undefined && request.from > request.to) {
      throw new Error('Conversation search start time must not be after its end time')
    }
    const allowedKinds = request.kinds?.length ? new Set(request.kinds) : undefined
    const limit = Math.min(Math.max(1, request.limit ?? 50), 200)
    return withFileLockSync(this.projectionLockPath, () => {
      return this.loadCurrentSearchEntries()
        .filter(entry => entry.text.includes(needle)
          && (!request.workspaceId || entry.workspaceId === request.workspaceId)
          && (request.from === undefined || entry.occurredAt >= request.from)
          && (request.to === undefined || entry.occurredAt <= request.to)
          && (!allowedKinds || allowedKinds.has(entry.kind)))
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .slice(0, limit)
        .map(({ text: _text, ...entry }) => clone(entry))
    })
  }

  recoverInterruptedConversations(): ConversationRepositoryRecoveryReceiptV2 {
    return withFileLockSync(this.projectionLockPath, () => this.recoverInterruptedConversationsLocked())
  }

  /** Called only by a process that owns this conversation's runtime lease. */
  recoverInterruptedConversation(conversationId: string): void {
    this.snapshotPath(conversationId)
    withFileLockSync(this.projectionLockPath, () =>
      withFileLockSync(join(this.eventsRoot, `.${conversationId}.lock`), () => {
        const receipt: ConversationRepositoryRecoveryReceiptV2 = {
          repairedJournals: [], interruptedRuns: 0, interruptedItems: 0, recoveredConversations: [],
        }
        this.recoverConversation(conversationId, receipt)
      }))
  }

  private recoverInterruptedConversationsLocked(): ConversationRepositoryRecoveryReceiptV2 {
    const receipt: ConversationRepositoryRecoveryReceiptV2 = {
      repairedJournals: [], interruptedRuns: 0, interruptedItems: 0, recoveredConversations: [],
    }
    const watermarks = this.loadWatermarks()
    const previous = watermarks.recovery
    const verified = previous?.versions && typeof previous.versions === 'object' && !Array.isArray(previous.versions)
      && previous.checksum === digest(previous.versions) ? previous.versions : undefined
    const catalog = verified ? this.readCatalog(watermarks.catalogChecksum) : undefined
    const knownRecords = new Map(catalog?.records.map(record => [record.id, record]))
    const records: ConversationRecordV2[] = []
    const versions: Record<string, string> = Object.create(null)
    for (const conversationId of this.journalIds()) {
      this.snapshotPath(conversationId)
      withFileLockSync(join(this.eventsRoot, `.${conversationId}.lock`), () => {
        const known = knownRecords.get(conversationId)
        const checkedVersion = known && verified && Object.hasOwn(verified, conversationId)
          ? verified[conversationId] : undefined
        const journalVersion = this.journalVersion(conversationId)
        const reusable = known && checkedVersion === journalVersion
        // A checkpoint can skip replay only while the verified journal is unchanged.
        // The journal lock also covers the full recovery and the version published for it.
        const record = reusable ? known : this.recoverConversation(conversationId, receipt)
        if (!record) return
        records.push(record)
        versions[conversationId] = reusable ? journalVersion : this.journalVersion(conversationId)
      })
    }
    this.writeCatalog(records, versions)
    return receipt
  }

  private recoverConversation(conversationId: string, receipt: ConversationRepositoryRecoveryReceiptV2): ConversationRecordV2 | undefined {
    const { recovery, events } = this.eventStore.recoverAndRead(conversationId)
    if (recovery.repaired) receipt.repairedJournals.push(conversationId)
    const projection = projectConversationEvents(events)
    if (!projection.conversation) return undefined
    const activeRuns = projection.runs.filter(run => ['pending', 'running', 'waiting', 'stopping'].includes(run.status))
    const activeItems = projection.items.filter(item => ['pending', 'running'].includes(item.status))
    const activeAnswers = projection.turns.filter(turn => turn.role === 'assistant' && turn.status === 'started')
    if (!recovery.repaired && activeRuns.length === 0 && activeItems.length === 0 && activeAnswers.length === 0) {
      return projection.conversation
    }
    const at = this.now()
    const reason = recovery.repaired ? 'Conversation journal tail was repaired after an interrupted write.' : 'Conversation runtime stopped before active work completed.'
    const inputs: AnyAppendConversationEventV2Input[] = [{
      eventId: recoveryEventId('recovery-detected', conversationId, projection.throughSeq),
      profileId: projection.conversation.profileId,
      conversationId,
      workspaceId: projection.conversation.workspaceId ?? undefined,
      source: 'recovery',
      provenance: 'restored',
      type: 'recovery.detected',
      at,
      payload: {
        reason,
        throughSeq: recovery.throughSeq,
        preservedCorruptCopy: recovery.corruptCopyPath ? recovery.corruptCopyPath.split(/[\\/]/u).at(-1) : undefined,
      },
    }]
    for (const run of activeRuns) {
      inputs.push({
        eventId: recoveryEventId('run-recovered', conversationId, run.id, projection.throughSeq),
        profileId: projection.conversation.profileId,
        conversationId,
        workspaceId: projection.conversation.workspaceId ?? undefined,
        runId: run.id,
        source: 'recovery',
        provenance: 'restored',
        type: 'run.recovered',
        at,
        payload: { reason, recoveredAt: at },
      })
    }
    for (const item of activeItems) {
      if (item.kind === 'approval') {
        inputs.push({
          eventId: recoveryEventId('approval-cancelled', conversationId, item.payload.requestId, projection.throughSeq),
          profileId: projection.conversation.profileId,
          conversationId,
          workspaceId: projection.conversation.workspaceId ?? undefined,
          runId: item.runId,
          turnId: item.turnId,
          itemId: item.id,
          source: 'recovery',
          provenance: 'restored',
          type: 'approval.cancelled',
          at,
          payload: { requestId: item.payload.requestId, reason: 'Pending approval was cancelled because the previous runtime stopped.' },
        })
        continue
      }
      inputs.push({
        eventId: recoveryEventId('item-recovered', conversationId, item.id, projection.throughSeq),
        profileId: projection.conversation.profileId,
        conversationId,
        workspaceId: projection.conversation.workspaceId ?? undefined,
        runId: item.runId,
        turnId: item.turnId,
        itemId: item.id,
        source: 'recovery',
        provenance: 'restored',
        type: 'item.completed',
        at,
        payload: { status: 'interrupted', completedAt: at },
      })
    }
    for (const turn of activeAnswers) {
      inputs.push({
        eventId: recoveryEventId('turn-recovered', conversationId, turn.id, projection.throughSeq),
        profileId: projection.conversation.profileId,
        conversationId,
        workspaceId: projection.conversation.workspaceId ?? undefined,
        runId: turn.runId,
        turnId: turn.id,
        source: 'recovery',
        provenance: 'restored',
        type: 'turn.completed',
        at,
        payload: { interrupted: true, completedAt: at },
      })
    }
    inputs.push({
      eventId: recoveryEventId('recovery-applied', conversationId, projection.throughSeq),
      profileId: projection.conversation.profileId,
      conversationId,
      workspaceId: projection.conversation.workspaceId ?? undefined,
      source: 'recovery',
      provenance: 'restored',
      type: 'recovery.applied',
      at,
      payload: { reason, throughSeq: recovery.throughSeq },
    })
    this.append(inputs)
    const recovered = this.selectProjection(conversationId, value => value.conversation!)
    receipt.interruptedRuns += activeRuns.length
    receipt.interruptedItems += activeItems.length
    receipt.recoveredConversations.push(conversationId)
    return recovered
  }

  private readCatalog(catalogChecksum: string): ConversationCatalogV2File | undefined {
    if (!existsSync(this.catalogPath)) return undefined
    try {
      this.options.onRead?.('catalog', this.catalogPath)
      const value: unknown = JSON.parse(readFileSync(this.catalogPath, 'utf8'))
      if (validCatalog(value) && digest(value.records) === catalogChecksum) return value
    } catch {}
  }

  private loadCatalog(catalogChecksum = this.loadWatermarks().catalogChecksum): ConversationCatalogV2File {
    return this.readCatalog(catalogChecksum) ?? this.rebuildCatalog()
  }

  private journalVersion(conversationId: string): string {
    try {
      const info = statSync(join(this.eventsRoot, `${conversationId}.jsonl`), { bigint: true })
      return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
      throw error
    }
  }

  private loadWatermarks(): ProjectionWatermarks {
    try {
      const value = JSON.parse(readFileSync(this.watermarksPath, 'utf8')) as ProjectionWatermarks
      if (value?.schemaVersion === 2 && typeof value.catalogChecksum === 'string'
        && typeof value.searchIndexChecksum === 'string' && value.conversations && typeof value.conversations === 'object'
        && !Array.isArray(value.conversations)
        && Object.values(value.conversations).every(entry => entry && Number.isSafeInteger(entry.throughSeq)
          && entry.throughSeq >= 0 && typeof entry.journalVersion === 'string')) return value
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return { schemaVersion: 2, catalogChecksum: '', searchIndexChecksum: '', conversations: {} }
  }

  private ensureProjectionsCurrent(conversationId?: string): ProjectionWatermarks {
    return withFileLockSync(this.projectionLockPath, () => {
      let watermarks = this.loadWatermarks()
      const ids = conversationId === undefined ? this.journalIds() : [conversationId]
      for (const id of ids) {
        this.snapshotPath(id)
        if (watermarks.conversations[id]?.journalVersion === this.journalVersion(id)) continue
        try {
          this.rebuild(id)
          watermarks = this.loadWatermarks()
        } catch (error) {
          if (conversationId !== undefined) throw error
          // Auto-repair a torn tail on another conversation's journal during global list/search scans
          // rather than allowing a single unrecovered journal to block the entire repository.
          try {
            withFileLockSync(join(this.eventsRoot, `.${id}.lock`), () => {
              this.eventStore.recoverAndRead(id)
              this.rebuildLocked(id)
            })
            watermarks = this.loadWatermarks()
          } catch {
            // Isolate persistently unreadable foreign journals during global scans.
          }
        }
      }
      return watermarks
    })
  }

  private journalIds(): string[] {
    return readdirSync(this.eventsRoot, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map(entry => entry.name.slice(0, -'.jsonl'.length))
  }

  private updateCatalog(record: ConversationRecordV2, watermarks: ProjectionWatermarks): void {
    const catalog = this.loadCatalog(watermarks.catalogChecksum)
    const index = catalog.records.findIndex(candidate => candidate.id === record.id)
    if (index >= 0) catalog.records[index] = clone(record)
    else catalog.records.push(clone(record))
    catalog.updatedAt = this.now()
    atomicJson(this.catalogPath, catalog)
    watermarks.catalogChecksum = digest(catalog.records)
  }

  private loadSearchIndex(checksum: string): ConversationSearchIndexV2File | undefined {
    if (!checksum) return undefined
    try {
      this.options.onRead?.('search-index', this.searchIndexPath)
      const value: unknown = JSON.parse(readFileSync(this.searchIndexPath, 'utf8'))
      if (validSearchIndex(value) && digest({ journalVersions: value.journalVersions, entries: value.entries }) === checksum) return value
    } catch {}
  }

  private loadCurrentSearchEntries(): ConversationSearchIndexEntryV2[] {
    const watermarks = this.ensureProjectionsCurrent()
    const ids = this.journalIds().filter(id => Object.hasOwn(watermarks.conversations, id))
    const journalVersions = Object.fromEntries(ids.map(id => [id, watermarks.conversations[id]!.journalVersion]))
    const cached = this.loadSearchIndex(watermarks.searchIndexChecksum)
    const changed = ids.filter(id => cached?.journalVersions[id] !== journalVersions[id])
    if (cached && changed.length === 0 && Object.keys(cached.journalVersions).length === ids.length) return cached.entries

    const stableIds = new Set(ids)
    const changedIds = new Set(changed)
    const entries = cached?.entries.filter(entry => stableIds.has(entry.conversationId) && !changedIds.has(entry.conversationId)) ?? []
    for (const id of changed) {
      const searched = this.selectProjection(id, projection => this.searchEntries(projection))
      for (const entry of searched) entries.push(entry)
    }
    const current = this.loadWatermarks()
    this.writeSearchIndex(journalVersions, entries, current)
    atomicJson(this.watermarksPath, current)
    return entries
  }

  private writeSearchIndex(journalVersions: Record<string, string>, entries: ConversationSearchIndexEntryV2[], watermarks: ProjectionWatermarks): void {
    atomicJson(this.searchIndexPath, { schemaVersion: SEARCH_INDEX_SCHEMA_VERSION, journalVersions, entries, updatedAt: this.now() } satisfies ConversationSearchIndexV2File)
    watermarks.searchIndexChecksum = digest({ journalVersions, entries })
  }

  private searchEntries(projection: ConversationTranscriptProjectionV2): ConversationSearchIndexEntryV2[] {
    const conversation = projection.conversation
    if (!conversation || conversation.status === 'archived') return []
    const entries: ConversationSearchIndexEntryV2[] = [{
      conversationId: conversation.id,
      kind: 'title',
      title: conversation.title,
      excerpt: conversation.title,
      text: conversation.title.toLocaleLowerCase(),
      workspaceId: conversation.workspaceId,
      occurredAt: conversation.updatedAt,
      updatedAt: conversation.updatedAt,
    }]
    for (const item of projection.items) {
      if (item.status === 'redacted') continue
      let text = ''
      let kind: ConversationSearchResultV2['kind'] = 'message'
      if (item.kind === 'user_message' || item.kind === 'assistant_message') text = item.payload.text
      else if (item.kind === 'tool_call') { text = `${item.payload.toolName} ${JSON.stringify(item.payload.arguments)} ${JSON.stringify(item.payload.pathRefs ?? [])}`; kind = 'tool' }
      else if (item.kind === 'tool_result') { text = `${item.payload.toolName} ${item.payload.output} ${JSON.stringify(item.payload.pathRefs ?? [])}`; kind = 'tool' }
      else if (item.kind === 'file_change') { text = JSON.stringify(item.payload.path); kind = 'tool' }
      else if (item.kind === 'artifact') { text = `${item.payload.name} ${JSON.stringify(item.payload.path ?? '')}`; kind = 'artifact' }
      else if (item.kind === 'command_execution') { text = `${item.payload.command} ${item.payload.output ?? ''} ${JSON.stringify(item.payload.cwd ?? '')}`; kind = 'command' }
      if (!text) continue
      entries.push({
        conversationId: conversation.id,
        itemId: item.id,
        kind,
        title: conversation.title,
        excerpt: text.slice(0, 240),
        text: text.toLocaleLowerCase(),
        workspaceId: conversation.workspaceId,
        occurredAt: item.updatedAt,
        updatedAt: item.updatedAt,
      })
    }
    return entries
  }

  private snapshotPath(conversationId: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(conversationId)) throw new Error('Invalid conversation identity')
    return join(this.snapshotsRoot, `${conversationId}.json`)
  }
}
