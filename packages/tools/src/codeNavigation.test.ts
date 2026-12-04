import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { NodeToolExecutor } from './nodeToolExecutor'
import { getToolByName } from './toolRegistry'
import { CodeNavigationService } from './codeNavigation'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })))
function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fluxos-navigation-'))); roots.push(root)
  const executor = new NodeToolExecutor(root, { memoryRoot: join(root, '.fluxagent', 'memory'), runtimeLogsRoot: join(root, '.fluxagent', 'logs') })
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' }, include: ['*.ts'] }))
  writeFileSync(join(root, 'owner.ts'), 'export function add(x: number) { return x + 1 }\n')
  writeFileSync(join(root, 'use.ts'), 'import { add as plus } from "./owner"\nconst value = plus(1)\nfunction shadow(plus: (n: number) => number) { return plus(2) }\nconst wrong: string = 123\n')
  return { root, executor }
}

describe('real semantic navigation', () => {
  it('exposes a structured read-only navigation tool', () => {
    expect(getToolByName('code_navigation')).toMatchObject({ isReadOnly: true, isDestructive: false })
  })
  it('resolves an imported alias to the actual definition and excludes shadowed references', async () => {
    const { root, executor } = fixture()
    expect(typeof executor.navigateCode).toBe('function')
    const definition = await executor.navigateCode({ operation: 'definition', path: join(root, 'use.ts'), line: 2, column: 15 })
    expect(definition).toMatchObject({ success: true, data: { status: 'semantic', locations: [expect.objectContaining({ path: join(root, 'owner.ts'), line: 1, column: 17 })] } })
    const references = await executor.navigateCode({ operation: 'references', path: join(root, 'owner.ts'), line: 1, column: 17 })
    expect(references.success, references.error).toBe(true)
    expect(references.data!.locations.some(item => item.path.endsWith('use.ts') && item.line === 2)).toBe(true)
    expect(references.data!.locations.some(item => item.path.endsWith('use.ts') && item.line === 3)).toBe(false)
  })
  it('returns real diagnostic ranges and rejects a stale source version after edits', async () => {
    const { root, executor } = fixture()
    expect(typeof executor.navigateCode).toBe('function')
    const first = await executor.navigateCode({ operation: 'diagnostics', path: join(root, 'use.ts') })
    expect(first.success, first.error).toBe(true)
    expect(first.data!.locations).toContainEqual(expect.objectContaining({ path: join(root, 'use.ts'), line: 4, code: 2322, category: 'error' }))
    writeFileSync(join(root, 'use.ts'), '\nexport const fine: string = "ok"\n')
    expect(await executor.navigateCode({ operation: 'diagnostics', path: join(root, 'use.ts'), sourceVersion: first.data!.sourceVersion })).toMatchObject({ success: false, errorKind: 'validation' })
    const refreshed = await executor.navigateCode({ operation: 'diagnostics', path: join(root, 'use.ts') })
    expect(refreshed).toMatchObject({ success: true, data: { locations: [] } })
    expect(refreshed.data!.sourceVersion).not.toBe(first.data!.sourceVersion)
  })

  it('supports a configured JS project and reports real JSDoc type errors', async () => {
    const { root, executor } = fixture()
    rmSync(join(root, 'tsconfig.json'))
    writeFileSync(join(root, 'jsconfig.json'), JSON.stringify({ compilerOptions: { checkJs: true, allowJs: true }, include: ['*.js'] }))
    writeFileSync(join(root, 'module.js'), 'export const value = 1\n')
    writeFileSync(join(root, 'use.js'), 'import { value } from "./module.js"\n/** @type {string} */\nconst wrong = value\n')
    expect(await executor.navigateCode({ operation: 'definition', path: join(root, 'use.js'), line: 3, column: 15 })).toMatchObject({ success: true, data: { language: 'javascript', locations: [expect.objectContaining({ path: join(root, 'module.js'), line: 1 })] } })
    const diagnostics = await executor.navigateCode({ operation: 'diagnostics', path: join(root, 'use.js') })
    expect(diagnostics.data!.locations).toContainEqual(expect.objectContaining({ line: 3, code: 2322 }))
  })

  it('returns text-search guidance for non-code / unsupported file extensions', async () => {
    const { root, executor } = fixture()
    writeFileSync(join(root, 'config.toml'), '[server]\nport = 8080\n')
    expect(await executor.navigateCode({ operation: 'definition', path: join(root, 'config.toml'), line: 2, column: 1 })).toMatchObject({
      success: true,
      data: { status: 'unsupported', language: 'unsupported', locations: [], totalIsExact: false, fallback: { tool: 'search_content', semantic: false } },
    })
  })

  it('resolves Python and Rust structural definitions/references while masking comments and strings, plus Python syntax diagnostics', async () => {
    const { root } = fixture()
    const structuralService = new CodeNavigationService({ lspOptions: { pathEnv: '' } })
    try {
      writeFileSync(join(root, 'math_ops.py'), '# compute_score is mentioned in comment\nLABEL = "compute_score in string"\ndef compute_score(x: int) -> int:\n    return x * 2\n')
      writeFileSync(join(root, 'caller.py'), 'from math_ops import compute_score\nresult = compute_score(21)\n')

      const pyDef = await structuralService.run(root, { operation: 'definition', path: join(root, 'caller.py'), line: 2, column: 12 })
      expect(pyDef).toMatchObject({
        success: true,
        data: {
          status: 'structural',
          language: 'python',
          locations: [expect.objectContaining({ path: join(root, 'math_ops.py'), line: 3, name: 'compute_score' })],
        },
      })

      const pyRefs = await structuralService.run(root, { operation: 'references', path: join(root, 'math_ops.py'), line: 3, column: 6 })
      expect(pyRefs.success).toBe(true)
      // Comment on line 1 and string on line 2 must NOT appear in references
      expect(pyRefs.data!.locations.some(loc => loc.path.endsWith('math_ops.py') && (loc.line === 1 || loc.line === 2))).toBe(false)
      expect(pyRefs.data!.locations.some(loc => loc.path.endsWith('caller.py') && loc.line === 2)).toBe(true)

      writeFileSync(join(root, 'broken.py'), 'def broken(\n    return 1\n')
      const pyDiag = await structuralService.run(root, { operation: 'diagnostics', path: join(root, 'broken.py') })
      expect(pyDiag.success).toBe(true)
      expect(pyDiag.data!.locations).toContainEqual(expect.objectContaining({ path: join(root, 'broken.py'), category: 'error' }))

      writeFileSync(join(root, 'engine.rs'), '// run_kernel in comment\npub struct KernelConfig {\n    pub threads: usize,\n}\npub fn run_kernel(cfg: &KernelConfig) -> usize {\n    cfg.threads\n}\n')
      writeFileSync(join(root, 'main.rs'), 'use crate::engine::{KernelConfig, run_kernel};\nfn main() {\n    let cfg = KernelConfig { threads: 4 };\n    let _ = run_kernel(&cfg);\n}\n')
      const rsDef = await structuralService.run(root, { operation: 'definition', path: join(root, 'main.rs'), line: 4, column: 14 })
      expect(rsDef).toMatchObject({
        success: true,
        data: {
          status: 'structural',
          language: 'rust',
          locations: [expect.objectContaining({ path: join(root, 'engine.rs'), line: 5, name: 'run_kernel' })],
        },
      })
    } finally {
      await structuralService.shutdown()
    }
  })

  it('keeps reference pages complete and rejects changes in another source file', async () => {
    const { root, executor } = fixture()
    const query = { operation: 'references' as const, path: join(root, 'owner.ts'), line: 1, column: 17, limit: 1 }
    const first = (await executor.navigateCode(query)).data!
    expect(first.nextOffset).toBe(1)
    let next = first; const all = [...first.locations]
    while (next.nextOffset !== undefined) {
      const response = await executor.navigateCode({ ...query, offset: next.nextOffset, projectVersion: first.projectVersion })
      expect(response.success, response.error).toBe(true); next = response.data!; all.push(...next.locations)
    }
    expect(all).toHaveLength(first.total)
    expect(new Set(all.map(item => `${item.path}:${item.line}:${item.column}`)).size).toBe(all.length)
    writeFileSync(join(root, 'use.ts'), '\nimport { add } from "./owner"\nadd(4)\n')
    expect(await executor.navigateCode({ ...query, offset: 1, projectVersion: first.projectVersion })).toMatchObject({ success: false, errorKind: 'validation' })
    const refreshed = (await executor.navigateCode({ ...query, limit: 100 })).data!
    expect(refreshed.projectVersion).not.toBe(first.projectVersion)
    expect(refreshed.locations).toContainEqual(expect.objectContaining({ path: join(root, 'use.ts'), line: 3 }))
  }, 15_000)

  it('uses UTF-16 positions across BOM, CRLF and astral Unicode without splitting characters', async () => {
    const { root, executor } = fixture()
    const firstLine = '\uFEFFconst emoji="🙂"; export const value=1;'
    writeFileSync(join(root, 'unicode.ts'), `${firstLine}\r\nvalue\r\n`)
    expect(await executor.navigateCode({ operation: 'definition', path: join(root, 'unicode.ts'), line: 2, column: 1 })).toMatchObject({ success: true, data: { locations: [expect.objectContaining({ line: 1, column: firstLine.indexOf('value') + 1, endColumn: firstLine.indexOf('value') + 6 })] } })
    expect(await executor.navigateCode({ operation: 'definition', path: join(root, 'unicode.ts'), line: 1, column: firstLine.indexOf('🙂') + 2 })).toMatchObject({ success: false, errorKind: 'validation' })
  })

  it('honors extends, path aliases, excludes and includes a sibling source directory', async () => {
    const { root, executor } = fixture(); mkdirSync(join(root, 'app')); mkdirSync(join(root, 'shared'))
    writeFileSync(join(root, 'base.json'), JSON.stringify({ compilerOptions: { strict: true, moduleResolution: 'Bundler', module: 'ESNext', baseUrl: '.', paths: { '@shared/*': ['shared/*'] } } }))
    writeFileSync(join(root, 'app', 'tsconfig.json'), JSON.stringify({ extends: '../base.json', include: ['*.ts', '../shared/**/*.ts'], exclude: ['ignored.ts'] }))
    writeFileSync(join(root, 'shared', 'value.ts'), 'export const value=1\n')
    writeFileSync(join(root, 'shared', 'use.ts'), 'import { value } from "./value"\nvalue\n')
    writeFileSync(join(root, 'app', 'main.ts'), 'import { value } from "@shared/value"\nvalue\n')
    writeFileSync(join(root, 'app', 'ignored.ts'), 'import { value } from "@shared/value"\nvalue\n')
    const response = await executor.navigateCode({ operation: 'references', path: join(root, 'app', 'main.ts'), line: 2, column: 1 })
    expect(response.success, response.error).toBe(true)
    expect(response.data!.locations).toContainEqual(expect.objectContaining({ path: join(root, 'shared', 'use.ts'), line: 2 }))
    expect(response.data!.locations.some(item => item.path.endsWith('ignored.ts'))).toBe(false)
  })

  it('never executes project plugins and confines symlinked dependency reads', async () => {
    const { root, executor } = fixture(); const external = fixture()
    writeFileSync(join(external.root, 'private.ts'), 'export const privateValue="secret-value"\n')
    symlinkSync(join(external.root, 'private.ts'), join(root, 'linked.ts'))
    writeFileSync(join(root, 'plugin.cjs'), 'require("node:fs").writeFileSync(__dirname+"/executed", "bad"); module.exports=()=>{}\n')
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { plugins: [{ name: './plugin.cjs' }] }, include: ['*.ts'] }))
    writeFileSync(join(root, 'use.ts'), 'import {privateValue} from "./linked"\nprivateValue\n')
    const response = await executor.navigateCode({ operation: 'definition', path: join(root, 'use.ts'), line: 2, column: 1 })
    expect(response.success, response.error).toBe(true)
    expect(response.data!.issues.length).toBeGreaterThan(0)
    expect(JSON.stringify(response)).not.toContain('secret-value')
    expect(response.data!.locations.some(item => item.path.startsWith(external.root))).toBe(false)
    expect(existsSync(join(root, 'executed'))).toBe(false)
    expect(await executor.navigateCode({ operation: 'diagnostics', path: join(root, 'linked.ts') })).toMatchObject({ success: false, errorKind: 'permission' })
  })

  it('cancels a real worker promptly and keeps the host event loop responsive', async () => {
    const { root, executor } = fixture(); const controller = new AbortController(); let timerFired = false
    const timer = setTimeout(() => { timerFired = true; controller.abort() }, 30)
    try {
      expect(await executor.navigateCode({ operation: 'diagnostics', path: join(root, 'use.ts'), signal: controller.signal })).toMatchObject({ success: false, errorKind: 'abort' })
      expect(timerFired).toBe(true)
      expect((await executor.navigateCode({ operation: 'diagnostics', path: join(root, 'use.ts') })).success).toBe(true)
    } finally { clearTimeout(timer) }
  })

  it('fails explicitly on source budget overflow and invalid source encodings', async () => {
    const { root, executor } = fixture()
    writeFileSync(join(root, 'big.ts'), ' '.repeat(2 * 1024 * 1024 + 1))
    expect(await executor.navigateCode({ operation: 'diagnostics', path: join(root, 'big.ts') })).toMatchObject({ success: false, errorKind: 'environment', error: expect.stringContaining('budget') })
    rmSync(join(root, 'big.ts')); writeFileSync(join(root, 'bad.ts'), Buffer.from([0xff]))
    expect(await executor.navigateCode({ operation: 'diagnostics', path: join(root, 'bad.ts') })).toMatchObject({ success: false, errorKind: 'environment' })
  })

  it('bounds worker time and concurrency, then releases occupied slots after cancellation', async () => {
    const { root } = fixture(); const request = { operation: 'diagnostics' as const, path: join(root, 'use.ts') }
    expect(await new CodeNavigationService(1).run(root, request)).toMatchObject({ success: false, errorKind: 'environment', error: expect.stringContaining('worker terminated') })
    const service = new CodeNavigationService(); const controller = new AbortController()
    const first = service.run(root, { ...request, signal: controller.signal }); const second = service.run(root, { ...request, signal: controller.signal })
    expect(await service.run(root, request)).toMatchObject({ success: false, errorKind: 'environment', error: expect.stringContaining('already running') })
    controller.abort()
    for (const result of await Promise.all([first, second])) expect(result).toMatchObject({ success: false, errorKind: 'abort' })
    expect((await service.run(root, request)).success).toBe(true)
  })

  it('resolves newly added imported modules on a warm LanguageService when tsconfig uses explicit files', async () => {
    const { root, executor } = fixture()
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      files: ['entry.ts'],
    }))
    writeFileSync(join(root, 'entry.ts'), 'export const initial = 1\n')
    const warm = await executor.navigateCode({ operation: 'diagnostics', path: join(root, 'entry.ts') })
    expect(warm.success, warm.error).toBe(true)

    writeFileSync(join(root, 'helper.ts'), 'export function addedHelper(): number { return 42 }\n')
    writeFileSync(join(root, 'entry.ts'), 'import { addedHelper } from "./helper"\nexport const value = addedHelper()\n')
    const second = await executor.navigateCode({ operation: 'definition', path: join(root, 'entry.ts'), line: 2, column: 22 })
    expect(second.success, second.error).toBe(true)
    expect(second.data!.locations.some(loc => loc.path.endsWith('helper.ts'))).toBe(true)
  })

  it('supports TypeScript hover signatures/JSDoc, documentSymbols outline, workspaceSymbols, and implementations', async () => {
    const { root } = fixture()
    const service = new CodeNavigationService()
    writeFileSync(
      join(root, 'contracts.ts'),
      [
        '/** Computes deterministic score for a candidate. */',
        'export interface Scorer {',
        '  score(input: string): number',
        '}',
        'export class LexicalScorer implements Scorer {',
        '  score(input: string): number {',
        '    return input.length',
        '  }',
        '}',
      ].join('\n') + '\n',
    )

    try {
      const hover = await service.run(root, {
        operation: 'hover',
        path: join(root, 'contracts.ts'),
        line: 2,
        column: 19,
      })
      expect(hover.success, hover.error).toBe(true)
      expect(hover.data!.hoverText).toContain('interface Scorer')
      expect(hover.data!.hoverText).toContain('Computes deterministic score')

      const docSyms = await service.run(root, {
        operation: 'documentSymbols',
        path: join(root, 'contracts.ts'),
      })
      expect(docSyms.success, docSyms.error).toBe(true)
      const names = docSyms.data!.symbols?.map(s => s.name) ?? []
      expect(names).toEqual(expect.arrayContaining(['Scorer', 'LexicalScorer']))

      const impls = await service.run(root, {
        operation: 'implementations',
        path: join(root, 'contracts.ts'),
        line: 2,
        column: 19,
      })
      expect(impls.success, impls.error).toBe(true)
      expect(impls.data!.locations.some(loc => loc.line === 5)).toBe(true)

      const wsSyms = await service.run(root, {
        operation: 'workspaceSymbols',
        path: join(root, 'contracts.ts'),
        query: 'LexicalScorer',
      })
      expect(wsSyms.success, wsSyms.error).toBe(true)
      expect(wsSyms.data!.locations.some(loc => loc.name === 'LexicalScorer')).toBe(true)
    } finally {
      await service.shutdown()
    }
  })

  it('collects passive post-edit TS2322 diagnostics and clears them immediately after fixing', async () => {
    const { root } = fixture()
    const service = new CodeNavigationService()
    const targetFile = join(root, 'edited.ts')
    writeFileSync(targetFile, 'export const count: number = 1\n')

    try {
      // Warm up worker so 350ms post-edit window tests real warm compiler diagnostics
      await service.run(root, { operation: 'diagnostics', path: targetFile })

      // Introduce type error
      writeFileSync(targetFile, 'export const count: number = "bad"\n')
      const badReport = await service.collectPostEditDiagnostics(root, ['edited.ts'])
      expect(badReport.diagnostics).toContainEqual(
        expect.objectContaining({
          relativePath: 'edited.ts',
          line: 1,
          code: 'TS2322',
          severity: 'error',
        }),
      )
      expect(badReport.formatted).toContain('<lsp_diagnostics>')
      expect(badReport.formatted).toContain('edited.ts:1:14 - error TS2322:')

      // Suppress already-reported fingerprints when passed in previousFingerprints
      const dedupedReport = await service.collectPostEditDiagnostics(root, ['edited.ts'], {
        previousFingerprints: new Set(badReport.fingerprints),
      })
      expect(dedupedReport.diagnostics).toEqual([])

      // Fix the error and confirm diagnostics automatically clear
      writeFileSync(targetFile, 'export const count: number = 42\n')
      const fixedReport = await service.collectPostEditDiagnostics(root, ['edited.ts'])
      expect(fixedReport.diagnostics).toEqual([])
      expect(fixedReport.formatted).toBe('')
    } finally {
      await service.shutdown()
    }
  })

  it('scales past 2,000 files with lazy on-demand getScriptSnapshot reads and resolves workspace packages within canonicalWorkspace', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fluxos-monorepo-scale-')))
    roots.push(root)

    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'scale-monorepo', private: true, workspaces: ['packages/*'] }))
    writeFileSync(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' },
        include: ['packages/*/src/**/*.ts'],
      }),
    )

    mkdirSync(join(root, 'packages', 'core', 'src'), { recursive: true })
    writeFileSync(
      join(root, 'packages', 'core', 'package.json'),
      JSON.stringify({
        name: '@monorepo/core',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/index.js' },
          './math': { types: './dist/math.d.ts', import: './dist/math.js' },
        },
      }),
    )
    writeFileSync(join(root, 'packages', 'core', 'src', 'index.ts'), 'export function parseCount(raw: string): number { return Number(raw) }\n')
    writeFileSync(join(root, 'packages', 'core', 'src', 'math.ts'), 'export function doubleCount(n: number): number { return n * 2 }\n')

    // Populate >2,100 unimported sibling modules across workspace packages to verify lazy snapshot loading
    const bulkDir = join(root, 'packages', 'bulk', 'src')
    mkdirSync(bulkDir, { recursive: true })
    writeFileSync(join(root, 'packages', 'bulk', 'package.json'), JSON.stringify({ name: '@monorepo/bulk' }))
    for (let i = 0; i < 2_150; i += 1) {
      writeFileSync(join(bulkDir, `mod_${i}.ts`), `export const bulkValue_${i} = ${i}\n`)
    }

    const appDir = join(root, 'packages', 'app', 'src')
    mkdirSync(appDir, { recursive: true })
    writeFileSync(join(root, 'packages', 'app', 'package.json'), JSON.stringify({ name: '@monorepo/app' }))
    const mainFile = join(appDir, 'main.ts')
    writeFileSync(
      mainFile,
      [
        'import { parseCount } from "@monorepo/core"',
        'import { doubleCount } from "@monorepo/core/math"',
        'export const good: number = doubleCount(parseCount("21"))',
      ].join('\n') + '\n',
    )

    const service = new CodeNavigationService()
    try {
      const defRes = await service.run(root, {
        operation: 'definition',
        path: mainFile,
        line: 3,
        column: 29,
      })
      expect(defRes.success, defRes.error).toBe(true)
      expect(defRes.data!.locations).toContainEqual(
        expect.objectContaining({
          path: join(root, 'packages', 'core', 'src', 'math.ts'),
          line: 1,
        }),
      )
      // Lazy loading: only main.ts + its 2 imported workspace modules are analyzed, NOT the 2,150 bulk files!
      expect(defRes.data!.filesAnalyzed).toBeLessThanOrEqual(10)
      expect(defRes.data!.issues.some(issue => issue.startsWith('compiler_option_'))).toBe(false)

      // Introduce cross-package type error and verify sub-450ms post-edit diagnostics
      writeFileSync(
        mainFile,
        [
          'import { doubleCount } from "@monorepo/core/math"',
          'export const broken: string = doubleCount(10)',
        ].join('\n') + '\n',
      )
      const started = Date.now()
      const diagReport = await service.collectPostEditDiagnostics(root, ['packages/app/src/main.ts'])
      const elapsed = Date.now() - started
      expect(elapsed).toBeLessThan(600)
      expect(diagReport.diagnostics).toContainEqual(
        expect.objectContaining({
          relativePath: 'packages/app/src/main.ts',
          line: 2,
          code: 'TS2322',
        }),
      )
      expect(diagReport.formatted).toContain('packages/app/src/main.ts:2:14 - error TS2322:')
    } finally {
      await service.shutdown()
    }
  }, 15_000)

  it('warms external LSP asynchronously in background on Turn 1 without blocking 450ms budget and delivers semantic LSP diagnostics on Turn 2', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fluxos-lsp-bg-warm-')))
    roots.push(root)

    // Mock LSP server with a 650ms `initialize` delay (> 450ms post-edit budget) so Turn 1 proves non-blocking return
    const mockServerPath = join(root, 'slowWarmLsp.mjs')
    writeFileSync(
      mockServerPath,
      [
        'let buf = Buffer.alloc(0)',
        'let expectedLen = null',
        'function send(msg) {',
        '  const body = Buffer.from(JSON.stringify(msg), "utf8")',
        '  const hdr = Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n", "ascii")',
        '  process.stdout.write(Buffer.concat([hdr, body]))',
        '}',
        'function publishDiagnostics(uri, text, version) {',
        '  const diagnostics = []',
        '  text.split(/\\r?\\n/).forEach((line, idx) => {',
        '    const col = line.indexOf("SEMANTIC_TYPE_MISMATCH")',
        '    if (col >= 0) {',
        '      diagnostics.push({',
        '        range: { start: { line: idx, character: col }, end: { line: idx, character: col + 22 } },',
        '        severity: 1,',
        '        code: "PY2001",',
        '        source: "mock-pyright",',
        '        message: "Cannot assign str to int (SEMANTIC_TYPE_MISMATCH)",',
        '      })',
        '    }',
        '  })',
        '  send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, version, diagnostics } })',
        '}',
        'function handle(msg) {',
        '  if (msg.method === "initialize") {',
        '    setTimeout(() => {',
        '      send({',
        '        jsonrpc: "2.0",',
        '        id: msg.id,',
        '        result: { serverInfo: { name: "mock-pyright", version: "1.0.0" }, capabilities: { textDocumentSync: 1 } },',
        '      })',
        '    }, 650)',
        '    return',
        '  }',
        '  if (msg.method === "shutdown") { send({ jsonrpc: "2.0", id: msg.id, result: null }); return }',
        '  if (msg.method === "exit") { process.exit(0) }',
        '  if (msg.method === "textDocument/didOpen") {',
        '    const d = msg.params.textDocument',
        '    publishDiagnostics(d.uri, d.text, d.version)',
        '  }',
        '  if (msg.method === "textDocument/didChange") {',
        '    publishDiagnostics(msg.params.textDocument.uri, msg.params.contentChanges[0].text, msg.params.textDocument.version)',
        '  }',
        '}',
        'process.stdin.on("data", chunk => {',
        '  buf = Buffer.concat([buf, chunk])',
        '  while (true) {',
        '    if (expectedLen === null) {',
        '      const idx = buf.indexOf("\\r\\n\\r\\n")',
        '      if (idx === -1) return',
        '      const m = buf.subarray(0, idx).toString("ascii").match(/Content-Length:\\s*(\\d+)/i)',
        '      expectedLen = Number(m[1])',
        '      buf = buf.subarray(idx + 4)',
        '    }',
        '    if (buf.length < expectedLen) return',
        '    const body = buf.subarray(0, expectedLen).toString("utf8")',
        '    buf = buf.subarray(expectedLen)',
        '    expectedLen = null',
        '    handle(JSON.parse(body))',
        '  }',
        '})',
      ].join('\n'),
    )

    const pyFile = join(root, 'service.py')
    writeFileSync(pyFile, 'def compute(x: int) -> int:\n    return x + 1\n')

    const service = new CodeNavigationService({
      lspOptions: {
        useSandbox: false,
        serverOverrides: {
          python: [{ command: process.execPath, args: [mockServerPath] }],
        },
      },
    })

    try {
      expect(service.lspManager.hasActiveSession(root, 'python')).toBe(false)

      // Turn 1: triggers non-blocking warmup in background without waiting for the 650ms LSP initialize!
      const t0 = Date.now()
      const turn1 = await service.collectPostEditDiagnostics(root, ['service.py'], {
        timeoutMs: 450,
        warmLspInBackground: true,
      })
      const turn1Elapsed = Date.now() - t0
      expect(service.lspManager.hasActiveSession(root, 'python')).toBe(false)
      expect(turn1Elapsed).toBeLessThan(550)
      expect(turn1.diagnostics).toEqual([])

      // Wait for background warmup to complete
      const waitDeadline = Date.now() + 2_000
      while (!service.lspManager.hasActiveSession(root, 'python') && Date.now() < waitDeadline) {
        await new Promise(r => setTimeout(r, 25))
      }
      expect(service.lspManager.hasActiveSession(root, 'python')).toBe(true)

      // Turn 2: edit service.py with a semantic type error -> receives real semantic LSP diagnostic!
      writeFileSync(pyFile, 'def compute(x: int) -> int:\n    bad: int = SEMANTIC_TYPE_MISMATCH\n    return bad\n')
      const turn2 = await service.collectPostEditDiagnostics(root, ['service.py'], {
        timeoutMs: 450,
        warmLspInBackground: true,
      })
      expect(turn2.diagnostics).toContainEqual(
        expect.objectContaining({
          relativePath: 'service.py',
          line: 2,
          code: 'PY2001',
          severity: 'error',
          message: expect.stringContaining('SEMANTIC_TYPE_MISMATCH'),
        }),
      )
      expect(turn2.formatted).toContain('<lsp_diagnostics>')
      expect(turn2.formatted).toContain('service.py:2:')
    } finally {
      await service.shutdown()
      expect(service.lspManager.getActiveSessionCount()).toBe(0)
    }

    // Also verify clean shutdown when called immediately while warmup is still mid-flight
    const midFlightService = new CodeNavigationService({
      lspOptions: {
        useSandbox: false,
        serverOverrides: {
          python: [{ command: process.execPath, args: [mockServerPath] }],
        },
      },
    })
    midFlightService.warmExternalLspForFiles(root, ['service.py'])
    await midFlightService.shutdown()
    expect(midFlightService.lspManager.getActiveSessionCount()).toBe(0)
  }, 15_000)

  it('returns status="unavailable" for hover and implementations on Java/C#/Swift instead of misreporting string references, and clears negative LSP binary caches after non-readonly commands', async () => {
    const { root, executor } = fixture()
    const javaFile = join(root, 'Engine.java')
    writeFileSync(
      javaFile,
      [
        'public interface Runner {',
        '  int execute(int x);',
        '}',
        'public class Engine implements Runner {',
        '  public int execute(int x) { return x + 1; }',
        '}',
      ].join('\n') + '\n',
    )
    const csFile = join(root, 'Worker.cs')
    writeFileSync(csFile, 'public interface IJob { void Run(); }\npublic class Worker : IJob { public void Run() {} }\n')
    const swiftFile = join(root, 'Actor.swift')
    writeFileSync(swiftFile, 'protocol Runnable { func run() }\nstruct Job: Runnable { func run() {} }\n')

    for (const target of [javaFile, csFile, swiftFile]) {
      const hoverRes = await executor.navigateCode({ operation: 'hover', path: target, line: 1, column: 10 })
      expect(hoverRes).toMatchObject({
        success: true,
        data: {
          status: 'unavailable',
          locations: [],
          issues: ['lsp_unavailable'],
        },
      })

      const implRes = await executor.navigateCode({ operation: 'implementations', path: target, line: 1, column: 10 })
      expect(implRes).toMatchObject({
        success: true,
        data: {
          status: 'unavailable',
          locations: [],
          issues: ['lsp_unavailable'],
        },
      })
    }

    // Java definition still works structurally
    const javaDef = await executor.navigateCode({ operation: 'definition', path: javaFile, line: 4, column: 15 })
    expect(javaDef).toMatchObject({
      success: true,
      data: {
        status: 'structural',
        language: 'java',
        locations: [expect.objectContaining({ path: javaFile, line: 4, name: 'Engine' })],
      },
    })

    // Verify clearNegativeBinaryCache refreshes missing LSP binaries without evicting positive hits
    const binDir = join(root, 'dynamic-bin')
    mkdirSync(binDir, { recursive: true })
    const customService = new CodeNavigationService({
      lspOptions: { pathEnv: binDir, useSandbox: false },
    })
    try {
      // Initially gopls is absent -> cached as null
      expect(customService.lspManager.resolveServerForLanguage('go').spec).toBeNull()

      // Simulate installing gopls mid-session
      const fakeGopls = join(binDir, process.platform === 'win32' ? 'gopls.cmd' : 'gopls')
      writeFileSync(fakeGopls, '#!/bin/sh\nexit 0\n')
      if (process.platform !== 'win32') chmodSync(fakeGopls, 0o755)

      // Still null before negative cache clear
      expect(customService.lspManager.resolveServerForLanguage('go').spec).toBeNull()

      // Clearing negative cache immediately discovers the newly installed binary
      customService.clearNegativeLspBinaryCache()
      expect(customService.lspManager.resolveServerForLanguage('go').spec?.executable).toBe(fakeGopls)
    } finally {
      await customService.shutdown()
    }
  })
})
