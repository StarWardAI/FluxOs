import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { AgentAttachment } from '@fluxos/contracts/agentTypes'
import { PaginatedMcpSdkClient } from './paginatedClient'
import type { McpLocalServerDefinition, McpLocalToolResult, McpServerConfig, McpToolCallOptions, McpToolInfo } from './types'
import { McpOAuthProvider } from './oauth'
import { searchMcpTools } from './toolSearch'
import { validateSchemaValue } from '@fluxos/platform/schemaValidation'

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
  const environment: Record<string, string> = {}
  for (const [name, value] of Object.entries(sourceEnv)) {
    if (typeof value === 'string' && INHERITED_ENV_ALLOWLIST.has(name.toUpperCase())) {
      environment[name] = value
    }
  }
  return { ...environment, ...(config.env || {}) }
}

export interface McpConnection {
  name: string
  client?: Client
  transport?: Transport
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
}

export class McpClient {
  private connections: Map<string, McpConnection> = new Map()
  private connectingLocks: Map<string, Promise<unknown>> = new Map()

  private buildEnvironment(config: McpServerConfig): Record<string, string> {
    return buildMcpEnvironment(config)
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

  private async connectInternal(name: string, config: McpServerConfig): Promise<McpConnection> {
    const existing = this.connections.get(name)
    if (isSystemConnection(existing)) return existing
    if (!config.command && !config.url) {
      throw new Error(`MCP server "${name}" has no command or URL configured`)
    }
    if (existing) await this.disconnect(name)

    const client = new PaginatedMcpSdkClient(
      { name: 'fluxagent', version: '1.0.1' },
      { capabilities: {} },
    )
    const conn: McpConnection = {
      name,
      client,
      tools: [],
      status: 'connecting',
      toolTimeoutMs: normalizeTimeout(config.toolTimeoutMs, 60_000),
    }
    this.connections.set(name, conn)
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
          onAuthorizationUrl: config.oauth.onAuthorizationUrl,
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
      const transport: Transport = parsedUrl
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
      conn.transport = transport
      conn.oauthProvider = oauthProvider
      if (transport instanceof StdioClientTransport) transport.stderr?.on('data', () => {})
      const discovered = await withTimeout((async () => {
        await client.connect(transport, { signal: startup.signal })
        startup.signal.throwIfAborted()
        const instructions = client.getInstructions()
        const tools = await this.discoverTools(name, client, config, instructions, startup.signal)
        return { instructions, tools }
      })(), normalizeTimeout(config.startupTimeoutMs, 10_000), `MCP server "${name}" startup timed out`)
      conn.instructions = discovered.instructions
      conn.tools = discovered.tools
      conn.status = 'connected'
      const previousOnClose = transport.onclose
      transport.onclose = () => {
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

    try {
      const result = await conn.client!.callTool({ name: toolName, arguments: args }, undefined, { timeout: conn.toolTimeoutMs, signal: options?.signal })
      const text = (result.content as any[])
        ?.map((c: any) => c.type === 'text' ? c.text : JSON.stringify(c))
        .join('\n') || ''
      return { content: text, isError: !!result.isError }
    } catch (err: any) {
      return { content: `MCP tool error: ${err.message}`, isError: true }
    }
  }

  async disconnect(name: string): Promise<void> {
    const conn = this.connections.get(name)
    if (!conn) return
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
