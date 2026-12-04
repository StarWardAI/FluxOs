import { createHash, randomBytes } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const DEFAULT_RUNTIME_CAS_MAX_FILE_BYTES = 16 * 1024 * 1024

export interface RuntimeCasCheckpointEntry {
  path: string
  blobSha256: string | null
  mode?: number
  sizeBytes?: number
  mtimeMs?: number
  oversized?: boolean
  missingParentDirs?: string[]
}

export interface RuntimeTurnFilesystemCheckpoint {
  turnId: string
  createdAt: number
  entries: Record<string, RuntimeCasCheckpointEntry>
}

export interface RuntimeFilesystemRewindReceipt {
  restoredPaths: string[]
  deletedCreatedPaths: string[]
  skippedOversizedPaths: string[]
}

export interface RuntimeRewindOptions {
  inclusive?: boolean
  mode?: 'before-turn' | 'after-turn'
}

/**
 * Structural contract compatible with `@fluxos/conversations`'s `WorkspaceCasHistory`
 * without introducing an upward package dependency edge from `agent-runtime` -> `conversations`.
 */
export interface WorkspaceCasStoreLike {
  beginTurn(turnId: string): RuntimeTurnFilesystemCheckpoint
  captureBeforeWrite(turnId: string, workspaceRoot: string, targetAbsPath: string): RuntimeCasCheckpointEntry
  listTurnCheckpoints(): RuntimeTurnFilesystemCheckpoint[]
  rewindToTurn(turnId: string, workspaceRoot: string, options?: { inclusive?: boolean }): RuntimeFilesystemRewindReceipt
}

type JournalRecord =
  | { type: 'turn'; turnId: string; createdAt: number; workspaceRoot?: string }
  | { type: 'entry'; turnId: string; createdAt: number; workspaceRoot?: string; entry: RuntimeCasCheckpointEntry }
  | { type: 'rewind'; turnId: string; inclusive: boolean; at: number }

function normalizePlatformPath(p: string): string {
  return process.platform === 'darwin' ? p.normalize('NFC') : p
}

function isContainedWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function canonicalizeExistingAncestor(inputPath: string): string {
  let cursor = normalizePlatformPath(resolve(inputPath))
  const missing: string[] = []
  for (;;) {
    try {
      const real = normalizePlatformPath(realpathSync.native(cursor))
      return missing.length > 0 ? normalizePlatformPath(resolve(real, ...missing)) : real
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
      const parent = dirname(cursor)
      if (parent === cursor) {
        return missing.length > 0 ? normalizePlatformPath(resolve(cursor, ...missing)) : cursor
      }
      missing.unshift(basename(cursor))
      cursor = parent
    }
  }
}

function canonicalizeWorkspaceRoot(workspaceRoot: string): string {
  const resolved = normalizePlatformPath(resolve(workspaceRoot))
  if (!existsSync(resolved)) {
    throw new Error(`Workspace root does not exist: ${workspaceRoot}`)
  }
  return normalizePlatformPath(realpathSync.native(resolved))
}

function sha256Buffer(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function toPosixRelative(relPath: string): string {
  return relPath.split(sep).join('/')
}

function resolveSafeTargetInWorkspace(
  canonicalWorkspace: string,
  targetPath: string,
): { targetAbsPath: string; relativePosixPath: string } {
  if (targetPath.includes('\0')) {
    throw new Error('Target path contains null byte')
  }
  const candidate = normalizePlatformPath(
    isAbsolute(targetPath) ? resolve(targetPath) : resolve(canonicalWorkspace, targetPath),
  )
  let alignedCandidate = candidate
  if (!isContainedWithin(canonicalWorkspace, alignedCandidate)) {
    const ancestorCanonical = canonicalizeExistingAncestor(candidate)
    if (!isContainedWithin(canonicalWorkspace, ancestorCanonical)) {
      throw new Error(`Target path escapes workspaceRoot (${canonicalWorkspace}): ${targetPath}`)
    }
    alignedCandidate = ancestorCanonical
  }
  if (alignedCandidate === canonicalWorkspace) {
    throw new Error(`Target path cannot be workspaceRoot itself: ${targetPath}`)
  }
  const relNative = relative(canonicalWorkspace, alignedCandidate)
  const segments = relNative.split(sep).filter(Boolean)

  let cursor = canonicalWorkspace
  for (let i = 0; i < segments.length; i += 1) {
    cursor = join(cursor, segments[i]!)
    let st: Stats | undefined
    try {
      st = lstatSync(cursor)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') break
      throw error
    }
    if (st.isSymbolicLink()) {
      const rawLink = readlinkSync(cursor)
      const resolvedLink = normalizePlatformPath(resolve(dirname(cursor), rawLink))
      const canonicalLinkTarget = canonicalizeExistingAncestor(resolvedLink)
      if (!isContainedWithin(canonicalWorkspace, resolvedLink) || !isContainedWithin(canonicalWorkspace, canonicalLinkTarget)) {
        throw new Error(`Refusing symlink escaping workspaceRoot: ${cursor} -> ${rawLink}`)
      }
      if (i < segments.length - 1) {
        const remaining = segments.slice(i + 1)
        const redirected = normalizePlatformPath(resolve(canonicalLinkTarget, ...remaining))
        if (!isContainedWithin(canonicalWorkspace, redirected)) {
          throw new Error(`Refusing symlinked directory path escaping workspaceRoot: ${cursor}`)
        }
      }
    }
  }
  return {
    targetAbsPath: alignedCandidate,
    relativePosixPath: toPosixRelative(relNative),
  }
}

function collectMissingParentDirs(canonicalWorkspace: string, targetAbsPath: string): string[] {
  const missing: string[] = []
  let dir = dirname(targetAbsPath)
  while (dir !== canonicalWorkspace && isContainedWithin(canonicalWorkspace, dir)) {
    if (existsSync(dir)) break
    missing.push(toPosixRelative(relative(canonicalWorkspace, dir)))
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return missing
}

/**
 * Content-addressable filesystem time machine (`<casRoot>/blobs/<sha[0..2]>/<sha>` + `checkpoints.jsonl`)
 * matching `WorkspaceCasHistory` wire format 1:1 (`SPEC-03` §2.1).
 */
export class WorkspaceCasStore implements WorkspaceCasStoreLike {
  readonly casRoot: string
  readonly maxFileBytes: number
  private readonly blobsDir: string
  private readonly checkpointsPath: string
  private readonly turns = new Map<string, RuntimeTurnFilesystemCheckpoint>()
  private lastWorkspaceRoot?: string

  constructor(casRoot: string, options: { maxFileBytes?: number; workspaceRoot?: string } = {}) {
    this.casRoot = normalizePlatformPath(resolve(casRoot))
    this.blobsDir = join(this.casRoot, 'blobs')
    this.checkpointsPath = join(this.casRoot, 'checkpoints.jsonl')
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_RUNTIME_CAS_MAX_FILE_BYTES
    if (options.workspaceRoot) this.lastWorkspaceRoot = options.workspaceRoot
    this.loadExistingCheckpoints()
  }

  private blobFilePath(sha256: string): string {
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error(`Invalid blob SHA-256 digest: ${sha256}`)
    }
    return join(this.blobsDir, sha256.slice(0, 2), sha256)
  }

  private storeBlobAtomically(bytes: Buffer): string {
    const sha256 = sha256Buffer(bytes)
    const finalPath = this.blobFilePath(sha256)
    if (existsSync(finalPath)) return sha256
    const bucketDir = dirname(finalPath)
    mkdirSync(bucketDir, { recursive: true, mode: 0o700 })
    const tempPath = join(bucketDir, `.${sha256}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      writeFileSync(tempPath, bytes, { mode: 0o600 })
      renameSync(tempPath, finalPath)
    } finally {
      if (existsSync(tempPath)) rmSync(tempPath, { force: true })
    }
    return sha256
  }

  private readVerifiedBlob(sha256: string): Buffer {
    const blobPath = this.blobFilePath(sha256)
    if (!existsSync(blobPath)) {
      throw new Error(`CAS blob missing for digest ${sha256}`)
    }
    const bytes = readFileSync(blobPath)
    const actual = sha256Buffer(bytes)
    if (actual !== sha256) {
      throw new Error(`CAS blob integrity mismatch for ${sha256}: got ${actual}`)
    }
    return bytes
  }

  private appendJournal(record: JournalRecord): void {
    mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 })
    appendFileSync(this.checkpointsPath, `${JSON.stringify(record)}\n`, { encoding: 'utf-8', mode: 0o600 })
  }

  private loadExistingCheckpoints(): void {
    if (!existsSync(this.checkpointsPath)) return
    const raw = readFileSync(this.checkpointsPath, 'utf-8')
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as JournalRecord | RuntimeTurnFilesystemCheckpoint
        if ('type' in parsed) {
          if (parsed.type === 'turn') {
            if (parsed.workspaceRoot) this.lastWorkspaceRoot = parsed.workspaceRoot
            if (!this.turns.has(parsed.turnId)) {
              this.turns.set(parsed.turnId, { turnId: parsed.turnId, createdAt: parsed.createdAt, entries: {} })
            }
          } else if (parsed.type === 'entry') {
            if (parsed.workspaceRoot) this.lastWorkspaceRoot = parsed.workspaceRoot
            let turn = this.turns.get(parsed.turnId)
            if (!turn) {
              turn = { turnId: parsed.turnId, createdAt: parsed.createdAt, entries: {} }
              this.turns.set(parsed.turnId, turn)
            }
            if (!(parsed.entry.path in turn.entries)) {
              turn.entries[parsed.entry.path] = structuredClone(parsed.entry)
            }
          } else if (parsed.type === 'rewind') {
            this.truncateTurnsInMemory(parsed.turnId, parsed.inclusive)
          }
        } else if ('turnId' in parsed && typeof parsed.turnId === 'string') {
          this.turns.set(parsed.turnId, structuredClone(parsed))
        }
      } catch {
        // Ignore truncated trailing journal line
      }
    }
  }

  private truncateTurnsInMemory(turnId: string, inclusive: boolean): void {
    const keys = [...this.turns.keys()]
    const idx = keys.indexOf(turnId)
    if (idx === -1) return
    const start = inclusive ? idx : idx + 1
    for (let i = start; i < keys.length; i += 1) {
      this.turns.delete(keys[i]!)
    }
  }

  beginTurn(turnId: string): RuntimeTurnFilesystemCheckpoint {
    if (!turnId || !turnId.trim()) {
      throw new Error('turnId must be a non-empty string')
    }
    const existing = this.turns.get(turnId)
    if (existing) return structuredClone(existing)
    const checkpoint: RuntimeTurnFilesystemCheckpoint = {
      turnId,
      createdAt: Date.now(),
      entries: {},
    }
    this.turns.set(turnId, checkpoint)
    this.appendJournal({
      type: 'turn',
      turnId,
      createdAt: checkpoint.createdAt,
      ...(this.lastWorkspaceRoot ? { workspaceRoot: this.lastWorkspaceRoot } : {}),
    })
    return structuredClone(checkpoint)
  }

  captureBeforeWrite(turnId: string, workspaceRoot: string, targetAbsPath: string): RuntimeCasCheckpointEntry {
    if (!turnId || !turnId.trim()) {
      throw new Error('turnId must be a non-empty string')
    }
    const canonicalWorkspace = canonicalizeWorkspaceRoot(workspaceRoot)
    this.lastWorkspaceRoot = canonicalWorkspace
    const { targetAbsPath: safeTargetPath, relativePosixPath } = resolveSafeTargetInWorkspace(
      canonicalWorkspace,
      targetAbsPath,
    )
    let turn = this.turns.get(turnId)
    if (!turn) {
      this.beginTurn(turnId)
      turn = this.turns.get(turnId)!
    }
    const existingEntry = turn.entries[relativePosixPath]
    if (existingEntry) return structuredClone(existingEntry)

    let entry: RuntimeCasCheckpointEntry
    let st: Stats | undefined
    try {
      st = lstatSync(safeTargetPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }

    if (!st) {
      const missingParentDirs = collectMissingParentDirs(canonicalWorkspace, safeTargetPath)
      entry = {
        path: relativePosixPath,
        blobSha256: null,
        ...(missingParentDirs.length > 0 ? { missingParentDirs } : {}),
      }
    } else if (st.isDirectory()) {
      throw new Error(`Cannot capture directory as file pre-image: ${safeTargetPath}`)
    } else if (st.size > this.maxFileBytes) {
      entry = {
        path: relativePosixPath,
        blobSha256: null,
        mode: st.mode & 0o7777,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        oversized: true,
      }
    } else {
      const bytes = readFileSync(safeTargetPath)
      if (bytes.byteLength > this.maxFileBytes) {
        entry = {
          path: relativePosixPath,
          blobSha256: null,
          mode: st.mode & 0o7777,
          sizeBytes: bytes.byteLength,
          mtimeMs: st.mtimeMs,
          oversized: true,
        }
      } else {
        const blobSha256 = this.storeBlobAtomically(bytes)
        entry = {
          path: relativePosixPath,
          blobSha256,
          mode: st.mode & 0o7777,
          sizeBytes: bytes.byteLength,
          mtimeMs: st.mtimeMs,
        }
      }
    }

    turn.entries[relativePosixPath] = entry
    this.appendJournal({
      type: 'entry',
      turnId,
      createdAt: turn.createdAt,
      workspaceRoot: canonicalWorkspace,
      entry,
    })
    return structuredClone(entry)
  }

  listTurnCheckpoints(): RuntimeTurnFilesystemCheckpoint[] {
    return [...this.turns.values()].map(item => structuredClone(item))
  }

  private collectEarliestPreImages(turnId: string, inclusive: boolean): Map<string, RuntimeCasCheckpointEntry> {
    const ordered = [...this.turns.values()]
    const startIndex = ordered.findIndex(item => item.turnId === turnId)
    if (startIndex === -1) {
      throw new Error(`Turn checkpoint not found: ${turnId}`)
    }
    const slice = inclusive ? ordered.slice(startIndex) : ordered.slice(startIndex + 1)
    const earliest = new Map<string, RuntimeCasCheckpointEntry>()
    for (const turn of slice) {
      for (const [key, entry] of Object.entries(turn.entries)) {
        if (!earliest.has(key)) earliest.set(key, entry)
      }
    }
    return earliest
  }

  rewindToTurn(
    turnId: string,
    workspaceRoot: string,
    options?: RuntimeRewindOptions,
  ): RuntimeFilesystemRewindReceipt {
    const inclusive = options?.mode
      ? options.mode === 'before-turn'
      : (options?.inclusive ?? true)
    const canonicalWorkspace = canonicalizeWorkspaceRoot(workspaceRoot)
    this.lastWorkspaceRoot = canonicalWorkspace
    const earliest = this.collectEarliestPreImages(turnId, inclusive)

    const restoredPaths: string[] = []
    const deletedCreatedPaths: string[] = []
    const skippedOversizedPaths: string[] = []
    const candidateDirsToPrune = new Set<string>()

    const resolvedTargets = new Map<string, string>()
    for (const relPath of earliest.keys()) {
      const { targetAbsPath } = resolveSafeTargetInWorkspace(canonicalWorkspace, relPath)
      resolvedTargets.set(relPath, targetAbsPath)
    }

    for (const [relPath, entry] of earliest.entries()) {
      const targetAbsPath = resolvedTargets.get(relPath)!
      if (entry.oversized) {
        skippedOversizedPaths.push(relPath)
        continue
      }
      if (entry.blobSha256 === null) {
        let currentStat: Stats | undefined
        try {
          currentStat = lstatSync(targetAbsPath)
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
        }
        if (currentStat && !currentStat.isDirectory()) {
          unlinkSync(targetAbsPath)
          deletedCreatedPaths.push(relPath)
        }
        if (entry.missingParentDirs?.length) {
          for (const dirRel of entry.missingParentDirs) candidateDirsToPrune.add(dirRel)
        } else {
          let dir = dirname(targetAbsPath)
          while (dir !== canonicalWorkspace && isContainedWithin(canonicalWorkspace, dir)) {
            candidateDirsToPrune.add(toPosixRelative(relative(canonicalWorkspace, dir)))
            const parent = dirname(dir)
            if (parent === dir) break
            dir = parent
          }
        }
        continue
      }

      let currentStat: Stats | undefined
      try {
        currentStat = lstatSync(targetAbsPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
      }
      const desiredMode = entry.mode !== undefined ? (entry.mode & 0o7777) : 0o644
      let needsRestore = true
      if (currentStat && currentStat.isFile() && !currentStat.isSymbolicLink()) {
        const currentSha = sha256Buffer(readFileSync(targetAbsPath))
        const modeMatches = entry.mode === undefined || (currentStat.mode & 0o777) === (desiredMode & 0o777)
        if (currentSha === entry.blobSha256 && modeMatches) {
          needsRestore = false
        }
      }
      if (needsRestore) {
        const blobBytes = this.readVerifiedBlob(entry.blobSha256)
        const parentDir = dirname(targetAbsPath)
        mkdirSync(parentDir, { recursive: true })
        resolveSafeTargetInWorkspace(canonicalWorkspace, relPath)
        const tempPath = join(
          parentDir,
          `.${basename(targetAbsPath)}.${process.pid}.${randomBytes(6).toString('hex')}.cas-restore.tmp`,
        )
        try {
          writeFileSync(tempPath, blobBytes, { mode: desiredMode })
          chmodSync(tempPath, desiredMode)
          renameSync(tempPath, targetAbsPath)
          chmodSync(targetAbsPath, desiredMode)
        } finally {
          if (existsSync(tempPath)) rmSync(tempPath, { force: true })
        }
        restoredPaths.push(relPath)
      }
    }

    const sortedDirs = [...candidateDirsToPrune].sort((a, b) => b.split('/').length - a.split('/').length)
    for (const relDir of sortedDirs) {
      if (!relDir) continue
      const absDir = resolve(canonicalWorkspace, relDir)
      if (absDir === canonicalWorkspace || !isContainedWithin(canonicalWorkspace, absDir)) continue
      try {
        const st = lstatSync(absDir)
        if (st.isDirectory() && !st.isSymbolicLink() && readdirSync(absDir).length === 0) {
          rmdirSync(absDir)
        }
      } catch {
        // Ignore non-empty or already removed dirs
      }
    }

    this.truncateTurnsInMemory(turnId, inclusive)
    this.appendJournal({
      type: 'rewind',
      turnId,
      inclusive,
      at: Date.now(),
    })

    return {
      restoredPaths,
      deletedCreatedPaths,
      skippedOversizedPaths,
    }
  }
}
