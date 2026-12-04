import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  promises as fsPromises,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ToolCall, ToolOutputSource, ToolResult } from '@fluxos/contracts/agentTypes'

export type ToolOutputSourceRef = ToolOutputSource & {
  spillPath?: string
  truncated?: boolean
}

type StoredOutput = {
  text?: string
  spillPath?: string
  call: ToolCall
  scope: string
  weight: number
  source: ToolOutputSourceRef
}

interface PersistedOutputEnvelope {
  version: 1
  id: string
  scope: string
  createdAt: number
  expiresAt: number
  call: ToolCall
  source: ToolOutputSourceRef
  text?: string
  spillPath?: string
}

const SAFE_OUTPUT_ID_RE = /^output-[a-f0-9-]{8,64}$/i
const SESSION_BUCKET_RE = /^[a-f0-9]{16}$/
const SPILL_SESSION_DIR_RE = /^session-[a-f0-9]{12}$/
const DEFAULT_DISK_TTL_MS = 24 * 60 * 60_000
export const SPILL_GC_MAX_AGE_MS = 7 * 24 * 60 * 60_000
export const MAX_SPILL_FILE_BYTES = 64 * 1024 * 1024
export const MAX_DISK_FILES_PER_SESSION = 64
export const MAX_TOTAL_SESSION_BUCKETS = 32
const MIN_DISK_SPILL_CHARS = 4_096

const gcScheduledRoots = new Set<string>()

export function getFluxOsSpillRoot(): string {
  return join(tmpdir(), 'fluxos-spill')
}

function canonicalizeWithExistingAncestor(inputPath: string): string {
  let cursor = resolve(inputPath)
  const missing: string[] = []
  for (;;) {
    try {
      const real = realpathSync.native(cursor)
      const resolved = missing.length > 0 ? resolve(real, ...missing) : real
      return process.platform === 'darwin' ? resolved.normalize('NFC') : resolved
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return process.platform === 'darwin' ? cursor.normalize('NFC') : cursor
      }
      const parent = dirname(cursor)
      if (parent === cursor) {
        const fallback = resolve(cursor, ...missing)
        return process.platform === 'darwin' ? fallback.normalize('NFC') : fallback
      }
      missing.unshift(basename(cursor))
      cursor = parent
    }
  }
}

export function isFluxOsSpillPath(candidatePath: string, customSpillRoot?: string): boolean {
  if (typeof candidatePath !== 'string' || !candidatePath.trim() || candidatePath.includes('\0')) {
    return false
  }
  const trimmed = candidatePath.trim()
  if (!isAbsolute(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return false
  }
  try {
    const rootRaw = customSpillRoot ?? getFluxOsSpillRoot()
    const canonicalRoot = canonicalizeWithExistingAncestor(rootRaw)
    const resolvedCandidate = resolve(trimmed)

    // Reject symlinks whose target escapes the spill root
    if (existsSync(resolvedCandidate)) {
      const lst = lstatSync(resolvedCandidate)
      if (lst.isSymbolicLink()) {
        const realTarget = realpathSync.native(resolvedCandidate)
        const normalizedTarget = process.platform === 'darwin' ? realTarget.normalize('NFC') : realTarget
        const relTarget = relative(canonicalRoot, normalizedTarget)
        if (!relTarget || isAbsolute(relTarget) || relTarget === '..' || relTarget.startsWith(`..${sep}`)) {
          return false
        }
      }
    }

    const canonicalCandidate = canonicalizeWithExistingAncestor(resolvedCandidate)
    const rel = process.platform === 'win32'
      ? relative(canonicalRoot.toLowerCase(), canonicalCandidate.toLowerCase())
      : relative(canonicalRoot, canonicalCandidate)
    return rel === ''
      || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
  } catch {
    return false
  }
}

export function resolveSessionSpillBucket(sessionId?: string): string {
  return createHash('sha256').update(sessionId || 'default').digest('hex').slice(0, 16)
}

export function resolveSessionSpillShortHash(sessionId?: string): string {
  return createHash('sha256').update(sessionId || 'default').digest('hex').slice(0, 12)
}

function sanitizeSpillSegment(raw: string | undefined, fallback: string, maxLen = 48): string {
  const cleaned = String(raw ?? '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, maxLen)
  return cleaned || fallback
}

export async function pruneExpiredFluxOsSpillDirs(
  spillRoot = getFluxOsSpillRoot(),
  maxAgeMs = SPILL_GC_MAX_AGE_MS,
  now = Date.now(),
): Promise<number> {
  try {
    const entries = await fsPromises.readdir(spillRoot, { withFileTypes: true })
    let removed = 0
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === 'envelopes') {
        const envelopesRoot = join(spillRoot, entry.name)
        try {
          const buckets = await fsPromises.readdir(envelopesRoot, { withFileTypes: true })
          for (const bucket of buckets) {
            if (!bucket.isDirectory() || !SESSION_BUCKET_RE.test(bucket.name)) continue
            const bucketPath = join(envelopesRoot, bucket.name)
            try {
              const bst = await fsPromises.stat(bucketPath)
              let newestMs = bst.mtimeMs
              for (const child of await fsPromises.readdir(bucketPath)) {
                try {
                  const cst = await fsPromises.stat(join(bucketPath, child))
                  if (cst.mtimeMs > newestMs) newestMs = cst.mtimeMs
                } catch {}
              }
              if (now - newestMs > maxAgeMs) {
                await fsPromises.rm(bucketPath, { recursive: true, force: true })
                removed += 1
              }
            } catch {}
          }
        } catch {}
        continue
      }
      if (!SPILL_SESSION_DIR_RE.test(entry.name)) continue
      const fullPath = join(spillRoot, entry.name)
      try {
        const st = await fsPromises.stat(fullPath)
        let newestMs = st.mtimeMs
        const children = await fsPromises.readdir(fullPath)
        for (const child of children) {
          try {
            const childStat = await fsPromises.stat(join(fullPath, child))
            if (childStat.mtimeMs > newestMs) newestMs = childStat.mtimeMs
          } catch {
            // Ignore concurrent file removal
          }
        }
        if (now - newestMs > maxAgeMs) {
          await fsPromises.rm(fullPath, { recursive: true, force: true })
          removed += 1
        }
      } catch {
        // Ignore cleanup race
      }
    }
    return removed
  } catch {
    return 0
  }
}

function scheduleAsyncSpillGcOnce(spillRoot: string, maxAgeMs: number): void {
  if (gcScheduledRoots.has(spillRoot)) return
  gcScheduledRoots.add(spillRoot)
  queueMicrotask(() => {
    void pruneExpiredFluxOsSpillDirs(spillRoot, maxAgeMs).catch(() => undefined)
  })
}

export class ToolOutputReadError extends Error {
  constructor(readonly errorKind: NonNullable<ToolResult['errorKind']>, message: string) { super(message) }
}

export interface ToolOutputStoreLimits {
  entries: number
  sourceChars: number
  totalChars: number
  ttlMs: number
  storageDir?: string
  diskTtlMs?: number
  spillRootDir?: string
  enableDiskSpill?: boolean
  maxSpillBytes?: number
  spillGcMaxAgeMs?: number
}

const DEFAULT_STORE_LIMITS: ToolOutputStoreLimits = {
  entries: 32,
  sourceChars: 1_000_000,
  totalChars: 4_000_000,
  ttlMs: 10 * 60_000,
  spillRootDir: getFluxOsSpillRoot(),
  enableDiskSpill: true,
  maxSpillBytes: MAX_SPILL_FILE_BYTES,
}

/**
 * Bounded in-memory LRU cache with real atomic `.log` disk spill (`SPEC-20`)
 * under `<os.tmpdir()>/fluxos-spill/session-<hash>/<callId>-<safeTool>.log`
 * (up to 64 MiB per output, `0o700` dir / `0o600` file, async >7-day GC).
 */
export class ToolOutputStore {
  private readonly entries = new Map<string, StoredOutput>()
  private readonly spilledMeta = new Map<string, StoredOutput>()
  private chars = 0
  private readonly storageDir?: string
  private readonly diskTtlMs: number
  private readonly spillRootDir?: string
  private readonly maxSpillBytes: number
  private readonly spillGcMaxAgeMs: number

  static getSpillRootDir(): string {
    return getFluxOsSpillRoot()
  }

  static isSpillPath(candidatePath: string, customSpillRoot?: string): boolean {
    return isFluxOsSpillPath(candidatePath, customSpillRoot)
  }

  constructor(private readonly limits: ToolOutputStoreLimits = DEFAULT_STORE_LIMITS) {
    const numeric = [limits.entries, limits.sourceChars, limits.totalChars, limits.ttlMs]
    if (!numeric.every(value => Number.isSafeInteger(value) && value > 0)) {
      throw new Error('Output source budgets must be positive safe integers')
    }
    this.diskTtlMs = limits.diskTtlMs ?? Math.max(limits.ttlMs, DEFAULT_DISK_TTL_MS)
    const spillEnabled = limits.enableDiskSpill === true || Boolean(limits.spillRootDir)
    this.spillRootDir = spillEnabled ? (limits.spillRootDir ?? getFluxOsSpillRoot()) : undefined
    this.storageDir = limits.storageDir ?? (this.spillRootDir ? join(this.spillRootDir, 'envelopes') : undefined)
    this.maxSpillBytes = limits.maxSpillBytes ?? MAX_SPILL_FILE_BYTES
    this.spillGcMaxAgeMs = limits.spillGcMaxAgeMs ?? SPILL_GC_MAX_AGE_MS
    if (this.spillRootDir) {
      scheduleAsyncSpillGcOnce(this.spillRootDir, this.spillGcMaxAgeMs)
    }
  }

  getSpillRootDir(): string {
    return this.spillRootDir ?? getFluxOsSpillRoot()
  }

  isSpillPath(candidatePath: string): boolean {
    return isFluxOsSpillPath(candidatePath, this.spillRootDir)
  }

  clear(): void {
    this.entries.clear()
    this.spilledMeta.clear()
    this.chars = 0
  }

  private remove(id: string): void {
    const entry = this.entries.get(id)
    if (entry) {
      this.chars -= entry.weight
      if (entry.spillPath) {
        this.spilledMeta.set(id, { ...entry, text: undefined, weight: 0 })
      }
    }
    this.entries.delete(id)
  }

  private expire(): void {
    const now = Date.now()
    for (const [id, entry] of this.entries) {
      if (entry.source.expiresAt <= now) {
        this.chars -= entry.weight
        this.entries.delete(id)
        this.spilledMeta.delete(id)
      }
    }
    for (const [id, meta] of this.spilledMeta) {
      if (meta.source.expiresAt <= now) {
        this.spilledMeta.delete(id)
      }
    }
  }

  private writeAtomicSpillLog(text: string, call: ToolCall, scope: string, sourceId: string): string | undefined {
    if (!this.spillRootDir) return undefined
    try {
      const sessionHash = resolveSessionSpillShortHash(scope)
      const sessionDir = join(this.spillRootDir, `session-${sessionHash}`)
      mkdirSync(this.spillRootDir, { recursive: true, mode: 0o700 })
      mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') {
        try { chmodSync(sessionDir, 0o700) } catch {}
      }
      const safeCallId = sanitizeSpillSegment(call.id, sourceId.slice(0, 16))
      const safeTool = sanitizeSpillSegment(call.name, 'tool')
      const baseFileName = `${safeCallId}-${safeTool}.log`
      let targetPath = join(sessionDir, baseFileName)
      if (existsSync(targetPath)) {
        targetPath = join(sessionDir, `${safeCallId}-${sourceId.slice(7, 15)}-${safeTool}.log`)
      }
      const tempPath = join(sessionDir, `.${safeCallId}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`)
      writeFileSync(tempPath, text, { encoding: 'utf8', mode: 0o600 })
      if (process.platform !== 'win32') {
        try { chmodSync(tempPath, 0o600) } catch {}
      }
      renameSync(tempPath, targetPath)
      return targetPath
    } catch {
      return undefined
    }
  }

  private persistToDisk(entry: StoredOutput): void {
    const charLength = entry.text?.length ?? entry.source.totalChars
    if (!this.storageDir || charLength < MIN_DISK_SPILL_CHARS) return
    if (!entry.spillPath && typeof entry.text !== 'string') return
    if (!SAFE_OUTPUT_ID_RE.test(entry.source.id)) return
    try {
      const sessionBucket = resolveSessionSpillBucket(entry.scope)
      const bucketDir = join(this.storageDir, sessionBucket)
      mkdirSync(this.storageDir, { recursive: true, mode: 0o700 })
      mkdirSync(bucketDir, { recursive: true, mode: 0o700 })
      const now = Date.now()
      const diskExpiresAt = entry.source.expiresAt
      const envelope: PersistedOutputEnvelope = {
        version: 1,
        id: entry.source.id,
        scope: entry.scope,
        createdAt: now,
        expiresAt: diskExpiresAt,
        call: entry.call,
        source: { ...entry.source, expiresAt: diskExpiresAt },
        ...(entry.spillPath ? { spillPath: entry.spillPath } : { text: entry.text }),
      }
      const targetPath = join(bucketDir, `${entry.source.id}.json`)
      const tempPath = join(bucketDir, `.${entry.source.id}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`)
      writeFileSync(tempPath, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 })
      renameSync(tempPath, targetPath)
      this.pruneSessionBucket(bucketDir, now)
      this.pruneSessionBuckets(now, sessionBucket)
    } catch {
      // Disk spillover is best-effort enhancement over bounded memory store
    }
  }

  private loadFromDisk(id: string, scope: string): (StoredOutput & { text: string }) | undefined {
    const spilled = this.spilledMeta.get(id)
    if (spilled && spilled.scope === scope && spilled.spillPath && existsSync(spilled.spillPath)) {
      if (spilled.source.expiresAt <= Date.now()) {
        this.spilledMeta.delete(id)
        return undefined
      }
      try {
        const text = readFileSync(spilled.spillPath, 'utf8')
        return { ...spilled, text }
      } catch {
        // Fall through to envelope store if present
      }
    }

    if (!this.storageDir || !SAFE_OUTPUT_ID_RE.test(id)) return undefined
    const sessionBucket = resolveSessionSpillBucket(scope)
    const filePath = join(this.storageDir, sessionBucket, `${id}.json`)
    if (!existsSync(filePath)) return undefined
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedOutputEnvelope>
      if (raw.version !== 1 || raw.id !== id || raw.scope !== scope || !raw.call || !raw.source) {
        return undefined
      }
      if (typeof raw.expiresAt === 'number' && raw.expiresAt <= Date.now()) {
        try { rmSync(filePath, { force: true }) } catch {}
        return undefined
      }
      let resolvedText: string | undefined = typeof raw.text === 'string' ? raw.text : undefined
      const resolvedSpillPath = typeof raw.spillPath === 'string'
        ? raw.spillPath
        : raw.source.spillPath
      if (resolvedText === undefined && resolvedSpillPath && this.isSpillPath(resolvedSpillPath) && existsSync(resolvedSpillPath)) {
        resolvedText = readFileSync(resolvedSpillPath, 'utf8')
      }
      if (typeof resolvedText !== 'string') {
        return undefined
      }
      const weight = resolvedText.length + JSON.stringify(raw.call).length
      const restored: StoredOutput & { text: string } = {
        text: resolvedText,
        ...(resolvedSpillPath ? { spillPath: resolvedSpillPath } : {}),
        call: structuredClone(raw.call),
        scope: raw.scope,
        weight,
        source: { ...raw.source },
      }
      if (weight <= this.limits.sourceChars && weight <= this.limits.totalChars) {
        while (this.entries.size >= this.limits.entries || this.chars + weight > this.limits.totalChars) {
          this.remove(this.entries.keys().next().value!)
        }
        this.entries.set(id, restored)
        this.chars += weight
      }
      return restored
    } catch {
      return undefined
    }
  }

  private pruneSessionBucket(bucketDir: string, now: number): void {
    if (!existsSync(bucketDir)) return
    try {
      const files = readdirSync(bucketDir)
        .filter(name => name.startsWith('output-') && name.endsWith('.json'))
        .map(name => {
          const full = join(bucketDir, name)
          const st = statSync(full)
          return { full, mtimeMs: st.mtimeMs }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
      for (const [idx, item] of files.entries()) {
        if (idx >= MAX_DISK_FILES_PER_SESSION || now - item.mtimeMs > this.diskTtlMs) {
          try { rmSync(item.full, { force: true }) } catch {}
        }
      }
    } catch {
      // Ignore cleanup race
    }
  }

  private pruneSessionBuckets(now: number, activeBucket: string): void {
    if (!this.storageDir || !existsSync(this.storageDir)) return
    try {
      const dirents = readdirSync(this.storageDir, { withFileTypes: true })
      const buckets: Array<{ name: string; full: string; lastActiveMs: number; fileCount: number }> = []
      for (const entry of dirents) {
        const full = join(this.storageDir, entry.name)
        if (entry.isFile() && entry.name.startsWith('output-') && entry.name.endsWith('.json')) {
          try {
            if (now - statSync(full).mtimeMs > this.diskTtlMs) rmSync(full, { force: true })
          } catch {}
          continue
        }
        if (!entry.isDirectory() || !SESSION_BUCKET_RE.test(entry.name)) continue
        let lastActiveMs = 0
        let fileCount = 0
        try {
          lastActiveMs = statSync(full).mtimeMs
          for (const child of readdirSync(full)) {
            if (!child.startsWith('output-') || !child.endsWith('.json')) continue
            fileCount += 1
            const childMtime = statSync(join(full, child)).mtimeMs
            if (childMtime > lastActiveMs) lastActiveMs = childMtime
          }
        } catch {
          continue
        }
        buckets.push({ name: entry.name, full, lastActiveMs, fileCount })
      }

      const surviving: typeof buckets = []
      for (const bucket of buckets) {
        if (bucket.name !== activeBucket && (bucket.fileCount === 0 || now - bucket.lastActiveMs > this.diskTtlMs)) {
          try { rmSync(bucket.full, { recursive: true, force: true }) } catch {}
        } else {
          surviving.push(bucket)
        }
      }

      if (surviving.length > MAX_TOTAL_SESSION_BUCKETS) {
        const evictable = surviving
          .filter(bucket => bucket.name !== activeBucket)
          .sort((a, b) => a.lastActiveMs - b.lastActiveMs)
        const excess = surviving.length - MAX_TOTAL_SESSION_BUCKETS
        for (let i = 0; i < excess && i < evictable.length; i += 1) {
          try { rmSync(evictable[i]!.full, { recursive: true, force: true }) } catch {}
        }
      }
    } catch {
      // Ignore cleanup race
    }
  }

  save(text: string, call: ToolCall, scope: string): ToolOutputSourceRef | undefined {
    this.expire()
    const callWeight = JSON.stringify(call).length
    const weight = text.length + callWeight
    const fitsInMemory = weight <= this.limits.sourceChars && weight <= this.limits.totalChars

    if (!this.spillRootDir && !fitsInMemory) {
      return undefined
    }
    if (this.spillRootDir) {
      const byteLength = Buffer.byteLength(text, 'utf8')
      if (byteLength > this.maxSpillBytes) {
        return undefined
      }
    }

    const id = `output-${randomUUID()}`
    const spillPath = this.writeAtomicSpillLog(text, call, scope, id)
    if (!fitsInMemory && !spillPath) {
      return undefined
    }

    const effectiveTtl = this.storageDir && text.length >= MIN_DISK_SPILL_CHARS
      ? Math.max(this.limits.ttlMs, this.diskTtlMs)
      : this.limits.ttlMs
    const source: ToolOutputSourceRef = {
      id,
      toolName: call.name,
      totalChars: text.length,
      expiresAt: Date.now() + effectiveTtl,
      unit: 'utf16',
      offset: 0,
      endOffset: 0,
      ...(text.length ? { nextOffset: 0 } : {}),
      ...(spillPath ? { spillPath } : {}),
    }

    const clonedCall = structuredClone(call)
    if (fitsInMemory) {
      while (this.entries.size >= this.limits.entries || this.chars + weight > this.limits.totalChars) {
        this.remove(this.entries.keys().next().value!)
      }
      const stored: StoredOutput = { text, spillPath, call: clonedCall, scope, weight, source }
      this.entries.set(id, stored)
      this.chars += weight
      this.persistToDisk(stored)
    } else if (spillPath) {
      const spilled: StoredOutput = { spillPath, call: clonedCall, scope, weight: 0, source }
      this.spilledMeta.set(id, spilled)
      this.persistToDisk(spilled)
    }

    return { ...source }
  }

  read(id: string, offset: number, limit: number, scope: string, authorize: (call: ToolCall) => void): { output: string; outputSource: ToolOutputSourceRef } {
    this.expire()
    const inMemory = this.entries.get(id)
    const entry = (inMemory && typeof inMemory.text === 'string')
      ? (inMemory as StoredOutput & { text: string })
      : this.loadFromDisk(id, scope)
    if (!entry || entry.scope !== scope) {
      throw new ToolOutputReadError('environment', 'Output source expired, evicted or unavailable in this session; inspect current state before rerunning the source tool')
    }
    authorize(structuredClone(entry.call))
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > entry.text.length || !Number.isSafeInteger(limit) || limit < 2 || limit > 16_000) {
      throw new ToolOutputReadError('validation', 'Invalid source range: offset must be within the text and limit must be 2..16000 UTF-16 code units')
    }
    const isHigh = (index: number) => entry.text.charCodeAt(index) >= 0xd800 && entry.text.charCodeAt(index) <= 0xdbff
    const isLow = (index: number) => entry.text.charCodeAt(index) >= 0xdc00 && entry.text.charCodeAt(index) <= 0xdfff
    if (offset > 0 && isHigh(offset - 1) && isLow(offset)) {
      throw new ToolOutputReadError('validation', 'Offset splits a character; use the returned nextOffset')
    }
    let endOffset = Math.min(entry.text.length, offset + limit)
    if (isHigh(endOffset - 1) && isLow(endOffset)) endOffset -= 1
    return {
      output: entry.text.slice(offset, endOffset),
      outputSource: {
        ...entry.source,
        offset,
        endOffset,
        nextOffset: endOffset < entry.text.length ? endOffset : undefined,
      },
    }
  }
}
