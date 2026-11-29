import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, type BigIntStats } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ConversationInteractionState } from './types'

function syncFile(handle: number): void {
  try { fsyncSync(handle) } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
  }
}

const INTERACTION_SCHEMA_VERSION = 1 as const
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u

interface ConversationInteractionFileV2 {
  schemaVersion: typeof INTERACTION_SCHEMA_VERSION
  profileId: string
  conversationId: string
  updatedAt: number
  state: ConversationInteractionState
}

function assertId(label: string, value: string): string {
  if (!SAFE_ID_PATTERN.test(value)) throw new Error(`Invalid ${label}`)
  return value
}

function emptyState(): ConversationInteractionState {
  return { queuedInputs: [], draft: { text: '' }, pendingSteering: [], pendingApprovals: [] }
}

function durableJson(path: string, value: unknown): BigIntStats | undefined {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  const handle = openSync(temporary, 'r')
  let file: BigIntStats | undefined
  try {
    syncFile(handle)
    // Capture the inode we wrote, even if another writer later replaces the path.
    try { file = fstatSync(handle, { bigint: true }) } catch {}
  } finally {
    closeSync(handle)
  }
  renameSync(temporary, path)
  return file
}

function stillPublished(path: string, saved: BigIntStats): boolean {
  if (saved.ino === 0n) return false
  try {
    const current = lstatSync(path, { bigint: true })
    return current.isFile() && current.ino === saved.ino && current.dev === saved.dev
      && current.size === saved.size && current.mtimeNs === saved.mtimeNs && current.birthtimeNs === saved.birthtimeNs
  } catch {
    return false
  }
}

function recoverableState(value: ConversationInteractionState): ConversationInteractionState {
  return {
    queuedInputs: value.queuedInputs.map(input => structuredClone(input)),
    draft: structuredClone(value.draft),
    pendingSteering: value.pendingSteering.map(input => structuredClone(input)),
    pendingApprovals: [],
    workflow: value.workflow ? structuredClone(value.workflow) : undefined,
  }
}

export class ConversationInteractionStoreV2 {
  private readonly root: string
  private lastSave?: { conversationId: string; state: ConversationInteractionState; file: BigIntStats }

  constructor(
    root: string,
    private readonly profileId: string,
    private readonly now: () => number = Date.now,
  ) {
    this.root = resolve(root)
    assertId('profile identity', profileId)
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
  }

  load(conversationId: string): ConversationInteractionState {
    const path = this.pathFor(conversationId)
    if (!existsSync(path)) return emptyState()
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<ConversationInteractionFileV2>
    if (parsed.schemaVersion !== INTERACTION_SCHEMA_VERSION
      || parsed.profileId !== this.profileId
      || parsed.conversationId !== conversationId
      || !parsed.state
      || !Array.isArray(parsed.state.queuedInputs)
      || !parsed.state.draft
      || !Array.isArray(parsed.state.pendingSteering)) throw new Error('Invalid Conversation V2 interaction state')
    return recoverableState(parsed.state)
  }

  save(conversationId: string, state: ConversationInteractionState): void {
    const path = this.pathFor(conversationId)
    const next = recoverableState(state)
    const previous = this.lastSave
    if (previous?.conversationId === conversationId && isDeepStrictEqual(previous.state, next)
      && stillPublished(path, previous.file)) return

    const file = durableJson(path, {
      schemaVersion: INTERACTION_SCHEMA_VERSION,
      profileId: this.profileId,
      conversationId,
      updatedAt: this.now(),
      state: next,
    } satisfies ConversationInteractionFileV2)
    this.lastSave = file && { conversationId, state: next, file }
  }

  private pathFor(conversationId: string): string {
    return join(this.root, `${assertId('conversation identity', conversationId)}.json`)
  }
}
