import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { CodeNavigationService } from '../codeNavigation'
import { encodeJsonRpcFrame, JsonRpcStdioConnection, JsonRpcTimeoutError } from './jsonRpcStdio'
import { PolyglotLspManager } from './lspManager'

const tempRoots: string[] = []
const managersToShutdown: PolyglotLspManager[] = []
const servicesToShutdown: CodeNavigationService[] = []

afterEach(async () => {
  await Promise.allSettled(managersToShutdown.splice(0).map(m => m.shutdown()))
  await Promise.allSettled(servicesToShutdown.splice(0).map(s => s.shutdown()))
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function createTempWorkspace(prefix = 'fluxos-lsp-test-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  tempRoots.push(dir)
  return dir
}

const SYNTHETIC_MOCK_LSP_SERVER_SOURCE = `
import { pathToFileURL } from 'node:url'

let buf = Buffer.alloc(0)
let expectedLen = null
const openDocs = new Map()
let crashRequested = false

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  const hdr = Buffer.from('Content-Type: application/vscode-jsonrpc; charset=utf-8\\r\\nContent-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii')
  const full = Buffer.concat([hdr, body])
  // Deliberately split outgoing frames in two slices to exercise client stream reassembly
  const mid = Math.max(1, Math.floor(full.length / 2))
  process.stdout.write(full.subarray(0, mid))
  process.stdout.write(full.subarray(mid))
}

function publishDiagnosticsFor(uri, text, version) {
  const lines = text.split(/\\r?\\n/)
  const diagnostics = []
  lines.forEach((line, idx) => {
    const errIdx = line.indexOf('TYPE_ERR')
    if (errIdx >= 0) {
      diagnostics.push({
        range: { start: { line: idx, character: errIdx }, end: { line: idx, character: errIdx + 8 } },
        severity: 1,
        code: 'PY2001',
        source: 'mock-pyright',
        message: 'Incompatible type assignment (TYPE_ERR)'
      })
    }
  })
  send({
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: { uri, version, diagnostics }
  })
}

function handleMessage(msg) {
  if (msg.method === 'initialize') {
    // Also send a server -> client capability registration request during startup
    send({
      jsonrpc: '2.0',
      id: 'srv-reg-1',
      method: 'client/registerCapability',
      params: { registrations: [] }
    })
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        serverInfo: { name: 'mock-polyglot-lsp', version: '1.2.3' },
        capabilities: {
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          implementationProvider: true,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
          textDocumentSync: 1
        }
      }
    })
    return
  }

  if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null })
    return
  }

  if (msg.method === 'exit') {
    process.exit(0)
  }

  if (msg.method === 'textDocument/didOpen') {
    const doc = msg.params.textDocument
    openDocs.set(doc.uri, { text: doc.text, version: doc.version })
    if (doc.text.includes('CRASH_SERVER_NOW')) {
      process.exit(42)
    }
    publishDiagnosticsFor(doc.uri, doc.text, doc.version)
    return
  }

  if (msg.method === 'textDocument/didChange') {
    const uri = msg.params.textDocument.uri
    const version = msg.params.textDocument.version
    const text = msg.params.contentChanges[0].text
    openDocs.set(uri, { text, version })
    publishDiagnosticsFor(uri, text, version)
    return
  }

  if (msg.method === 'textDocument/hover') {
    const uri = msg.params.textDocument.uri
    const doc = openDocs.get(uri)
    // Verify secret env variables were scrubbed by host!
    const leaked = process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || process.env.GITHUB_TOKEN || 'NONE'
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        contents: {
          kind: 'markdown',
          value: 'def compute_energy(mass: float) -> float\\n\\nEnvLeakCheck=' + leaked
        },
        range: {
          start: { line: msg.params.position.line, character: 4 },
          end: { line: msg.params.position.line, character: 18 }
        }
      }
    })
    return
  }

  if (msg.method === 'textDocument/definition') {
    const uri = msg.params.textDocument.uri
    const doc = openDocs.get(uri)
    if (doc && doc.text.includes('JUMP_NODE_MODULES')) {
      const nmUri = process.env.MOCK_NM_URI
      const sshUri = process.env.MOCK_SSH_URI
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: [
          { uri: nmUri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 12 } } },
          ...(sshUri ? [{ uri: sshUri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }] : [])
        ]
      })
      return
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        uri,
        range: { start: { line: 0, character: 4 }, end: { line: 0, character: 18 } }
      }
    })
    return
  }

  if (msg.method === 'textDocument/references' || msg.method === 'textDocument/implementation') {
    const uri = msg.params.textDocument.uri
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        { uri, range: { start: { line: 0, character: 4 }, end: { line: 0, character: 18 } } },
        { uri, range: { start: { line: 2, character: 10 }, end: { line: 2, character: 24 } } }
      ]
    })
    return
  }

  if (msg.method === 'textDocument/documentSymbol') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        {
          name: 'PhysicsEngine',
          detail: 'class',
          kind: 5,
          range: { start: { line: 0, character: 0 }, end: { line: 4, character: 0 } },
          selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 19 } },
          children: [
            {
              name: 'compute_energy',
              detail: '(mass: float) -> float',
              kind: 6,
              range: { start: { line: 1, character: 4 }, end: { line: 2, character: 25 } },
              selectionRange: { start: { line: 1, character: 8 }, end: { line: 1, character: 22 } }
            }
          ]
        }
      ]
    })
    return
  }

  if (msg.method === 'workspace/symbol') {
    const firstUri = [...openDocs.keys()][0]
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: firstUri
        ? [
            {
              name: 'compute_energy',
              kind: 12,
              containerName: 'PhysicsEngine',
              location: {
                uri: firstUri,
                range: { start: { line: 0, character: 4 }, end: { line: 0, character: 18 } }
              }
            }
          ]
        : []
    })
  }
}

process.stdin.on('data', chunk => {
  buf = Buffer.concat([buf, chunk])
  while (true) {
    if (expectedLen === null) {
      const idx = buf.indexOf('\\r\\n\\r\\n')
      if (idx === -1) return
      const hdr = buf.subarray(0, idx).toString('ascii')
      const m = hdr.match(/Content-Length:\\s*(\\d+)/i)
      expectedLen = Number(m[1])
      buf = buf.subarray(idx + 4)
    }
    if (buf.length < expectedLen) return
    const body = buf.subarray(0, expectedLen).toString('utf8')
    buf = buf.subarray(expectedLen)
    expectedLen = null
    handleMessage(JSON.parse(body))
  }
})
`

describe('JsonRpcStdioConnection framing and lifecycle', () => {
  it('parses fragmented multi-byte UTF-8 chunks, coalesced sticky frames, notifications, and timeouts', async () => {
    const serverToClient = new PassThrough()
    const clientToServer = new PassThrough()
    const conn = new JsonRpcStdioConnection(serverToClient, clientToServer, {
      defaultTimeoutMs: 120,
    })

    const receivedNotifications: unknown[] = []
    conn.onNotification('textDocument/publishDiagnostics', params => {
      receivedNotifications.push(params)
    })

    // Read request sent by client and respond with fragmented + coalesced frames containing astral Unicode
    const outboundChunks: Buffer[] = []
    clientToServer.on('data', chunk => outboundChunks.push(Buffer.from(chunk)))

    const reqPromise = conn.sendRequest<{ greeting: string }>('custom/echo', { text: '你好🚀' })

    const frame1 = encodeJsonRpcFrame({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: { uri: 'file:///a.py', diagnostics: [{ message: '语法错误 🚀' }] },
    })
    const frame2 = encodeJsonRpcFrame({
      jsonrpc: '2.0',
      id: 1,
      result: { greeting: '收到：你好🚀世界' },
    })
    const coalesced = Buffer.concat([frame1, frame2])

    // Drip 3 bytes at a time so multi-byte UTF-8 sequences and Content-Length headers split across chunks
    for (let i = 0; i < coalesced.length; i += 3) {
      serverToClient.write(coalesced.subarray(i, Math.min(coalesced.length, i + 3)))
    }

    const res = await reqPromise
    expect(res).toEqual({ greeting: '收到：你好🚀世界' })
    expect(receivedNotifications).toEqual([
      { uri: 'file:///a.py', diagnostics: [{ message: '语法错误 🚀' }] },
    ])

    // Timeout correlation emits $/cancelRequest and rejects with JsonRpcTimeoutError
    await expect(conn.sendRequest('custom/neverResponds', {}, { timeoutMs: 45 })).rejects.toBeInstanceOf(
      JsonRpcTimeoutError,
    )
    const sentWire = Buffer.concat(outboundChunks).toString('utf8')
    expect(sentWire).toContain('$/cancelRequest')

    conn.close()
  })
})

describe('PolyglotLspManager & CodeNavigationService integration', () => {
  it('runs full LSP lifecycle (hover, definition, references, documentSymbols, workspaceSymbols, publishDiagnostics), scrubs secrets, tags externalDeclaration, recovers from crashes, and reaps idle servers', async () => {
    const root = createTempWorkspace()
    const mockScriptPath = join(root, 'mockLspServer.mjs')
    writeFileSync(mockScriptPath, SYNTHETIC_MOCK_LSP_SERVER_SOURCE)

    const pyFile = join(root, 'physics.py')
    writeFileSync(
      pyFile,
      'def compute_energy(mass: float) -> float:\n    bad = TYPE_ERR\n    return compute_energy(mass)\n',
    )

    mkdirSync(join(root, 'node_modules', 'ext_pkg'), { recursive: true })
    const nmDeclPath = join(root, 'node_modules', 'ext_pkg', 'index.pyi')
    writeFileSync(nmDeclPath, 'def external_fn() -> int: ...\n')

    const fakeSshPath = join(homedir(), '.ssh', 'id_rsa')

    const manager = new PolyglotLspManager({
      idleTtlMs: 250,
      baseEnv: {
        ...process.env,
        DEEPSEEK_API_KEY: 'sk-secret-deepseek-must-not-leak',
        OPENAI_API_KEY: 'sk-secret-openai-must-not-leak',
        GITHUB_TOKEN: 'ghp-secret-token-must-not-leak',
        MOCK_NM_URI: pathToFileURL(nmDeclPath).href,
        MOCK_SSH_URI: pathToFileURL(fakeSshPath).href,
      },
      serverOverrides: {
        python: [{ command: process.execPath, args: [mockScriptPath] }],
      },
    })
    managersToShutdown.push(manager)

    // 1. Hover + secret env scrubbing check
    const hoverRes = await manager.query(root, {
      operation: 'hover',
      path: pyFile,
      line: 1,
      column: 6,
    })
    expect(hoverRes.status).toBe('semantic')
    if (hoverRes.status === 'semantic') {
      expect(hoverRes.hoverText).toContain('def compute_energy(mass: float) -> float')
      expect(hoverRes.hoverText).toContain('EnvLeakCheck=NONE')
      expect(hoverRes.hoverText).not.toContain('sk-secret')
    }

    // 2. Hierarchical documentSymbols
    const symRes = await manager.query(root, {
      operation: 'documentSymbols',
      path: pyFile,
    })
    expect(symRes.status).toBe('semantic')
    if (symRes.status === 'semantic') {
      expect(symRes.symbols).toHaveLength(1)
      expect(symRes.symbols![0]!.name).toBe('PhysicsEngine')
      expect(symRes.symbols![0]!.children?.[0]?.name).toBe('compute_energy')
      expect(symRes.locations.length).toBeGreaterThanOrEqual(2)
    }

    // 3. References, implementations & workspaceSymbols
    const refRes = await manager.query(root, { operation: 'references', path: pyFile, line: 1, column: 6 })
    expect(refRes.status === 'semantic' && refRes.locations.length).toBe(2)

    const wsSymRes = await manager.query(root, { operation: 'workspaceSymbols', path: pyFile, query: 'compute' })
    expect(wsSymRes.status === 'semantic' && wsSymRes.locations[0]?.name).toBe('compute_energy')

    // 4. Cached publishDiagnostics & didChange update clearing diagnostics
    const diagRes = await manager.query(root, { operation: 'diagnostics', path: pyFile })
    expect(diagRes.status).toBe('semantic')
    if (diagRes.status === 'semantic') {
      expect(diagRes.locations).toContainEqual(
        expect.objectContaining({
          line: 2,
          category: 'error',
          rawCode: 'PY2001',
          message: expect.stringContaining('TYPE_ERR'),
        }),
      )
    }

    writeFileSync(
      pyFile,
      'def compute_energy(mass: float) -> float:\n    ok_val = mass * 2.0\n    return ok_val\n',
    )
    const updatedDiags = await manager.notifyFileEdited(root, pyFile, { waitDiagnosticsMs: 200 })
    expect(updatedDiags).toEqual([])

    // 5. External dependency declaration tagging + denied ~/.ssh path filtering
    const jumpFile = join(root, 'caller_ext.py')
    writeFileSync(jumpFile, '# JUMP_NODE_MODULES\nexternal_fn()\n')
    const extDef = await manager.query(root, { operation: 'definition', path: jumpFile, line: 2, column: 2 })
    expect(extDef.status).toBe('semantic')
    if (extDef.status === 'semantic') {
      expect(extDef.locations).toHaveLength(1)
      expect(extDef.locations[0]).toMatchObject({
        path: nmDeclPath,
        externalDeclaration: true,
        editableWorkspaceHint: expect.stringContaining('caller_ext.py'),
      })
      expect(extDef.issues).toContain('denied_external_location_omitted')
    }

    // 6. Server crash recovery: crashing on one file automatically respawns on the next query
    const crashFile = join(root, 'crash.py')
    writeFileSync(crashFile, 'CRASH_SERVER_NOW = True\n')
    await manager.query(root, { operation: 'hover', path: crashFile, line: 1, column: 1 }).catch(() => undefined)
    // Wait briefly for exit event propagation, then query healthy file again
    await new Promise(r => setTimeout(r, 50))
    const recovered = await manager.query(root, { operation: 'hover', path: pyFile, line: 1, column: 6 })
    expect(recovered.status).toBe('semantic')
    expect(manager.getActiveSessionCount()).toBe(1)

    // 7. Idle server eviction after idleTtlMs (250ms)
    await new Promise(r => setTimeout(r, 340))
    expect(manager.getActiveSessionCount()).toBe(0)
  })

  it('returns status="unavailable" cleanly when the external language server binary is not installed on PATH', async () => {
    const root = createTempWorkspace()
    const rsFile = join(root, 'lib.rs')
    writeFileSync(rsFile, 'pub fn compute(x: i32) -> i32 { x + 1 }\n')

    const emptyBinDir = join(root, 'empty-bin')
    mkdirSync(emptyBinDir)

    const manager = new PolyglotLspManager({ pathEnv: emptyBinDir })
    managersToShutdown.push(manager)

    const direct = await manager.query(root, { operation: 'definition', path: rsFile, line: 1, column: 8 })
    expect(direct).toMatchObject({
      status: 'unavailable',
      language: 'rust',
      reason: expect.stringContaining('rust-analyzer'),
    })

    const strictService = new CodeNavigationService({
      lspManager: manager,
      structuralFallback: false,
    })
    servicesToShutdown.push(strictService)

    const viaService = await strictService.run(root, {
      operation: 'hover',
      path: rsFile,
      line: 1,
      column: 8,
    })
    expect(viaService).toMatchObject({
      success: true,
      data: {
        status: 'unavailable',
        language: 'rust',
        reason: expect.stringContaining('rust-analyzer'),
      },
    })
  })
})
