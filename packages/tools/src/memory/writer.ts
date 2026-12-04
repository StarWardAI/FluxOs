/**
 * Append-only persistent store for agent-written workspace memories.
 *
 * Storage format: one JSON object per line in `.fluxagent/memory/facts.jsonl`.
 * Later lines with the same id override earlier ones when loaded.
 */

import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import type {
  Memory,
  MemoryEvidence,
  MemoryFileAnchor,
  MemoryFreshness,
  MemoryScope,
  MemoryWriteRequest,
  MemoryWriteResponse,
  MemoryForgetRequest,
  MemoryForgetResponse,
  MemoryUpdateRequest,
  MemoryUpdateResponse,
} from '@fluxos/contracts/memoryTypes'
import { sanitizeMemoryText } from './sanitizer'
import { withFileLockSync } from '@fluxos/platform/fileIO'

const DYNAMIC_STORE_SOFT_CAP = 500
export const MAX_MEMORY_ANCHOR_BYTES = 2 * 1024 * 1024
const MAX_ANCHOR_MEMO_ENTRIES = 2048

interface AnchorDigestCacheEntry {
  size: number
  mtimeMs: number
  sha256: string
}

const anchorDigestMemo = new Map<string, AnchorDigestCacheEntry>()
let anchorDiskReadCount = 0

/** Exposes memoized disk-read count for deterministic cache verification in tests. */
export function getAnchorDigestDiskReadCount(): number {
  return anchorDiskReadCount
}

export function resetAnchorDigestMemo(): void {
  anchorDigestMemo.clear()
  anchorDiskReadCount = 0
}

function isContainedInWorkspace(realTarget: string, realWorkspace: string): boolean {
  const rel = path.relative(realWorkspace, realTarget)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function normalizeRelativeWorkspacePath(rawPath: string): string | null {
  const trimmed = rawPath.trim().replace(/\\/g, '/')
  if (!trimmed || trimmed.includes('\0')) return null
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return null
  const stripped = trimmed.replace(/^(?:\.\/)+/, '')
  if (!stripped) return null
  const parts = stripped.split('/')
  const normalizedParts: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') return null
    normalizedParts.push(part)
  }
  return normalizedParts.length > 0 ? normalizedParts.join('/') : null
}

function resolveContainedFile(
  realWorkspace: string,
  normalizedRelPath: string,
): { status: 'regular_file'; realFilePath: string; stat: fs.Stats }
  | { status: 'missing' }
  | { status: 'unsafe'; reason: string } {
  const segments = normalizedRelPath.split('/')
  let current = realWorkspace
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i])
    let lstat: fs.Stats
    try {
      lstat = fs.lstatSync(current)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { status: 'missing' }
      }
      return { status: 'unsafe', reason: `Cannot inspect anchor path (${code || 'unknown'})` }
    }
    if (lstat.isSymbolicLink()) {
      return { status: 'unsafe', reason: 'Memory anchor path cannot traverse symbolic links' }
    }
    if (i < segments.length - 1 && !lstat.isDirectory()) {
      return { status: 'missing' }
    }
    if (i === segments.length - 1) {
      if (!lstat.isFile()) {
        return { status: 'unsafe', reason: 'Memory anchor path must point to a regular file' }
      }
      let realFilePath: string
      try {
        realFilePath = fs.realpathSync(current)
      } catch {
        return { status: 'missing' }
      }
      if (!isContainedInWorkspace(realFilePath, realWorkspace)) {
        return { status: 'unsafe', reason: 'Memory anchor path escapes workspace boundary' }
      }
      return { status: 'regular_file', realFilePath, stat: lstat }
    }
  }
  return { status: 'missing' }
}

function readMemoizedSha256(realFilePath: string, stat: fs.Stats): string {
  const cached = anchorDigestMemo.get(realFilePath)
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.sha256
  }
  anchorDiskReadCount += 1
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(realFilePath)).digest('hex')
  if (anchorDigestMemo.size >= MAX_ANCHOR_MEMO_ENTRIES) {
    const oldestKey = anchorDigestMemo.keys().next().value
    if (oldestKey !== undefined) anchorDigestMemo.delete(oldestKey)
  }
  anchorDigestMemo.set(realFilePath, { size: stat.size, mtimeMs: stat.mtimeMs, sha256 })
  return sha256
}

const IMPLICIT_FILE_PATH_PATTERN = /(?:^|[\s`'"([{<])((?:\.\/)?(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,12}|[A-Za-z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|swift|json|yaml|yml|toml|sql|sh|zsh|css|scss|html|vue|svelte))(?:(?::|#L)(\d+))?(?=$|[\s`'")\]}>.,;!?])/g

function isInternalMetadataPath(relPath: string): boolean {
  const lower = relPath.toLowerCase()
  return lower.startsWith('.fluxagent/') || lower.startsWith('.git/')
}

export function resolveMemoryAnchorForWrite(
  workspacePath: string,
  options: {
    anchor?: MemoryFileAnchor
    evidence?: MemoryEvidence[]
    text: string
    scope?: MemoryScope
  },
): { ok: true; anchor?: MemoryFileAnchor } | { ok: false; error: string } {
  if (options.anchor !== undefined) {
    const normalizedRelPath = normalizeRelativeWorkspacePath(options.anchor.path)
    if (!normalizedRelPath) {
      return { ok: false, error: 'Memory anchor path must be a safe workspace-relative file path' }
    }
    let realWorkspace: string
    try {
      realWorkspace = fs.realpathSync(path.resolve(workspacePath))
    } catch {
      return { ok: false, error: 'Workspace root does not exist for anchored memory' }
    }
    const resolved = resolveContainedFile(realWorkspace, normalizedRelPath)
    if (resolved.status === 'unsafe') {
      return { ok: false, error: resolved.reason }
    }
    let sourceSha256 = options.anchor.sourceSha256?.trim() || undefined
    if (!sourceSha256 && resolved.status === 'regular_file' && resolved.stat.size <= MAX_MEMORY_ANCHOR_BYTES) {
      sourceSha256 = readMemoizedSha256(resolved.realFilePath, resolved.stat)
    }
    const symbol = options.anchor.symbol?.trim()
      ? sanitizeMemoryText(options.anchor.symbol.trim(), { maxLength: 160 })
      : undefined
    const line = typeof options.anchor.line === 'number' && Number.isFinite(options.anchor.line) && options.anchor.line >= 1
      ? Math.floor(options.anchor.line)
      : undefined
    return {
      ok: true,
      anchor: {
        path: normalizedRelPath,
        ...(symbol ? { symbol } : {}),
        ...(sourceSha256 ? { sourceSha256 } : {}),
        ...(line !== undefined ? { line } : {}),
      },
    }
  }

  if (options.scope === 'global') {
    return { ok: true, anchor: undefined }
  }

  let realWorkspace: string
  try {
    realWorkspace = fs.realpathSync(path.resolve(workspacePath))
  } catch {
    return { ok: true, anchor: undefined }
  }

  // 1) Check explicit file evidence references if they point to a single existing workspace file.
  if (options.evidence && options.evidence.length > 0) {
    const candidates = new Map<string, { relPath: string; realFilePath: string; stat: fs.Stats; line?: number }>()
    for (const ev of options.evidence) {
      if (ev.kind !== 'file' || typeof ev.path !== 'string') continue
      const normalized = normalizeRelativeWorkspacePath(ev.path)
      if (!normalized || isInternalMetadataPath(normalized)) continue
      const resolved = resolveContainedFile(realWorkspace, normalized)
      if (resolved.status === 'regular_file') {
        candidates.set(normalized, {
          relPath: normalized,
          realFilePath: resolved.realFilePath,
          stat: resolved.stat,
          line: ev.lines?.[0],
        })
      }
    }
    if (candidates.size === 1) {
      const [only] = candidates.values()
      const sourceSha256 = only.stat.size <= MAX_MEMORY_ANCHOR_BYTES
        ? readMemoizedSha256(only.realFilePath, only.stat)
        : undefined
      return {
        ok: true,
        anchor: {
          path: only.relPath,
          ...(sourceSha256 ? { sourceSha256 } : {}),
          ...(only.line && only.line >= 1 ? { line: Math.floor(only.line) } : {}),
        },
      }
    }
  }

  // 2) Check memory text for a single workspace-relative existing file mention.
  const textCandidates = new Map<string, { relPath: string; realFilePath: string; stat: fs.Stats; line?: number }>()
  for (const match of options.text.matchAll(IMPLICIT_FILE_PATH_PATTERN)) {
    const normalized = normalizeRelativeWorkspacePath(match[1])
    if (!normalized || isInternalMetadataPath(normalized)) continue
    const resolved = resolveContainedFile(realWorkspace, normalized)
    if (resolved.status === 'regular_file') {
      const parsedLine = match[2] ? Number(match[2]) : undefined
      textCandidates.set(normalized, {
        relPath: normalized,
        realFilePath: resolved.realFilePath,
        stat: resolved.stat,
        line: parsedLine && Number.isFinite(parsedLine) && parsedLine >= 1 ? parsedLine : undefined,
      })
    }
  }
  if (textCandidates.size === 1) {
    const [only] = textCandidates.values()
    const sourceSha256 = only.stat.size <= MAX_MEMORY_ANCHOR_BYTES
      ? readMemoizedSha256(only.realFilePath, only.stat)
      : undefined
    return {
      ok: true,
      anchor: {
        path: only.relPath,
        ...(sourceSha256 ? { sourceSha256 } : {}),
        ...(only.line !== undefined ? { line: only.line } : {}),
      },
    }
  }

  return { ok: true, anchor: undefined }
}

export function verifyMemoryAnchorFreshness(workspacePath: string, anchor: MemoryFileAnchor): MemoryFreshness
export function verifyMemoryAnchorFreshness(workspacePath: string, anchor?: MemoryFileAnchor): MemoryFreshness | undefined
export function verifyMemoryAnchorFreshness(workspacePath: string, anchor?: MemoryFileAnchor): MemoryFreshness | undefined {
  if (!anchor) return undefined
  const normalizedRelPath = normalizeRelativeWorkspacePath(anchor.path)
  if (!normalizedRelPath) return 'stale_deleted'

  let realWorkspace: string
  try {
    realWorkspace = fs.realpathSync(path.resolve(workspacePath))
  } catch {
    return 'stale_deleted'
  }

  const resolved = resolveContainedFile(realWorkspace, normalizedRelPath)
  if (resolved.status !== 'regular_file') return 'stale_deleted'
  if (!anchor.sourceSha256) return 'fresh'
  if (resolved.stat.size > MAX_MEMORY_ANCHOR_BYTES) return 'stale_modified'

  const currentSha256 = readMemoizedSha256(resolved.realFilePath, resolved.stat)
  return currentSha256.toLowerCase() === anchor.sourceSha256.toLowerCase() ? 'fresh' : 'stale_modified'
}

export class MemoryWriter {
  private readonly workspaceIndex = new Map<string, Map<string, Memory>>()

  constructor(private readonly memoryRoot?: string) {}

  private factsPath(workspacePath: string): string {
    return path.join(this.memoryRoot ?? path.join(workspacePath, '.fluxagent', 'memory'), 'facts.jsonl')
  }

  private ensureDirForWrite(workspacePath: string): void {
    fs.mkdirSync(this.memoryRoot ?? path.join(workspacePath, '.fluxagent', 'memory'), { recursive: true })
  }

  private getIndex(workspacePath: string): Map<string, Memory> {
    let index = this.workspaceIndex.get(workspacePath)
    if (!index) {
      index = new Map()
      this.workspaceIndex.set(workspacePath, index)
    }
    return index
  }

  private loadIndex(workspacePath: string): void {
    const index = this.getIndex(workspacePath)
    index.clear()
    try {
      const content = fs.readFileSync(this.factsPath(workspacePath), 'utf-8')
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#')) continue
        try {
          const parsed = JSON.parse(trimmed) as Memory
          if (parsed.id && parsed.text) {
            index.set(parsed.id, parsed)
          }
        } catch {
          // Skip malformed lines; one bad append should not hide valid memories.
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  private withLatestIndex<T>(workspacePath: string, action: () => T): T {
    this.ensureDirForWrite(workspacePath)
    const directory = fs.realpathSync.native(path.dirname(this.factsPath(workspacePath)))
    return withFileLockSync(path.join(directory, 'facts.jsonl.lock'), () => {
      this.loadIndex(workspacePath)
      return action()
    })
  }

  private findDuplicate(text: string, workspacePath: string, kind: Memory['kind'], scope: Memory['scope']): string | null {
    const index = this.getIndex(workspacePath)
    for (const [id, existing] of index) {
      if (existing.status === 'active' && existing.text === text && existing.kind === kind && existing.scope === scope) return id
    }
    return null
  }

  private appendLine(workspacePath: string, memory: Memory): void {
    this.ensureDirForWrite(workspacePath)
    const factsPath = this.factsPath(workspacePath)
    let separator = ''
    let descriptor: number | undefined
    try {
      descriptor = fs.openSync(factsPath, 'r')
      const size = fs.fstatSync(descriptor).size
      if (size > 0) {
        const last = Buffer.alloc(1)
        fs.readSync(descriptor, last, 0, 1, size - 1)
        if (last[0] !== 10) separator = '\n'
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor)
    }
    // A partial append must stay on its own line so later durable writes survive.
    const { freshness: _transientFreshness, ...persistedMemory } = memory
    fs.appendFileSync(factsPath, `${separator}${JSON.stringify(persistedMemory)}\n`, 'utf-8')

    this.getIndex(workspacePath).set(memory.id, persistedMemory)
  }

  async remember(request: MemoryWriteRequest): Promise<MemoryWriteResponse> {
    return this.withLatestIndex(request.workspacePath, () => this.rememberCurrent(request))
  }

  private rememberCurrent(request: MemoryWriteRequest): MemoryWriteResponse {
    const { workspacePath, text, kind, scope, tags, evidence, anchor, confidence, conversationId, messageId } = request
    const sanitized = sanitizeMemoryText(text)
    if (!sanitized) {
      return { success: false, error: 'Memory text is empty after sanitization' }
    }

    const resolvedAnchor = resolveMemoryAnchorForWrite(workspacePath, {
      anchor,
      evidence,
      text: sanitized,
      scope,
    })
    if (!resolvedAnchor.ok) {
      return { success: false, error: resolvedAnchor.error }
    }

    const index = this.getIndex(workspacePath)
    const duplicateId = this.findDuplicate(sanitized, workspacePath, kind ?? 'fact', scope ?? 'workspace_private')
    if (duplicateId) {
      const existing = index.get(duplicateId)!
      const updated: Memory = {
        ...existing,
        text: sanitized,
        updatedAt: Date.now(),
        tags: Array.from(new Set([...(existing.tags || []), ...(tags || [])])).slice(0, 12),
        ...(resolvedAnchor.anchor ? { anchor: resolvedAnchor.anchor } : {}),
      }
      this.appendLine(workspacePath, updated)
      return { success: true, id: duplicateId, deduplicated: true }
    }

    const activeCount = Array.from(index.values()).filter(m => m.status === 'active').length
    if (activeCount >= DYNAMIC_STORE_SOFT_CAP) {
      return { success: false, error: `Memory store has reached ${DYNAMIC_STORE_SOFT_CAP} active entries` }
    }

    const memEvidence: MemoryEvidence[] = evidence ? [...evidence] : []
    if (conversationId) memEvidence.push({ kind: 'conversation', conversationId, messageId })
    if (memEvidence.length === 0 && resolvedAnchor.anchor) {
      memEvidence.push({
        kind: 'file',
        path: resolvedAnchor.anchor.path,
        ...(resolvedAnchor.anchor.line ? { lines: [resolvedAnchor.anchor.line, resolvedAnchor.anchor.line] as [number, number] } : {}),
      })
    }
    if (memEvidence.length === 0) memEvidence.push({ kind: 'tool_result', quote: 'agent:remember tool' })

    const now = Date.now()
    const memory: Memory = {
      id: `dyn_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      scope: scope ?? 'workspace_private',
      kind: kind ?? 'fact',
      text: sanitized,
      source: conversationId ? `conversation:${conversationId}` : 'agent:remember',
      evidence: memEvidence,
      ...(resolvedAnchor.anchor ? { anchor: resolvedAnchor.anchor } : {}),
      confidence: confidence ?? 'observed',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      tags: (tags ?? []).slice(0, 8),
      reviewState: 'auto',
      status: 'active',
    }

    this.appendLine(workspacePath, memory)
    return { success: true, id: memory.id }
  }

  async forget(request: MemoryForgetRequest): Promise<MemoryForgetResponse> {
    return this.withLatestIndex(request.workspacePath, () => this.forgetCurrent(request))
  }

  private forgetCurrent(request: MemoryForgetRequest): MemoryForgetResponse {
    const { workspacePath, id, reason } = request

    const existing = this.getIndex(workspacePath).get(id)
    if (!existing) return { success: false, error: `Memory not found: ${id}` }
    if (existing.status !== 'active') return { success: false, error: `Memory already ${existing.status}: ${id}` }

    const updated: Memory = {
      ...existing,
      status: 'rejected',
      updatedAt: Date.now(),
      tags: [...(existing.tags || []), reason ? `forget:${reason.slice(0, 30)}` : 'forget:manual'],
    }
    this.appendLine(workspacePath, updated)
    return { success: true }
  }

  async update(request: MemoryUpdateRequest): Promise<MemoryUpdateResponse> {
    return this.withLatestIndex(request.workspacePath, () => this.updateCurrent(request))
  }

  private updateCurrent(request: MemoryUpdateRequest): MemoryUpdateResponse {
    const { workspacePath, id, text, scope, kind, confidence, tags, anchor, pinned, reviewState, status } = request

    const existing = this.getIndex(workspacePath).get(id)
    if (!existing) return { success: false, error: `Memory not found: ${id}` }

    const updated: Memory = { ...existing, updatedAt: Date.now() }
    if (text !== undefined) {
      const sanitized = sanitizeMemoryText(text)
      if (!sanitized) return { success: false, error: 'Updated text is empty after sanitization' }
      updated.text = sanitized
    }
    if (anchor !== undefined) {
      const resolvedAnchor = resolveMemoryAnchorForWrite(workspacePath, {
        anchor,
        text: updated.text,
        scope: scope ?? updated.scope,
      })
      if (!resolvedAnchor.ok) return { success: false, error: resolvedAnchor.error }
      updated.anchor = resolvedAnchor.anchor
    }
    if (scope !== undefined) updated.scope = scope
    if (kind !== undefined) updated.kind = kind
    if (confidence !== undefined) updated.confidence = confidence
    if (tags !== undefined) updated.tags = tags.slice(0, 12)
    if (pinned !== undefined) updated.pinned = pinned
    if (reviewState !== undefined) updated.reviewState = reviewState
    if (status !== undefined) updated.status = status

    this.appendLine(workspacePath, updated)
    return { success: true }
  }

  invalidate(workspacePath: string): void {
    this.workspaceIndex.delete(workspacePath)
  }
}
