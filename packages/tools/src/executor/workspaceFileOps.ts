import { createHash } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  promises as fsPromises,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve as resolveNativePath } from 'node:path'
import type {
  FileByteRangeOptions,
  FileByteRangeResult,
  FileMutationResult,
  FileMutationState,
  FileRangeResult,
  ListTreeOptions,
  PatchPathIdentity,
  Result,
} from '@fluxos/contracts/toolExecutor'
import type { TreeNode } from '@fluxos/contracts/types'
import { hashText, withFileLockSync, writeFileAtomic } from '@fluxos/platform/fileIO'
import { CapabilityViolationError, type FilesystemAccess } from '../capabilityBoundary'
import { findClosestWorkspaceFile } from '../editHelpers'
import { FileByteRangeError, readFileByteRange } from '../fileByteRange'
import { readTextLineRange } from '../fileLineRange'
import { resolvePatchPathIdentities } from '../patchPaths'
import { assertTextFile, decodeText, decodeTextStream, readBoundedTextSnapshot } from '../textFile'
import { shouldSkipWorkspaceTraversalEntry } from '../workspacePathPolicy'

export const DEFAULT_READ_RANGE_LINES = 2000
export const DEFAULT_READ_RANGE_BYTES = 50 * 1024
export const MAX_READ_RANGE_SOURCE_VERSION_BYTES = 16 * 1024 * 1024

export interface WorkspaceFileOpsContext {
  readonly workspaceRoot: string
  resolvePath(path: string, access?: FilesystemAccess): string
  onFileMutation(safePath: string, operation: 'write' | 'delete', createdNewFile: boolean): void
}

function countSnapshotLines(text: string): number {
  if (text.length === 0) return 0
  let count = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') {
      count += 1
    } else if (text[i] === '\r') {
      if (text[i + 1] === '\n') i += 1
      count += 1
    }
  }
  if (text.endsWith('\n') || text.endsWith('\r')) {
    count = Math.max(1, count - 1)
  }
  return count
}

/**
 * Format a `FileRangeResult` with compact ASCII `L1: <line>` prefixes and
 * pagination continuation footer when truncated.
 */
export function formatReadFileRange(range: FileRangeResult & { totalLines?: number }): string {
  const rawLines = range.content ? range.content.split('\n') : []
  const numbered = rawLines
    .map((lineText, idx) => `L${range.startLine + idx}: ${lineText}`)
    .join('\n')
  if (range.truncated && !range.partialLine) {
    const totalPart = typeof range.totalLines === 'number' && range.totalLines > 0
      ? ` of ${range.totalLines}`
      : ''
    const footer = `[Showing lines ${range.startLine}-${range.endLine}${totalPart}. Use offset=${range.endLine + 1} to continue.]`
    return numbered ? `${numbered}\n${footer}` : footer
  }
  return numbered
}

export function formatMissingFileError(
  workspaceRoot: string,
  targetPath: string,
  baseMessage = 'File not found',
): string {
  try {
    const suggestion = findClosestWorkspaceFile(workspaceRoot, targetPath, {
      shouldSkipEntry: shouldSkipWorkspaceTraversalEntry,
    })
    if (suggestion) {
      return `${baseMessage}. Did you mean ${suggestion}?`
    }
  } catch {
    // Never fail error formatting if workspace scan hits an unreadable directory
  }
  return baseMessage
}

export async function resolveWorkspacePatchPaths(
  ctx: WorkspaceFileOpsContext,
  paths: string[],
  basePath: string,
  signal?: AbortSignal,
): Promise<Result<PatchPathIdentity[]>> {
  try {
    if (paths.length > 400) throw new Error('Patch path preflight exceeds 400 paths')
    const base = ctx.resolvePath(basePath, 'write')
    const resolved = paths.map(path => {
      if (/^[A-Za-z]:(?![\\/])/.test(path)) throw new Error(`Drive-relative patch paths are not supported: ${path}`)
      return ctx.resolvePath(resolveNativePath(base, path), 'write')
    })
    const identities = await resolvePatchPathIdentities(resolved, signal)
    return { success: true, data: identities.map(entry => ({ ...entry, relativePath: relative(base, entry.path) })) }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function readWorkspaceFile(
  ctx: WorkspaceFileOpsContext,
  path: string,
  options?: { maxBytes: number },
): Promise<Result<string>> {
  try {
    if (options) {
      const safeTarget = ctx.resolvePath(path)
      if (!existsSync(safeTarget)) {
        return { success: false, error: formatMissingFileError(ctx.workspaceRoot, safeTarget) }
      }
      const snapshot = await readBoundedTextSnapshot(() => safeTarget, options.maxBytes)
      return snapshot === undefined
        ? { success: false, error: `File exceeds the ${options.maxBytes}-byte read budget`, errorKind: 'validation' }
        : { success: true, data: snapshot }
    }
    const safePath = ctx.resolvePath(path)
    if (!existsSync(safePath)) return { success: false, error: formatMissingFileError(ctx.workspaceRoot, safePath) }
    if (!statSync(safePath).isFile()) return { success: false, error: 'Path is not a file' }
    const content = decodeText(await fsPromises.readFile(safePath))
    return { success: true, data: content }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { success: false, error: formatMissingFileError(ctx.workspaceRoot, path) }
    }
    return { success: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function readWorkspaceFileRange(
  ctx: WorkspaceFileOpsContext,
  path: string,
  offset = 0,
  limit = DEFAULT_READ_RANGE_LINES,
  maxBytes = DEFAULT_READ_RANGE_BYTES,
): Promise<Result<FileRangeResult & { totalLines?: number; formattedContent?: string }>> {
  let stream: ReturnType<typeof createReadStream> | undefined
  try {
    const safePath = ctx.resolvePath(path)
    if (!existsSync(safePath)) return { success: false, error: formatMissingFileError(ctx.workspaceRoot, safePath) }
    if (!statSync(safePath).isFile()) return { success: false, error: 'Path is not a file' }
    if (![offset, limit, maxBytes].every(Number.isFinite)) {
      return { success: false, error: 'File range limits must be finite numbers', errorKind: 'validation' }
    }
    const start = Math.max(0, Math.floor(offset))
    const lines = Math.max(1, Math.min(2000, Math.floor(limit)))
    const bytes = Math.max(4096, Math.min(2 * 1024 * 1024, Math.floor(maxBytes)))
    const snapshot = await readBoundedTextSnapshot(() => ctx.resolvePath(path), MAX_READ_RANGE_SOURCE_VERSION_BYTES)
    if (snapshot !== undefined) {
      const chunks = (async function* () { yield snapshot })()
      const result = await readTextLineRange(chunks, start, lines, bytes)
      const totalLines = countSnapshotLines(snapshot)
      const enriched = {
        ...result,
        totalLines,
        sourceVersion: hashText(snapshot),
      }
      return {
        success: true,
        data: {
          ...enriched,
          formattedContent: formatReadFileRange(enriched),
        },
      }
    }
    await assertTextFile(safePath)
    stream = createReadStream(safePath, { highWaterMark: 16 * 1024 })
    const result = await readTextLineRange(decodeTextStream(stream as AsyncIterable<Buffer>), start, lines, bytes)
    return {
      success: true,
      data: {
        ...result,
        formattedContent: formatReadFileRange(result),
      },
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { success: false, error: formatMissingFileError(ctx.workspaceRoot, path) }
    }
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    stream?.destroy()
  }
}

export async function readWorkspaceFileBytes(
  ctx: WorkspaceFileOpsContext,
  path: string,
  options: FileByteRangeOptions = {},
): Promise<Result<FileByteRangeResult>> {
  try {
    return { success: true, data: await readFileByteRange(() => ctx.resolvePath(path), options) }
  } catch (error) {
    const baseMessage = (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? formatMissingFileError(ctx.workspaceRoot, path)
      : (error instanceof Error ? error.message : String(error))
    return {
      success: false,
      error: baseMessage,
      errorKind: options.signal?.aborted
        ? 'abort'
        : error instanceof CapabilityViolationError
          ? 'permission'
          : error instanceof FileByteRangeError
            ? 'validation'
            : 'environment',
    }
  }
}

export async function writeWorkspaceFile(
  ctx: WorkspaceFileOpsContext,
  path: string,
  content: string,
  metadata?: Record<string, unknown>,
): Promise<FileMutationResult> {
  const outcome: { mutation: FileMutationState } = { mutation: 'not_committed' }
  try {
    let safePath = ctx.resolvePath(path, 'write')
    if (safePath === ctx.workspaceRoot) {
      return { success: false, mutation: 'not_committed', error: `Cannot write file onto workspace root directory: ${path}`, errorKind: 'validation' }
    }
    const dir = dirname(safePath)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    safePath = ctx.resolvePath(safePath, 'write')
    const existedBeforeWrite = existsSync(safePath)
    const lockPath = join(dir, `.${basename(safePath)}.fluxagent-write.lock`)
    await writeFileAtomic(safePath, content, {
      lockPath,
      onPublicationState: state => { outcome.mutation = state === 'published' ? 'committed' : 'unknown' },
      expectNotExists: metadata?.expectNotExists === true,
      beforeCommit: () => {
        if (metadata?.expectNotExists === true && existsSync(safePath)) {
          throw new Error(`Write conflict: file already exists: ${path}`)
        }
        if (typeof metadata?.expectedHash === 'string') {
          if (!existsSync(safePath)) throw new Error(`Write conflict: file was deleted: ${path}`)
          if (createHash('sha256').update(readFileSync(safePath)).digest('hex') !== metadata.expectedHash) {
            throw new Error(`Write conflict: file changed since it was read: ${path}`)
          }
        }
      },
    })
    ctx.onFileMutation(safePath, 'write', !existedBeforeWrite)
    return { success: true, mutation: 'committed' }
  } catch (e) {
    if (outcome.mutation !== 'committed' && metadata?.expectNotExists === true && (e as NodeJS.ErrnoException).code === 'EEXIST') {
      return { success: false, mutation: 'not_committed', error: `Write conflict: file already exists: ${path}` }
    }
    return { success: false, mutation: outcome.mutation, error: String(e), errorKind: e instanceof CapabilityViolationError ? 'permission' : 'execution' }
  }
}

export async function deleteWorkspaceFile(
  ctx: WorkspaceFileOpsContext,
  path: string,
  options?: { recursive?: boolean; expectedHash?: string },
): Promise<FileMutationResult> {
  let mutation: FileMutationState = 'not_committed'
  try {
    const safePath = ctx.resolvePath(path, 'write')
    if (safePath === ctx.workspaceRoot) {
      return { success: false, mutation, error: 'Cannot delete the workspace root directory', errorKind: 'validation' }
    }
    return withFileLockSync(join(dirname(safePath), `.${basename(safePath)}.fluxagent-write.lock`), () => {
      if (!existsSync(safePath)) return { success: false, mutation, error: 'File not found' }
      const expectedHash = options?.expectedHash
      if (typeof expectedHash === 'string') {
        const actualHash = hashText(readFileSync(safePath, 'utf-8'))
        if (actualHash !== expectedHash) {
          return { success: false, mutation, error: `Delete conflict: file changed since it was read: ${path}` }
        }
      }
      mutation = 'unknown'
      rmSync(safePath, { recursive: options?.recursive ?? false, force: true })
      mutation = 'committed'
      ctx.onFileMutation(safePath, 'delete', false)
      return { success: true, mutation }
    })
  } catch (e) {
    return { success: false, mutation, error: String(e), errorKind: e instanceof CapabilityViolationError ? 'permission' : 'execution' }
  }
}

export async function moveWorkspaceFile(
  ctx: WorkspaceFileOpsContext,
  sourcePath: string,
  destinationPath: string,
  options?: { expectedHash?: string; expectedDestinationHash?: string },
): Promise<Result<void>> {
  try {
    const safeSourcePath = ctx.resolvePath(sourcePath, 'write')
    const rawDestCheck = ctx.resolvePath(destinationPath, 'write')
    if (safeSourcePath === ctx.workspaceRoot || rawDestCheck === ctx.workspaceRoot) {
      return { success: false, error: 'Cannot move the workspace root directory' }
    }
    const parent = dirname(rawDestCheck)
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
    const canonicalParent = ctx.resolvePath(parent, 'write')
    const requestedDestLeaf = basename(destinationPath.replace(/[\\/]+$/, ''))
    const safeDestinationPath = requestedDestLeaf && requestedDestLeaf !== '.' && requestedDestLeaf !== '..'
      ? join(canonicalParent, requestedDestLeaf)
      : rawDestCheck
    const sameUnderlyingFile = safeSourcePath === rawDestCheck
    const locks = [...new Set([safeSourcePath, rawDestCheck])]
      .sort()
      .map(target => join(dirname(target), `.${basename(target)}.fluxagent-write.lock`))
    const runMove = () => {
      if (!existsSync(safeSourcePath)) return { success: false, error: `File not found: ${sourcePath}` }
      if (statSync(safeSourcePath).isDirectory()) return { success: false, error: `Cannot move directory with moveFile: ${sourcePath}` }
      if (typeof options?.expectedHash === 'string') {
        const actualHash = hashText(readFileSync(safeSourcePath, 'utf-8'))
        if (actualHash !== options.expectedHash) {
          return { success: false, error: `Move conflict: source changed since it was read: ${sourcePath}` }
        }
      }
      if (!sameUnderlyingFile && existsSync(safeDestinationPath)) {
        if (statSync(safeDestinationPath).isDirectory()) return { success: false, error: `Cannot overwrite directory: ${destinationPath}` }
        if (typeof options?.expectedDestinationHash === 'string') {
          const actualHash = hashText(readFileSync(safeDestinationPath, 'utf-8'))
          if (actualHash !== options.expectedDestinationHash) {
            return { success: false, error: `Move conflict: destination changed since it was read: ${destinationPath}` }
          }
        }
      }
      renameSync(safeSourcePath, safeDestinationPath)
      return { success: true }
    }
    const moveRes = locks.length === 1
      ? withFileLockSync(locks[0]!, runMove)
      : withFileLockSync(locks[0]!, () => withFileLockSync(locks[1]!, runMove))
    if (moveRes.success) {
      ctx.onFileMutation(safeDestinationPath, 'write', false)
    }
    return moveRes
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

export function buildWorkspaceTree(
  dirPath: string,
  maxDepth: number,
  depth = 0,
  budget: { remaining: number } = { remaining: 20_000 },
  maxEntriesPerDirectory = 500,
): TreeNode {
  const name = depth === 0 ? dirPath : dirPath.split(/[\\/]/).pop() || dirPath
  const node: TreeNode = { name, type: 'directory', children: [] }
  budget.remaining = Math.max(0, budget.remaining - 1)

  if (depth >= maxDepth) return node
  if (budget.remaining <= 0) return { ...node, truncated: true }

  try {
    const entries = readdirSync(dirPath, { withFileTypes: true })
      .filter(entry => !entry.isSymbolicLink() && !shouldSkipWorkspaceTraversalEntry(entry.name))
      .sort((left, right) => left.name.localeCompare(right.name))
    if (entries.length > maxEntriesPerDirectory) node.truncated = true
    for (const entry of entries.slice(0, maxEntriesPerDirectory)) {
      if (budget.remaining <= 0) {
        node.truncated = true
        break
      }
      const fullPath = join(dirPath, entry.name)
      if (entry.isDirectory()) {
        const child = buildWorkspaceTree(fullPath, maxDepth, depth + 1, budget, maxEntriesPerDirectory)
        node.children!.push(child)
        if (child.truncated) node.truncated = true
      } else {
        budget.remaining -= 1
        node.children!.push({ name: entry.name, type: 'file' })
      }
    }
  } catch (error) {
    if (depth === 0) throw error
    node.truncated = true
  }

  return node
}

export async function listWorkspaceTree(
  ctx: WorkspaceFileOpsContext,
  path = '.',
  options: ListTreeOptions = {},
): Promise<Result<TreeNode>> {
  try {
    const normalizedPath = typeof path === 'string' && path.trim().length > 0 ? path : '.'
    const maxDepth = Math.max(0, Math.min(5, Math.floor(options.maxDepth ?? 3)))
    const maxEntriesPerDirectory = Math.max(1, Math.min(500, Math.floor(options.maxEntriesPerDirectory ?? 500)))
    const maxNodes = Math.max(1, Math.min(20_000, Math.floor(options.maxNodes ?? 20_000)))
    const resolved = ctx.resolvePath(normalizedPath)
    if (!statSync(resolved).isDirectory()) return { success: false, error: 'Path is not a directory' }
    const root = buildWorkspaceTree(resolved, maxDepth, 0, { remaining: maxNodes }, maxEntriesPerDirectory)
    return { success: true, data: root }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}
