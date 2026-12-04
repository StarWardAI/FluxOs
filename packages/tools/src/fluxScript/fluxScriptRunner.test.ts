import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createNodeExecutorFluxDispatcher,
  FluxScriptRunner,
  runFluxScript,
} from './fluxScriptRunner'
import { NodeToolExecutor } from '../nodeToolExecutor'
import { getToolByName, validateToolArgs } from '../toolRegistry'

const roots: string[] = []
afterEach(() => {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function createWorkspaceFixture(): { root: string; executor: NodeToolExecutor } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fluxos-fluxscript-')))
  roots.push(root)
  const executor = new NodeToolExecutor(root, {
    memoryRoot: join(root, '.fluxagent', 'memory'),
    runtimeLogsRoot: join(root, '.fluxagent', 'logs'),
  })
  return { root, executor }
}

describe('FluxScript Sandboxed Programmatic Tool Composition Engine (SPEC-09)', () => {
  it('registers flux_script as a validated deferred tool schema', () => {
    const tool = getToolByName('flux_script')
    expect(tool).toMatchObject({
      name: 'flux_script',
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: false,
      access: { exposure: 'deferred' },
    })
    expect(validateToolArgs('flux_script', { code: 'return 42', timeout_ms: 5000 })).toEqual({ valid: true })
    expect(validateToolArgs('flux_script', { code: '   ' }).valid).toBe(false)
    expect(validateToolArgs('flux_script', { code: 'return 1', timeout_ms: 99_999 }).valid).toBe(false)
  })

  it('transpiles TypeScript annotations and composes multi-tool queries with bounded concurrency and cross-cell KV store', async () => {
    const { root, executor } = createWorkspaceFixture()
    mkdirSync(join(root, 'packages', 'alpha'), { recursive: true })
    mkdirSync(join(root, 'packages', 'beta'), { recursive: true })
    mkdirSync(join(root, 'packages', 'gamma'), { recursive: true })

    writeFileSync(join(root, 'packages', 'alpha', 'package.json'), JSON.stringify({ name: '@demo/alpha', version: '1.0.0' }))
    writeFileSync(join(root, 'packages', 'beta', 'package.json'), JSON.stringify({ name: '@demo/beta', version: '2.0.0' }))
    writeFileSync(join(root, 'packages', 'gamma', 'package.json'), JSON.stringify({ name: '@demo/gamma', version: '1.0.0' }))

    let activeDispatcherCalls = 0
    let maxObservedConcurrency = 0
    const baseDispatcher = createNodeExecutorFluxDispatcher(executor, {
      workspaceRoot: root,
      fallbackToolHandler: async (name, args) => ({ customTool: name, echo: args }),
    })

    const runner = new FluxScriptRunner(
      async (toolName, args) => {
        activeDispatcherCalls += 1
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeDispatcherCalls)
        await new Promise(r => setTimeout(r, 15))
        try {
          return await baseDispatcher(toolName, args)
        } finally {
          activeDispatcherCalls -= 1
        }
      },
      { maxConcurrentCalls: 2 },
    )

    const cell1 = await runner.run(`
      interface PkgManifest {
        name: string
        version: string
      }
      const manifests: string[] = await flux.searchFiles('**/package.json')
      const loaded: PkgManifest[] = await Promise.all(
        manifests.map(async (filePath: string): Promise<PkgManifest> => {
          const { content } = await flux.readFile(filePath)
          return JSON.parse(content) as PkgManifest
        })
      )
      const mismatched = loaded.filter(pkg => pkg.version !== '1.0.0')
      const customCheck = await flux.callTool('audit_ping', { count: loaded.length })
      flux.storeSet('mismatchedPackages', mismatched)
      flux.emit('summary', { total: loaded.length, mismatched })
      return { ok: true, customCheck }
    `)

    expect(cell1.success, cell1.error).toBe(true)
    expect(maxObservedConcurrency).toBeLessThanOrEqual(2)
    expect(cell1.peakConcurrency).toBeLessThanOrEqual(2)
    expect(cell1.nestedCallCount).toBe(5)
    expect(cell1.emissions).toEqual([
      {
        label: 'summary',
        data: {
          total: 3,
          mismatched: [{ name: '@demo/beta', version: '2.0.0' }],
        },
      },
    ])
    expect(cell1.returnValue).toEqual({
      ok: true,
      customCheck: { customTool: 'audit_ping', echo: { count: 3 } },
    })

    // Cell 2 reads persisted KV state from Cell 1 via flux.storeGet
    const cell2 = await runner.run(`
      const saved = flux.storeGet<Array<{ name: string; version: string }>>('mismatchedPackages') ?? []
      return saved.map(item => item.name)
    `)
    expect(cell2.success, cell2.error).toBe(true)
    expect(cell2.returnValue).toEqual(['@demo/beta'])
  })

  it('prevents every node:vm prototype/constructor escape vector and hides all Node/host globals', async () => {
    const res = await runFluxScript(
      `
      const globalTypes = {
        process: typeof (globalThis as any).process,
        require: typeof (globalThis as any).require,
        Buffer: typeof (globalThis as any).Buffer,
        fetch: typeof (globalThis as any).fetch,
        WebAssembly: typeof (globalThis as any).WebAssembly,
        SharedArrayBuffer: typeof (globalThis as any).SharedArrayBuffer,
      }

      const attempts: Record<string, string> = {}
      const tryEscape = (label: string, fn: () => unknown) => {
        try {
          const out = fn()
          attempts[label] = 'ESCAPED:' + typeof out
        } catch (err: any) {
          attempts[label] = 'BLOCKED:' + (err?.name ?? 'Error')
        }
      }

      tryEscape('globalThisCtor', () => (globalThis as any).constructor.constructor('return process')())
      tryEscape('fluxCtor', () => (flux as any).constructor.constructor('return process')())
      tryEscape('fluxMethodCtor', () => (flux.readFile as any).constructor.constructor('return process')())

      const fileRes = await flux.readFile('sample.ts')
      tryEscape('resolvedResultCtor', () => (fileRes as any).constructor.constructor('return process')())

      try {
        await flux.callTool('denied_tool', {})
      } catch (hostErr: any) {
        tryEscape('rejectedErrorCtor', () => hostErr.constructor.constructor('return process')())
      }

      tryEscape('recursiveFluxScript', () => {
        throw new Error('sync')
      })
      let recursiveBlocked = false
      try {
        await flux.callTool('flux_script', { code: 'return 1' })
      } catch {
        recursiveBlocked = true
      }

      return { globalTypes, attempts, recursiveBlocked }
      `,
      async (toolName) => {
        if (toolName === 'read_file') return { content: 'const x = 1', totalLines: 1 }
        throw new Error('Denied by host')
      },
    )

    expect(res.success, res.error).toBe(true)
    const val = res.returnValue as {
      globalTypes: Record<string, string>
      attempts: Record<string, string>
      recursiveBlocked: boolean
    }
    expect(val.globalTypes).toEqual({
      process: 'undefined',
      require: 'undefined',
      Buffer: 'undefined',
      fetch: 'undefined',
      WebAssembly: 'undefined',
      SharedArrayBuffer: 'undefined',
    })
    for (const [key, outcome] of Object.entries(val.attempts)) {
      expect(outcome, `Escape vector ${key} must be blocked`).toMatch(/^BLOCKED:/)
    }
    expect(val.recursiveBlocked).toBe(true)
  })

  it('hard-terminates infinite synchronous loops (while(true){}) via worker.terminate() without blocking host event loop', async () => {
    let hostTicksDuringSpin = 0
    const ticker = setInterval(() => {
      hostTicksDuringSpin += 1
    }, 20)

    const started = Date.now()
    let result
    try {
      result = await runFluxScript(
        `
        while (true) {
          // Intentional CPU-bound infinite loop
        }
        `,
        async () => null,
        { timeoutMs: 180 },
      )
    } finally {
      clearInterval(ticker)
    }

    const elapsed = Date.now() - started
    expect(result.success).toBe(false)
    expect(result.timedOut).toBe(true)
    expect(result.errorKind).toBe('timeout')
    expect(elapsed).toBeLessThan(1_500)
    expect(hostTicksDuringSpin).toBeGreaterThanOrEqual(2)
  })

  it('enforces CapabilityBoundary, host PermissionPipeline rejections, ObservedFileRegistry tracking, maxNestedCalls, and maxOutputBytes', async () => {
    const { root, executor } = createWorkspaceFixture()
    writeFileSync(join(root, 'allowed.ts'), 'export const answer = 42\n')

    const observedFiles = new Map<string, string | undefined>()
    const dispatcher = createNodeExecutorFluxDispatcher(executor, {
      workspaceRoot: root,
      authorizeTool: async (toolName, args) => {
        if (toolName === 'delete_file' || args.forbidden === true) {
          throw new Error(`Permission denied by host policy for ${toolName}`)
        }
      },
      onFileObserved: (filePath, info) => {
        observedFiles.set(filePath, info.sourceVersion)
      },
    })

    const sshTarget = join(homedir(), '.ssh', 'id_rsa')
    const securityRes = await runFluxScript(
      `
      let sshBlocked = false
      try {
        await flux.readFile(${JSON.stringify(sshTarget)})
      } catch (err: any) {
        sshBlocked = true
      }

      let permBlocked = false
      try {
        await flux.callTool('delete_file', { path: 'allowed.ts' })
      } catch (err: any) {
        permBlocked = String(err.message).includes('Permission denied')
      }

      const okRead = await flux.readFile('allowed.ts')
      return { sshBlocked, permBlocked, content: okRead.content.trim(), hasVersion: Boolean(okRead.sourceVersion) }
      `,
      dispatcher,
    )

    expect(securityRes.success, securityRes.error).toBe(true)
    expect(securityRes.returnValue).toEqual({
      sshBlocked: true,
      permBlocked: true,
      content: 'export const answer = 42',
      hasVersion: true,
    })
    // ObservedFileRegistry callback recorded allowed.ts and its SHA-256 sourceVersion!
    expect(observedFiles.has(join(root, 'allowed.ts'))).toBe(true)
    expect(observedFiles.get(join(root, 'allowed.ts'))).toMatch(/^[a-f0-9]{64}$/)

    // Enforce maxNestedCalls
    const callCapRes = await runFluxScript(
      `
      for (let i = 0; i < 10; i++) {
        await flux.readFile('allowed.ts')
      }
      `,
      dispatcher,
      { maxNestedCalls: 3 },
    )
    expect(callCapRes.success).toBe(false)
    expect(callCapRes.error).toContain('nested tool call limit exceeded (max 3)')

    // Enforce maxOutputBytes truncation
    const largeOutRes = await runFluxScript(
      `
      flux.emit('huge', 'A'.repeat(10_000))
      `,
      dispatcher,
      { maxOutputBytes: 512 },
    )
    expect(largeOutRes.success).toBe(true)
    expect(largeOutRes.truncated).toBe(true)
    expect(largeOutRes.outputBytes).toBeLessThanOrEqual(512)
  })
})
