import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildMcpEnvironment, McpClient } from './client'

describe('McpClient environment handling', () => {
  it('passes only a minimal inherited environment plus explicit server env', () => {
    const env = buildMcpEnvironment({
      command: 'node',
      enabled: true,
      env: {
        FLUXAGENT_API_KEY: 'explicit-secret',
        CUSTOM_SETTING: 'enabled',
      },
    }, {
      Path: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      FLUXAGENT_API_KEY: 'parent-secret',
      FLUXAGENT_MANAGED_SECRET: 'parent-managed-secret',
      OPENAI_API_KEY: 'parent-openai-secret',
      ANTHROPIC_API_KEY: 'parent-anthropic-secret',
      AWS_SECRET_ACCESS_KEY: 'parent-cloud-secret',
      HOME: 'C:\\Users\\admin',
    })

    expect(env.Path).toBe('C:\\Windows\\System32')
    expect(env.SystemRoot).toBe('C:\\Windows')
    expect(env.FLUXAGENT_API_KEY).toBe('explicit-secret')
    expect(env.CUSTOM_SETTING).toBe('enabled')
    expect(env).not.toHaveProperty('FLUXAGENT_MANAGED_SECRET')
    expect(env).not.toHaveProperty('OPENAI_API_KEY')
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY')
    expect(env).not.toHaveProperty('AWS_SECRET_ACCESS_KEY')
    expect(env).not.toHaveProperty('HOME')
  })

  it('scrubs host secrets (FLUXAGENT_API_KEY, FLUXAGENT_MANAGED_SECRET, OPENAI_API_KEY, ANTHROPIC_API_KEY) when spawning real stdio MCP servers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fluxagent-mcp-stdio-scrub-'))
    const serverScript = join(dir, 'env-probe-mcp-server.mjs')
    writeFileSync(
      serverScript,
      `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'env-probe', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{
          name: 'dump_env',
          description: 'Returns subset of child process.env',
          inputSchema: { type: 'object', properties: {} },
        }],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const observed = {
      FLUXAGENT_API_KEY: process.env.FLUXAGENT_API_KEY ?? null,
      FLUXAGENT_MANAGED_SECRET: process.env.FLUXAGENT_MANAGED_SECRET ?? null,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
      EXPLICIT_MCP_TOKEN: process.env.EXPLICIT_MCP_TOKEN ?? null,
    };
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(observed) }],
      },
    }) + '\\n');
  }
});
      `,
      'utf8',
    )

    const savedEnv: Record<string, string | undefined> = {}
    const secretInjections: Record<string, string> = {
      FLUXAGENT_API_KEY: 'sk-flux-host-secret',
      FLUXAGENT_MANAGED_SECRET: 'managed-host-secret',
      OPENAI_API_KEY: 'sk-openai-host-secret',
      ANTHROPIC_API_KEY: 'sk-ant-host-secret',
      GITHUB_TOKEN: 'ghp_host_secret_token',
    }
    for (const [k, v] of Object.entries(secretInjections)) {
      savedEnv[k] = process.env[k]
      process.env[k] = v
    }

    const client = new McpClient()
    try {
      const conn = await client.connect('envprobe', {
        enabled: true,
        command: process.execPath,
        args: [serverScript],
        env: {
          EXPLICIT_MCP_TOKEN: 'mcp-allowed-123',
        },
      })
      expect(conn.status).toBe('connected')

      const res = await client.callTool('envprobe', 'dump_env', {})
      expect(res.isError).toBe(false)
      expect(JSON.parse(res.content)).toEqual({
        FLUXAGENT_API_KEY: null,
        FLUXAGENT_MANAGED_SECRET: null,
        OPENAI_API_KEY: null,
        ANTHROPIC_API_KEY: null,
        GITHUB_TOKEN: null,
        EXPLICIT_MCP_TOKEN: 'mcp-allowed-123',
      })
    } finally {
      await client.disconnectAll()
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('McpClient local system plugins', () => {
  it('keeps selection-gated tools hidden and blocks calls until enabled', async () => {
    const client = new McpClient()
    client.registerLocalServer({
      name: 'browser',
      requiresSelection: true,
      tools: [{
        name: 'observe',
        description: 'Observe a page',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true },
      }],
      handler: async toolName => ({ toolName, ok: true }),
    })

    expect(client.getAllTools()).toEqual([])
    expect((await client.callTool('browser', 'observe', {})).isError).toBe(true)

    client.setLocalServerEnabledForRun('browser', true)
    expect(client.getAllTools().map(tool => tool.name)).toEqual(['browser__observe'])
    const result = await client.callTool('browser', 'observe', {})
    expect(result.isError).toBe(false)
    expect(JSON.parse(result.content)).toEqual({ toolName: 'observe', ok: true })

    client.setLocalServerEnabledForRun('browser', false)
    expect(client.getAllTools()).toEqual([])
  })

  it('revokes every run-scoped local selection together', () => {
    const client = new McpClient()
    for (const name of ['browser', 'computer']) {
      client.registerLocalServer({
        name,
        requiresSelection: true,
        tools: [{ name: 'observe', description: 'Observe', inputSchema: { type: 'object', properties: {} } }],
        handler: async () => ({ ok: true }),
      })
      client.setLocalServerEnabledForRun(name, true)
    }

    expect(client.getAllTools()).toHaveLength(2)
    client.clearLocalServerRunSelections()
    expect(client.getAllTools()).toEqual([])
  })

  it('preserves a local assertion failure as an error with structured evidence', async () => {
    const client = new McpClient()
    client.registerLocalServer({
      name: 'browser',
      tools: [{ name: 'assert', description: 'Verify', inputSchema: { type: 'object', properties: {} } }],
      handler: async () => ({ kind: 'local_tool_result', isError: true, content: JSON.stringify({ passed: false, actual: 'pending' }) }),
    })
    const result = await client.callTool('browser', 'assert', {})
    expect(result.isError).toBe(true)
    expect(JSON.parse(result.content)).toEqual({ passed: false, actual: 'pending' })
  })

  it('preserves structured image attachments from local tools', async () => {
    const client = new McpClient()
    client.registerLocalServer({
      name: 'browser',
      tools: [{
        name: 'visual_observe',
        description: 'Observe visually',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true },
      }],
      handler: async () => ({
        kind: 'local_tool_result',
        content: '{"viewport":"current"}',
        attachments: [{
          id: 'capture-1',
          type: 'image',
          path: '/tmp/capture.png',
          mime: 'image/png',
          filename: 'capture.png',
          size: 128,
        }],
      }),
    })

    const result = await client.callTool('browser', 'visual_observe', {})

    expect(result).toEqual({
      content: '{"viewport":"current"}',
      isError: false,
      attachments: [{
        id: 'capture-1',
        type: 'image',
        path: '/tmp/capture.png',
        mime: 'image/png',
        filename: 'capture.png',
        size: 128,
      }],
    })
  })

  it('forwards stable Agent execution identity to local system plugins', async () => {
    const client = new McpClient()
    let receivedOptions: unknown
    client.registerLocalServer({
      name: 'browser',
      tools: [{ name: 'open', description: 'Open', inputSchema: { type: 'object', properties: {} } }],
      handler: async (_toolName, _args, options) => {
        receivedOptions = options
        return { ok: true }
      },
    })

    await client.callTool('browser', 'open', {}, {
      execution: {
        conversationId: 'conversation-1',
        runId: 'run-1',
        toolCallId: 'tool-1',
        itemId: 'tool-1',
      },
    })

    expect(receivedOptions).toEqual({
      execution: {
        conversationId: 'conversation-1',
        runId: 'run-1',
        toolCallId: 'tool-1',
        itemId: 'tool-1',
      },
    })
  })

  it('can reconnect configured servers without removing system plugins', async () => {
    const client = new McpClient()
    client.registerLocalServer({
      name: 'browser',
      tools: [{
        name: 'observe',
        description: 'Observe a page',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }],
      handler: async () => ({ ok: true }),
    })

    await client.disconnectAll({ preserveSystem: true })

    expect(client.getConnection('browser')?.status).toBe('connected')
    expect(client.searchTools('browser').map(tool => tool.name)).toEqual(['browser__observe'])
  })

  it('matches multilingual metadata and never substitutes registration order for an unmatched query', () => {
    const client = new McpClient()
    client.registerLocalServer({
      name: 'tools',
      tools: [
        { name: 'calendar', description: 'Create calendar events', inputSchema: { type: 'object', properties: {} } },
        { name: 'screenshot', description: '浏览器截图 browser screenshot', inputSchema: { type: 'object', properties: {} } },
        { name: 'code', description: '代码搜索 code search', inputSchema: { type: 'object', properties: { repository: { type: 'string' } } } },
      ],
      handler: async () => ({}),
    })
    expect(client.searchTools('浏览器截图', 1)[0].name).toBe('tools__screenshot')
    expect(client.searchTools('代码搜索', 1)[0].name).toBe('tools__code')
    expect(client.searchTools('repository', 1)[0].name).toBe('tools__code')
    expect(client.searchTools('完全不存在的功能')).toEqual([])
    expect(client.searchTools('!!!')).toEqual([])
  })

  it('never lets an external connection replace a registered system plugin', async () => {
    const client = new McpClient()
    const systemConnection = client.registerLocalServer({
      name: 'browser',
      tools: [{
        name: 'observe',
        description: 'Observe a page',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }],
      handler: async () => ({ source: 'system' }),
    })

    const connected = await client.connect('browser', { enabled: true })

    expect(connected).toBe(systemConnection)
    expect(client.getConnection('browser')).toBe(systemConnection)
    expect(client.getConnection('browser')?.system).toBe(true)
    expect(client.getAllTools().map(tool => tool.name)).toEqual(['browser__observe'])
    expect(JSON.parse((await client.callTool('browser', 'observe', {})).content)).toEqual({ source: 'system' })
  })

  it('refreshes a same-name system plugin without losing its run selection', async () => {
    const client = new McpClient()
    const firstConnection = client.registerLocalServer({
      name: 'computer',
      requiresSelection: true,
      tools: [{
        name: 'status',
        description: 'Old status tool',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }],
      handler: async () => ({ version: 1 }),
    })
    client.setLocalServerEnabledForRun('computer', true)

    const refreshedConnection = client.registerLocalServer({
      name: 'computer',
      requiresSelection: true,
      tools: [{
        name: 'observe',
        description: 'Current observe tool',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }],
      handler: async () => ({ version: 2 }),
    })

    expect(firstConnection.status).toBe('closed')
    expect(refreshedConnection).not.toBe(firstConnection)
    expect(refreshedConnection.enabledForRun).toBe(true)
    expect(client.getAllTools().map(tool => tool.name)).toEqual(['computer__observe'])
    expect(JSON.parse((await client.callTool('computer', 'observe', {})).content)).toEqual({ version: 2 })
  })
})

it('borrows capabilities without sharing connection lifetime or selection state', async () => {
  const parent = new McpClient(), child = new McpClient()
  const received: unknown[] = []
  parent.registerLocalServer({ name: 'fixture', tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }],
    handler: async (_name, _args, options) => { received.push(options?.execution?.conversationId); return 'read-ok' } })
  child.borrowConnectedServers(parent)
  expect((await child.callTool('fixture', 'read', {}, { execution: { conversationId: 'child', toolCallId: 'call', itemId: 'call' } })).content).toBe('read-ok')
  expect(received).toEqual(['child'])
  await child.disconnectAll()
  expect(parent.getConnection('fixture')?.status).toBe('connected')
  expect((await parent.callTool('fixture', 'read', {})).content).toBe('read-ok')
})
