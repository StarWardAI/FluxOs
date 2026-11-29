import { createRequire } from 'node:module'
import { Worker } from 'node:worker_threads'
import type { CodeNavigationRequest, CodeNavigationResult, Result } from '@fluxos/contracts/toolExecutor'

const require = createRequire(import.meta.url)

export function validateNavigation(request: CodeNavigationRequest): string | undefined {
  if (!['definition', 'references', 'diagnostics'].includes(request.operation)) return 'Unsupported navigation operation'
  if (!request.path || request.path.includes('\0')) return 'A nonempty source path is required'
  if (request.operation !== 'diagnostics' && (!Number.isSafeInteger(request.line) || request.line! < 1 || !Number.isSafeInteger(request.column) || request.column! < 1)) return 'Definition/references require one-based line and UTF-16 column'
  if (request.operation === 'diagnostics' && (request.line !== undefined || request.column !== undefined)) return 'Diagnostics operate on a file; omit line and column'
  for (const version of [request.sourceVersion, request.projectVersion]) if (version !== undefined && !/^[a-f0-9]{64}$/.test(version)) return 'Versions must be SHA-256 values returned by code_navigation'
  if (request.offset !== undefined && (!Number.isSafeInteger(request.offset) || request.offset < 0)) return 'offset must be a nonnegative safe integer'
  if ((request.offset ?? 0) > 0 && !request.projectVersion) return 'Nonzero offset requires project_version; refresh if the project changed'
  if (request.limit !== undefined && (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 500)) return 'limit must be an integer from 1 to 500'
  return undefined
}

/** Warm pooled compiler workers (up to 2 concurrent, 30s idle eviction); never blocks the host event loop. */
export class CodeNavigationService {
  private static readonly MAX_CONCURRENCY = 2
  private static readonly IDLE_TTL_MS = 30_000
  private active = 0
  private sequence = 0
  private readonly idlePool: Array<{
    worker: Worker
    timer: ReturnType<typeof setTimeout>
    cleanupIdleListeners: () => void
  }> = []

  constructor(private readonly timeoutMs = 10_000) {}

  private acquireWorker(): Worker {
    while (this.idlePool.length > 0) {
      const entry = this.idlePool.pop()!
      clearTimeout(entry.timer)
      entry.cleanupIdleListeners()
      entry.worker.ref()
      return entry.worker
    }
    const workerPath = require.resolve('@fluxos/tools/codeNavigationWorker').replace(/\.asar([\\/])/, '.asar.unpacked$1')
    return new Worker(workerPath, {
      resourceLimits: { maxOldGenerationSizeMb: 256, stackSizeMb: 8 },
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

  async run(workspace: string, request: CodeNavigationRequest): Promise<Result<CodeNavigationResult>> {
    const invalid = validateNavigation(request)
    if (invalid) return { success: false, errorKind: 'validation', error: invalid }
    if (request.signal?.aborted) return { success: false, errorKind: 'abort', error: 'Code navigation cancelled' }
    if (this.active >= CodeNavigationService.MAX_CONCURRENCY) {
      return { success: false, errorKind: 'environment', error: 'Two compiler queries are already running; retry after one completes' }
    }
    this.active++
    let worker: Worker | undefined
    try {
      const { signal, ...input } = request
      worker = this.acquireWorker()
      const activeWorker = worker
      const queryId = ++this.sequence
      return await new Promise<Result<CodeNavigationResult>>(resolveResult => {
        let settled = false
        const cleanupListeners = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          activeWorker.off('message', onMessage)
          activeWorker.off('error', onError)
          activeWorker.off('exit', onExit)
        }
        const finishKeepWarm = (result: Result<CodeNavigationResult>) => {
          if (settled) return
          settled = true
          cleanupListeners()
          this.releaseWorker(activeWorker)
          resolveResult(result)
        }
        const finishTerminate = async (result: Result<CodeNavigationResult>) => {
          if (settled) return
          settled = true
          cleanupListeners()
          try { await activeWorker.terminate() } finally { resolveResult(result) }
        }
        const onMessage = (payload: { id?: number; result?: Result<CodeNavigationResult> } | Result<CodeNavigationResult>) => {
          if (payload && typeof payload === 'object' && 'id' in payload && payload.result) {
            if (payload.id !== queryId) return
            finishKeepWarm(payload.result)
            return
          }
          finishKeepWarm(payload as Result<CodeNavigationResult>)
        }
        const onError = (error: Error) => {
          void finishTerminate({ success: false, errorKind: 'environment', error: `Compiler worker failed: ${error.message}` })
        }
        const onExit = (code: number) => {
          if (!settled) void finishTerminate({ success: false, errorKind: 'environment', error: `Compiler worker exited without a result (${code})` })
        }
        const abort = () => {
          void finishTerminate({ success: false, errorKind: 'abort', error: 'Code navigation cancelled; compiler worker terminated' })
        }
        const timeoutMs = Number.isFinite(this.timeoutMs) ? Math.max(1, Math.min(10_000, this.timeoutMs)) : 10_000
        const timer = setTimeout(() => {
          void finishTerminate({ success: false, errorKind: 'environment', error: `Code navigation exceeded ${timeoutMs} ms; compiler worker terminated. Narrow the project.` })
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
      return { success: false, errorKind: 'environment', error: error instanceof Error ? error.message : String(error) }
    } finally {
      this.active--
    }
  }
}
