import type { Readable, Writable } from 'node:stream'

export interface JsonRpcRequestMessage {
  jsonrpc: '2.0'
  id: number | string
  method: string
  params?: unknown
}

export interface JsonRpcNotificationMessage {
  jsonrpc: '2.0'
  method: string
  params?: unknown
}

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcResponseMessage {
  jsonrpc: '2.0'
  id: number | string | null
  result?: unknown
  error?: JsonRpcErrorObject
}

export type JsonRpcIncomingMessage =
  | JsonRpcRequestMessage
  | JsonRpcNotificationMessage
  | JsonRpcResponseMessage

export class JsonRpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: unknown,
  ) {
    super(message)
    this.name = 'JsonRpcError'
  }
}

export class JsonRpcTimeoutError extends Error {
  constructor(
    readonly method: string,
    readonly timeoutMs: number,
  ) {
    super(`JSON-RPC request "${method}" timed out after ${timeoutMs}ms`)
    this.name = 'JsonRpcTimeoutError'
  }
}

export function encodeJsonRpcFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii')
  return Buffer.concat([header, body])
}

export interface JsonRpcRequestOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface JsonRpcStdioConnectionOptions {
  defaultTimeoutMs?: number
  maxFrameBytes?: number
  onProtocolError?: (error: Error) => void
}

interface PendingRequest {
  method: string
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
}

const HEADER_DELIMITER = Buffer.from('\r\n\r\n', 'ascii')
const DEFAULT_REQUEST_TIMEOUT_MS = 8_000
const DEFAULT_MAX_FRAME_BYTES = 32 * 1024 * 1024

/**
 * Lightweight, zero-dependency LSP / JSON-RPC 2.0 `Content-Length` framed
 * connection over Node stdio streams. Handles arbitrary chunk fragmentation,
 * multi-byte UTF-8 splits across chunks, coalesced packets, server-initiated
 * requests/notifications, timeouts, and clean shutdown.
 */
export class JsonRpcStdioConnection {
  private buffer: Buffer = Buffer.alloc(0)
  private expectedBodyLength: number | null = null
  private nextId = 1
  private closed = false
  private closeReason: Error | undefined
  private readonly defaultTimeoutMs: number
  private readonly maxFrameBytes: number
  private readonly onProtocolError?: (error: Error) => void
  private readonly pending = new Map<number | string, PendingRequest>()
  private readonly notificationHandlers = new Map<string, Set<(params: unknown) => void>>()
  private readonly wildcardNotificationHandlers = new Set<(method: string, params: unknown) => void>()
  private readonly requestHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>()
  private readonly closeListeners = new Set<(error?: Error) => void>()

  private readonly handleData = (chunk: Buffer | string): void => {
    if (this.closed) return
    const incoming = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (incoming.length === 0) return
    this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming])
    this.drainFrames()
  }

  private readonly handleStreamError = (err: Error): void => {
    this.disposeWithError(err)
  }

  private readonly handleStreamEnd = (): void => {
    this.disposeWithError(new Error('JSON-RPC stdio stream closed'))
  }

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    options: JsonRpcStdioConnectionOptions = {},
  ) {
    this.defaultTimeoutMs = Math.max(10, options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
    this.maxFrameBytes = Math.max(1024, options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES)
    this.onProtocolError = options.onProtocolError

    this.input.on('data', this.handleData)
    this.input.on('error', this.handleStreamError)
    this.input.on('end', this.handleStreamEnd)
    this.input.on('close', this.handleStreamEnd)
    this.output.on('error', this.handleStreamError)
  }

  get isClosed(): boolean {
    return this.closed
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  onNotification<T = unknown>(method: string, handler: (params: T) => void): () => void {
    let set = this.notificationHandlers.get(method)
    if (!set) {
      set = new Set()
      this.notificationHandlers.set(method, set)
    }
    const wrapped = handler as (params: unknown) => void
    set.add(wrapped)
    return () => {
      set?.delete(wrapped)
      if (set && set.size === 0) {
        this.notificationHandlers.delete(method)
      }
    }
  }

  onAnyNotification(handler: (method: string, params: unknown) => void): () => void {
    this.wildcardNotificationHandlers.add(handler)
    return () => {
      this.wildcardNotificationHandlers.delete(handler)
    }
  }

  onRequest<TParams = unknown, TResult = unknown>(
    method: string,
    handler: (params: TParams) => Promise<TResult> | TResult,
  ): () => void {
    this.requestHandlers.set(method, handler as (params: unknown) => Promise<unknown> | unknown)
    return () => {
      this.requestHandlers.delete(method)
    }
  }

  sendNotification(method: string, params?: unknown): void {
    if (this.closed) {
      throw this.closeReason ?? new Error('JSON-RPC connection is closed')
    }
    const payload: JsonRpcNotificationMessage = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    }
    this.writeFrame(payload)
  }

  sendRequest<T = unknown>(
    method: string,
    params?: unknown,
    options: JsonRpcRequestOptions = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(this.closeReason ?? new Error('JSON-RPC connection is closed'))
    }
    if (options.signal?.aborted) {
      return Promise.reject(new Error(`JSON-RPC request "${method}" aborted before send`))
    }

    const id = this.nextId++
    const timeoutMs = Math.max(10, options.timeoutMs ?? this.defaultTimeoutMs)

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        entry.cleanupAbort?.()
        this.trySendCancel(id)
        reject(new JsonRpcTimeoutError(method, timeoutMs))
      }, timeoutMs)
      timer.unref?.()

      let cleanupAbort: (() => void) | undefined
      if (options.signal) {
        const onAbort = () => {
          const entry = this.pending.get(id)
          if (!entry) return
          this.pending.delete(id)
          clearTimeout(entry.timer)
          this.trySendCancel(id)
          reject(new Error(`JSON-RPC request "${method}" cancelled`))
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => options.signal?.removeEventListener('abort', onAbort)
      }

      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        cleanupAbort,
      })

      const request: JsonRpcRequestMessage = {
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      }

      try {
        this.writeFrame(request)
      } catch (error) {
        const entry = this.pending.get(id)
        if (entry) {
          this.pending.delete(id)
          clearTimeout(entry.timer)
          entry.cleanupAbort?.()
        }
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async shutdown(graceMs = 1_500): Promise<void> {
    if (this.closed) return
    try {
      await this.sendRequest('shutdown', null, { timeoutMs: graceMs })
    } catch {
      // Best-effort LSP shutdown handshake; proceed to exit/close even on timeout.
    }
    try {
      if (!this.closed) {
        this.sendNotification('exit')
      }
    } catch {
      // Ignore write error on exiting server.
    }
    this.close()
  }

  close(): void {
    this.disposeWithError(new Error('JSON-RPC connection closed'))
  }

  private trySendCancel(id: number | string): void {
    if (this.closed) return
    try {
      this.sendNotification('$/cancelRequest', { id })
    } catch {
      // Ignore cancel write failures.
    }
  }

  private writeFrame(message: unknown): void {
    if (this.closed || this.output.destroyed || !this.output.writable) {
      throw this.closeReason ?? new Error('JSON-RPC output stream is not writable')
    }
    const frame = encodeJsonRpcFrame(message)
    this.output.write(frame)
  }

  private drainFrames(): void {
    while (!this.closed) {
      if (this.expectedBodyLength === null) {
        const headerEnd = this.buffer.indexOf(HEADER_DELIMITER)
        if (headerEnd === -1) {
          if (this.buffer.length > 16 * 1024) {
            const err = new Error('JSON-RPC header exceeded 16 KiB without delimiter')
            this.onProtocolError?.(err)
            this.disposeWithError(err)
          }
          return
        }

        const headerText = this.buffer.subarray(0, headerEnd).toString('ascii')
        const contentLength = this.parseContentLength(headerText)
        if (contentLength === null) {
          const err = new Error(`Malformed JSON-RPC header (missing Content-Length): ${JSON.stringify(headerText.slice(0, 200))}`)
          this.onProtocolError?.(err)
          this.disposeWithError(err)
          return
        }
        if (contentLength > this.maxFrameBytes) {
          const err = new Error(`JSON-RPC frame length ${contentLength} exceeds maxFrameBytes (${this.maxFrameBytes})`)
          this.onProtocolError?.(err)
          this.disposeWithError(err)
          return
        }

        this.expectedBodyLength = contentLength
        this.buffer = this.buffer.subarray(headerEnd + HEADER_DELIMITER.length)
      }

      const bodyLength = this.expectedBodyLength
      if (this.buffer.length < bodyLength) {
        return
      }

      const bodySlice = this.buffer.subarray(0, bodyLength)
      this.buffer = this.buffer.subarray(bodyLength)
      this.expectedBodyLength = null

      let parsed: JsonRpcIncomingMessage
      try {
        parsed = JSON.parse(bodySlice.toString('utf8')) as JsonRpcIncomingMessage
      } catch (error) {
        const parseErr = error instanceof Error ? error : new Error(String(error))
        this.onProtocolError?.(parseErr)
        continue
      }

      this.dispatchIncoming(parsed)
    }
  }

  private parseContentLength(headerBlock: string): number | null {
    const lines = headerBlock.split(/\r?\n/)
    for (const line of lines) {
      const colonIdx = line.indexOf(':')
      if (colonIdx <= 0) continue
      const name = line.slice(0, colonIdx).trim().toLowerCase()
      if (name === 'content-length') {
        const rawVal = line.slice(colonIdx + 1).trim()
        if (!/^\d+$/.test(rawVal)) return null
        const parsed = Number(rawVal)
        return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
      }
    }
    return null
  }

  private dispatchIncoming(message: JsonRpcIncomingMessage): void {
    if (!message || typeof message !== 'object') return

    // Server -> Client Request (has both method and id)
    if ('method' in message && typeof message.method === 'string' && 'id' in message && message.id !== undefined) {
      void this.handleServerRequest(message as JsonRpcRequestMessage)
      return
    }

    // Server -> Client Notification (has method, no id)
    if ('method' in message && typeof message.method === 'string') {
      const params = (message as JsonRpcNotificationMessage).params
      const handlers = this.notificationHandlers.get(message.method)
      if (handlers) {
        for (const handler of handlers) {
          try {
            handler(params)
          } catch {
            // Isolate notification handler errors from transport loop.
          }
        }
      }
      for (const wildcard of this.wildcardNotificationHandlers) {
        try {
          wildcard(message.method, params)
        } catch {
          // Ignore
        }
      }
      return
    }

    // Response to Client -> Server Request
    if ('id' in message && message.id !== null && message.id !== undefined) {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      clearTimeout(entry.timer)
      entry.cleanupAbort?.()

      const response = message as JsonRpcResponseMessage
      if (response.error) {
        entry.reject(new JsonRpcError(
          response.error.message || `JSON-RPC error (${response.error.code})`,
          response.error.code,
          response.error.data,
        ))
      } else {
        entry.resolve(response.result)
      }
    }
  }

  private async handleServerRequest(request: JsonRpcRequestMessage): Promise<void> {
    const handler = this.requestHandlers.get(request.method)
    if (!handler) {
      // Standard safe defaults for common LSP server -> client requests so
      // pyright, rust-analyzer, gopls, and clangd never stall during init.
      if (
        request.method === 'client/registerCapability' ||
        request.method === 'client/unregisterCapability' ||
        request.method === 'window/workDoneProgress/create' ||
        request.method === 'workspace/semanticTokens/refresh' ||
        request.method === 'workspace/inlayHint/refresh' ||
        request.method === 'workspace/diagnostic/refresh'
      ) {
        this.tryWriteResponse({ jsonrpc: '2.0', id: request.id, result: null })
        return
      }
      if (request.method === 'workspace/configuration') {
        const items = Array.isArray((request.params as { items?: unknown[] } | undefined)?.items)
          ? (request.params as { items: unknown[] }).items
          : []
        this.tryWriteResponse({ jsonrpc: '2.0', id: request.id, result: items.map(() => ({})) })
        return
      }
      if (request.method === 'workspace/workspaceFolders') {
        this.tryWriteResponse({ jsonrpc: '2.0', id: request.id, result: [] })
        return
      }
      this.tryWriteResponse({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32601, message: `Method not found: ${request.method}` },
      })
      return
    }

    try {
      const result = await handler(request.params)
      this.tryWriteResponse({ jsonrpc: '2.0', id: request.id, result: result ?? null })
    } catch (error) {
      this.tryWriteResponse({
        jsonrpc: '2.0',
        id: request.id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  }

  private tryWriteResponse(response: JsonRpcResponseMessage): void {
    if (this.closed) return
    try {
      this.writeFrame(response)
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  private disposeWithError(error: Error): void {
    if (this.closed) return
    this.closed = true
    this.closeReason = error
    this.buffer = Buffer.alloc(0)
    this.expectedBodyLength = null

    this.input.off('data', this.handleData)
    this.input.off('error', this.handleStreamError)
    this.input.off('end', this.handleStreamEnd)
    this.input.off('close', this.handleStreamEnd)
    this.output.off('error', this.handleStreamError)

    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.cleanupAbort?.()
      entry.reject(error)
    }

    for (const listener of this.closeListeners) {
      try {
        listener(error)
      } catch {
        // Ignore listener errors.
      }
    }
  }
}
