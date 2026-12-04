import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i

export interface ObservedFileRecord {
  canonicalPath: string
  observedSha256?: string
  observedMtimeMs?: number
  fullFileRead: boolean
  ranges: Array<[number, number]>
  updatedAt: number
}

export interface RecordObservedReadInput {
  sha256?: string
  mtimeMs?: number
  fullFileRead: boolean
  startLine?: number
  endLine?: number
}

function normalizePlatformPath(input: string): string {
  return process.platform === 'darwin'
    ? input.normalize('NFC')
    : process.platform === 'win32'
      ? input.toLowerCase()
      : input
}

export function canonicalizeObservedPath(filePath: string, workspaceRoot?: string): string {
  const candidate = workspaceRoot && !isAbsolute(filePath)
    ? resolve(workspaceRoot, filePath)
    : resolve(filePath)
  let cursor = candidate
  const missing: string[] = []
  for (;;) {
    try {
      const real = realpathSync.native(cursor)
      const joined = missing.length > 0 ? join(real, ...missing) : real
      return normalizePlatformPath(joined)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return normalizePlatformPath(candidate)
      }
      const parent = dirname(cursor)
      if (parent === cursor) {
        return normalizePlatformPath(candidate)
      }
      missing.unshift(basename(cursor))
      cursor = parent
    }
  }
}

/**
 * Session-scoped registry tracking model-observed file state (`SPEC-03` §2.2).
 *
 * Enforces read-before-write on pre-existing workspace files and supplies
 * implicit `observedSha256` preconditions on `edit_file`, `multi_edit`, and
 * `apply_patch` so concurrent external modifications are never silently
 * overwritten even when the model omits optional `source_version`.
 */
export class ObservedFileRegistry {
  private readonly entries = new Map<string, ObservedFileRecord>()
  private activeInSession = false

  isActiveInSession(): boolean {
    return this.activeInSession
  }

  recordRead(
    filePath: string,
    input: RecordObservedReadInput,
    workspaceRoot?: string,
  ): ObservedFileRecord {
    this.activeInSession = true
    const key = canonicalizeObservedPath(filePath, workspaceRoot)
    const validSha = typeof input.sha256 === 'string' && SHA256_HEX_RE.test(input.sha256)
      ? input.sha256.toLowerCase()
      : undefined
    const previous = this.entries.get(key)
    const versionChanged = Boolean(
      previous?.observedSha256 && validSha && previous.observedSha256 !== validSha,
    )

    const nextRanges: Array<[number, number]> = versionChanged || !previous
      ? []
      : [...previous.ranges]
    if (
      typeof input.startLine === 'number'
      && typeof input.endLine === 'number'
      && input.startLine >= 1
      && input.endLine >= input.startLine
    ) {
      nextRanges.push([input.startLine, input.endLine])
    }

    const record: ObservedFileRecord = {
      canonicalPath: key,
      observedSha256: validSha ?? (versionChanged ? undefined : previous?.observedSha256),
      observedMtimeMs: input.mtimeMs ?? (versionChanged ? undefined : previous?.observedMtimeMs),
      fullFileRead: versionChanged
        ? input.fullFileRead
        : Boolean(previous?.fullFileRead || input.fullFileRead),
      ranges: mergeLineRanges(nextRanges),
      updatedAt: Date.now(),
    }
    this.entries.set(key, record)
    return cloneObservedRecord(record)
  }

  recordMutation(
    filePath: string,
    afterSha256?: string,
    options?: { workspaceRoot?: string; mtimeMs?: number },
  ): ObservedFileRecord {
    const key = canonicalizeObservedPath(filePath, options?.workspaceRoot)
    const validSha = typeof afterSha256 === 'string' && SHA256_HEX_RE.test(afterSha256)
      ? afterSha256.toLowerCase()
      : undefined
    const record: ObservedFileRecord = {
      canonicalPath: key,
      ...(validSha ? { observedSha256: validSha } : {}),
      ...(options?.mtimeMs !== undefined ? { observedMtimeMs: options.mtimeMs } : {}),
      fullFileRead: true,
      ranges: [],
      updatedAt: Date.now(),
    }
    this.entries.set(key, record)
    return cloneObservedRecord(record)
  }

  recordDeleted(filePath: string, workspaceRoot?: string): void {
    const key = canonicalizeObservedPath(filePath, workspaceRoot)
    this.entries.delete(key)
  }

  invalidate(filePath: string, workspaceRoot?: string): void {
    const key = canonicalizeObservedPath(filePath, workspaceRoot)
    this.entries.delete(key)
  }

  get(filePath: string, workspaceRoot?: string): ObservedFileRecord | undefined {
    const key = canonicalizeObservedPath(filePath, workspaceRoot)
    const found = this.entries.get(key)
    return found ? cloneObservedRecord(found) : undefined
  }

  hasObserved(filePath: string, workspaceRoot?: string): boolean {
    const key = canonicalizeObservedPath(filePath, workspaceRoot)
    return this.entries.has(key)
  }

  getObservedSha256(filePath: string, workspaceRoot?: string): string | undefined {
    const key = canonicalizeObservedPath(filePath, workspaceRoot)
    return this.entries.get(key)?.observedSha256
  }

  retainPreservedFiles(
    preserved: ReadonlyArray<{ path: string; sourceVersion?: string }>,
    workspaceRoot?: string,
  ): void {
    const keep = new Map<string, ObservedFileRecord>()
    for (const file of preserved) {
      const key = canonicalizeObservedPath(file.path, workspaceRoot)
      const existing = this.entries.get(key)
      const validSha = typeof file.sourceVersion === 'string' && SHA256_HEX_RE.test(file.sourceVersion)
        ? file.sourceVersion.toLowerCase()
        : existing?.observedSha256
      keep.set(key, {
        canonicalPath: key,
        ...(validSha ? { observedSha256: validSha } : {}),
        ...(existing?.observedMtimeMs !== undefined ? { observedMtimeMs: existing.observedMtimeMs } : {}),
        fullFileRead: existing?.fullFileRead ?? false,
        ranges: existing ? [...existing.ranges] : [],
        updatedAt: existing?.updatedAt ?? Date.now(),
      })
    }
    this.entries.clear()
    for (const [k, v] of keep) {
      this.entries.set(k, v)
    }
  }

  list(): ObservedFileRecord[] {
    return [...this.entries.values()].map(cloneObservedRecord)
  }

  clear(): void {
    this.entries.clear()
    this.activeInSession = false
  }
}

function cloneObservedRecord(record: ObservedFileRecord): ObservedFileRecord {
  return {
    ...record,
    ranges: record.ranges.map(([start, end]) => [start, end]),
  }
}

function mergeLineRanges(ranges: ReadonlyArray<[number, number]>): Array<[number, number]> {
  if (ranges.length <= 1) return ranges.map(([s, e]) => [s, e])
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Array<[number, number]> = [[sorted[0]![0], sorted[0]![1]]]
  for (let i = 1; i < sorted.length; i += 1) {
    const current = sorted[i]!
    const prev = merged[merged.length - 1]!
    if (current[0] <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], current[1])
    } else {
      merged.push([current[0], current[1]])
    }
  }
  return merged
}
