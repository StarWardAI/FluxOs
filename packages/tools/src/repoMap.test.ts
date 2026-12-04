import { existsSync, promises as fsPromises, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NodeToolExecutor } from './nodeToolExecutor'
import {
  clearRepoMapMemoryCache,
  generateWorkspaceRepoMap,
  getRepoMapCacheFilePath,
  MAX_SCAN_FILES,
  SOURCE_EXTENSIONS,
} from './repoMap'
import { getToolByName, validateToolArgs } from './toolRegistry'

const roots: string[] = []
const cacheFiles: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  clearRepoMapMemoryCache()
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }))
  cacheFiles.splice(0).forEach(file => rmSync(file, { force: true }))
})

describe('Personalized PageRank RepoMap (zero vector DB)', () => {
  it('registers repo_map as a read-only, concurrency-safe tool with validated schema', () => {
    const tool = getToolByName('repo_map')
    expect(tool).toMatchObject({
      name: 'repo_map',
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
    })
    expect(validateToolArgs('repo_map', { focus_files: ['src/core.ts'], query: 'ledger', max_tokens: 1500 })).toEqual({ valid: true })
    expect(validateToolArgs('repo_map', { max_tokens: 50 })).toMatchObject({ valid: false })
  })

  it('ranks high-centrality dependency hubs above isolated leaf tests and respects maxTokens', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fluxos-repomap-')))
    roots.push(root)
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'tests'), { recursive: true })

    writeFileSync(
      join(root, 'src', 'hub.ts'),
      'export interface LedgerState { turn: number }\nexport class FactHub {\n  compile(): LedgerState { return { turn: 1 } }\n}\n',
    )
    writeFileSync(
      join(root, 'src', 'serviceA.ts'),
      'import { FactHub } from "./hub"\nexport function runServiceA(hub: FactHub) { return hub.compile() }\n',
    )
    writeFileSync(
      join(root, 'src', 'serviceB.ts'),
      'import { FactHub } from "./hub"\nexport function runServiceB(hub: FactHub) { return hub.compile() }\n',
    )
    writeFileSync(
      join(root, 'src', 'worker.py'),
      'class CompactionWorker:\n    def execute(self, tokens: int) -> bool:\n        return tokens > 0\n',
    )
    writeFileSync(
      join(root, 'tests', 'leaf.test.ts'),
      'export const leafFixture = true\n',
    )

    const executor = new NodeToolExecutor(root, {
      memoryRoot: join(root, '.fluxagent', 'memory'),
      runtimeLogsRoot: join(root, '.fluxagent', 'logs'),
    })
    const res = await executor.buildRepoMap({ maxTokens: 1200 })
    expect(res.success, res.error).toBe(true)
    const map = res.data!
    expect(map.filesScanned).toBe(5)
    expect(map.graphEdges).toBeGreaterThanOrEqual(2)
    expect(map.tokenEstimate).toBeLessThanOrEqual(1200)
    expect(map.rendered).toContain('src/hub.ts')
    expect(map.rendered).toContain('export class FactHub')
    expect(map.rendered).toContain('class CompactionWorker')

    // Hub imported by two services should appear before leaf test file
    expect(map.rendered.indexOf('src/hub.ts')).toBeLessThan(map.rendered.indexOf('tests/leaf.test.ts'))

    // Focusing on worker.py boosts worker.py to the top
    const focused = await generateWorkspaceRepoMap(root, { focusFiles: ['src/worker.py'], maxTokens: 600 })
    expect(focused.success).toBe(true)
    expect(focused.data!.rendered.indexOf('src/worker.py')).toBeLessThan(focused.data!.rendered.indexOf('src/serviceA.ts'))
  })

  it('masks multi-line C-style block comments and Python docstrings and strictly enforces maxChars', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fluxos-repomap-comments-')))
    roots.push(root)
    mkdirSync(join(root, 'src'), { recursive: true })

    writeFileSync(
      join(root, 'src', 'pipeline.py'),
      [
        '"""',
        'class DocstringGhostClass:',
        '    def fake_docstring_method(self):',
        '        pass',
        '"""',
        "'''",
        'def single_quote_ghost():',
        '    pass',
        "'''",
        'class RealTelemetryEngine:',
        '    def collect(self, batch: int) -> int:',
        '        return batch',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'kernel.rs'),
      [
        '/*',
        'pub struct CommentedOutRustStruct {}',
        'pub fn commented_out_rust_fn() {}',
        '*/',
        'const DOC: &str = "pub fn fake_string_fn() {}";',
        'pub struct SandboxGuard {',
        '    pub strict: bool,',
        '}',
        'pub fn enforce_guard(g: &SandboxGuard) -> bool {',
        '    g.strict',
        '}',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'router.go'),
      [
        'package router',
        '/*',
        'type CommentedGoStruct struct {}',
        'func CommentedGoFunc() {}',
        '*/',
        'type LiveRouter struct {}',
        'func ServeRoutes() {}',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'Actor.swift'),
      [
        '/* Nested /* comment',
        'public actor GhostSwiftActor {}',
        '*/',
        'public class GhostOuterSwiftClass {}',
        '*/',
        'public actor LiveSwiftActor {}',
      ].join('\n') + '\n',
    )

    const full = await generateWorkspaceRepoMap(root, { maxChars: 4_000 })
    expect(full.success).toBe(true)
    const rendered = full.data!.rendered
    expect(rendered).toContain('class RealTelemetryEngine')
    expect(rendered).toContain('pub struct SandboxGuard')
    expect(rendered).toContain('pub fn enforce_guard')
    expect(rendered).toContain('type LiveRouter struct')
    expect(rendered).toContain('func ServeRoutes()')
    expect(rendered).toContain('public actor LiveSwiftActor')

    expect(rendered).not.toContain('DocstringGhostClass')
    expect(rendered).not.toContain('fake_docstring_method')
    expect(rendered).not.toContain('single_quote_ghost')
    expect(rendered).not.toContain('CommentedOutRustStruct')
    expect(rendered).not.toContain('commented_out_rust_fn')
    expect(rendered).not.toContain('fake_string_fn')
    expect(rendered).not.toContain('CommentedGoStruct')
    expect(rendered).not.toContain('CommentedGoFunc')
    expect(rendered).not.toContain('GhostSwiftActor')
    expect(rendered).not.toContain('GhostOuterSwiftClass')

    // Enforce tight maxChars strictly on line boundary
    const tight = await generateWorkspaceRepoMap(root, { maxChars: 220 })
    expect(tight.success).toBe(true)
    expect(tight.data!.rendered.length).toBeLessThanOrEqual(220)
    expect(tight.data!.truncated).toBe(true)
  })

  it('supports 30+ polyglot extensions and extracts multi-line signatures and methods across Python, Rust, Go, Java, C#, C++, Swift, Kotlin, Ruby, PHP, Vue, and SQL', async () => {
    expect(MAX_SCAN_FILES).toBe(4_000)
    expect(SOURCE_EXTENSIONS.size).toBeGreaterThanOrEqual(35)
    for (const ext of [
      '.rb', '.php', '.kt', '.kts', '.scala', '.dart', '.lua', '.zig',
      '.ex', '.exs', '.vue', '.svelte', '.sql', '.proto',
    ]) {
      expect(SOURCE_EXTENSIONS.has(ext)).toBe(true)
    }

    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fluxos-repomap-polyglot-')))
    roots.push(root)
    cacheFiles.push(getRepoMapCacheFilePath(root))
    mkdirSync(join(root, 'src'), { recursive: true })

    writeFileSync(
      join(root, 'src', 'multiline.py'),
      [
        'def synthesize_plan(',
        '    prompt: str,',
        '    max_steps: int = 8,',
        ') -> list[str]:',
        '    if max_steps <= 0:',
        '        return []',
        '    return [prompt]',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'engine.rs'),
      [
        'pub struct QueryPlanner {}',
        'impl QueryPlanner {',
        '    pub async fn execute_plan(',
        '        &self,',
        '        query: &str,',
        '    ) -> usize {',
        '        query.len()',
        '    }',
        '}',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'handler.go'),
      [
        'package handler',
        'type HttpRouter struct {}',
        'func (r *HttpRouter) DispatchRequest(',
        '    path string,',
        '    timeoutMs int,',
        ') error {',
        '    return nil',
        '}',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'BillingService.java'),
      [
        'public class BillingService {',
        '    public InvoiceRecord computeInvoice(',
        '        String accountId,',
        '        int cents',
        '    ) {',
        '        if (cents <= 0) {',
        '            return null;',
        '        }',
        '        return null;',
        '    }',
        '}',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'OrderProcessor.cs'),
      [
        'namespace Commerce {',
        '    public class OrderProcessor {',
        '        public async Task<bool> SubmitOrderAsync(',
        '            string orderId,',
        '            CancellationToken ct',
        '        ) {',
        '            return true;',
        '        }',
        '    }',
        '}',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'tensor.cpp'),
      [
        'class TensorKernel {',
        'public:',
        '    double computeNorm(',
        '        const double* values,',
        '        int count',
        '    ) const {',
        '        return 0.0;',
        '    }',
        '};',
        'int launchGlobalKernel(int blocks, int threads) {',
        '    return blocks * threads;',
        '}',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'Coordinator.swift'),
      [
        'public actor Coordinator {',
        '    public func scheduleWork(',
        '        taskName: String,',
        '        priority: Int',
        '    ) async -> Bool {',
        '        return true',
        '    }',
        '}',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'Repository.kt'),
      [
        'class UserRepository {',
        '    suspend fun loadProfile(',
        '        userId: String,',
        '        includeRoles: Boolean',
        '    ): UserProfile {',
        '        TODO()',
        '    }',
        '}',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'worker.rb'),
      [
        'module Background',
        '  class JobRunner',
        '    def perform_batch(items, retries: 3)',
        '      items.size',
        '    end',
        '  end',
        'end',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'Mailer.php'),
      [
        '<?php',
        'class MailerService {',
        '    public function sendDigest(',
        '        string $recipient,',
        '        array $lines',
        '    ): bool {',
        '        return true;',
        '    }',
        '}',
        'function globalHelperPing(): string { return "pong"; }',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'Panel.vue'),
      [
        '<template><div>{{ title }}</div></template>',
        '<script setup lang="ts">',
        'export function formatPanelTitle(raw: string): string {',
        '  return raw.trim()',
        '}',
        '</script>',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(root, 'src', 'schema.sql'),
      'CREATE TABLE audit_events (\n  id BIGINT PRIMARY KEY\n);\n',
    )

    const res = await generateWorkspaceRepoMap(root, { maxTokens: 6_000 })
    expect(res.success, res.error).toBe(true)
    const rendered = res.data!.rendered

    expect(rendered).toContain('def synthesize_plan(prompt: str, max_steps: int = 8) -> list[str]')
    expect(rendered).toContain('pub async fn execute_plan(&self, query: &str) -> usize')
    expect(rendered).toContain('func (r *HttpRouter) DispatchRequest(path string, timeoutMs int) error')
    expect(rendered).toContain('computeInvoice(String accountId, int cents)')
    expect(rendered).toContain('SubmitOrderAsync(string orderId, CancellationToken ct)')
    expect(rendered).toContain('computeNorm(const double* values, int count)')
    expect(rendered).toContain('launchGlobalKernel(int blocks, int threads)')
    expect(rendered).toContain('func scheduleWork(taskName: String, priority: Int) async -> Bool')
    expect(rendered).toContain('suspend fun loadProfile(userId: String, includeRoles: Boolean): UserProfile')
    expect(rendered).toContain('def perform_batch(items, retries: 3)')
    expect(rendered).toContain('public function sendDigest(string $recipient, array $lines): bool')
    expect(rendered).toContain('function globalHelperPing(): string')
    expect(rendered).toContain('export function formatPanelTitle(raw): string')
    expect(rendered).toContain('CREATE TABLE audit_events')
  })

  it('masks comments/strings before reference graph extraction up to 10,000 identifiers and persists atomic disk + memory LRU cache', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fluxos-repomap-cache-')))
    roots.push(root)
    const cachePath = getRepoMapCacheFilePath(root)
    cacheFiles.push(cachePath)
    mkdirSync(join(root, 'src'), { recursive: true })

    writeFileSync(
      join(root, 'src', 'phantomTarget.ts'),
      'export function GhostCommentOnlySymbol(): number { return 1 }\n',
    )
    writeFileSync(
      join(root, 'src', 'realTarget.ts'),
      'export function LateDeepReferencedSymbol(): number { return 2 }\n',
    )

    // Place > 3,200 filler identifiers before the real call (beyond old 2,500 limit, within 10,000 limit),
    // while mentioning GhostCommentOnlySymbol ONLY inside comments and string/template literals!
    const fillerIdentifiers = Array.from({ length: 3_200 }, (_, i) => `const fillerToken_${i} = ${i}`).join('\n')
    writeFileSync(
      join(root, 'src', 'consumer.ts'),
      [
        '// GhostCommentOnlySymbol is mentioned in a single-line comment',
        '/* GhostCommentOnlySymbol is mentioned in a block comment */',
        'const strLiteral = "GhostCommentOnlySymbol in double quotes";',
        'const tplLiteral = `GhostCommentOnlySymbol in template literal`;',
        fillerIdentifiers,
        'export const liveCall = LateDeepReferencedSymbol()',
      ].join('\n') + '\n',
    )

    const first = await generateWorkspaceRepoMap(root, { maxTokens: 4_000 })
    expect(first.success).toBe(true)
    expect(existsSync(cachePath)).toBe(true)
    const persistedJson = JSON.parse(readFileSync(cachePath, 'utf8'))
    expect(persistedJson.version).toBe(1)

    // realTarget.ts has imported_by=1 (from LateDeepReferencedSymbol past token #3,200),
    // whereas phantomTarget.ts has imported_by=0 because comment/string mentions were masked!
    expect(first.data!.rendered).toContain('src/realTarget.ts (2L, imported_by=1, imports=0)')
    expect(first.data!.rendered).toContain('src/phantomTarget.ts (2L, imported_by=0, imports=0)')

    // 2nd run: hits in-memory LRU cache with zero source file reads
    const readSpy = vi.spyOn(fsPromises, 'readFile')
    const second = await generateWorkspaceRepoMap(root, { maxTokens: 4_000 })
    expect(second.success).toBe(true)
    const sourceReadsOnMemHit = readSpy.mock.calls.filter(call => String(call[0]).startsWith(root))
    expect(sourceReadsOnMemHit).toHaveLength(0)
    readSpy.mockRestore()

    // 3rd run: clear in-memory LRU cache -> hits persistent disk cache with zero source file reads!
    clearRepoMapMemoryCache()
    const diskReadSpy = vi.spyOn(fsPromises, 'readFile')
    const third = await generateWorkspaceRepoMap(root, { maxTokens: 4_000 })
    expect(third.success).toBe(true)
    expect(third.data!.rendered).toBe(first.data!.rendered)
    const sourceReadsOnDiskHit = diskReadSpy.mock.calls.filter(call => String(call[0]).startsWith(root))
    expect(sourceReadsOnDiskHit).toHaveLength(0)
    diskReadSpy.mockRestore()

    // 4th run: mutate realTarget.ts (updating size & mtimeMs) -> invalidates only realTarget.ts and refreshes symbol signature
    const updatedTargetPath = join(root, 'src', 'realTarget.ts')
    writeFileSync(
      updatedTargetPath,
      'export function LateDeepReferencedSymbol(): number { return 2 }\nexport function NewlyAddedAfterEdit(): string { return "ok" }\n',
    )
    const future = new Date(Date.now() + 5_000)
    utimesSync(updatedTargetPath, future, future)

    const mutateSpy = vi.spyOn(fsPromises, 'readFile')
    const fourth = await generateWorkspaceRepoMap(root, { maxTokens: 4_000 })
    expect(fourth.success).toBe(true)
    expect(fourth.data!.rendered).toContain('NewlyAddedAfterEdit')
    const sourceReadsAfterSingleEdit = mutateSpy.mock.calls.filter(call => String(call[0]).startsWith(root))
    expect(sourceReadsAfterSingleEdit).toHaveLength(1)
    expect(String(sourceReadsAfterSingleEdit[0]![0])).toContain('realTarget.ts')
  })
})
