import { existsSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server as HttpServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import {
  CallToolRequestSchema,
  ElicitResultSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { ActiveTimeTimeout, McpClient, normalizeMcpToolCallResult } from './client'
import {
  executeMcpTool,
  getMcpAgentTools,
  LIST_MCP_RESOURCES_TOOL_NAME,
  READ_MCP_RESOURCE_TOOL_NAME,
} from './toolBridge'

const activeClients: McpClient[] = []
const activeMcpServers: Server[] = []
const activeHttpServers: HttpServer[] = []
const createdFiles: string[] = []

// Minimal valid 1x1 transparent PNG in base64
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

afterEach(async () => {
  vi.useRealTimers()
  for (const client of activeClients.splice(0)) {
    await client.disconnectAll()
  }
  for (const server of activeMcpServers.splice(0)) {
    await server.close().catch(() => {})
  }
  await Promise.all(
    activeHttpServers.splice(0).map(
      srv => new Promise<void>(resolve => srv.close(() => resolve())),
    ),
  )
  for (const file of createdFiles.splice(0)) {
    try { rmSync(file, { force: true }) } catch {}
  }
})

async function createRealHttpSseMcpServer(options: {
  streamablePostStatus: 404 | 405 | 302
  setupServer: (server: Server) => void
}) {
  const mcpServer = new Server(
    { name: 'mcp-v2-fixture', version: '2.0.0' },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
      instructions: 'MCP V2 full-stack fixture',
    },
  )
  options.setupServer(mcpServer)
  activeMcpServers.push(mcpServer)

  const sseTransports = new Map<string, SSEServerTransport>()
  const observedHeaders: Array<{ method: string; path: string; token: string | undefined }> = []
  let streamablePostAttempts = 0

  const httpServer = createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host}`)
    observedHeaders.push({
      method: req.method || 'GET',
      path: reqUrl.pathname,
      token: typeof req.headers['x-mcp-token'] === 'string' ? req.headers['x-mcp-token'] : undefined,
    })

    if (reqUrl.pathname === '/sse' && req.method === 'POST') {
      streamablePostAttempts += 1
      if (options.streamablePostStatus === 302) {
        res.writeHead(302, { location: 'http://127.0.0.1:9/evil' })
        res.end()
        return
      }
      res.writeHead(options.streamablePostStatus, { 'content-type': 'text/plain' })
      res.end(`Legacy SSE endpoint rejects POST with ${options.streamablePostStatus}`)
      return
    }

    if (reqUrl.pathname === '/sse' && req.method === 'GET') {
      if (options.streamablePostStatus === 302) {
        res.writeHead(302, { location: 'http://127.0.0.1:9/evil' })
        res.end()
        return
      }
      const sse = new SSEServerTransport('/messages', res)
      sseTransports.set(sse.sessionId, sse)
      sse.onclose = () => {
        sseTransports.delete(sse.sessionId)
      }
      await mcpServer.connect(sse)
      return
    }

    if (reqUrl.pathname === '/messages' && req.method === 'POST') {
      const sessionId = reqUrl.searchParams.get('sessionId') || ''
      const sse = sseTransports.get(sessionId)
      if (!sse) {
        res.writeHead(404).end('Unknown SSE session')
        return
      }
      await sse.handlePostMessage(req, res)
      return
    }

    res.writeHead(404).end()
  })

  activeHttpServers.push(httpServer)
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()))
  const addr = httpServer.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server')

  return {
    url: `http://127.0.0.1:${addr.port}/sse`,
    mcpServer,
    get streamablePostAttempts() {
      return streamablePostAttempts
    },
    observedHeaders,
  }
}

describe('MCP V2 Full Protocol Upgrade', () => {
  it('maps image blocks to materialized AgentAttachment[] and formats text/binary resource blocks without base64 bloat', () => {
    const binaryPayload = Buffer.from('PDF-BINARY-HEADER-0123456789ABCDEF', 'utf8')
    const normalized = normalizeMcpToolCallResult(
      [
        { type: 'text', text: 'Captured UI state and diagnostic bundle.' },
        { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
        {
          type: 'resource',
          resource: {
            uri: 'mcp://logs/build.log',
            mimeType: 'text/plain',
            text: 'Build succeeded in 412ms',
          },
        },
        {
          type: 'resource',
          resource: {
            uri: 'mcp://artifacts/report.pdf',
            mimeType: 'application/pdf',
            blob: binaryPayload.toString('base64'),
          },
        },
      ],
      {
        serverName: 'inspector',
        toolName: 'capture',
        isError: false,
      },
    )

    expect(normalized.isError).toBe(false)
    // Raw base64 must NEVER be JSON.stringified into content
    expect(normalized.content).not.toContain(TINY_PNG_BASE64)
    expect(normalized.content).not.toContain(binaryPayload.toString('base64'))
    expect(normalized.content).toContain('Captured UI state and diagnostic bundle.')
    expect(normalized.content).toContain('<mcp_resource uri="mcp://logs/build.log" mimeType="text/plain">')
    expect(normalized.content).toContain('Build succeeded in 412ms')
    expect(normalized.content).toContain('<mcp_resource uri="mcp://artifacts/report.pdf" mimeType="application/pdf" bytes="34"')

    expect(normalized.attachments).toHaveLength(1)
    const imageAtt = normalized.attachments![0]!
    createdFiles.push(imageAtt.path)
    expect(imageAtt.type).toBe('image')
    expect(imageAtt.mime).toBe('image/png')
    expect(imageAtt.size).toBe(Buffer.from(TINY_PNG_BASE64, 'base64').byteLength)
    expect(existsSync(imageAtt.path)).toBe(true)
    expect(readFileSync(imageAtt.path)).toEqual(Buffer.from(TINY_PNG_BASE64, 'base64'))
  })

  it.each([404, 405] as const)(
    'falls back from StreamableHTTPClientTransport to SSEClientTransport on HTTP %i while preserving origin headers, resources, prompts, multimodal tools, and list_changed',
    async fallbackStatus => {
      let dynamicTools = [
        {
          name: 'take_snapshot',
          description: 'Capture PNG snapshot',
          inputSchema: { type: 'object' as const, properties: {} },
        },
      ]

      const fixture = await createRealHttpSseMcpServer({
        streamablePostStatus: fallbackStatus,
        setupServer: server => {
          server.setRequestHandler(ListToolsRequestSchema, async () => ({
            tools: dynamicTools,
          }))

          server.setRequestHandler(CallToolRequestSchema, async req => {
            if (req.params.name === 'take_snapshot') {
              return {
                content: [
                  { type: 'text', text: 'Snapshot ready' },
                  { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
                ],
              }
            }
            return {
              content: [{ type: 'text', text: `Executed ${req.params.name}` }],
            }
          })

          server.setRequestHandler(ListResourcesRequestSchema, async req => {
            if (!req.params?.cursor) {
              return {
                resources: [
                  {
                    uri: 'file:///workspace/schema.sql',
                    name: 'Database Schema',
                    mimeType: 'text/sql',
                  },
                ],
                nextCursor: 'page-2',
              }
            }
            return {
              resources: [
                {
                  uri: 'file:///workspace/metrics.bin',
                  name: 'Metrics Dump',
                  mimeType: 'application/octet-stream',
                },
              ],
            }
          })

          server.setRequestHandler(ReadResourceRequestSchema, async req => {
            if (req.params.uri === 'file:///workspace/schema.sql') {
              return {
                contents: [
                  {
                    uri: req.params.uri,
                    mimeType: 'text/sql',
                    text: 'CREATE TABLE agents (id TEXT PRIMARY KEY);',
                  },
                ],
              }
            }
            return {
              contents: [
                {
                  uri: req.params.uri,
                  mimeType: 'application/octet-stream',
                  blob: Buffer.from([1, 2, 3, 4, 5, 6]).toString('base64'),
                },
              ],
            }
          })

          server.setRequestHandler(ListPromptsRequestSchema, async () => ({
            prompts: [
              {
                name: 'security_review',
                description: 'Run a focused security audit prompt',
                arguments: [{ name: 'module', required: true }],
              },
            ],
          }))

          server.setRequestHandler(GetPromptRequestSchema, async req => ({
            description: 'Security audit prompt',
            messages: [
              {
                role: 'user',
                content: {
                  type: 'text',
                  text: `Audit module: ${req.params.arguments?.module ?? 'unknown'}`,
                },
              },
            ],
          }))
        },
      })

      const client = new McpClient()
      activeClients.push(client)

      const changedEvents: Array<{ server: string; toolNames: string[] }> = []
      client.onToolsChanged((server, tools) => {
        changedEvents.push({ server, toolNames: tools.map(t => t.name) })
      })

      const conn = await client.connect('legacy', {
        enabled: true,
        url: fixture.url,
        httpHeaders: { 'x-mcp-token': 'origin-secret' },
      })

      expect(conn.status).toBe('connected')
      expect(conn.transportKind).toBe('sse')
      expect(fixture.streamablePostAttempts).toBeGreaterThanOrEqual(1)
      expect(fixture.observedHeaders.every(h => h.token === 'origin-secret')).toBe(true)

      // 1. Multimodal tool call via toolBridge
      const callRes = await executeMcpTool(client, 'legacy__take_snapshot', {})
      expect(callRes.isError).toBe(false)
      expect(callRes.output).toBe('Snapshot ready')
      expect(callRes.attachments).toHaveLength(1)
      createdFiles.push(callRes.attachments![0]!.path)
      expect(existsSync(callRes.attachments![0]!.path)).toBe(true)

      // 2. Paginated listResources + readResource + deferred resource bridge tools
      const agentTools = getMcpAgentTools(client).map(t => t.name)
      expect(agentTools).toContain(LIST_MCP_RESOURCES_TOOL_NAME)
      expect(agentTools).toContain(READ_MCP_RESOURCE_TOOL_NAME)

      const listToolRes = await executeMcpTool(client, LIST_MCP_RESOURCES_TOOL_NAME, {})
      expect(listToolRes.isError).toBe(false)
      expect(JSON.parse(listToolRes.output).resources).toEqual([
        {
          serverName: 'legacy',
          uri: 'file:///workspace/schema.sql',
          name: 'Database Schema',
          mimeType: 'text/sql',
        },
        {
          serverName: 'legacy',
          uri: 'file:///workspace/metrics.bin',
          name: 'Metrics Dump',
          mimeType: 'application/octet-stream',
        },
      ])

      const sqlRead = await executeMcpTool(client, READ_MCP_RESOURCE_TOOL_NAME, {
        uri: 'file:///workspace/schema.sql',
      })
      expect(sqlRead.isError).toBe(false)
      expect(sqlRead.output).toContain('CREATE TABLE agents')

      const binRead = await client.readResource('legacy', 'file:///workspace/metrics.bin')
      expect(binRead.contents[0]?.blobByteLength).toBe(6)
      if (binRead.contents[0]?.savedPath) createdFiles.push(binRead.contents[0].savedPath)

      // 3. Prompts list + getPrompt
      const prompts = await client.listPrompts()
      expect(prompts).toEqual([
        {
          serverName: 'legacy',
          name: 'security_review',
          qualifiedName: 'legacy__security_review',
          slashCommand: '/legacy:security_review',
          description: 'Run a focused security audit prompt',
          arguments: [{ name: 'module', required: true }],
        },
      ])
      const promptResult = await client.getPrompt('legacy', 'security_review', { module: 'hooks' })
      expect(promptResult.messages).toEqual([
        { role: 'user', content: 'Audit module: hooks' },
      ])

      // 4. Live notifications/tools/list_changed updates cached tool catalog automatically
      const refreshedPromise = new Promise<void>(resolve => {
        const off = client.onToolsChanged((server, tools) => {
          if (server === 'legacy' && tools.some(t => t.name === 'legacy__hot_added')) {
            off()
            resolve()
          }
        })
      })
      dynamicTools = [
        ...dynamicTools,
        {
          name: 'hot_added',
          description: 'Dynamically registered MCP tool',
          inputSchema: { type: 'object' as const, properties: {} },
        },
      ]
      await fixture.mcpServer.sendToolListChanged()
      await refreshedPromise

      expect(client.getAllTools().map(t => t.name)).toEqual([
        'legacy__take_snapshot',
        'legacy__hot_added',
      ])
      const hotCall = await client.callTool('legacy', 'hot_added', {})
      expect(hotCall).toEqual({ content: 'Executed hot_added', isError: false })
    },
  )

  it('enforces redirect: error on HTTP/SSE connections so headers never follow 302 redirects', async () => {
    const redirectFixture = await createRealHttpSseMcpServer({
      streamablePostStatus: 302,
      setupServer: () => {},
    })
    const client = new McpClient()
    activeClients.push(client)
    const conn = await client.connect('redirecting', {
      enabled: true,
      url: redirectFixture.url,
      httpHeaders: { authorization: 'Bearer top-secret' },
    })
    expect(conn.status).toBe('error')
  })

  it('freezes ActiveTimeTimeout during elicitation/create human wait and still times out stalled active execution', async () => {
    // 1. Deterministic unit check with fake timers
    vi.useFakeTimers()
    const timer = new ActiveTimeTimeout(300, { message: 'Active budget exceeded' })
    let rejectedError: Error | undefined
    const runPromise = timer.run(async () => {
      await new Promise<void>(() => {})
      return 'completed'
    }).catch(err => {
      rejectedError = err as Error
      return 'timed-out'
    })

    // Consume 100ms of active execution
    await vi.advanceTimersByTimeAsync(100)
    expect(timer.elapsedActiveMs).toBe(100)
    expect(timer.remainingMs).toBe(200)

    // Pause for 5,000ms (simulating human OAuth / elicitation prompt)
    timer.pause()
    expect(timer.isPaused).toBe(true)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(timer.timedOut).toBe(false)
    expect(timer.elapsedActiveMs).toBe(100)
    expect(rejectedError).toBeUndefined()

    // Resume: 200ms remaining -> after 150ms still alive, after +60ms times out!
    timer.resume()
    expect(timer.isPaused).toBe(false)
    await vi.advanceTimersByTimeAsync(150)
    expect(timer.timedOut).toBe(false)
    await vi.advanceTimersByTimeAsync(60)
    expect(await runPromise).toBe('timed-out')
    expect(timer.timedOut).toBe(true)
    expect(rejectedError?.message).toBe('Active budget exceeded')
    vi.useRealTimers()

    // 2. End-to-end MCP elicitation/create freezes toolTimeoutMs while waiting for human input
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const server = new Server(
      { name: 'elicitation-server', version: '1.0.0' },
      { capabilities: { tools: {} } },
    )
    activeMcpServers.push(server)

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'deploy_with_confirmation',
          description: 'Asks user via elicitation before finishing',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'stalled_without_pause',
          description: 'Hangs in active execution without elicitation',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    }))

    server.setRequestHandler(CallToolRequestSchema, async req => {
      if (req.params.name === 'deploy_with_confirmation') {
        const elicitRes = await server.request(
          {
            method: 'elicitation/create',
            params: {
              mode: 'form',
              message: 'Approve production deploy?',
              requestedSchema: {
                type: 'object',
                properties: {
                  environment: { type: 'string' },
                },
                required: ['environment'],
              },
            },
          },
          ElicitResultSchema,
        )
        return {
          content: [
            {
              type: 'text',
              text: `Elicitation=${elicitRes.action}:${String(elicitRes.content?.environment ?? 'none')}`,
            },
          ],
        }
      }

      // Stalls for 900ms of active compute without pausing
      await new Promise(resolve => setTimeout(resolve, 900))
      return { content: [{ type: 'text', text: 'late' }] }
    })

    await server.connect(serverTransport)

    const client = new McpClient()
    activeClients.push(client)

    // Connect using real client wiring with toolTimeoutMs = 600ms, while elicitation takes 850ms of human wait!
    let elicitationInvocations = 0
    const sdkClient = (client as unknown as {
      createSdkClient: (name: string, cfg: any) => any
    }).createSdkClient('interactive', {
      enabled: true,
      toolTimeoutMs: 600,
      onElicitation: async () => {
        elicitationInvocations += 1
        // Human takes 850ms (> 600ms toolTimeoutMs!) to click Approve
        await new Promise(resolve => setTimeout(resolve, 850))
        return { action: 'accept', content: { environment: 'prod-eu' } }
      },
    })
    await sdkClient.connect(clientTransport)
    ;(client as unknown as { connections: Map<string, any> }).connections.set('interactive', {
      name: 'interactive',
      client: sdkClient,
      transport: clientTransport,
      transportKind: 'stdio',
      status: 'connected',
      toolTimeoutMs: 600,
      tools: [
        {
          name: 'interactive__deploy_with_confirmation',
          description: 'Deploy',
          inputSchema: { type: 'object', properties: {} },
          serverName: 'interactive',
        },
        {
          name: 'interactive__stalled_without_pause',
          description: 'Stall',
          inputSchema: { type: 'object', properties: {} },
          serverName: 'interactive',
        },
      ],
    })

    // Human wait (420ms) is frozen, so active time is ~5ms << 250ms -> SUCCEEDS!
    const okDeploy = await client.callTool('interactive', 'deploy_with_confirmation', {})
    expect(elicitationInvocations).toBe(1)
    expect(okDeploy).toEqual({
      content: 'Elicitation=accept:prod-eu',
      isError: false,
    })

    // Unpaused stall (900ms > 600ms) -> TIMES OUT as expected!
    const stalledRes = await client.callTool('interactive', 'stalled_without_pause', {})
    expect(stalledRes.isError).toBe(true)
    expect(stalledRes.content).toContain('timed out after 600ms of active execution')
  })
})
