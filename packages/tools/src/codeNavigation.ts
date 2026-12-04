import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type {
  CodeLocation,
  CodeNavigationRequest,
  CodeNavigationResult,
  Result,
} from '@fluxos/contracts/toolExecutor'
import { CapabilityBoundary } from './capabilityBoundary'
import { diagnoseEditedFilesSync } from './postEditDiagnostics'
import {
  detectPolyglotLspLanguage,
  PolyglotLspManager,
  type ExtendedCodeLocation,
  type LspSymbolOutline,
  type PolyglotLspManagerOptions,
  type PolyglotLspOperation,
} from './lsp/lspManager'

const require = createRequire(import.meta.url)

export type ExtendedNavigationOperation = PolyglotLspOperation

export interface ExtendedCodeNavigationRequest extends Omit<CodeNavigationRequest, 'operation'> {
  operation: ExtendedNavigationOperation
  query?: string
}

export interface ExtendedCodeNavigationResult extends Omit<CodeNavigationResult, 'operation' | 'status' | 'locations'> {
  operation: ExtendedNavigationOperation
  status: CodeNavigationResult['status'] | 'unavailable'
  reason?: string
  probedCandidates?: string[]
  lspStatus?: 'semantic' | 'unavailable'
  lspUnavailableReason?: string
  locations: ExtendedCodeLocation[]
  symbols?: LspSymbolOutline[]
  hoverText?: string
}

export interface LspPostEditDiagnostic {
  path: string
  relativePath: string
  line: number
  column: number
  endLine: number
  endColumn: number
  code?: string | number
  severity: 'error'
  message: string
  fingerprint: string
}

export interface CollectPostEditDiagnosticsOptions {
  /** Fingerprints already present prior to this edit; matching fingerprints are omitted if provided. */
  previousFingerprints?: ReadonlySet<string>
  maxPerFile?: number
  maxTotal?: number
  spawnLspIfIdle?: boolean
  /**
   * When true, editing `.py`/`.rs`/`.go`/`.c`/`.cpp` files with no active LSP
   * session kicks off non-blocking background LSP startup so Turn 2+ receives
   * full semantic diagnostics without delaying Turn 1's 450ms budget.
   */
  warmLspInBackground?: boolean
  timeoutMs?: number
}

export interface PostEditLspDiagnosticsReport {
  diagnostics: LspPostEditDiagnostic[]
  /** All active error fingerprints across the inspected files (prior to previousFingerprints suppression). */
  fingerprints: string[]
  /** Ready-to-inject `<lsp_diagnostics>...</lsp_diagnostics>` block, or `""` when no errors remain. */
  formatted: string
}

export interface CodeNavigationServiceOptions {
  timeoutMs?: number
  lspManager?: PolyglotLspManager
  lspOptions?: PolyglotLspManagerOptions
  /**
   * When true (default), falls back to the built-in structural analyzer for
   * `definition` / `references` / `diagnostics` / `documentSymbols` / `workspaceSymbols`
   * if the external language server binary is not installed on the host.
   * When false, returns `{ status: 'unavailable', reason }` directly.
   */
  structuralFallback?: boolean
}

const VALID_OPERATIONS = new Set<string>([
  'definition',
  'references',
  'hover',
  'documentSymbols',
  'workspaceSymbols',
  'implementations',
  'diagnostics',
])

const POSITION_OPERATIONS = new Set<string>([
  'definition',
  'references',
  'hover',
  'implementations',
])

const TS_JS_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
])

function hasLanguageProjectManifest(
  workspaceRoot: string,
  targetPath: string,
  language: string,
): boolean {
  const manifests =
    language === 'rust'
      ? ['Cargo.toml', 'rust-project.json']
      : language === 'go'
        ? ['go.mod', 'go.work']
        : []
  if (manifests.length === 0) return true
  let cursor = dirname(targetPath)
  while (true) {
    if (manifests.some(name => existsSync(join(cursor, name)))) {
      return true
    }
    if (cursor === workspaceRoot) break
    const parent = dirname(cursor)
    if (parent === cursor) break
    const rel = relative(workspaceRoot, parent)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) break
    cursor = parent
  }
  return false
}

function resolveCodeNavigationWorkerPath(): string {
  try {
    const selfPath = fileURLToPath(import.meta.url)
    if (selfPath.endsWith('.ts')) {
      const tsWorker = resolve(dirname(selfPath), 'codeNavigationWorker.ts')
      if (existsSync(tsWorker)) {
        return tsWorker
      }
    }
    const siblingJs = resolve(dirname(selfPath), 'codeNavigationWorker.js').replace(
      /\.asar([\\/])/,
      '.asar.unpacked$1',
    )
    if (existsSync(siblingJs)) {
      return siblingJs
    }
  } catch {
    // Fall back to package exports resolution
  }
  return require
    .resolve('@fluxos/tools/codeNavigationWorker')
    .replace(/\.asar([\\/])/, '.asar.unpacked$1')
}

export function formatLspDiagnosticsBlock(diagnostics: readonly LspPostEditDiagnostic[]): string {
  if (diagnostics.length === 0) return ''
  const lines = diagnostics.map(item => {
    const codeSuffix = item.code !== undefined && String(item.code).length > 0
      ? ` ${typeof item.code === 'number' ? `TS${item.code}` : item.code}`
      : ''
    const cleanMessage = item.message.replace(/\s+/g, ' ').trim()
    return `${item.relativePath}:${item.line}:${item.column} - error${codeSuffix}: ${cleanMessage}`
  })
  return [
    '<lsp_diagnostics>',
    ...lines,
    '</lsp_diagnostics>',
  ].join('\n')
}

export function validateNavigation(request: ExtendedCodeNavigationRequest): string | undefined {
  if (!VALID_OPERATIONS.has(request.operation)) return 'Unsupported navigation operation'
  if (!request.path || request.path.includes('\0')) return 'A nonempty source path is required'
  if (POSITION_OPERATIONS.has(request.operation)) {
    if (
      !Number.isSafeInteger(request.line) ||
      request.line! < 1 ||
      !Number.isSafeInteger(request.column) ||
      request.column! < 1
    ) {
      return `${request.operation} requires one-based line and UTF-16 column`
    }
  } else if (request.line !== undefined || request.column !== undefined) {
    return `${request.operation} operates on a file/workspace; omit line and column`
  }
  for (const version of [request.sourceVersion, request.projectVersion]) {
    if (version !== undefined && !/^[a-f0-9]{64}$/.test(version)) {
      return 'Versions must be SHA-256 values returned by code_navigation'
    }
  }
  if (request.offset !== undefined && (!Number.isSafeInteger(request.offset) || request.offset < 0)) {
    return 'offset must be a nonnegative safe integer'
  }
  if ((request.offset ?? 0) > 0 && !request.projectVersion) {
    return 'Nonzero offset requires project_version; refresh if the project changed'
  }
  if (
    request.limit !== undefined &&
    (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 500)
  ) {
    return 'limit must be an integer from 1 to 500'
  }
  return undefined
}

/**
 * Warm pooled TypeScript compiler workers (up to 2 concurrent, 30s idle eviction)
 * paired with an on-demand `PolyglotLspManager` pool for Python, Rust, Go, and C/C++.
 */
export class CodeNavigationService {
  private static readonly MAX_CONCURRENCY = 2
  private static readonly IDLE_TTL_MS = 30_000
  private active = 0
  private sequence = 0
  private shuttingDown = false
  private shutdownEpoch = 0
  private readonly timeoutMs: number
  private readonly structuralFallback: boolean
  readonly lspManager: PolyglotLspManager
  private readonly ownsLspManager: boolean
  private readonly warmingLspSessions = new Map<string, Promise<void>>()

  private readonly idlePool: Array<{
    worker: Worker
    timer: ReturnType<typeof setTimeout>
    cleanupIdleListeners: () => void
  }> = []

  constructor(timeoutMsOrOptions: number | CodeNavigationServiceOptions = 10_000) {
    if (typeof timeoutMsOrOptions === 'number') {
      this.timeoutMs = timeoutMsOrOptions
      this.structuralFallback = true
      this.lspManager = new PolyglotLspManager()
      this.ownsLspManager = true
    } else {
      this.timeoutMs = timeoutMsOrOptions.timeoutMs ?? 10_000
      this.structuralFallback = timeoutMsOrOptions.structuralFallback ?? true
      if (timeoutMsOrOptions.lspManager) {
        this.lspManager = timeoutMsOrOptions.lspManager
        this.ownsLspManager = false
      } else {
        this.lspManager = new PolyglotLspManager(timeoutMsOrOptions.lspOptions)
        this.ownsLspManager = true
      }
    }
  }

  private acquireWorker(): Worker {
    while (this.idlePool.length > 0) {
      const entry = this.idlePool.pop()!
      clearTimeout(entry.timer)
      entry.cleanupIdleListeners()
      entry.worker.ref()
      return entry.worker
    }
    const workerPath = resolveCodeNavigationWorkerPath()
    return new Worker(workerPath, {
      resourceLimits: { maxOldGenerationSizeMb: 384, stackSizeMb: 8 },
    })
  }

  private releaseWorker(worker: Worker): void {
    if (this.idlePool.length >= CodeNavigationService.MAX_CONCURRENCY) {
      void worker.terminate()
      return
    }
    worker.unref()
    const evict = () => {
      const idx = this.idlePool.findIndex(item => item.worker === worker)
      if (idx >= 0) {
        const [removed] = this.idlePool.splice(idx, 1)
        clearTimeout(removed!.timer)
        removed!.cleanupIdleListeners()
      }
      void worker.terminate()
    }
    const onIdleError = () => evict()
    const onIdleExit = () => evict()
    const cleanupIdleListeners = () => {
      worker.off('error', onIdleError)
      worker.off('exit', onIdleExit)
    }
    worker.once('error', onIdleError)
    worker.once('exit', onIdleExit)
    const timer = setTimeout(evict, CodeNavigationService.IDLE_TTL_MS)
    timer.unref?.()
    this.idlePool.push({ worker, timer, cleanupIdleListeners })
  }

  run(workspace: string, request: CodeNavigationRequest): Promise<Result<CodeNavigationResult>>
  run(workspace: string, request: ExtendedCodeNavigationRequest): Promise<Result<ExtendedCodeNavigationResult>>
  async run(
    workspace: string,
    request: ExtendedCodeNavigationRequest,
  ): Promise<Result<ExtendedCodeNavigationResult>> {
    const invalid = validateNavigation(request)
    if (invalid) return { success: false, errorKind: 'validation', error: invalid }
    if (request.signal?.aborted) return { success: false, errorKind: 'abort', error: 'Code navigation cancelled' }

    const ext = extname(request.path).toLowerCase()
    const polyglotLang = !TS_JS_EXTENSIONS.has(ext) ? detectPolyglotLspLanguage(request.path) : null

    if (polyglotLang) {
      const lspOutcome = await this.tryRunPolyglotLsp(workspace, request)
      if (lspOutcome) {
        return lspOutcome
      }
    }

    const workerRes = await this.runWorkerQuery(workspace, request)
    if (workerRes.success && workerRes.data && workerRes.data.status === 'unavailable' && !workerRes.data.lspStatus) {
      workerRes.data.lspStatus = 'unavailable'
      workerRes.data.lspUnavailableReason = workerRes.data.warning
      workerRes.data.reason = workerRes.data.warning
    }
    return workerRes
  }

  clearNegativeLspBinaryCache(): void {
    this.lspManager.clearNegativeBinaryCache()
  }

  private async tryRunPolyglotLsp(
    workspace: string,
    request: ExtendedCodeNavigationRequest,
  ): Promise<Result<ExtendedCodeNavigationResult> | null> {
    let workspaceRoot: string
    let resolvedTarget: string
    try {
      workspaceRoot = realpathSync.native(workspace)
      const boundary = new CapabilityBoundary(workspaceRoot, 'read-only')
      resolvedTarget = boundary.resolvePath(
        isAbsolute(request.path) ? request.path : resolve(workspaceRoot, request.path),
        'read',
      )
      if (!existsSync(resolvedTarget) || !statSync(resolvedTarget).isFile()) {
        return { success: false, errorKind: 'environment', error: 'Source file is unavailable' }
      }
    } catch (error) {
      return {
        success: false,
        errorKind: 'permission',
        error: error instanceof Error ? error.message : String(error),
      }
    }

    if (request.sourceVersion) {
      const currentVer = createHash('sha256').update(readFileSync(resolvedTarget)).digest('hex')
      if (currentVer !== request.sourceVersion) {
        return {
          success: false,
          errorKind: 'validation',
          error: 'source_version changed; rerun without the old version to refresh the position',
        }
      }
    }

    const effectiveTimeout = Number.isFinite(this.timeoutMs)
      ? Math.max(50, Math.min(10_000, this.timeoutMs))
      : 10_000

    try {
      const lspRes = await this.lspManager.query(workspaceRoot, {
        operation: request.operation,
        path: resolvedTarget,
        line: request.line,
        column: request.column,
        query: request.query,
        offset: request.offset,
        limit: request.limit,
        timeoutMs: effectiveTimeout,
        signal: request.signal,
      })

      if (lspRes.status === 'unavailable') {
        const isLspOnlyOperation = request.operation === 'hover' || request.operation === 'implementations'
        if (!this.structuralFallback || isLspOnlyOperation) {
          return {
            success: true,
            data: {
              operation: request.operation,
              status: 'unavailable',
              reason: lspRes.reason,
              probedCandidates: lspRes.probedCandidates,
              lspStatus: 'unavailable',
              lspUnavailableReason: lspRes.reason,
              language: lspRes.language,
              path: resolvedTarget,
              workspaceRoot,
              locations: [],
              inferredProject: true,
              capturedAt: new Date().toISOString(),
              filesAnalyzed: 0,
              total: 0,
              totalIsExact: false,
              truncated: false,
              issues: ['lsp_unavailable'],
              warning: lspRes.reason,
            },
          }
        }

        // Fall back to structural analyzer in worker and annotate unavailability reason
        const fallbackRes = await this.runWorkerQuery(workspace, request)
        if (fallbackRes.success && fallbackRes.data) {
          fallbackRes.data.lspStatus = 'unavailable'
          fallbackRes.data.lspUnavailableReason = lspRes.reason
          fallbackRes.data.reason = lspRes.reason
        }
        return fallbackRes
      }

      const unmanifestedEmptySemantic =
        this.structuralFallback
        && (request.operation === 'definition' || request.operation === 'references')
        && lspRes.locations.length === 0
        && (lspRes.language === 'rust' || lspRes.language === 'go')
        && !hasLanguageProjectManifest(workspaceRoot, resolvedTarget, lspRes.language)
      if (unmanifestedEmptySemantic) {
        const fallbackRes = await this.runWorkerQuery(workspace, request)
        if (fallbackRes.success && fallbackRes.data) {
          const reason = `No ${lspRes.language === 'rust' ? 'Cargo.toml' : 'go.mod'} manifest found for semantic project analysis`
          fallbackRes.data.lspStatus = 'unavailable'
          fallbackRes.data.lspUnavailableReason = reason
          fallbackRes.data.reason = reason
        }
        return fallbackRes
      }

      const projectVersion = createHash('sha256')
        .update(JSON.stringify({ lsp: lspRes.serverLabel, path: resolvedTarget, ver: lspRes.sourceVersion }))
        .digest('hex')
      if (request.projectVersion && request.projectVersion !== projectVersion) {
        return {
          success: false,
          errorKind: 'validation',
          error: 'project_version changed; rerun without the old version to refresh all locations',
        }
      }

      return {
        success: true,
        data: {
          operation: request.operation,
          status: 'semantic',
          lspStatus: 'semantic',
          language: lspRes.language,
          path: resolvedTarget,
          workspaceRoot,
          locations: lspRes.locations,
          ...(lspRes.symbols ? { symbols: lspRes.symbols } : {}),
          ...(lspRes.hoverText !== undefined ? { hoverText: lspRes.hoverText } : {}),
          compilerVersion: lspRes.serverVersion ? `${lspRes.serverLabel} ${lspRes.serverVersion}` : lspRes.serverLabel,
          inferredProject: false,
          sourceVersion: lspRes.sourceVersion,
          projectVersion,
          capturedAt: new Date().toISOString(),
          filesAnalyzed: 1,
          total: lspRes.total,
          totalIsExact: lspRes.issues.length === 0,
          truncated: lspRes.truncated,
          ...(lspRes.nextOffset !== undefined ? { nextOffset: lspRes.nextOffset } : {}),
          issues: lspRes.issues,
          warning: lspRes.warning,
        },
      }
    } catch (error) {
      if (request.signal?.aborted) {
        return { success: false, errorKind: 'abort', error: 'Code navigation cancelled' }
      }
      const reason = error instanceof Error ? error.message : String(error)
      const isLspOnlyOperation = request.operation === 'hover' || request.operation === 'implementations'
      if (this.structuralFallback && !isLspOnlyOperation) {
        const fallbackRes = await this.runWorkerQuery(workspace, request)
        if (fallbackRes.success && fallbackRes.data) {
          fallbackRes.data.lspStatus = 'unavailable'
          fallbackRes.data.lspUnavailableReason = reason
          fallbackRes.data.reason = reason
        }
        return fallbackRes
      }
      return {
        success: false,
        errorKind: 'environment',
        error: reason,
      }
    }
  }

  private async runWorkerQuery(
    workspace: string,
    request: ExtendedCodeNavigationRequest,
  ): Promise<Result<ExtendedCodeNavigationResult>> {
    if (this.active >= CodeNavigationService.MAX_CONCURRENCY) {
      return {
        success: false,
        errorKind: 'environment',
        error: 'Two compiler queries are already running; retry after one completes',
      }
    }
    this.active++
    let worker: Worker | undefined
    try {
      const { signal, ...input } = request
      worker = this.acquireWorker()
      const activeWorker = worker
      const queryId = ++this.sequence
      return await new Promise<Result<ExtendedCodeNavigationResult>>(resolveResult => {
        let settled = false
        const cleanupListeners = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          activeWorker.off('message', onMessage)
          activeWorker.off('error', onError)
          activeWorker.off('exit', onExit)
        }
        const finishKeepWarm = (result: Result<ExtendedCodeNavigationResult>) => {
          if (settled) return
          settled = true
          cleanupListeners()
          this.releaseWorker(activeWorker)
          resolveResult(result)
        }
        const finishTerminate = async (result: Result<ExtendedCodeNavigationResult>) => {
          if (settled) return
          settled = true
          cleanupListeners()
          try {
            await activeWorker.terminate()
          } finally {
            resolveResult(result)
          }
        }
        const onMessage = (
          payload:
            | { id?: number; result?: Result<ExtendedCodeNavigationResult> }
            | Result<ExtendedCodeNavigationResult>,
        ) => {
          if (payload && typeof payload === 'object' && 'id' in payload && payload.result) {
            if (payload.id !== queryId) return
            finishKeepWarm(payload.result)
            return
          }
          finishKeepWarm(payload as Result<ExtendedCodeNavigationResult>)
        }
        const onError = (error: Error) => {
          void finishTerminate({
            success: false,
            errorKind: 'environment',
            error: `Compiler worker failed: ${error.message}`,
          })
        }
        const onExit = (code: number) => {
          if (!settled) {
            void finishTerminate({
              success: false,
              errorKind: 'environment',
              error: `Compiler worker exited without a result (${code})`,
            })
          }
        }
        const abort = () => {
          void finishTerminate({
            success: false,
            errorKind: 'abort',
            error: 'Code navigation cancelled; compiler worker terminated',
          })
        }
        const timeoutMs = Number.isFinite(this.timeoutMs)
          ? Math.max(1, Math.min(10_000, this.timeoutMs))
          : 10_000
        const timer = setTimeout(() => {
          void finishTerminate({
            success: false,
            errorKind: 'environment',
            error: `Code navigation exceeded ${timeoutMs} ms; compiler worker terminated. Narrow the project.`,
          })
        }, timeoutMs)
        activeWorker.on('message', onMessage)
        activeWorker.once('error', onError)
        activeWorker.once('exit', onExit)
        signal?.addEventListener('abort', abort, { once: true })
        if (signal?.aborted) {
          abort()
          return
        }
        activeWorker.postMessage({ id: queryId, workspace, request: input })
      })
    } catch (error) {
      if (worker) await worker.terminate().catch(() => undefined)
      return {
        success: false,
        errorKind: 'environment',
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      this.active--
    }
  }

  /**
   * Non-blocking passive post-edit diagnostics collector (`SPEC-07` §2.2 / `SPEC-15` §3.2).
   * Queries fresh `Error`-severity diagnostics from the warm TypeScript worker
   * or active/available Polyglot LSP servers within `timeoutMs` (default 450ms),
   * deduplicating by `(file, line, col, code, message)` fingerprint and capping
   * output to 8 errors/file and 20 errors total.
   */
  async collectPostEditDiagnostics(
    workspacePath: string,
    filePaths: readonly string[],
    timeoutMsOrOptions: number | CollectPostEditDiagnosticsOptions = 450,
    maybeOptions: CollectPostEditDiagnosticsOptions = {},
  ): Promise<PostEditLspDiagnosticsReport> {
    const options = typeof timeoutMsOrOptions === 'number' ? maybeOptions : timeoutMsOrOptions
    const rawTimeoutMs = typeof timeoutMsOrOptions === 'number' ? timeoutMsOrOptions : (options.timeoutMs ?? 450)
    const budgetMs = Math.max(25, Math.min(10_000, rawTimeoutMs))
    const deadline = Date.now() + budgetMs
    const maxPerFile = Math.max(1, options.maxPerFile ?? 8)
    const maxTotal = Math.max(1, options.maxTotal ?? 20)

    let workspaceRoot: string
    try {
      workspaceRoot = realpathSync.native(workspacePath)
    } catch {
      return { diagnostics: [], fingerprints: [], formatted: '' }
    }

    const boundary = new CapabilityBoundary(workspaceRoot, 'read-only')
    const uniqueTargets: Array<{ absPath: string; relPath: string; ext: string }> = []
    const seenPaths = new Set<string>()

    for (const rawPath of filePaths) {
      if (!rawPath) continue
      try {
        const absPath = boundary.resolvePath(
          isAbsolute(rawPath) ? rawPath : resolve(workspaceRoot, rawPath),
          'read',
        )
        if (seenPaths.has(absPath)) continue
        if (!existsSync(absPath) || !statSync(absPath).isFile()) continue
        seenPaths.add(absPath)
        const relPath = relative(workspaceRoot, absPath).split(sep).join('/')
        uniqueTargets.push({ absPath, relPath, ext: extname(absPath).toLowerCase() })
      } catch {
        continue
      }
    }

    if (uniqueTargets.length === 0) {
      return { diagnostics: [], fingerprints: [], formatted: '' }
    }

    if (options.warmLspInBackground === true && options.spawnLspIfIdle !== true) {
      const coldPolyglotPaths = uniqueTargets
        .filter(target => {
          if (TS_JS_EXTENSIONS.has(target.ext)) return false
          const lang = detectPolyglotLspLanguage(target.absPath)
          return Boolean(lang && lang !== 'typescript' && !this.lspManager.hasActiveSession(workspaceRoot, lang))
        })
        .map(target => target.absPath)
      if (coldPolyglotPaths.length > 0) {
        this.warmExternalLspForFiles(workspaceRoot, coldPolyglotPaths)
      }
    }

    const allFingerprints = new Set<string>()
    const collected: LspPostEditDiagnostic[] = []
    const perFileCounts = new Map<string, number>()

    const recordDiagnostic = (
      absPath: string,
      relPath: string,
      line: number,
      column: number,
      endLine: number,
      endColumn: number,
      code: string | number | undefined,
      message: string,
    ) => {
      const normalizedCode = code !== undefined ? String(code) : ''
      const fingerprint = `${relPath}:${line}:${column}:${normalizedCode}:${message}`
      allFingerprints.add(fingerprint)
      if (options.previousFingerprints?.has(fingerprint)) return
      if (collected.length >= maxTotal) return
      const fileCount = perFileCounts.get(absPath) ?? 0
      if (fileCount >= maxPerFile) return
      if (collected.some(d => d.fingerprint === fingerprint)) return

      perFileCounts.set(absPath, fileCount + 1)
      collected.push({
        path: absPath,
        relativePath: relPath,
        line,
        column,
        endLine,
        endColumn,
        ...(code !== undefined ? { code } : {}),
        severity: 'error',
        message,
        fingerprint,
      })
    }

    for (const target of uniqueTargets) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break

      if (TS_JS_EXTENSIONS.has(target.ext)) {
        // Race non-destructive worker query against soft budget; let cold worker finish warming in background if slow.
        let timedOutSoft = false
        let softTimer: ReturnType<typeof setTimeout> | undefined
        const workerPromise = this.runWorkerQuery(workspaceRoot, {
          operation: 'diagnostics',
          path: target.absPath,
        })
        const softRace = await Promise.race([
          workerPromise,
          new Promise<null>(resolveNull => {
            softTimer = setTimeout(() => {
              timedOutSoft = true
              resolveNull(null)
            }, remaining)
            softTimer.unref?.()
          }),
        ])
        if (softTimer) clearTimeout(softTimer)

        if (!timedOutSoft && softRace && softRace.success && softRace.data) {
          for (const loc of softRace.data.locations) {
            if (loc.category !== 'error') continue
            const formattedCode = loc.code !== undefined ? `TS${loc.code}` : undefined
            recordDiagnostic(
              target.absPath,
              target.relPath,
              loc.line,
              loc.column,
              loc.endLine,
              loc.endColumn,
              formattedCode,
              loc.message ?? loc.preview,
            )
          }
        } else {
          // Instant syntax-level fallback if TS worker was cold/busy
          try {
            const content = readFileSync(target.absPath, 'utf8')
            const syncSyntax = diagnoseEditedFilesSync([{ path: target.relPath, content }])
            for (const syn of syncSyntax) {
              recordDiagnostic(
                target.absPath,
                target.relPath,
                syn.line,
                syn.column,
                syn.line,
                syn.column + 1,
                syn.code,
                syn.message,
              )
            }
          } catch {
            // Ignore read race
          }
        }
        continue
      }

      const polyglotLang = detectPolyglotLspLanguage(target.absPath)
      if (polyglotLang) {
        const shouldUseLsp =
          this.lspManager.hasActiveSession(workspaceRoot, polyglotLang) ||
          options.spawnLspIfIdle === true
        if (shouldUseLsp) {
          const lspWaitMs = Math.max(20, deadline - Date.now())
          let lspSoftTimer: ReturnType<typeof setTimeout> | undefined
          const lspLocations = await Promise.race([
            this.lspManager
              .notifyFileEdited(workspaceRoot, target.absPath, {
                spawnIfIdle: options.spawnLspIfIdle === true,
                waitDiagnosticsMs: lspWaitMs,
              })
              .catch(() => []),
            new Promise<never[]>(resolveEmpty => {
              lspSoftTimer = setTimeout(() => resolveEmpty([]), lspWaitMs + 15)
              lspSoftTimer.unref?.()
            }),
          ])
          if (lspSoftTimer) clearTimeout(lspSoftTimer)
          for (const loc of lspLocations) {
            if (loc.category !== 'error') continue
            recordDiagnostic(
              target.absPath,
              target.relPath,
              loc.line,
              loc.column,
              loc.endLine,
              loc.endColumn,
              loc.rawCode ?? loc.code,
              loc.message ?? loc.preview,
            )
          }
        } else if (Date.now() < deadline) {
          // Fast structural syntax check fallback when external LSP is not active
          let softTimer: ReturnType<typeof setTimeout> | undefined
          const structRes = await Promise.race([
            this.runWorkerQuery(workspaceRoot, {
              operation: 'diagnostics',
              path: target.absPath,
            }),
            new Promise<null>(resolveNull => {
              softTimer = setTimeout(() => resolveNull(null), Math.max(20, deadline - Date.now()))
              softTimer.unref?.()
            }),
          ])
          if (softTimer) clearTimeout(softTimer)
          if (structRes && structRes.success && structRes.data) {
            for (const loc of structRes.data.locations) {
              if (loc.category !== 'error') continue
              recordDiagnostic(
                target.absPath,
                target.relPath,
                loc.line,
                loc.column,
                loc.endLine,
                loc.endColumn,
                loc.code,
                loc.message ?? loc.preview,
              )
            }
          }
        }
      }
    }

    return {
      diagnostics: collected,
      fingerprints: [...allFingerprints],
      formatted: formatLspDiagnosticsBlock(collected),
    }
  }

  /**
   * Non-blocking background external LSP warmup (`SPEC-19` §3.2).
   * If any file maps to an external LSP language (`python`, `rust`, `go`, `cpp`)
   * and no session is currently active or warming, starts the language server
   * asynchronously in the background without blocking Turn 1.
   */
  warmExternalLspForFiles(workspacePath: string, filePaths: readonly string[]): void {
    if (this.shuttingDown || !filePaths || filePaths.length === 0) return

    let workspaceRoot: string
    try {
      workspaceRoot = realpathSync.native(workspacePath)
    } catch {
      return
    }

    const boundary = new CapabilityBoundary(workspaceRoot, 'read-only')
    const seenLanguages = new Set<string>()

    for (const rawPath of filePaths) {
      if (!rawPath || this.shuttingDown) continue
      let absPath: string
      try {
        absPath = boundary.resolvePath(
          isAbsolute(rawPath) ? rawPath : resolve(workspaceRoot, rawPath),
          'read',
        )
        if (!existsSync(absPath) || !statSync(absPath).isFile()) continue
      } catch {
        continue
      }

      const lang = detectPolyglotLspLanguage(absPath)
      if (!lang || lang === 'typescript' || seenLanguages.has(lang)) continue
      seenLanguages.add(lang)

      const sessionKey = `${workspaceRoot}::${lang}`
      if (this.lspManager.hasActiveSession(workspaceRoot, lang) || this.warmingLspSessions.has(sessionKey)) {
        continue
      }

      const resolved = this.lspManager.resolveServerForLanguage(lang)
      if (!resolved.spec) continue

      const startEpoch = this.shutdownEpoch
      const warmPromise = this.lspManager
        .notifyFileEdited(workspaceRoot, absPath, {
          spawnIfIdle: true,
          waitDiagnosticsMs: 50,
        })
        .then(async () => {
          if ((this.shuttingDown || this.shutdownEpoch !== startEpoch) && this.ownsLspManager) {
            await this.lspManager.shutdown().catch(() => undefined)
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (this.warmingLspSessions.get(sessionKey) === warmPromise) {
            this.warmingLspSessions.delete(sessionKey)
          }
        })

      this.warmingLspSessions.set(sessionKey, warmPromise)
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    this.shutdownEpoch += 1
    try {
      while (this.idlePool.length > 0) {
        const entry = this.idlePool.pop()!
        clearTimeout(entry.timer)
        entry.cleanupIdleListeners()
        await entry.worker.terminate().catch(() => undefined)
      }
      if (this.warmingLspSessions.size > 0) {
        let graceTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          Promise.allSettled([...this.warmingLspSessions.values()]),
          new Promise<void>(resolveGrace => {
            graceTimer = setTimeout(resolveGrace, 1_500)
            graceTimer.unref?.()
          }),
        ])
        if (graceTimer) clearTimeout(graceTimer)
        this.warmingLspSessions.clear()
      }
      if (this.ownsLspManager) {
        await this.lspManager.shutdown()
      }
    } finally {
      this.shuttingDown = false
    }
  }
}

export { CodeNavigationService as CodeNavigationClient }
