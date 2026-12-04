import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { ToolResult } from '@fluxos/contracts/agentTypes'
import type { ToolExecutor } from '@fluxos/contracts/toolExecutor'

const require = createRequire(import.meta.url)

export const DEFAULT_FLUX_SCRIPT_TIMEOUT_MS = 15_000
export const MAX_FLUX_SCRIPT_TIMEOUT_MS = 60_000
export const DEFAULT_FLUX_MAX_NESTED_CALLS = 64
export const DEFAULT_FLUX_MAX_CONCURRENT_CALLS = 8
export const DEFAULT_FLUX_MAX_OUTPUT_BYTES = 32 * 1024
export const DEFAULT_FLUX_MAX_STORE_BYTES = 1 * 1024 * 1024

export type FluxScriptToolDispatcher = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<unknown>

export interface FluxScriptEmission {
  label: string
  data: unknown
}

export interface FluxScriptRunOptions {
  timeoutMs?: number
  maxNestedCalls?: number
  maxConcurrentCalls?: number
  maxOutputBytes?: number
  maxStoreBytes?: number
  sessionStore?: FluxScriptSessionStore | Map<string, string>
  signal?: AbortSignal
}

export interface FluxScriptRunResult {
  success: boolean
  emissions: FluxScriptEmission[]
  returnValue?: unknown
  output: string
  outputBytes: number
  truncated: boolean
  nestedCallCount: number
  peakConcurrency: number
  durationMs: number
  timedOut?: boolean
  aborted?: boolean
  error?: string
  errorKind?: ToolResult['errorKind']
}

interface WorkerRpcRequestMessage {
  type: 'rpc_request'
  id: number
  toolName: string
  args: Record<string, unknown>
}

interface WorkerStoreSetMessage {
  type: 'store_set'
  key: string
  valueJson: string
}

interface WorkerDoneMessage {
  type: 'done'
  ok: boolean
  summaryJson?: string
  error?: string
  errorKind?: ToolResult['errorKind']
}

type WorkerToHostMessage = WorkerRpcRequestMessage | WorkerStoreSetMessage | WorkerDoneMessage

export function resolveFluxScriptWorkerPath(): string {
  try {
    const selfPath = fileURLToPath(import.meta.url)
    if (selfPath.endsWith('.ts')) {
      const tsWorker = resolve(dirname(selfPath), 'fluxScriptWorker.ts')
      if (existsSync(tsWorker)) {
        return tsWorker
      }
    }
    const siblingJs = resolve(dirname(selfPath), 'fluxScriptWorker.js').replace(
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
    .resolve('@fluxos/tools/fluxScript/fluxScriptWorker')
    .replace(/\.asar([\\/])/, '.asar.unpacked$1')
}

function truncateUtf8Safe(input: string, maxBytes: number): { text: string; truncated: boolean; byteLength: number } {
  const rawBytes = Buffer.from(input, 'utf8')
  if (rawBytes.length <= maxBytes) {
    return { text: input, truncated: false, byteLength: rawBytes.length }
  }
  const suffix = '\n...[FluxScript output truncated at 32 KiB budget]'
  const suffixBytes = Buffer.from(suffix, 'utf8')
  if (maxBytes <= suffixBytes.length + 8) {
    // Tiny budget: slice UTF-8 cleanly without splitting multi-byte sequences
    let end = maxBytes
    while (end > 0 && (rawBytes[end]! & 0b1100_0000) === 0b1000_0000) {
      end -= 1
    }
    const text = rawBytes.subarray(0, end).toString('utf8')
    return { text, truncated: true, byteLength: Buffer.byteLength(text, 'utf8') }
  }

  let bodyLimit = maxBytes - suffixBytes.length
  while (bodyLimit > 0 && (rawBytes[bodyLimit]! & 0b1100_0000) === 0b1000_0000) {
    bodyLimit -= 1
  }
  const prefix = rawBytes.subarray(0, bodyLimit).toString('utf8')
  const combined = `${prefix}${suffix}`
  return {
    text: combined,
    truncated: true,
    byteLength: Buffer.byteLength(combined, 'utf8'),
  }
}

function unwrapDispatcherOutcome(result: unknown): { ok: true; data: unknown } | { ok: false; error: string } {
  if (result && typeof result === 'object') {
    const obj = result as Record<string, unknown>
    if (obj.isError === true) {
      return {
        ok: false,
        error: typeof obj.output === 'string' && obj.output ? obj.output : String(obj.error ?? 'Tool execution denied or failed'),
      }
    }
    if (obj.success === false && typeof obj.error === 'string') {
      return {
        ok: false,
        error: obj.error,
      }
    }
  }
  return { ok: true, data: result }
}

/**
 * Per-conversation lightweight KV store for passing structured intermediate state
 * across `flux_script` cells (capped at 1 MiB JSON by default).
 */
export class FluxScriptSessionStore {
  private readonly entries = new Map<string, string>()
  private totalBytes = 0

  constructor(private readonly maxBytes = DEFAULT_FLUX_MAX_STORE_BYTES) {}

  setRawJson(key: string, valueJson: string): void {
    const prev = this.entries.get(key)
    const prevCost = prev !== undefined ? Buffer.byteLength(key, 'utf8') + Buffer.byteLength(prev, 'utf8') : 0
    const nextCost = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(valueJson, 'utf8')
    if (this.totalBytes - prevCost + nextCost > this.maxBytes) {
      throw new Error(`FluxScript session store budget exceeded (max ${this.maxBytes} bytes)`)
    }
    this.totalBytes = this.totalBytes - prevCost + nextCost
    this.entries.set(key, valueJson)
  }

  set(key: string, value: unknown): void {
    const encoded = JSON.stringify(value ?? null)
    this.setRawJson(key, encoded)
  }

  get<T = unknown>(key: string): T | undefined {
    const raw = this.entries.get(key)
    if (raw === undefined) return undefined
    return JSON.parse(raw) as T
  }

  snapshotEntries(): Array<[string, string]> {
    return [...this.entries.entries()]
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
  }
}

export class FluxScriptRunner {
  readonly sessionStore: FluxScriptSessionStore

  constructor(
    private readonly defaultDispatcher?: FluxScriptToolDispatcher,
    private readonly defaults: FluxScriptRunOptions = {},
  ) {
    this.sessionStore =
      defaults.sessionStore instanceof FluxScriptSessionStore
        ? defaults.sessionStore
        : new FluxScriptSessionStore(defaults.maxStoreBytes ?? DEFAULT_FLUX_MAX_STORE_BYTES)
  }

  async run(
    code: string,
    dispatcherOrOptions?: FluxScriptToolDispatcher | FluxScriptRunOptions,
    maybeOptions?: FluxScriptRunOptions,
  ): Promise<FluxScriptRunResult> {
    const dispatcher =
      typeof dispatcherOrOptions === 'function' ? dispatcherOrOptions : this.defaultDispatcher
    const options =
      typeof dispatcherOrOptions === 'function'
        ? { ...this.defaults, ...maybeOptions }
        : { ...this.defaults, ...dispatcherOrOptions }

    if (!dispatcher) {
      return {
        success: false,
        emissions: [],
        output: '',
        outputBytes: 0,
        truncated: false,
        nestedCallCount: 0,
        peakConcurrency: 0,
        durationMs: 0,
        errorKind: 'environment',
        error: 'FluxScript requires a host FluxScriptToolDispatcher',
      }
    }

    return runFluxScript(code, dispatcher, {
      ...options,
      sessionStore: options.sessionStore ?? this.sessionStore,
    })
  }
}

export async function runFluxScript(
  code: string,
  dispatcher: FluxScriptToolDispatcher,
  options: FluxScriptRunOptions = {},
): Promise<FluxScriptRunResult> {
  const startedAt = Date.now()

  if (typeof code !== 'string' || !code.trim()) {
    return {
      success: false,
      emissions: [],
      output: '',
      outputBytes: 0,
      truncated: false,
      nestedCallCount: 0,
      peakConcurrency: 0,
      durationMs: 0,
      errorKind: 'validation',
      error: 'FluxScript code must be a non-empty string',
    }
  }

  if (options.signal?.aborted) {
    return {
      success: false,
      emissions: [],
      output: '',
      outputBytes: 0,
      truncated: false,
      nestedCallCount: 0,
      peakConcurrency: 0,
      durationMs: 0,
      aborted: true,
      errorKind: 'abort',
      error: 'FluxScript execution cancelled before start',
    }
  }

  const rawTimeout = options.timeoutMs ?? DEFAULT_FLUX_SCRIPT_TIMEOUT_MS
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(1, Math.min(MAX_FLUX_SCRIPT_TIMEOUT_MS, Math.floor(rawTimeout)))
    : DEFAULT_FLUX_SCRIPT_TIMEOUT_MS
  const maxNestedCalls = Math.max(1, Math.floor(options.maxNestedCalls ?? DEFAULT_FLUX_MAX_NESTED_CALLS))
  const maxConcurrentCalls = Math.max(
    1,
    Math.floor(options.maxConcurrentCalls ?? DEFAULT_FLUX_MAX_CONCURRENT_CALLS),
  )
  const maxOutputBytes = Math.max(64, Math.floor(options.maxOutputBytes ?? DEFAULT_FLUX_MAX_OUTPUT_BYTES))
  const maxStoreBytes = Math.max(1024, Math.floor(options.maxStoreBytes ?? DEFAULT_FLUX_MAX_STORE_BYTES))

  const backingStore = options.sessionStore
  const initialStore: Array<[string, string]> =
    backingStore instanceof FluxScriptSessionStore
      ? backingStore.snapshotEntries()
      : backingStore instanceof Map
        ? [...backingStore.entries()]
        : []

  const workerPath = resolveFluxScriptWorkerPath()
  const worker = new Worker(workerPath, {
    workerData: {
      code,
      maxNestedCalls,
      maxOutputBytes,
      maxStoreBytes,
      initialStore,
    },
    resourceLimits: {
      maxOldGenerationSizeMb: 128,
      maxYoungGenerationSizeMb: 32,
    },
  })

  let nestedCallCount = 0
  let inFlight = 0
  let peakConcurrency = 0
  const rpcQueue: Array<() => void> = []
  const pendingStoreUpdates: Array<[string, string]> = []

  return new Promise<FluxScriptRunResult>(resolveResult => {
    let settled = false

    const cleanupListeners = () => {
      clearTimeout(wallClockTimer)
      options.signal?.removeEventListener('abort', onAbort)
      worker.off('message', onWorkerMessage)
      worker.off('error', onWorkerError)
      worker.off('exit', onWorkerExit)
    }

    const commitStoreUpdates = () => {
      if (!backingStore) return
      for (const [k, v] of pendingStoreUpdates) {
        try {
          if (backingStore instanceof FluxScriptSessionStore) {
            backingStore.setRawJson(k, v)
          } else {
            backingStore.set(k, v)
          }
        } catch {
          // Ignore overflow if host store rejects
        }
      }
    }

    const finishAndTerminate = async (outcome: Omit<FluxScriptRunResult, 'durationMs' | 'nestedCallCount' | 'peakConcurrency'>) => {
      if (settled) return
      settled = true
      cleanupListeners()
      rpcQueue.length = 0
      try {
        await worker.terminate()
      } catch {
        // Ignore worker termination error
      }
      resolveResult({
        ...outcome,
        nestedCallCount,
        peakConcurrency,
        durationMs: Math.max(0, Date.now() - startedAt),
      })
    }

    const pumpRpcQueue = () => {
      while (!settled && inFlight < maxConcurrentCalls && rpcQueue.length > 0) {
        const nextTask = rpcQueue.shift()!
        nextTask()
      }
    }

    const handleRpcRequest = (msg: WorkerRpcRequestMessage) => {
      if (settled) return
      const id = Number(msg.id)
      const toolName = String(msg.toolName || '')

      if (toolName === 'flux_script' || toolName === 'call_tool' || toolName === 'tool_search') {
        worker.postMessage({
          type: 'rpc_reply',
          id,
          ok: false,
          errorMessage: `Recursive invocation of "${toolName}" inside FluxScript is prohibited`,
        })
        return
      }

      if (nestedCallCount >= maxNestedCalls) {
        worker.postMessage({
          type: 'rpc_reply',
          id,
          ok: false,
          errorMessage: `FluxScript nested tool call limit exceeded (max ${maxNestedCalls})`,
        })
        return
      }
      nestedCallCount += 1

      const executeDispatch = () => {
        if (settled) return
        inFlight += 1
        if (inFlight > peakConcurrency) peakConcurrency = inFlight

        const safeArgs =
          msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args)
            ? (msg.args as Record<string, unknown>)
            : {}

        Promise.resolve()
          .then(() => dispatcher(toolName, safeArgs))
          .then(
            rawResult => {
              if (settled) return
              const unwrapped = unwrapDispatcherOutcome(rawResult)
              if (!unwrapped.ok) {
                worker.postMessage({
                  type: 'rpc_reply',
                  id,
                  ok: false,
                  errorMessage: unwrapped.error,
                })
                return
              }
              const payloadJson = JSON.stringify(unwrapped.data ?? null) ?? 'null'
              worker.postMessage({
                type: 'rpc_reply',
                id,
                ok: true,
                payloadJson,
              })
            },
            err => {
              if (settled) return
              worker.postMessage({
                type: 'rpc_reply',
                id,
                ok: false,
                errorMessage: err instanceof Error ? err.message : String(err),
              })
            },
          )
          .finally(() => {
            inFlight = Math.max(0, inFlight - 1)
            pumpRpcQueue()
          })
      }

      if (inFlight < maxConcurrentCalls) {
        executeDispatch()
      } else {
        rpcQueue.push(executeDispatch)
      }
    }

    const onWorkerMessage = (msg: WorkerToHostMessage) => {
      if (settled || !msg || typeof msg !== 'object') return

      if (msg.type === 'rpc_request') {
        handleRpcRequest(msg)
        return
      }

      if (msg.type === 'store_set') {
        if (typeof msg.key === 'string' && typeof msg.valueJson === 'string') {
          pendingStoreUpdates.push([msg.key, msg.valueJson])
        }
        return
      }

      if (msg.type === 'done') {
        if (!msg.ok) {
          void finishAndTerminate({
            success: false,
            emissions: [],
            output: '',
            outputBytes: 0,
            truncated: false,
            errorKind: msg.errorKind ?? 'execution',
            error: msg.error ?? 'FluxScript execution failed',
          })
          return
        }

        commitStoreUpdates()

        let emissions: FluxScriptEmission[] = []
        let returnValue: unknown = undefined
        try {
          const parsed = JSON.parse(msg.summaryJson ?? '{}') as {
            emissions?: FluxScriptEmission[]
            returnValue?: unknown
          }
          if (Array.isArray(parsed.emissions)) {
            emissions = parsed.emissions
          }
          returnValue = parsed.returnValue
        } catch {
          // Fallback empty summary
        }

        const formattedPayload: Record<string, unknown> = {}
        if (emissions.length > 0) {
          formattedPayload.emissions = emissions
        }
        if (returnValue !== undefined) {
          formattedPayload.returnValue = returnValue
        }
        const rawText =
          Object.keys(formattedPayload).length === 0
            ? JSON.stringify({ emissions: [], nestedCalls: nestedCallCount })
            : JSON.stringify(formattedPayload, null, 2)

        const bounded = truncateUtf8Safe(rawText, maxOutputBytes)
        void finishAndTerminate({
          success: true,
          emissions,
          ...(returnValue !== undefined ? { returnValue } : {}),
          output: bounded.text,
          outputBytes: bounded.byteLength,
          truncated: bounded.truncated,
        })
      }
    }

    const onWorkerError = (err: Error & { code?: string }) => {
      const isOom = err.code === 'ERR_WORKER_OUT_OF_MEMORY' || /out of memory/i.test(err.message)
      void finishAndTerminate({
        success: false,
        emissions: [],
        output: '',
        outputBytes: 0,
        truncated: false,
        errorKind: 'environment',
        error: isOom
          ? `FluxScript exceeded sandbox memory limit (128 MiB): ${err.message}`
          : `FluxScript worker error: ${err.message}`,
      })
    }

    const onWorkerExit = (exitCode: number) => {
      if (settled) return
      void finishAndTerminate({
        success: false,
        emissions: [],
        output: '',
        outputBytes: 0,
        truncated: false,
        errorKind: 'environment',
        error: `FluxScript worker exited unexpectedly without completion (code ${exitCode})`,
      })
    }

    const onAbort = () => {
      void finishAndTerminate({
        success: false,
        emissions: [],
        output: '',
        outputBytes: 0,
        truncated: false,
        aborted: true,
        errorKind: 'abort',
        error: 'FluxScript cancelled; sandbox worker terminated',
      })
    }

    const wallClockTimer = setTimeout(() => {
      void finishAndTerminate({
        success: false,
        emissions: [],
        output: '',
        outputBytes: 0,
        truncated: false,
        timedOut: true,
        errorKind: 'timeout',
        error: `FluxScript timed out after ${timeoutMs}ms; sandbox worker terminated`,
      })
    }, timeoutMs)
    wallClockTimer.unref?.()

    worker.on('message', onWorkerMessage)
    worker.once('error', onWorkerError)
    worker.once('exit', onWorkerExit)
    options.signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface NodeExecutorFluxDispatcherOptions {
  workspaceRoot: string
  authorizeTool?: (toolName: string, args: Record<string, unknown>) => Promise<void> | void
  onFileObserved?: (filePath: string, info: { sourceVersion?: string; content: string }) => void
  fallbackToolHandler?: (toolName: string, args: Record<string, unknown>) => Promise<unknown>
}

/**
 * Convenience adapter binding `FluxScriptToolDispatcher` to a real `ToolExecutor`
 * (such as `NodeToolExecutor`) so every nested `flux.*` call enforces `CapabilityBoundary`,
 * optional host `PermissionPipeline` (`authorizeTool`), and `ObservedFileRegistry` (`onFileObserved`).
 */
export function createNodeExecutorFluxDispatcher(
  executor: ToolExecutor,
  options: NodeExecutorFluxDispatcherOptions,
): FluxScriptToolDispatcher {
  const canonicalRoot = (() => {
    try {
      return realpathSync.native(options.workspaceRoot)
    } catch {
      return resolve(options.workspaceRoot)
    }
  })()
  const resolveInWorkspace = (absOrRel: string): string => resolve(canonicalRoot, absOrRel)
  const toRel = (absOrRel: string): string => {
    const candidate = resolveInWorkspace(absOrRel)
    let canonicalCandidate = candidate
    try {
      canonicalCandidate = realpathSync.native(candidate)
    } catch {
      // Keep resolved path when target does not exist on disk
    }
    const rel = relative(canonicalRoot, canonicalCandidate).split(sep).join('/')
    return rel || '.'
  }

  return async (toolName: string, args: Record<string, unknown>): Promise<unknown> => {
    if (options.authorizeTool) {
      await options.authorizeTool(toolName, args)
    }

    switch (toolName) {
      case 'read_file': {
        const rawPath = String(args.path ?? '')
        const resolvedFull = resolveInWorkspace(rawPath)
        const offset = typeof args.offset === 'number' ? Math.max(0, args.offset - 1) : 0
        const limit = typeof args.limit === 'number' ? args.limit : 2000
        if (executor.readFileRange) {
          const res = await executor.readFileRange(resolvedFull, offset, limit)
          if (!res.success || !res.data) {
            throw new Error(res.error || `Failed to read file: ${rawPath}`)
          }
          options.onFileObserved?.(resolvedFull, {
            sourceVersion: res.data.sourceVersion,
            content: res.data.content,
          })
          return {
            content: res.data.content,
            totalLines: Math.max(0, res.data.endLine - res.data.startLine + (res.data.content ? 1 : 0)),
            ...(res.data.sourceVersion ? { sourceVersion: res.data.sourceVersion } : {}),
          }
        }
        const plain = await executor.readFile(resolvedFull)
        if (!plain.success || plain.data === undefined) {
          throw new Error(plain.error || `Failed to read file: ${rawPath}`)
        }
        options.onFileObserved?.(resolvedFull, { content: plain.data })
        return {
          content: plain.data,
          totalLines: plain.data.length === 0 ? 0 : plain.data.split(/\r?\n/).length,
        }
      }

      case 'list_directory': {
        const rawPath = String(args.path ?? '.')
        const res = await executor.listTree(resolveInWorkspace(rawPath), { maxDepth: 1 })
        if (!res.success || !res.data) {
          throw new Error(res.error || `Failed to list directory: ${rawPath}`)
        }
        return (res.data.children ?? []).map(child =>
          child.type === 'directory' ? `${child.name}/` : child.name,
        )
      }

      case 'search_files': {
        const pattern = String(args.pattern ?? '**/*')
        const scope = resolveInWorkspace(typeof args.path === 'string' && args.path ? args.path : '.')
        const res = await executor.searchFiles(pattern, scope)
        if (!res.success || !res.data) {
          throw new Error(res.error || 'search_files failed')
        }
        return res.data.matches.map(m => toRel(m))
      }

      case 'search_content': {
        const pattern = String(args.pattern ?? '')
        const scope = resolveInWorkspace(typeof args.path === 'string' && args.path ? args.path : '.')
        const filePattern = typeof args.file_pattern === 'string' ? args.file_pattern : undefined
        const headLimit = typeof args.head_limit === 'number' ? args.head_limit : 50
        if (executor.searchContentPage) {
          const res = await executor.searchContentPage(pattern, scope, filePattern, true, {
            limit: headLimit,
          })
          if (!res.success || !res.data) {
            throw new Error(res.error || 'search_content failed')
          }
          return res.data.hits.map(hit => ({
            file: toRel(hit.file),
            line: hit.line,
            text: hit.text,
          }))
        }
        const res = await executor.searchContent(pattern, scope, filePattern, true)
        if (!res.success || !res.data) {
          throw new Error(res.error || 'search_content failed')
        }
        return res.data.slice(0, headLimit).map(hit => ({
          file: toRel(hit.file),
          line: hit.line,
          text: hit.text,
        }))
      }

      case 'code_navigation': {
        if (!executor.navigateCode) {
          throw new Error('code_navigation is not supported by this executor')
        }
        const res = await executor.navigateCode({
          operation: args.operation as import('@fluxos/contracts/toolExecutor').CodeNavigationRequest['operation'],
          path: resolveInWorkspace(String(args.path ?? '')),
          ...(typeof args.line === 'number' ? { line: args.line } : {}),
          ...(typeof args.column === 'number' ? { column: args.column } : {}),
        })
        if (!res.success || !res.data) {
          throw new Error(res.error || 'code_navigation failed')
        }
        return res.data
      }

      default: {
        if (options.fallbackToolHandler) {
          return options.fallbackToolHandler(toolName, args)
        }
        throw new Error(`Unsupported or unauthorized FluxScript tool: ${toolName}`)
      }
    }
  }
}
