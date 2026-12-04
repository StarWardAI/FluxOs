import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  ElicitRequestSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js'
import type { AgentAttachment } from '@fluxos/contracts/agentTypes'
import { buildSanitizedChildEnv } from '@fluxos/platform/envScrubber'
import { validateSchemaValue } from '@fluxos/platform/schemaValidation'
import { PaginatedMcpSdkClient } from './paginatedClient'
import type {
  ActiveTimeTimeoutControl,
  McpElicitationHandler,
  McpLocalServerDefinition,
  McpLocalToolResult,
  McpPromptInfo,
  McpPromptMessage,
  McpPromptResult,
  McpResourceContentItem,
  McpResourceInfo,
  McpResourceReadResult,
  McpServerConfig,
  McpToolCallOptions,
  McpToolInfo,
} from './types'
import { McpOAuthProvider } from './oauth'
import { searchMcpTools } from './toolSearch'

const MAX_SAFE_SDK_TIMEOUT_MS = 24 * 60 * 60_000
const MAX_INLINE_RESOURCE_CHARS = 65_536
const MAX_MCP_ATTACHMENT_BYTES = 16 * 1024 * 1024

const INHERITED_ENV_ALLOWLIST = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
])

export function buildMcpEnvironment(
  config: McpServerConfig,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const scrubbedBase = buildSanitizedChildEnv({
    baseEnv: sourceEnv,
    scrubVcsTokens: true,
    allowDangerousOverrides: false,
  })
  const environment: Record<string, string> = {}
  for (const [name, value] of Object.entries(scrubbedBase)) {
    if (typeof value === 'string' && INHERITED_ENV_ALLOWLIST.has(name.toUpperCase())) {
      environment[name] = value
    }
  }
  for (const [name, value] of Object.entries(config.env || {})) {
    if (typeof value !== 'string' || name.includes('\0') || value.includes('\0')) continue
    const upper = name.toUpperCase()
    if (upper === 'ELECTRON_RUN_AS_NODE' || upper.startsWith('DYLD_') || upper.startsWith('LD_')) continue
    environment[name] = value
  }
  return environment
}

export interface ActiveTimeTimeoutOptions {
  message?: string
  signal?: AbortSignal
  now?: () => number
  initialPauseDepth?: number
}

/**
 * Tracks only active (unpaused) execution time toward `timeoutMs`.
 * Calling `pause()` during interactive OAuth or user `elicitation` freezes the
 * countdown so human wait time never triggers a false tool timeout.
 */
export class ActiveTimeTimeout implements ActiveTimeTimeoutControl {
  readonly timeoutMs: number
  private readonly message: string
  private readonly now: () => number
  private readonly controller = new AbortController()
  private readonly parentSignal?: AbortSignal
  private readonly onParentAbort: () => void
  private consumedMs = 0
  private lastResumedAt: number | null = null
  private pauseDepth = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private _timedOut = false
  private disposed = false

  constructor(timeoutMs: number, options: ActiveTimeTimeoutOptions = {}) {
    this.timeoutMs = normalizeTimeout(timeoutMs, 60_000)
    this.message = options.message ?? `Operation timed out after ${this.timeoutMs}ms of active execution`
    this.now = options.now ?? (() => Date.now())
    this.pauseDepth = Math.max(0, Math.floor(options.initialPauseDepth ?? 0))
    this.parentSignal = options.signal
    this.onParentAbort = () => {
      if (this.disposed) return
      this.clearTimer()
      this.controller.abort(this.parentSignal?.reason ?? new Error('Operation aborted'))
    }
    if (this.parentSignal) {
      if (this.parentSignal.aborted) {
        this.controller.abort(this.parentSignal.reason ?? new Error('Operation aborted'))
      } else {
        this.parentSignal.addEventListener('abort', this.onParentAbort, { once: true })
      }
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  get isPaused(): boolean {
    return this.pauseDepth > 0
  }

  get timedOut(): boolean {
    return this._timedOut
  }

  get elapsedActiveMs(): number {
    if (this.lastResumedAt === null) return this.consumedMs
    return this.consumedMs + Math.max(0, this.now() - this.lastResumedAt)
  }

  get remainingMs(): number {
    return Math.max(0, this.timeoutMs - this.elapsedActiveMs)
  }

  start(): this {
    if (this.disposed || this.controller.signal.aborted) return this
    if (this.pauseDepth === 0 && this.lastResumedAt === null) {
      this.lastResumedAt = this.now()
      this.armTimer()
    }
    return this
  }

  pause(): void {
    if (this.disposed || this.controller.signal.aborted) return
    if (this.pauseDepth === 0 && this.lastResumedAt !== null) {
      this.consumedMs += Math.max(0, this.now() - this.lastResumedAt)
      this.lastResumedAt = null
      this.clearTimer()
    }
    this.pauseDepth += 1
  }

  resume(): void {
    if (this.disposed || this.controller.signal.aborted) return
    if (this.pauseDepth === 0) return
    this.pauseDepth -= 1
    if (this.pauseDepth === 0) {
      if (this.consumedMs >= this.timeoutMs) {
        this.triggerTimeout()
        return
      }
      this.lastResumedAt = this.now()
      this.armTimer()
    }
  }

  dispose(): void {
    if (this.disposed) return
    if (this.lastResumedAt !== null) {
      this.consumedMs += Math.max(0, this.now() - this.lastResumedAt)
      this.lastResumedAt = null
    }
    this.disposed = true
    this.pauseDepth = 0
    this.clearTimer()
    this.parentSignal?.removeEventListener('abort', this.onParentAbort)
  }

  async run<T>(fn: (signal: AbortSignal, timer: ActiveTimeTimeout) => Promise<T>): Promise<T> {
    if (this.controller.signal.aborted) {
      throw this.controller.signal.reason instanceof Error
        ? this.controller.signal.reason
        : new Error(String(this.controller.signal.reason || 'Operation aborted'))
    }
    this.start()
    try {
      return await Promise.race([
        fn(this.controller.signal, this),
        new Promise<never>((_, reject) => {
          const onAbort = () => {
            const reason = this.controller.signal.reason
            reject(reason instanceof Error ? reason : new Error(String(reason || this.message)))
          }
          if (this.controller.signal.aborted) onAbort()
          else this.controller.signal.addEventListener('abort', onAbort, { once: true })
        }),
      ])
    } finally {
      this.dispose()
    }
  }

  private armTimer(): void {
    this.clearTimer()
    const remaining = Math.max(1, this.timeoutMs - this.consumedMs)
    this.timer = setTimeout(() => {
      this.triggerTimeout()
    }, remaining)
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private triggerTimeout(): void {
    if (this.disposed || this.controller.signal.aborted) return
    if (this.lastResumedAt !== null) {
      this.consumedMs += Math.max(0, this.now() - this.lastResumedAt)
      this.lastResumedAt = null
    }
    this._timedOut = true
    this.clearTimer()
    const timeoutError = new Error(this.message)
    ;(timeoutError as Error & { code?: string }).code = 'MCP_ACTIVE_TIMEOUT'
    this.controller.abort(timeoutError)
  }
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase().split(';')[0]?.trim() || ''
  switch (lower) {
    case 'image/png': return 'png'
    case 'image/jpeg':
    case 'image/jpg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
    case 'image/svg+xml': return 'svg'
    case 'application/pdf': return 'pdf'
    case 'application/json': return 'json'
    case 'text/plain': return 'txt'
    default: return 'bin'
  }
}

function defaultMcpMediaDirectory(): string {
  return join(tmpdir(), 'fluxagent-mcp-media')
}

function writeMcpBlobAtomically(
  bytes: Buffer,
  serverName: string,
  label: string,
  mimeType: string,
  mediaDir = defaultMcpMediaDirectory(),
): { sha256: string; filename: string; savedPath: string } {
  mkdirSync(mediaDir, { recursive: true, mode: 0o700 })
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const safeServer = serverName.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 'mcp'
  const safeLabel = label.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 'item'
  const ext = extensionForMime(mimeType)
  const filename = `mcp-${safeServer}-${safeLabel}-${sha256.slice(0, 12)}.${ext}`
  const savedPath = join(mediaDir, filename)
  if (!existsSync(savedPath)) {
    const tmpPath = `${savedPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(tmpPath, bytes, { mode: 0o600 })
      renameSync(tmpPath, savedPath)
    } finally {
      if (existsSync(tmpPath)) {
        try { rmSync(tmpPath, { force: true }) } catch {}
      }
    }
  }
  return { sha256, filename, savedPath }
}

function estimateBase64Bytes(base64: string): number {
  const clean = base64.replace(/\s+/g, '')
  if (!clean.length) return 0
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding)
}

function formatMcpResourceEntry(
  resource: Record<string, unknown>,
  serverName: string,
  label: string,
  mediaDir?: string,
): { item: McpResourceContentItem; formatted: string } {
  const uri = typeof resource.uri === 'string' ? resource.uri : 'mcp://resource'
  const mimeType = typeof resource.mimeType === 'string' && resource.mimeType.trim()
    ? resource.mimeType.trim()
    : undefined

  if (typeof resource.text === 'string') {
    const rawText = resource.text
    const truncated = rawText.length > MAX_INLINE_RESOURCE_CHARS
    const text = truncated
      ? `${rawText.slice(0, MAX_INLINE_RESOURCE_CHARS)}\n... [${rawText.length - MAX_INLINE_RESOURCE_CHARS} chars truncated]`
      : rawText
    const mimeAttr = mimeType ? ` mimeType=${JSON.stringify(mimeType)}` : ''
    const formatted = `<mcp_resource uri=${JSON.stringify(uri)}${mimeAttr}>\n${text}\n</mcp_resource>`
    return {
      item: { uri, ...(mimeType ? { mimeType } : {}), text, ...(truncated ? { truncated: true } : {}) },
      formatted,
    }
  }

  if (typeof resource.blob === 'string') {
    const estimatedBytes = estimateBase64Bytes(resource.blob)
    const effectiveMime = mimeType ?? 'application/octet-stream'
    if (estimatedBytes > MAX_MCP_ATTACHMENT_BYTES) {
      const formatted = `<mcp_resource uri=${JSON.stringify(uri)} mimeType=${JSON.stringify(effectiveMime)} bytes="${estimatedBytes}">[Oversized binary resource (${estimatedBytes} bytes omitted)]</mcp_resource>`
      return {
        item: { uri, mimeType: effectiveMime, blobByteLength: estimatedBytes, truncated: true },
        formatted,
      }
    }
    const bytes = Buffer.from(resource.blob, 'base64')
    const { savedPath } = writeMcpBlobAtomically(bytes, serverName, label, effectiveMime, mediaDir)
    const formatted = `<mcp_resource uri=${JSON.stringify(uri)} mimeType=${JSON.stringify(effectiveMime)} bytes="${bytes.byteLength}" savedPath=${JSON.stringify(savedPath)}>[Binary resource (${bytes.byteLength} bytes)]</mcp_resource>`
    return {
      item: { uri, mimeType: effectiveMime, blobByteLength: bytes.byteLength, savedPath },
      formatted,
    }
  }

  const formatted = `<mcp_resource uri=${JSON.stringify(uri)}${mimeType ? ` mimeType=${JSON.stringify(mimeType)}` : ''}>[Empty resource]</mcp_resource>`
  return {
    item: { uri, ...(mimeType ? { mimeType } : {}) },
    formatted,
  }
}

export function normalizeMcpToolCallResult(
  rawContent: unknown,
  options: {
    serverName: string
    toolName: string
    isError?: boolean
    mediaDir?: string
  },
): { content: string; isError: boolean; attachments?: AgentAttachment[] } {
  const blocks = Array.isArray(rawContent) ? rawContent : []
  const textFragments: string[] = []
  const imageSummaries: string[] = []
  const attachments: AgentAttachment[] = []

  for (const rawBlock of blocks) {
    if (!rawBlock || typeof rawBlock !== 'object') continue
    const block = rawBlock as Record<string, unknown>

    if (block.type === 'text' && typeof block.text === 'string') {
      textFragments.push(block.text)
      continue
    }

    if (block.type === 'image' && typeof block.data === 'string') {
      const mimeType = typeof block.mimeType === 'string' && block.mimeType.trim()
        ? block.mimeType.trim().toLowerCase()
        : 'image/png'
      const estimatedBytes = estimateBase64Bytes(block.data)
      if (estimatedBytes > MAX_MCP_ATTACHMENT_BYTES) {
        textFragments.push(`[MCP image omitted: ${mimeType} (${estimatedBytes} bytes exceeds ${MAX_MCP_ATTACHMENT_BYTES} byte limit)]`)
        continue
      }
      const bytes = Buffer.from(block.data, 'base64')
      const { sha256, filename, savedPath } = writeMcpBlobAtomically(
        bytes,
        options.serverName,
        options.toolName,
        mimeType,
        options.mediaDir,
      )
      attachments.push({
        id: `mcp-img-${sha256.slice(0, 16)}`,
        type: 'image',
        path: savedPath,
        mime: mimeType,
        filename,
        size: bytes.byteLength,
      })
      imageSummaries.push(`[MCP image attached: ${filename} (${mimeType}, ${bytes.byteLength} bytes)]`)
      continue
    }

    if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const { formatted } = formatMcpResourceEntry(
        block.resource as Record<string, unknown>,
        options.serverName,
        options.toolName,
        options.mediaDir,
      )
      textFragments.push(formatted)
      continue
    }

    if (block.type === 'resource_link' && typeof block.uri === 'string') {
      const linkName = typeof block.name === 'string' && block.name.trim() ? block.name.trim() : block.uri
      const mimeAttr = typeof block.mimeType === 'string' && block.mimeType.trim()
        ? ` mimeType=${JSON.stringify(block.mimeType.trim())}`
        : ''
      const sizeAttr = typeof block.size === 'number' && Number.isFinite(block.size)
        ? ` bytes="${Math.max(0, Math.floor(block.size))}"`
        : ''
      const desc = typeof block.description === 'string' && block.description.trim()
        ? block.description.trim()
        : linkName
      textFragments.push(`<mcp_resource_link uri=${JSON.stringify(block.uri)} name=${JSON.stringify(linkName)}${mimeAttr}${sizeAttr}>${desc}</mcp_resource_link>`)
      continue
    }

    if (block.type === 'audio' && typeof block.data === 'string') {
      const mimeType = typeof block.mimeType === 'string' && block.mimeType.trim()
        ? block.mimeType.trim()
        : 'audio/octet-stream'
      const bytes = estimateBase64Bytes(block.data)
      textFragments.push(`[MCP audio content (${mimeType}, ${bytes} bytes)]`)
      continue
    }

    const safeType = typeof block.type === 'string' ? block.type : 'unknown'
    textFragments.push(`[MCP ${safeType} content block]`)
  }

  const content = textFragments.length > 0
    ? textFragments.join('\n')
    : imageSummaries.join('\n')

  return {
    content,
    isError: Boolean(options.isError),
    ...(attachments.length > 0 ? { attachments } : {}),
  }
}

function isHttpFallbackStatusError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown; status?: unknown }).code ?? (error as { status?: unknown }).status
  if (code === 404 || code === 405) return true
  const message = error instanceof Error ? error.message : String(error)
  return /\b(?:HTTP|status|code)\s*(?:404|405)\b/i.test(message)
    || /Error POSTing to endpoint[\s\S]*\b(?:404|405)\b/i.test(message)
}

export interface McpConnection {
  name: string
  client?: Client
  transport?: Transport
  transportKind?: 'stdio' | 'streamable-http' | 'sse' | 'local'
  tools: McpToolInfo[]
  status: 'connecting' | 'connected' | 'error' | 'closed'
  error?: string
  instructions?: string
  toolTimeoutMs: number
  system?: boolean
  requiresSelection?: boolean
  enabledForRun?: boolean
  localHandler?: McpLocalServerDefinition['handler']
  oauthProvider?: McpOAuthProvider
  config?: McpServerConfig
}

interface ConnectionTimeoutState {
  pauseDepth: number
  activeTimeouts: Set<ActiveTimeTimeout>
}

export interface McpClientOptions {
  env?: NodeJS.ProcessEnv
}

export class McpClient {
  private connections: Map<string, McpConnection> = new Map()
  private connectingLocks: Map<string, Promise<unknown>> = new Map()
  private refreshLocks: Map<string, Promise<McpToolInfo[]>> = new Map()
  private timeoutStates: Map<string, ConnectionTimeoutState> = new Map()
  private toolsChangedListeners: Set<(serverName: string, tools: McpToolInfo[]) => void> = new Set()
  private defaultElicitationHandler?: McpElicitationHandler
  private readonly baseEnv?: NodeJS.ProcessEnv

  constructor(options: McpClientOptions = {}) {
    this.baseEnv = options.env
  }

  private buildEnvironment(config: McpServerConfig): Record<string, string> {
    return buildMcpEnvironment(config, this.baseEnv ?? process.env)
  }

  setElicitationHandler(handler: McpElicitationHandler | undefined): void {
    this.defaultElicitationHandler = handler
  }

  onToolsChanged(listener: (serverName: string, tools: McpToolInfo[]) => void): () => void {
    this.toolsChangedListeners.add(listener)
    return () => {
      this.toolsChangedListeners.delete(listener)
    }
  }

  private getOrCreateTimeoutState(serverName: string): ConnectionTimeoutState {
    let state = this.timeoutStates.get(serverName)
    if (!state) {
      state = { pauseDepth: 0, activeTimeouts: new Set() }
      this.timeoutStates.set(serverName, state)
    }
    return state
  }

  pauseServerToolTimeouts(serverName: string): void {
    const state = this.getOrCreateTimeoutState(serverName)
    state.pauseDepth += 1
    for (const timer of state.activeTimeouts) {
      timer.pause()
    }
  }

  resumeServerToolTimeouts(serverName: string): void {
    const state = this.timeoutStates.get(serverName)
    if (!state || state.pauseDepth === 0) return
    state.pauseDepth -= 1
    for (const timer of state.activeTimeouts) {
      timer.resume()
    }
  }

  registerLocalServer(definition: McpLocalServerDefinition): McpConnection {
    const name = definition.name.trim()
    if (!name || !/^[\w.-]+$/.test(name) || name.includes('__')) {
      throw new Error(`Invalid local MCP server name: ${definition.name}`)
    }
    const existing = this.connections.get(name)
    const preserveRunSelection = definition.requiresSelection === true
      && isSystemConnection(existing)
      && existing.requiresSelection === true
    if (existing?.transport) void existing.transport.close().catch(() => {})
    if (existing) existing.status = 'closed'
    const connection: McpConnection = {
      name,
      transportKind: 'local',
      tools: definition.tools.map(tool => ({
        name: `${name}__${tool.name}`,
        description: tool.description,
        inputSchema: tool.inputSchema,
        serverName: name,
        instructions: definition.instructions,
        annotations: tool.annotations,
        hostPolicy: tool.hostPolicy ? structuredClone(tool.hostPolicy) : undefined,
      })),
      status: 'connected',
      instructions: definition.instructions,
      toolTimeoutMs: 60_000,
      system: true,
      requiresSelection: definition.requiresSelection === true,
      enabledForRun: preserveRunSelection
        ? existing.enabledForRun === true
        : definition.requiresSelection !== true,
      localHandler: definition.handler,
    }
    this.connections.set(name, connection)
    return connection
  }

  /** Borrow connected capabilities without sharing connection ownership or
   * run-selection flags. Closing this client never disconnects the parent.
   */
  borrowConnectedServers(parent: McpClient, excluded: readonly string[] = []): void {
    for (const source of parent.getAllConnections()) {
      if (source.status !== 'connected' || excluded.includes(source.name)) continue
      const names = new Set(source.tools.map(tool => tool.name.slice(source.name.length + 2)))
      this.registerLocalServer({
        name: source.name, instructions: source.instructions, requiresSelection: source.requiresSelection,
        tools: source.tools.map(tool => ({ ...tool, name: tool.name.slice(source.name.length + 2) })),
        handler: async (name, args, options) => {
          const current = parent.getConnection(source.name)
          if (!names.has(name) || current?.status !== 'connected' || !current.tools.some(tool => tool.name === source.name + '__' + name)) {
            return { kind: 'local_tool_result', content: 'Inherited tool is no longer available', isError: true }
          }
          const result = await parent.callTool(source.name, name, args, options)
          return { kind: 'local_tool_result', ...result }
        },
      })
      this.setLocalServerEnabledForRun(source.name, source.enabledForRun !== false)
    }
  }

  setLocalServerEnabledForRun(name: string, enabled: boolean): void {
    const connection = this.connections.get(name)
    if (!connection?.localHandler) return
    connection.enabledForRun = enabled
  }

  clearLocalServerRunSelections(): void {
    for (const connection of this.connections.values()) {
      if (connection.localHandler && connection.requiresSelection) connection.enabledForRun = false
    }
  }

  async connect(name: string, config: McpServerConfig): Promise<McpConnection> {
    if (!name.trim() || name.includes('__')) {
      throw new Error(`Invalid MCP server name "${name}": must be non-empty and must not contain "__"`)
    }
    const prior = this.connectingLocks.get(name)
    if (prior) await prior.catch(() => {})
    const run = this.connectInternal(name, config)
    this.connectingLocks.set(name, run)
    try {
      return await run
    } finally {
      if (this.connectingLocks.get(name) === run) this.connectingLocks.delete(name)
    }
  }

  private createSdkClient(serverName: string, config: McpServerConfig): PaginatedMcpSdkClient {
    const elicitationHandler = config.onElicitation ?? this.defaultElicitationHandler
    const sdkClient = new PaginatedMcpSdkClient(
      { name: 'fluxagent', version: '1.0.1' },
      {
        capabilities: elicitationHandler
          ? { elicitation: { form: {}, url: {} } }
          : {},
      },
    )

    if (elicitationHandler) {
      sdkClient.setRequestHandler(ElicitRequestSchema, async (request, extra) => {
        this.pauseServerToolTimeouts(serverName)
        try {
          const params = (request.params ?? {}) as Record<string, unknown>
          const response = await elicitationHandler(
            {
              mode: params.mode === 'url' ? 'url' : 'form',
              message: typeof params.message === 'string' ? params.message : '',
              ...(params.requestedSchema && typeof params.requestedSchema === 'object'
                ? { requestedSchema: params.requestedSchema as Record<string, unknown> }
                : {}),
              ...(typeof params.url === 'string' ? { url: params.url } : {}),
              ...(typeof params.elicitationId === 'string' ? { elicitationId: params.elicitationId } : {}),
            },
            { serverName, signal: extra?.signal },
          )
          return {
            action: response.action,
            ...(response.content ? { content: response.content } : {}),
          }
        } finally {
          this.resumeServerToolTimeouts(serverName)
        }
      })
    }

    return sdkClient
  }

  private async connectInternal(name: string, config: McpServerConfig): Promise<McpConnection> {
    const existing = this.connections.get(name)
    if (isSystemConnection(existing)) return existing
    if (!config.command && !config.url) {
      throw new Error(`MCP server "${name}" has no command or URL configured`)
    }
    if (existing) await this.disconnect(name)

    const initialClient = this.createSdkClient(name, config)
    const conn: McpConnection = {
      name,
      client: initialClient,
      tools: [],
      status: 'connecting',
      toolTimeoutMs: normalizeTimeout(config.toolTimeoutMs, 60_000),
      config,
    }
    this.connections.set(name, conn)
    this.timeoutStates.set(name, { pauseDepth: 0, activeTimeouts: new Set() })
    const startup = new AbortController()

    try {
      const environment = this.buildEnvironment(config)
      let parsedUrl: URL | undefined
      if (config.url) {
        parsedUrl = new URL(config.url)
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          throw new Error(`Unsupported MCP server URL protocol "${parsedUrl.protocol}" (expected http: or https:)`)
        }
      }
      const oauthProvider = config.oauth
        ? new McpOAuthProvider({
          serverName: name,
          serverUrl: config.url!,
          redirectUrl: config.oauth.redirectUrl,
          clientMetadata: config.oauth.clientMetadata,
          store: config.oauth.tokenStore,
          onAuthorizationUrl: config.oauth.onAuthorizationUrl
            ? async url => {
              this.pauseServerToolTimeouts(name)
              try {
                await config.oauth!.onAuthorizationUrl!(url)
              } finally {
                this.resumeServerToolTimeouts(name)
              }
            }
            : undefined,
        })
        : undefined
      const safeHttpFetch: typeof fetch | undefined = parsedUrl
        ? (input, init) => {
          const target = new URL(input instanceof Request ? input.url : String(input))
          const sameOrigin = target.origin === parsedUrl.origin
          const mergedHeaders = new Headers(init?.headers)
          if (sameOrigin && config.httpHeaders) {
            for (const [key, value] of Object.entries(config.httpHeaders)) {
              if (!mergedHeaders.has(key)) mergedHeaders.set(key, value)
            }
          }
          return fetch(input, { ...init, headers: mergedHeaders, redirect: 'error' })
        }
        : undefined

      const initialTransport: Transport = parsedUrl
        ? new StreamableHTTPClientTransport(parsedUrl, {
          fetch: safeHttpFetch,
          authProvider: oauthProvider,
        })
        : new StdioClientTransport({
          command: config.command!,
          args: config.args || [],
          env: environment,
          cwd: config.cwd,
          stderr: 'pipe',
        })
      conn.transport = initialTransport
      conn.transportKind = parsedUrl ? 'streamable-http' : 'stdio'
      conn.oauthProvider = oauthProvider
      if (initialTransport instanceof StdioClientTransport) initialTransport.stderr?.on('data', () => {})

      const discovered = await withTimeout((async () => {
        let activeClient = initialClient
        let activeTransport = initialTransport
        try {
          await activeClient.connect(activeTransport, { signal: startup.signal })
        } catch (connectErr) {
          if (parsedUrl && !startup.signal.aborted && isHttpFallbackStatusError(connectErr)) {
            await activeTransport.close().catch(() => {})
            activeClient = this.createSdkClient(name, config)
            activeTransport = new SSEClientTransport(parsedUrl, {
              fetch: safeHttpFetch,
              authProvider: oauthProvider,
            })
            conn.client = activeClient
            conn.transport = activeTransport
            conn.transportKind = 'sse'
            await activeClient.connect(activeTransport, { signal: startup.signal })
          } else {
            throw connectErr
          }
        }
        startup.signal.throwIfAborted()
        const instructions = activeClient.getInstructions()
        const tools = await this.discoverTools(name, activeClient, config, instructions, startup.signal)
        return { instructions, tools, activeClient, activeTransport }
      })(), normalizeTimeout(config.startupTimeoutMs, 10_000), `MCP server "${name}" startup timed out`)

      conn.instructions = discovered.instructions
      conn.tools = discovered.tools
      conn.status = 'connected'

      discovered.activeClient.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        await this.refreshServerTools(name).catch(() => {})
      })

      const boundTransport = discovered.activeTransport
      const previousOnClose = boundTransport.onclose
      boundTransport.onclose = () => {
        previousOnClose?.()
        if (this.connections.get(name) === conn && conn.status === 'connected') {
          conn.status = 'closed'
        }
      }
    } catch (err) {
      startup.abort(err)
      conn.status = 'error'
      conn.error = err instanceof Error ? err.message : String(err)
      try {
        await conn.transport?.close()
      } catch {}
    }

    return conn
  }

  async refreshServerTools(serverName: string): Promise<McpToolInfo[]> {
    const prior = this.refreshLocks.get(serverName)
    if (prior) await prior.catch(() => {})

    const run = (async (): Promise<McpToolInfo[]> => {
      const conn = this.connections.get(serverName)
      if (!conn || conn.status !== 'connected' || !conn.client || conn.localHandler) {
        return conn?.tools ?? []
      }
      const nextTools = await this.discoverTools(
        serverName,
        conn.client,
        conn.config ?? { enabled: true },
        conn.instructions,
      )
      if (this.connections.get(serverName) === conn && conn.status === 'connected') {
        conn.tools = nextTools
        for (const listener of this.toolsChangedListeners) {
          try {
            listener(serverName, [...nextTools])
          } catch {}
        }
      }
      return nextTools
    })()

    this.refreshLocks.set(serverName, run)
    try {
      return await run
    } finally {
      if (this.refreshLocks.get(serverName) === run) {
        this.refreshLocks.delete(serverName)
      }
    }
  }

  private async discoverTools(serverName: string, client: Client, config: McpServerConfig, instructions?: string, signal?: AbortSignal): Promise<McpToolInfo[]> {
    if (!client.getServerCapabilities()?.tools) return []
    const result = await client.listTools(undefined, { signal })
    const enabled = config.enabledTools?.length ? new Set(config.enabledTools) : null
    const disabled = new Set(config.disabledTools || [])
    return result.tools
      .filter(tool => (!enabled || enabled.has(tool.name)) && !disabled.has(tool.name))
      .map(tool => ({
        name: `${serverName}__${tool.name}`,
        description: tool.description || '',
        inputSchema: (tool.inputSchema as Record<string, unknown>) || {},
        serverName,
        instructions,
        annotations: tool.annotations,
      }))
  }

  async callTool(serverName: string, toolName: string, args: Record<string, unknown>, options?: McpToolCallOptions): Promise<{ content: string; isError: boolean; attachments?: AgentAttachment[] }> {
    if (options?.signal?.aborted) return { content: 'MCP call cancelled before dispatch', isError: true }
    const conn = this.connections.get(serverName)
    if (!conn || conn.status !== 'connected') {
      return { content: `MCP server "${serverName}" is not connected`, isError: true }
    }

    const tool = conn.tools.find(candidate => candidate.name === `${serverName}__${toolName}`)
    if (!tool) return { content: 'MCP tool is not in the current enabled catalog', isError: true }
    const validation = validateSchemaValue(tool.inputSchema, args, '')
    if (!validation.valid) return { content: `MCP tool arguments invalid: ${validation.error}`, isError: true }

    if (conn.localHandler) {
      if (conn.requiresSelection && !conn.enabledForRun) {
        return { content: `System plugin "${serverName}" is not selected for this run`, isError: true }
      }
      try {
        const result = await conn.localHandler(toolName, args, options)
        if (isLocalToolResult(result)) {
          return {
            content: result.content,
            isError: result.isError === true,
            attachments: result.attachments?.map(attachment => ({ ...attachment })),
          }
        }
        return {
          content: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
          isError: false,
        }
      } catch (error) {
        return { content: `System plugin error: ${error instanceof Error ? error.message : String(error)}`, isError: true }
      }
    }

    const timeoutState = this.getOrCreateTimeoutState(serverName)
    const activeTimer = new ActiveTimeTimeout(conn.toolTimeoutMs, {
      signal: options?.signal,
      initialPauseDepth: timeoutState.pauseDepth,
      message: `MCP tool "${serverName}__${toolName}" timed out after ${conn.toolTimeoutMs}ms of active execution`,
    })
    timeoutState.activeTimeouts.add(activeTimer)
    options?.onActiveTimeout?.(activeTimer)

    try {
      const result = await activeTimer.run(signal =>
        conn.client!.callTool(
          { name: toolName, arguments: args },
          undefined,
          { timeout: MAX_SAFE_SDK_TIMEOUT_MS, signal },
        ),
      )
      return normalizeMcpToolCallResult((result as { content?: unknown }).content, {
        serverName,
        toolName,
        isError: Boolean((result as { isError?: boolean }).isError),
      })
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      return { content: `MCP tool error: ${message}`, isError: true }
    } finally {
      timeoutState.activeTimeouts.delete(activeTimer)
      activeTimer.dispose()
    }
  }

  hasResourceCapableServers(): boolean {
    for (const conn of this.connections.values()) {
      if (conn.status === 'connected' && conn.client?.getServerCapabilities()?.resources) {
        return true
      }
    }
    return false
  }

  async listResources(
    serverName?: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpResourceInfo[]> {
    const targets = serverName
      ? [this.connections.get(serverName)].filter((c): c is McpConnection => Boolean(c))
      : [...this.connections.values()]

    const aggregated: McpResourceInfo[] = []
    for (const conn of targets) {
      if (conn.status !== 'connected' || !conn.client?.getServerCapabilities()?.resources) continue
      const res = await conn.client.listResources(undefined, {
        timeout: conn.toolTimeoutMs,
        signal: options.signal,
      })
      for (const item of res.resources) {
        aggregated.push({
          serverName: conn.name,
          uri: item.uri,
          name: item.name,
          ...(item.description ? { description: item.description } : {}),
          ...(item.mimeType ? { mimeType: item.mimeType } : {}),
          ...(typeof item.size === 'number' ? { size: item.size } : {}),
        })
      }
    }
    return aggregated
  }

  async readResource(
    serverOrUri: string,
    uriOrOptions?: string | { signal?: AbortSignal },
    maybeOptions: { signal?: AbortSignal } = {},
  ): Promise<McpResourceReadResult> {
    let serverName: string
    let uri: string
    let options: { signal?: AbortSignal }

    if (typeof uriOrOptions === 'string') {
      serverName = serverOrUri
      uri = uriOrOptions
      options = maybeOptions
    } else {
      uri = serverOrUri
      options = uriOrOptions ?? {}
      const available = await this.listResources(undefined, options)
      const matched = available.find(item => item.uri === uri)
      if (!matched) {
        const firstResourceServer = [...this.connections.values()].find(
          c => c.status === 'connected' && Boolean(c.client?.getServerCapabilities()?.resources),
        )
        if (!firstResourceServer) {
          throw new Error(`No connected MCP server advertises resources for URI: ${uri}`)
        }
        serverName = firstResourceServer.name
      } else {
        serverName = matched.serverName
      }
    }

    const conn = this.connections.get(serverName)
    if (!conn || conn.status !== 'connected' || !conn.client) {
      throw new Error(`MCP server "${serverName}" is not connected`)
    }
    if (!conn.client.getServerCapabilities()?.resources) {
      throw new Error(`MCP server "${serverName}" does not advertise resources`)
    }

    const raw = await conn.client.readResource(
      { uri },
      { timeout: conn.toolTimeoutMs, signal: options.signal },
    )
    const contents: McpResourceContentItem[] = []
    const formattedParts: string[] = []
    for (const entry of raw.contents) {
      const { item, formatted } = formatMcpResourceEntry(
        entry as unknown as Record<string, unknown>,
        serverName,
        'resource',
      )
      contents.push(item)
      formattedParts.push(formatted)
    }
    return {
      serverName,
      uri,
      contents,
      formattedText: formattedParts.join('\n'),
    }
  }

  async listPrompts(
    serverName?: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpPromptInfo[]> {
    const targets = serverName
      ? [this.connections.get(serverName)].filter((c): c is McpConnection => Boolean(c))
      : [...this.connections.values()]

    const prompts: McpPromptInfo[] = []
    for (const conn of targets) {
      if (conn.status !== 'connected' || !conn.client?.getServerCapabilities()?.prompts) continue
      const res = await conn.client.listPrompts(undefined, {
        timeout: conn.toolTimeoutMs,
        signal: options.signal,
      })
      for (const prompt of res.prompts) {
        prompts.push({
          serverName: conn.name,
          name: prompt.name,
          qualifiedName: `${conn.name}__${prompt.name}`,
          slashCommand: `/${conn.name}:${prompt.name}`,
          ...(prompt.description ? { description: prompt.description } : {}),
          ...(prompt.arguments?.length
            ? {
                arguments: prompt.arguments.map(arg => ({
                  name: arg.name,
                  ...(arg.description ? { description: arg.description } : {}),
                  ...(typeof arg.required === 'boolean' ? { required: arg.required } : {}),
                })),
              }
            : {}),
        })
      }
    }
    return prompts
  }

  async getPrompt(
    serverOrQualifiedName: string,
    promptOrArgs?: string | Record<string, string>,
    argsOrOptions?: Record<string, string> | { signal?: AbortSignal },
    maybeOptions: { signal?: AbortSignal } = {},
  ): Promise<McpPromptResult> {
    let serverName: string
    let promptName: string
    let promptArgs: Record<string, string> | undefined
    let options: { signal?: AbortSignal } = maybeOptions

    if (typeof promptOrArgs === 'string') {
      serverName = serverOrQualifiedName
      promptName = promptOrArgs
      if (argsOrOptions && !('signal' in argsOrOptions)) {
        promptArgs = argsOrOptions as Record<string, string>
      } else if (argsOrOptions && 'signal' in argsOrOptions) {
        options = argsOrOptions as { signal?: AbortSignal }
      }
    } else {
      promptArgs = promptOrArgs
      if (argsOrOptions && 'signal' in argsOrOptions) {
        options = argsOrOptions as { signal?: AbortSignal }
      }
      const sepIdx = serverOrQualifiedName.indexOf('__')
      if (sepIdx !== -1) {
        serverName = serverOrQualifiedName.slice(0, sepIdx)
        promptName = serverOrQualifiedName.slice(sepIdx + 2)
      } else {
        const available = await this.listPrompts(undefined, options)
        const matched = available.find(
          item => item.name === serverOrQualifiedName || item.slashCommand === serverOrQualifiedName,
        )
        if (!matched) {
          throw new Error(`MCP prompt "${serverOrQualifiedName}" was not found on any connected server`)
        }
        serverName = matched.serverName
        promptName = matched.name
      }
    }

    const conn = this.connections.get(serverName)
    if (!conn || conn.status !== 'connected' || !conn.client) {
      throw new Error(`MCP server "${serverName}" is not connected`)
    }
    if (!conn.client.getServerCapabilities()?.prompts) {
      throw new Error(`MCP server "${serverName}" does not advertise prompts`)
    }

    const raw = await conn.client.getPrompt(
      {
        name: promptName,
        ...(promptArgs ? { arguments: promptArgs } : {}),
      },
      { timeout: conn.toolTimeoutMs, signal: options.signal },
    )

    const messages: McpPromptMessage[] = raw.messages.map(msg => {
      const normalized = normalizeMcpToolCallResult([msg.content], {
        serverName,
        toolName: `prompt_${promptName}`,
      })
      return {
        role: msg.role,
        content: normalized.content,
        ...(normalized.attachments?.length ? { attachments: normalized.attachments } : {}),
      }
    })

    return {
      serverName,
      name: promptName,
      ...(raw.description ? { description: raw.description } : {}),
      messages,
    }
  }

  async disconnect(name: string): Promise<void> {
    const conn = this.connections.get(name)
    if (!conn) return
    const timeoutState = this.timeoutStates.get(name)
    if (timeoutState) {
      for (const timer of timeoutState.activeTimeouts) timer.dispose()
      timeoutState.activeTimeouts.clear()
      this.timeoutStates.delete(name)
    }
    try {
      await conn.transport?.close()
    } catch {}
    conn.status = 'closed'
    this.connections.delete(name)
  }

  async disconnectAll(options: { preserveSystem?: boolean } = {}): Promise<void> {
    for (const [name, connection] of [...this.connections.entries()]) {
      if (options.preserveSystem && connection.system) continue
      await this.disconnect(name)
    }
  }

  getConnection(name: string): McpConnection | undefined {
    return this.connections.get(name)
  }

  getAllConnections(): McpConnection[] {
    return [...this.connections.values()]
  }

  getAllTools(): McpToolInfo[] {
    const tools: McpToolInfo[] = []
    for (const conn of this.connections.values()) {
      if (conn.status === 'connected' && (!conn.requiresSelection || conn.enabledForRun)) {
        tools.push(...conn.tools)
      }
    }
    return tools
  }

  searchTools(query: string, limit = 8, options: { allowedNames?: ReadonlySet<string> } = {}): McpToolInfo[] {
    const tools = this.getAllTools().filter(tool => !options.allowedNames || options.allowedNames.has(tool.name))
    return searchMcpTools(tools, query, limit)
  }
}

export { McpClient as McpClientManager }

function isLocalToolResult(value: unknown): value is McpLocalToolResult {
  return Boolean(value)
    && typeof value === 'object'
    && (value as McpLocalToolResult).kind === 'local_tool_result'
    && typeof (value as McpLocalToolResult).content === 'string'
}

function isSystemConnection(connection: McpConnection | undefined): connection is McpConnection {
  return connection?.system === true || typeof connection?.localHandler === 'function'
}

function normalizeTimeout(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(250, Math.min(10 * 60_000, Math.floor(value!)))
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
