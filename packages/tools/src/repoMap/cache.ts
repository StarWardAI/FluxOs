import { createHash, randomUUID } from 'node:crypto'
import { promises as fs, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { RepoMapRequest } from '@fluxos/contracts/toolExecutor'

export interface RepoSymbolEntry {
  name: string
  kind: 'class' | 'interface' | 'type' | 'function' | 'enum' | 'const' | 'struct' | 'trait' | 'module'
  line: number
  signature: string
  exported: boolean
}

export interface RepoMapOptions extends RepoMapRequest {
  maxChars?: number
}

export interface CachedRepoFileEntry {
  size: number
  mtimeMs: number
  lineCount: number
  symbols: RepoSymbolEntry[]
  imports: string[]
  refs: string[]
}

export interface WorkspaceRepoMapDiskCache {
  version: number
  workspaceRoot: string
  updatedAt: number
  entries: Record<string, CachedRepoFileEntry>
}

const MAX_MEMORY_CACHE_ENTRIES = 8_000
const MAX_DISK_CACHE_ENTRIES = 8_000
const REPO_MAP_CACHE_VERSION = 1

const repoMapMemoryCache = new Map<string, CachedRepoFileEntry>()

export function clearRepoMapMemoryCache(): void {
  repoMapMemoryCache.clear()
}

export function getRepoMapMemoryCacheSize(): number {
  return repoMapMemoryCache.size
}

export function getRepoMapCacheFilePath(workspaceRoot: string): string {
  let canonicalRoot: string
  try {
    canonicalRoot = realpathSync.native(workspaceRoot)
  } catch {
    canonicalRoot = resolve(workspaceRoot)
  }
  const wsHash = createHash('sha256').update(canonicalRoot).digest('hex').slice(0, 24)
  return join(tmpdir(), 'fluxos-repomap', `${wsHash}.json`)
}

export function getFromMemoryCache(realPath: string, size: number, mtimeMs: number): CachedRepoFileEntry | undefined {
  const hit = repoMapMemoryCache.get(realPath)
  if (!hit) return undefined
  if (hit.size !== size || hit.mtimeMs !== mtimeMs) {
    repoMapMemoryCache.delete(realPath)
    return undefined
  }
  // Refresh LRU recency order
  repoMapMemoryCache.delete(realPath)
  repoMapMemoryCache.set(realPath, hit)
  return hit
}

export function setInMemoryCache(realPath: string, entry: CachedRepoFileEntry): void {
  if (repoMapMemoryCache.has(realPath)) {
    repoMapMemoryCache.delete(realPath)
  }
  repoMapMemoryCache.set(realPath, entry)
  while (repoMapMemoryCache.size > MAX_MEMORY_CACHE_ENTRIES) {
    const oldestKey = repoMapMemoryCache.keys().next().value
    if (oldestKey === undefined) break
    repoMapMemoryCache.delete(oldestKey)
  }
}

export async function loadWorkspaceDiskCache(cachePath: string): Promise<Record<string, CachedRepoFileEntry>> {
  try {
    const raw = await fs.readFile(cachePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<WorkspaceRepoMapDiskCache>
    if (
      parsed &&
      parsed.version === REPO_MAP_CACHE_VERSION &&
      parsed.entries &&
      typeof parsed.entries === 'object' &&
      !Array.isArray(parsed.entries)
    ) {
      return parsed.entries
    }
  } catch {
    // Missing or corrupt cache is rebuilt transparently
  }
  return {}
}

export async function saveWorkspaceDiskCacheAtomic(
  cachePath: string,
  workspaceRoot: string,
  entries: Record<string, CachedRepoFileEntry>,
): Promise<void> {
  const keys = Object.keys(entries)
  let boundedEntries = entries
  if (keys.length > MAX_DISK_CACHE_ENTRIES) {
    boundedEntries = {}
    const slice = keys.slice(keys.length - MAX_DISK_CACHE_ENTRIES)
    for (const k of slice) {
      boundedEntries[k] = entries[k]!
    }
  }
  const dir = dirname(cachePath)
  const tmpPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await fs.mkdir(dir, { recursive: true })
    const payload: WorkspaceRepoMapDiskCache = {
      version: REPO_MAP_CACHE_VERSION,
      workspaceRoot,
      updatedAt: Date.now(),
      entries: boundedEntries,
    }
    await fs.writeFile(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
    await fs.rename(tmpPath, cachePath)
  } catch {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined)
  }
}
