import type { RequestOptions, Result } from '@fluxos/contracts/toolExecutor'
import { emitStreamTimingTrace, streamTimingTraceEnabled, summarizeTimings } from '@fluxos/platform/streamTimingTrace'

const RETRYABLE_HTTP_STATUS = new Set([408, 409, 425, 429])
const STREAM_RETRY_DELAYS_MS = [300, 900, 1800, 3600]
const MAX_STREAM_DIAGNOSTIC_CHARS = 64 * 1024
const MAX_STREAM_BUFFER_CHARS = 1 * 1024 * 1024
const MODEL_REQUEST_TIMEOUT_MS = 2 * 60 * 1000

function isRetryableHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUS.has(status) || (status >= 500 && status <= 599)
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish, { once: true })
  })
}

export interface RequestControllerHandle {
  controller: AbortController
  cleanup: () => void
  refreshTimeout: () => void
  timedOut: () => boolean
  timeoutMs: number
}

export function createRequestController(options: RequestOptions): RequestControllerHandle {
  const controller = new AbortController()
  const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs || 0) > 0
    ? Math.floor(options.timeoutMs as number)
    : MODEL_REQUEST_TIMEOUT_MS
  let timedOut = false
  const abortFromParent = () => controller.abort()
  if (options.signal?.aborted) controller.abort()
  else options.signal?.addEventListener('abort', abortFromParent, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const refreshTimeout = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
  }
  refreshTimeout()
  return {
    controller,
    timeoutMs,
    timedOut: () => timedOut,
    refreshTimeout,
    cleanup: () => {
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', abortFromParent)
    },
  }
}

export function formatHttpError(_url: string, status: number, text: string): string {
  const detail = text.trim() || 'empty response'
  return `HTTP ${status}: ${detail}`
}

export function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(120_000, Math.round(seconds * 1000))
  const date = Date.parse(value)
  if (!Number.isFinite(date)) return undefined
  return Math.min(120_000, Math.max(0, date - Date.now()))
}

export function formatNetworkError(url: string, error: unknown): string {
  const parts: string[] = []
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; current !== undefined && current !== null && depth < 5; depth += 1) {
    if (seen.has(current)) break
    seen.add(current)
    if (current instanceof Error) {
      const record = current as Error & {
        code?: unknown
        errno?: unknown
        syscall?: unknown
        address?: unknown
        port?: unknown
        cause?: unknown
      }
      const metadata = [
        record.code ? `code=${String(record.code)}` : '',
        record.errno ? `errno=${String(record.errno)}` : '',
        record.syscall ? `syscall=${String(record.syscall)}` : '',
        record.address ? `address=${String(record.address)}` : '',
        record.port ? `port=${String(record.port)}` : '',
      ].filter(Boolean)
      parts.push(`${record.message || record.name}${metadata.length > 0 ? ` (${metadata.join(', ')})` : ''}`)
      current = record.cause
      continue
    }
    if (typeof current === 'object') {
      const record = current as Record<string, unknown>
      const metadata = ['code', 'errno', 'syscall', 'address', 'port']
        .filter(key => record[key] !== undefined)
        .map(key => `${key}=${String(record[key])}`)
      const message = typeof record.message === 'string' ? record.message : String(current)
      parts.push(`${message}${metadata.length > 0 ? ` (${metadata.join(', ')})` : ''}`)
      current = record.cause
      continue
    }
    parts.push(String(current))
    break
  }
  return `Network request to ${url} failed: ${parts.filter(Boolean).join(' <- caused by: ') || 'unknown network error'}`
}

export async function sendHttpMessage(
  url: string,
  headers: Record<string, string>,
  body: string,
  options: RequestOptions = {},
): Promise<Result<string>> {
  const request = createRequestController(options)
  const maxRetries = options.retry === false ? 0 : STREAM_RETRY_DELAYS_MS.length
  try {
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      options.onAttempt?.(attempt)
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body,
          signal: request.controller.signal,
        })
        const text = await response.text()
        if (!response.ok) {
          const error = formatHttpError(url, response.status, text)
          const waitHeaderMs = retryAfterMs(response.headers.get('retry-after'))
          if (attempt < maxRetries && isRetryableHttpStatus(response.status)) {
            options.onRetry?.(response.status)
            await delay(Math.max(STREAM_RETRY_DELAYS_MS[attempt]!, waitHeaderMs || 0), request.controller.signal)
            continue
          }
          return {
            success: false,
            error,
            status: response.status,
            receivedStreamData: false,
            ...(waitHeaderMs ? { retryAfterMs: waitHeaderMs } : {}),
          }
        }
        return { success: true, data: text }
      } catch (error) {
        if (request.controller.signal.aborted || isAbortError(error)) {
          return {
            success: false,
            error: request.timedOut() && !options.signal?.aborted
              ? `Request timed out after ${request.timeoutMs}ms`
              : 'Request aborted',
          }
        }
        if (attempt < maxRetries) {
          options.onRetry?.()
          await delay(STREAM_RETRY_DELAYS_MS[attempt]!, request.controller.signal)
          continue
        }
        return { success: false, error: formatNetworkError(url, error) }
      }
    }
    return { success: false, error: 'Request failed' }
  } finally {
    request.cleanup()
  }
}

export async function streamHttpMessage(
  activeStreams: Map<number, AbortController>,
  url: string,
  headers: Record<string, string>,
  body: string,
  onLine: (line: string) => void,
  options: RequestOptions = {},
): Promise<Result<string>> {
  const request = createRequestController(options)
  const maxRetries = options.retry === false ? 0 : STREAM_RETRY_DELAYS_MS.length
  if (options.streamId !== undefined) {
    activeStreams.get(options.streamId)?.abort()
    activeStreams.set(options.streamId, request.controller)
  }
  try {
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      options.onAttempt?.(attempt)
      const traceEnabled = streamTimingTraceEnabled()
      const requestStartedAt = traceEnabled ? performance.now() : 0
      const readWaitDurations: number[] = []
      const dispatchDurations: number[] = []
      let responseReceivedAt = 0
      let rawChunkCount = 0
      let rawByteCount = 0
      let dispatchedLineCount = 0
      let emittedAnyLine = false
      let receivedAnyBytes = false
      let buffer = ''
      const diagnosticChunks: string[] = []
      let diagnosticChars = 0
      const recordDiagnostic = (line: string): void => {
        if (diagnosticChars >= MAX_STREAM_DIAGNOSTIC_CHARS) return
        const remaining = MAX_STREAM_DIAGNOSTIC_CHARS - diagnosticChars
        const bounded = line.slice(0, remaining)
        diagnosticChunks.push(bounded)
        diagnosticChars += bounded.length
      }
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body,
          signal: request.controller.signal,
        })
        if (traceEnabled) responseReceivedAt = performance.now()
        request.refreshTimeout()
        if (!response.ok) {
          const text = await response.text()
          const error = formatHttpError(url, response.status, text)
          const waitHeaderMs = retryAfterMs(response.headers.get('retry-after'))
          if (attempt < maxRetries && isRetryableHttpStatus(response.status)) {
            options.onRetry?.(response.status)
            await delay(Math.max(STREAM_RETRY_DELAYS_MS[attempt]!, waitHeaderMs || 0), request.controller.signal)
            continue
          }
          return {
            success: false,
            error,
            status: response.status,
            receivedStreamData: false,
            ...(waitHeaderMs ? { retryAfterMs: waitHeaderMs } : {}),
          }
        }
        const reader = response.body?.getReader()
        if (!reader) return { success: false, error: 'No response body', receivedStreamData: false }

        const decoder = new TextDecoder()

        while (true) {
          const readStartedAt = traceEnabled ? performance.now() : 0
          const { done, value } = await reader.read()
          if (traceEnabled) readWaitDurations.push(performance.now() - readStartedAt)
          if (done) break
          if (traceEnabled) {
            rawChunkCount += 1
            rawByteCount += value.byteLength
          }
          if (value.byteLength > 0) {
            receivedAnyBytes = true
            request.refreshTimeout()
          }
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() || ''
          for (const line of lines) {
            if (line.trim()) {
              emittedAnyLine = true
              const dispatchStartedAt = traceEnabled ? performance.now() : 0
              onLine(line)
              if (traceEnabled) {
                dispatchDurations.push(performance.now() - dispatchStartedAt)
                dispatchedLineCount += 1
              }
              recordDiagnostic(`${line}\n`)
            }
          }
          if (buffer.length > MAX_STREAM_BUFFER_CHARS) {
            throw new Error(`SSE line exceeded ${MAX_STREAM_BUFFER_CHARS} characters without a newline`)
          }
        }
        if (buffer.trim()) {
          emittedAnyLine = true
          const dispatchStartedAt = traceEnabled ? performance.now() : 0
          onLine(buffer)
          if (traceEnabled) {
            dispatchDurations.push(performance.now() - dispatchStartedAt)
            dispatchedLineCount += 1
          }
          recordDiagnostic(buffer)
        }
        if (traceEnabled) {
          const completedAt = performance.now()
          let endpoint = url
          try {
            const parsed = new URL(url)
            endpoint = `${parsed.origin}${parsed.pathname}`
          } catch {}
          emitStreamTimingTrace('node-tool-executor', {
            attempt,
            endpoint,
            status: response.status,
            headerMs: Number((responseReceivedAt - requestStartedAt).toFixed(3)),
            totalMs: Number((completedAt - requestStartedAt).toFixed(3)),
            rawChunkCount,
            rawByteCount,
            dispatchedLineCount,
            readWait: summarizeTimings(readWaitDurations),
            lineDispatch: summarizeTimings(dispatchDurations),
          })
        }
        return { success: true }
      } catch (error) {
        if (request.controller.signal.aborted || isAbortError(error)) {
          return {
            success: false,
            error: request.timedOut() && !options.signal?.aborted
              ? `Request timed out after ${request.timeoutMs}ms`
              : 'Request aborted',
            receivedStreamData: emittedAnyLine || receivedAnyBytes,
          }
        }
        if (buffer.trim()) {
          emittedAnyLine = true
          onLine(buffer)
          recordDiagnostic(buffer)
          buffer = ''
        }
        if (!emittedAnyLine && !receivedAnyBytes && attempt < maxRetries) {
          options.onRetry?.()
          await delay(STREAM_RETRY_DELAYS_MS[attempt]!, request.controller.signal)
          continue
        }
        return {
          success: false,
          error: formatNetworkError(url, error),
          receivedStreamData: emittedAnyLine || receivedAnyBytes,
          ...(diagnosticChunks.length > 0 ? { data: diagnosticChunks.join('') } : {}),
        }
      }
    }
    return { success: false, error: 'Stream request failed', receivedStreamData: false }
  } finally {
    if (options.streamId !== undefined && activeStreams.get(options.streamId) === request.controller) {
      activeStreams.delete(options.streamId)
    }
    request.cleanup()
  }
}

export async function abortHttpStream(activeStreams: Map<number, AbortController>, streamId: number): Promise<void> {
  activeStreams.get(streamId)?.abort()
}
