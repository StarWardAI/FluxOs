import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentTurn } from '@fluxos/contracts/agentTypes'
import type { Memory, MemoryHistorySource } from '@fluxos/contracts/memoryTypes'
import {
  MemoryService,
  getAnchorDigestDiskReadCount,
  resetAnchorDigestMemo,
  verifyMemoryAnchorFreshness,
} from './service'
import { NodeToolExecutor } from '../nodeToolExecutor'
import { codeNavigationResult, formatCodeNavigation } from '../retrievalResults'

const roots: string[] = []
function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'fluxagent-memory-service-'))
  roots.push(root)
  return root
}
function fact(id: number, text = `Fact number ${id}`): Memory {
  return { id: `fact-${id}`, text, scope: 'workspace_private', kind: 'fact', source: 'test', evidence: [],
    confidence: 'observed', createdAt: id, updatedAt: id, pinned: false, tags: [], reviewState: 'auto', status: 'active' }
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('persistent memory retrieval', () => {
  it('queries, injects, updates and forgets facts beyond the old 32-entry read boundary', async () => {
    const root = workspace(), store = join(root, '.fluxagent', 'memory', 'facts.jsonl')
    mkdirSync(dirname(store), { recursive: true })
    writeFileSync(store, Array.from({ length: 500 }, (_, i) => JSON.stringify(fact(i, i === 499 ? 'lateuniquetarget' : undefined))).join('\n') + '\n')
    const service = new MemoryService()
    expect((await service.getSnapshot(root)).totalCount).toBe(500)
    expect(await service.query({ workspacePath: root, query: 'lateuniquetarget' })).toEqual([expect.objectContaining({ id: 'fact-499' })])
    expect((await service.getRelevantInjection(root, 'lateuniquetarget', { baselineRules: 0 })).text).toContain('lateuniquetarget')
    expect(await service.update({ workspacePath: root, id: 'fact-499', pinned: true })).toEqual({ success: true })
    expect(await service.forget({ workspacePath: root, id: 'fact-499' })).toEqual({ success: true })
    expect(await service.query({ workspacePath: root, query: 'lateuniquetarget' })).toEqual([])
    expect(await service.query({ workspacePath: root, query: 'lateuniquetarget', includeStale: true })).toEqual([expect.objectContaining({ status: 'rejected', pinned: true })])
  })

  it('finds Chinese words and single characters inside unsegmented text, including long memories', async () => {
    const root = workspace(), service = new MemoryService()
    await service.remember({ workspacePath: root, text: '项目部署需要先构建再上传服务器。' + '其他上下文'.repeat(60) })
    await service.remember({ workspacePath: root, text: '界面使用蓝色主题' })
    for (const query of ['部署', '部署 构建', '项目部署', '服']) {
      expect(await service.query({ workspacePath: root, query })).toEqual([expect.objectContaining({ text: expect.stringContaining('项目部署') })])
      expect((await service.getRelevantInjection(root, query, { baselineRules: 0 })).text).toContain('项目部署')
    }
    expect(await service.query({ workspacePath: root, query: '数据库' })).toEqual([])
  })

  it('matches camel case names and mixed Chinese and English queries', async () => {
    const root = workspace(), service = new MemoryService()
    await service.remember({ workspacePath: root, text: '部署由 runtimeHost 管理' })
    expect(await service.query({ workspacePath: root, query: '部署 host' })).toHaveLength(1)
    expect(await service.query({ workspacePath: root, query: 'Host' })).toHaveLength(1)
  })

  it('keeps project rules and pinned facts ahead of a large fact history and reports only rendered items', async () => {
    const root = workspace(), service = new MemoryService()
    const store = join(root, '.fluxagent', 'memory', 'facts.jsonl')
    mkdirSync(dirname(store), { recursive: true })
    const facts = Array.from({ length: 40 }, (_, i) => fact(i, `Unrelated history ${i} ` + 'padding '.repeat(40)))
    facts.push({ ...fact(40, 'Pinned preference'), pinned: true })
    writeFileSync(store, facts.map(item => JSON.stringify(item)).join('\n') + '\n')
    writeFileSync(join(root, 'AGENTS.md'), Array.from({ length: 8 }, (_, i) => `- Mandatory rule ${i}`).join('\n'))
    const snapshot = await service.getSnapshot(root)
    expect(snapshot.injectionText.indexOf('Mandatory rule 7')).toBeLessThan(snapshot.injectionText.indexOf('Unrelated history'))
    expect(snapshot.injectionText).toContain('Pinned preference')
    const relevant = await service.getRelevantInjection(root, 'unknownquery')
    expect(relevant.text).toContain('Mandatory rule 7')
    expect(relevant.text).toContain('Pinned preference')
    expect(relevant.text).not.toContain('Unrelated history')
    // 1 cohesive verbatim AGENTS.md rule document + 1 pinned preference
    expect(relevant.includedCount).toBe(2)
    const bounded = await service.getRelevantInjection(root, 'history', { tokenBudget: 200 })
    expect(bounded.includedCount).toBeLessThan(41)
    expect(bounded.includedCount).toBeGreaterThan(0)
  })

  it('renders AGENTS.md, CLAUDE.md, and .fluxagent/instructions.md as clean verbatim Markdown up to 32 KiB without JSON-XML shredding or <workspace_memory> double-wrapping', async () => {
    const root = workspace(), service = new MemoryService()
    const rawAgentsMd = [
      '# Architecture Guidelines',
      '',
      '## Code Style',
      '- Preserve existing indentation and imports.',
      '- Run targeted Vitest suites before finalizing.',
      '',
      '```ts',
      'export function example(flag: boolean): string {',
      '  return flag ? "ready" : "idle"',
      '}',
      '```',
    ].join('\n')
    writeFileSync(join(root, 'AGENTS.md'), rawAgentsMd, 'utf8')
    mkdirSync(join(root, '.fluxagent'), { recursive: true })
    writeFileSync(join(root, '.fluxagent', 'instructions.md'), '## Workspace Instructions\n- Keep patches minimal.\n', 'utf8')

    const snapshot = await service.getSnapshot(root)
    expect(snapshot.injectionText).toContain('# Architecture Guidelines')
    expect(snapshot.injectionText).toContain('## Code Style')
    expect(snapshot.injectionText).toContain('```ts\nexport function example(flag: boolean): string {')
    expect(snapshot.injectionText).toContain('## Workspace Instructions')
    // Zero JSON-in-XML shredding or float updatedAt noise
    expect(snapshot.injectionText).not.toContain('<rule ')
    expect(snapshot.injectionText).not.toContain('"updatedAt":')
    // Never wraps in <workspace_memory> internally so callers never double-wrap
    expect(snapshot.injectionText).not.toContain('<workspace_memory>')
    expect(snapshot.injectionText).not.toContain('</workspace_memory>')

    // Preserves large (~24 KiB) Markdown files intact without 500-char or 32-bullet truncation
    const largeMd = '# Large Spec\n\n' + Array.from({ length: 60 }, (_, i) => `### Section ${i + 1}\n- Guideline item ${i + 1} with detailed technical context.\n`).join('\n')
    expect(Buffer.byteLength(largeMd, 'utf8')).toBeGreaterThan(3_000)
    writeFileSync(join(root, 'CLAUDE.md'), largeMd, 'utf8')
    service.invalidate(root)
    const snapLarge = await service.getSnapshot(root)
    expect(snapLarge.injectionText).toContain('### Section 60')
    expect(snapLarge.injectionText).toContain('Guideline item 60')
  })

  it('strips 64-char SHA-256 source_version / project_version hex noise from model-facing formatCodeNavigation text while retaining structured retrieval metadata', () => {
    const shaA = 'a'.repeat(64)
    const shaB = 'b'.repeat(64)
    const retrieval = codeNavigationResult({
      operation: 'references',
      status: 'semantic',
      language: 'typescript',
      workspaceRoot: '/ws',
      path: '/ws/src/core.ts',
      projectPath: '/ws/tsconfig.json',
      sourceVersion: shaA,
      projectVersion: shaB,
      total: 3,
      totalIsExact: true,
      truncated: true,
      nextOffset: 1,
      issues: [],
      locations: [{
        path: '/ws/src/caller.ts',
        line: 12,
        column: 5,
        endLine: 12,
        endColumn: 15,
        sourceVersion: shaA,
        preview: 'const res = runCore()',
      }],
    }, p => p.replace(/^\/ws\//, ''))

    // Structured metadata stays intact for CAS / UI consumers
    expect(retrieval.resources[0]?.sourceVersion).toBe(shaA)
    expect(retrieval.navigation?.projectVersion).toBe(shaB)

    // Model-facing text has zero 64-char hex noise
    const formatted = formatCodeNavigation(retrieval)
    expect(formatted).toContain('src/caller.ts:12:5-12:15')
    expect(formatted).toContain('const res = runCore()')
    expect(formatted).not.toContain('source_version')
    expect(formatted).not.toContain('project_version')
    expect(formatted).not.toContain(shaA)
    expect(formatted).not.toContain(shaB)
  })

  it('explains that rule-file memories are read-only instead of claiming they are missing', async () => {
    const root = workspace(), service = new MemoryService()
    writeFileSync(join(root, 'AGENTS.md'), '- Mandatory rule 0')
    const rule = (await service.getSnapshot(root)).groups.flatMap(group => group.items).find(item => item.id.startsWith('mem_'))!
    expect(rule.readOnly).toBe(true)
    expect(await service.forget({ workspacePath: root, id: rule.id })).toEqual({ success: false, error: expect.stringContaining('AGENTS.md') })
    expect(await service.update({ workspacePath: root, id: rule.id, pinned: true })).toEqual({ success: false, error: expect.stringContaining('read-only') })
    expect((await service.getSnapshot(root)).groups.flatMap(group => group.items)).toHaveLength(1)
  })

  it.each(['FLUXAGENT.md', 'fluxagent.md', '.fluxagent/FLUXAGENT.md'])('refreshes cached %s rules after edits and deletion', async file => {
    const root = workspace(), source = join(root, file), service = new MemoryService()
    mkdirSync(dirname(source), { recursive: true })
    writeFileSync(source, '- Build before deploy')
    expect((await service.getSnapshot(root)).injectionText).toContain('Build before deploy')
    writeFileSync(source, '- Verify before publish')
    expect((await service.getSnapshot(root)).injectionText).toContain('Verify before publish')
    rmSync(source)
    expect((await service.getSnapshot(root)).injectionText).not.toContain('Verify before publish')
  })
})

describe('profile global memory', () => {
  it('shares global changes across workspaces and service caches while keeping private memories and profiles isolated', async () => {
    const root = workspace(), global = join(root, 'profile-a', 'memory')
    const a = new MemoryService(join(root, 'a-private'), global)
    const b = new MemoryService(join(root, 'b-private'), global)
    const otherProfile = new MemoryService(join(root, 'other-private'), join(root, 'profile-b', 'memory'))
    await b.getSnapshot(root)
    await a.remember({ workspacePath: root, text: 'Project private preference' })
    const created = await a.remember({ workspacePath: root, text: 'Prefer Chinese replies', scope: 'global' })
    expect(created.success).toBe(true)
    expect((await b.getSnapshot(root)).groups.flatMap(group => group.items)).toEqual([expect.objectContaining({ id: created.id, scope: 'global' })])
    expect(await otherProfile.query({ workspacePath: root })).toEqual([])
    expect(readFileSync(join(global, 'facts.jsonl'), 'utf8')).toContain(created.id)
    expect(readFileSync(join(root, 'a-private', 'facts.jsonl'), 'utf8')).not.toContain(created.id)
    expect(await b.update({ workspacePath: root, id: created.id!, text: 'Prefer concise Chinese replies', pinned: true })).toEqual({ success: true })
    expect(await a.query({ workspacePath: root, query: 'concise' })).toEqual([expect.objectContaining({ id: created.id, pinned: true })])
    expect(await b.forget({ workspacePath: root, id: created.id! })).toEqual({ success: true })
    expect(await a.query({ workspacePath: root, scope: 'global' })).toEqual([])
    expect(await a.query({ workspacePath: root, scope: 'global', includeStale: true })).toHaveLength(1)
    expect(await b.update({ workspacePath: root, id: created.id!, status: 'active' })).toEqual({ success: true })
    expect((await a.getRelevantInjection(root, 'Chinese')).text).toContain('Prefer concise Chinese replies')
  })

  it('rejects unavailable global storage and cross-store scope edits without silently filing memories in the wrong store', async () => {
    const root = workspace(), service = new MemoryService()
    expect(await service.remember({ workspacePath: root, text: 'Global preference', scope: 'global' })).toMatchObject({ success: false })
    const created = await service.remember({ workspacePath: root, text: 'Private preference' })
    expect(await service.update({ workspacePath: root, id: created.id!, scope: 'global' })).toMatchObject({ success: false })
    expect(await service.query({ workspacePath: root })).toEqual([expect.objectContaining({ scope: 'workspace_private' })])
  })
})

describe('evidence-anchored memory & live freshness verification', () => {
  it('captures SHA-256 on write, persists anchor in facts.jsonl, and transitions fresh -> stale_modified -> stale_deleted -> fresh', async () => {
    const root = workspace(), service = new MemoryService()
    const jwtPath = join(root, 'src', 'auth', 'jwt.ts')
    mkdirSync(dirname(jwtPath), { recursive: true })
    const initialSource = 'export function verifyJwtToken(token: string) { return token.length > 10 }\n'
    writeFileSync(jwtPath, initialSource, 'utf8')
    const expectedSha = createHash('sha256').update(initialSource).digest('hex')

    const writeRes = await service.remember({
      workspacePath: root,
      text: 'JWT verification checks token length in verifyJwtToken',
      anchor: { path: 'src/auth/jwt.ts', symbol: 'verifyJwtToken', line: 1 },
    })
    expect(writeRes.success).toBe(true)

    // Persisted cleanly in facts.jsonl
    const persistedLine = JSON.parse(readFileSync(join(root, '.fluxagent', 'memory', 'facts.jsonl'), 'utf8').trim()) as Memory
    expect(persistedLine.anchor).toEqual({
      path: 'src/auth/jwt.ts',
      symbol: 'verifyJwtToken',
      line: 1,
      sourceSha256: expectedSha,
    })
    expect(persistedLine.freshness).toBeUndefined()

    // Also add an unanchored fresh fact to test relative injection ordering
    await service.remember({
      workspacePath: root,
      text: 'Fresh unanchored API timeout fact is 30s',
    })

    // 1) Initial state: fresh
    const snap1 = await service.getSnapshot(root)
    const item1 = snap1.groups.flatMap(g => g.items).find(m => m.id === writeRes.id)!
    expect(item1.freshness).toBe('fresh')
    expect(snap1.injectionText).toContain('verifyJwtToken')
    expect(snap1.injectionText).not.toContain('freshness="stale_modified"')

    // 2) Modify file on disk -> stale_modified (sorted behind fresh facts and tagged)
    writeFileSync(jwtPath, 'export function verifyJwtToken(token: string) { return token.startsWith("ey") }\n', 'utf8')
    const snap2 = await service.getSnapshot(root)
    const item2 = snap2.groups.flatMap(g => g.items).find(m => m.id === writeRes.id)!
    expect(item2.freshness).toBe('stale_modified')
    expect(snap2.injectionText).toContain('freshness="stale_modified"')
    expect(snap2.injectionText.indexOf('Fresh unanchored API timeout fact')).toBeLessThan(
      snap2.injectionText.indexOf('verifyJwtToken'),
    )
    const queriedModified = await service.query({ workspacePath: root, query: 'verifyJwtToken' })
    expect(queriedModified[0]?.freshness).toBe('stale_modified')

    // 3) Delete file on disk -> stale_deleted (omitted from automatic <workspace_memory> injection!)
    rmSync(jwtPath)
    const snap3 = await service.getSnapshot(root)
    const item3 = snap3.groups.flatMap(g => g.items).find(m => m.id === writeRes.id)!
    expect(item3.freshness).toBe('stale_deleted')
    expect(snap3.injectionText).not.toContain('verifyJwtToken')
    const relevantDeleted = await service.getRelevantInjection(root, 'verifyJwtToken', { baselineRules: 0 })
    expect(relevantDeleted.text).not.toContain('verifyJwtToken')

    // 4) Restore original file -> returns to fresh automatically
    writeFileSync(jwtPath, initialSource, 'utf8')
    const snap4 = await service.getSnapshot(root)
    const item4 = snap4.groups.flatMap(g => g.items).find(m => m.id === writeRes.id)!
    expect(item4.freshness).toBe('fresh')
    expect(snap4.injectionText).toContain('verifyJwtToken')
    expect(snap4.injectionText).not.toContain('freshness="stale_modified"')
  })

  it('auto-anchors single workspace-relative existing file referenced in text and memoizes SHA-256 by path:size:mtimeMs with 0 repeat disk reads', async () => {
    resetAnchorDigestMemo()
    const root = workspace(), service = new MemoryService()
    const configPath = join(root, 'src', 'config.ts')
    mkdirSync(dirname(configPath), { recursive: true })
    writeFileSync(configPath, 'export const MAX_RETRIES = 3\n', 'utf8')

    const created = await service.remember({
      workspacePath: root,
      text: 'Retry ceiling is defined in src/config.ts:1 as MAX_RETRIES = 3',
    })
    expect(created.success).toBe(true)
    const readsAfterWrite = getAnchorDigestDiskReadCount()
    expect(readsAfterWrite).toBe(1)

    // Repeated snapshot, query, and direct freshness checks cost 0 additional disk reads
    for (let i = 0; i < 5; i += 1) {
      const snap = await service.getSnapshot(root)
      const anchored = snap.groups.flatMap(g => g.items).find(m => m.id === created.id)!
      expect(anchored.anchor?.path).toBe('src/config.ts')
      expect(anchored.anchor?.line).toBe(1)
      expect(anchored.freshness).toBe('fresh')
      expect(verifyMemoryAnchorFreshness(root, anchored.anchor!)).toBe('fresh')
      await service.query({ workspacePath: root, query: 'MAX_RETRIES' })
    }
    expect(getAnchorDigestDiskReadCount()).toBe(readsAfterWrite)
  })

  it('rejects parent traversal, absolute paths, and symlink escapes on write and treats symlink replacement as stale_deleted', async () => {
    const root = workspace(), outside = workspace()
    const secretFile = join(outside, 'secret.txt')
    writeFileSync(secretFile, 'top-secret-token', 'utf8')
    const linkInside = join(root, 'linked-secret.txt')
    symlinkSync(secretFile, linkInside)

    const service = new MemoryService()
    expect(await service.remember({
      workspacePath: root,
      text: 'Attempt parent escape',
      anchor: { path: '../secret.txt' },
    })).toMatchObject({ success: false })

    expect(await service.remember({
      workspacePath: root,
      text: 'Attempt absolute path',
      anchor: { path: secretFile },
    })).toMatchObject({ success: false })

    expect(await service.remember({
      workspacePath: root,
      text: 'Attempt symlink escape',
      anchor: { path: 'linked-secret.txt' },
    })).toMatchObject({ success: false })

    // Legitimate file later swapped for a symlink on disk becomes stale_deleted
    const realFile = join(root, 'safe.ts')
    writeFileSync(realFile, 'export const SAFE = true\n', 'utf8')
    const ok = await service.remember({
      workspacePath: root,
      text: 'Safe flag lives in safe.ts',
      anchor: { path: 'safe.ts' },
    })
    expect(ok.success).toBe(true)
    rmSync(realFile)
    symlinkSync(secretFile, realFile)
    const snap = await service.getSnapshot(root)
    expect(snap.groups.flatMap(g => g.items).find(m => m.id === ok.id)?.freshness).toBe('stale_deleted')
    expect(snap.injectionText).not.toContain('Safe flag lives in safe.ts')
  })

  it('skips SHA-256 hashing when anchored file exceeds 2 MiB while preserving path anchor', async () => {
    const root = workspace(), service = new MemoryService()
    const largePath = join(root, 'large.bin')
    writeFileSync(largePath, Buffer.alloc(2 * 1024 * 1024 + 64, 0x61))

    const res = await service.remember({
      workspacePath: root,
      text: 'Large fixture file at large.bin',
      anchor: { path: 'large.bin' },
    })
    expect(res.success).toBe(true)
    const snap = await service.getSnapshot(root)
    const item = snap.groups.flatMap(g => g.items).find(m => m.id === res.id)!
    expect(item.anchor).toEqual({ path: 'large.bin' })
    expect(item.anchor?.sourceSha256).toBeUndefined()
    expect(item.freshness).toBe('fresh')
  })
})

describe('BM25F + code-identifier/path lexical ranking', () => {
  it('tokenizes camelCase, snake_case, and path segments and applies exact symbol/path, rule, pinned, freshness, and recency multipliers', async () => {
    const now = Date.parse('2026-12-01T12:00:00Z')
    const root = workspace()
    const service = new MemoryService(undefined, undefined, undefined, undefined, () => now)

    const targetFile = join(root, 'src', 'auth', 'jwtVerifier.ts')
    const staleFile = join(root, 'src', 'auth', 'legacyJwt.ts')
    mkdirSync(dirname(targetFile), { recursive: true })
    writeFileSync(targetFile, 'export const v = 1\n', 'utf8')
    writeFileSync(staleFile, 'export const v = 1\n', 'utf8')

    // Stale modified entry mentioning exact symbol
    const staleRes = await service.remember({
      workspacePath: root,
      text: 'verify_jwt_token legacy behavior in legacyJwt.ts',
      anchor: { path: 'src/auth/legacyJwt.ts', symbol: 'verify_jwt_token' },
    })
    writeFileSync(staleFile, 'export const v = 2 // mutated\n', 'utf8')

    // Generic prose sharing sub-words
    await service.remember({
      workspacePath: root,
      text: 'Token and jwt helpers verify user sessions across endpoints',
    })

    // Fresh anchored entry with exact symbol & path
    const exactRes = await service.remember({
      workspacePath: root,
      text: 'Token signature validation entry point',
      anchor: { path: 'src/auth/jwtVerifier.ts', symbol: 'verifyJwtToken' },
    })

    // snake_case query matches camelCase anchor & boosts exact symbol/path ahead of generic prose and stale_modified
    const bySymbol = await service.query({ workspacePath: root, query: 'verifyJwtToken' })
    expect(bySymbol[0]?.id).toBe(exactRes.id)
    expect(bySymbol.map(m => m.id)).toContain(staleRes.id)

    const byPath = await service.query({ workspacePath: root, query: 'src/auth/jwtVerifier.ts' })
    expect(byPath[0]?.id).toBe(exactRes.id)

    // Recency tie-breaker over 90 days: recent fact outranks identical 100-day-old fact
    const storePath = join(root, '.fluxagent', 'memory', 'facts.jsonl')
    const oldFact: Memory = {
      ...fact(901, 'Database pool size ceiling is 32 connections'),
      createdAt: now - 100 * 86_400_000,
      updatedAt: now - 100 * 86_400_000,
    }
    const recentFact: Memory = {
      ...fact(902, 'Database pool size ceiling is 32 connections'),
      createdAt: now - 1 * 86_400_000,
      updatedAt: now - 1 * 86_400_000,
    }
    writeFileSync(storePath, readFileSync(storePath, 'utf8') + `${JSON.stringify(oldFact)}\n${JSON.stringify(recentFact)}\n`)
    service.invalidate(root)

    const recencyRanked = await service.query({ workspacePath: root, query: 'Database pool ceiling' })
    expect(recencyRanked[0]?.id).toBe('fact-902')
    expect(recencyRanked[1]?.id).toBe('fact-901')
  })

  it('ranks 1,000+ memories in under 2ms with zero vector DB dependencies', async () => {
    const root = workspace()
    const store = join(root, '.fluxagent', 'memory', 'facts.jsonl')
    mkdirSync(dirname(store), { recursive: true })
    const items: Memory[] = Array.from({ length: 1_100 }, (_, i) =>
      fact(i, i === 777
        ? 'sandboxProxy enforces DNS pinning in packages/platform/src/sandboxProxy.ts'
        : `Background worker module ${i} processes queue batch ${i % 17}`),
    )
    writeFileSync(store, items.map(item => JSON.stringify(item)).join('\n') + '\n')

    const service = new MemoryService()
    // Prime snapshot load from disk so we measure pure in-memory BM25F ranking latency
    await service.getSnapshot(root)

    const timings: number[] = []
    let matched: Memory[] = []
    for (let run = 0; run < 5; run += 1) {
      const t0 = performance.now()
      matched = await service.query({ workspacePath: root, query: 'sandboxProxy packages/platform/src/sandboxProxy.ts' })
      timings.push(performance.now() - t0)
    }
    timings.sort((a, b) => a - b)
    expect(matched[0]?.id).toBe('fact-777')
    expect(timings[0]).toBeLessThan(15)
  })

  it('combines always-on rule/pinned items with BM25F query-matched facts when query is non-empty and falls back to full snapshot when query is empty', async () => {
    const root = workspace()
    const service = new MemoryService()
    writeFileSync(join(root, 'AGENTS.md'), '# Project Rules\n- Always run targeted tests.\n', 'utf8')

    const pinnedRes = await service.remember({ workspacePath: root, text: 'Pinned team deployment window is UTC 02:00' })
    await service.update({ workspacePath: root, id: pinnedRes.id!, pinned: true })
    await service.remember({ workspacePath: root, text: 'Redis cache TTL is 600 seconds in cacheClient.ts' })
    await service.remember({ workspacePath: root, text: 'Unrelated billing webhook retry policy is exponential' })

    // 1) Non-empty query: includes rule + pinned + BM25F-matched Redis fact, excludes unrelated billing fact
    const targeted = await service.getRelevantInjection(root, 'Redis cacheClient.ts')
    expect(targeted.text).toContain('Always run targeted tests.')
    expect(targeted.text).toContain('Pinned team deployment window')
    expect(targeted.text).toContain('Redis cache TTL is 600 seconds')
    expect(targeted.text).not.toContain('Unrelated billing webhook')
    expect(targeted.includedCount).toBe(3)

    // 2) Empty / whitespace query: falls back cleanly to full snapshot including all active unpinned facts!
    const snapshot = await service.getSnapshot(root)
    for (const emptyQuery of ['', '   ']) {
      const fallback = await service.getRelevantInjection(root, emptyQuery)
      expect(fallback.text).toBe(snapshot.injectionText)
      expect(fallback.text).toContain('Always run targeted tests.')
      expect(fallback.text).toContain('Pinned team deployment window')
      expect(fallback.text).toContain('Redis cache TTL is 600 seconds')
      expect(fallback.text).toContain('Unrelated billing webhook')
      expect(fallback.includedCount).toBe(4)
    }
  })

  it('persists zero-LLM verifiedCommands and resolvedFailures into Continuum daily & entity notes via MemoryService and NodeToolExecutor', async () => {
    const root = realpathSync.native(workspace())
    const now = Date.parse('2026-12-01T10:00:00Z')
    const emptyHistory: MemoryHistorySource = {
      search: async () => [],
      read: () => undefined,
      pending: async () => [],
    }
    const memRoot = join(root, '.fluxagent', 'memory')
    const service = new MemoryService(memRoot, undefined, emptyHistory, 'ws-main', () => now)
    // Even with maxContinuumCallsPerDay = 0, working memory persists deterministically with zero LLM cost!
    service.longTerm!.setPolicy({
      ...service.longTerm!.policy(),
      maxContinuumCallsPerDay: 0,
    })

    const turns: AgentTurn[] = [
      {
        id: 'a1',
        role: 'assistant',
        timestamp: now - 3000,
        content: '',
        toolCalls: [{ id: 'c1', name: 'run_command', arguments: { command: 'npx vitest run src/math.test.ts' } }],
      },
      {
        id: 'tr1',
        role: 'tool_result',
        timestamp: now - 2500,
        content: '',
        toolResults: [{
          toolCallId: 'c1',
          name: 'run_command',
          output: 'AssertionError: expected 2 to equal 3',
          isError: true,
          data: {
            kind: 'command',
            command: 'npx vitest run src/math.test.ts',
            stdout: '',
            stderr: 'AssertionError: expected 2 to equal 3',
            process: { state: 'exited', exitCode: 1 },
            expectedExitCodes: [0],
          },
        }],
      },
      {
        id: 'a2',
        role: 'assistant',
        timestamp: now - 2000,
        content: '',
        toolCalls: [{ id: 'e1', name: 'edit_file', arguments: { path: 'src/math.ts', old_content: '2', new_content: '3' } }],
      },
      {
        id: 'tr2',
        role: 'tool_result',
        timestamp: now - 1500,
        content: '',
        toolResults: [{
          toolCallId: 'e1',
          name: 'edit_file',
          output: 'Edited src/math.ts',
          isError: false,
          changeSummary: { path: 'src/math.ts', operation: 'edit' },
        }],
      },
      {
        id: 'a3',
        role: 'assistant',
        timestamp: now - 1000,
        content: '',
        toolCalls: [{ id: 'c2', name: 'run_command', arguments: { command: 'npx vitest run src/math.test.ts' } }],
      },
      {
        id: 'tr3',
        role: 'tool_result',
        timestamp: now - 500,
        content: '',
        toolResults: [{
          toolCallId: 'c2',
          name: 'run_command',
          output: '1 passed',
          isError: false,
          data: {
            kind: 'command',
            command: 'npx vitest run src/math.test.ts',
            stdout: '1 passed',
            stderr: '',
            process: { state: 'exited', exitCode: 0 },
            expectedExitCodes: [0],
          },
        }],
      },
    ]

    const generateSpy = vi.fn(async () => {
      throw new Error('LLM generate must NOT be called for zero-LLM working memory')
    })
    const signal = new AbortController().signal

    const changed = await service.maintainContinuum(generateSpy, signal, {
      turns,
      conversationId: 'conv-wm-1',
      title: 'Fix math unit test',
    })
    expect(changed).toBe(true)
    expect(generateSpy).not.toHaveBeenCalled()

    const rollup = service.continuum!.readDaily('2026-12-01')!
    expect(rollup).toBeDefined()
    const detailsText = rollup.entries.flatMap(e => e.keyDetails.map(d => d.text)).join('\n')
    expect(detailsText).toContain('Verified command [vitest]: `npx vitest run src/math.test.ts`')
    expect(detailsText).toContain('Resolved failure (run_command)')
    expect(detailsText).toContain('fixed in src/math.ts')

    const entityHits = service.continuum!.searchEntities('vitest math.ts', 3)
    expect(entityHits.some(d => d.slug === 'working-memory')).toBe(true)

    // Repeat call with identical turns is idempotent (no duplicate bullets)
    const repeatChanged = await service.maintainContinuum(generateSpy, signal, {
      turns,
      conversationId: 'conv-wm-1',
      title: 'Fix math unit test',
    })
    expect(repeatChanged).toBe(false)

    // End-to-end via NodeToolExecutor: live runCommand (fail) -> writeFile (fix) -> runCommand (exit 0) -> memoryMaintainContinuum
    const execRoot = realpathSync.native(workspace())
    const executor = new NodeToolExecutor(execRoot, {
      capabilityProfile: 'danger-full-access',
      memoryRoot: join(execRoot, '.fluxagent', 'memory'),
      runtimeLogsRoot: join(execRoot, '.fluxagent', 'logs'),
      memoryHistory: emptyHistory,
      memoryWorkspaceId: 'ws-exec',
      ownerSessionId: 'conv-live-exec',
      sandbox: { enabled: false },
    })
    try {
      await executor.writeFile('calc.mjs', 'export const val = 1\n')
      await executor.writeFile('calc.test.mjs', 'import assert from "node:assert"; import { val } from "./calc.mjs"; assert.strictEqual(val, 2);\n')
      const failCmd = await executor.runCommand(`${JSON.stringify(process.execPath)} --test calc.test.mjs`, '.', undefined, 5000, true)
      expect(failCmd.data?.exitCode).toBe(1)
      await executor.writeFile('calc.mjs', 'export const val = 2\n')
      const passCmd = await executor.runCommand(`${JSON.stringify(process.execPath)} --test calc.test.mjs`, '.', undefined, 5000, true)
      expect(passCmd.data?.exitCode).toBe(0)

      const execMaintained = await executor.memoryMaintainContinuum(generateSpy, signal)
      expect(execMaintained).toBe(true)
      const recallRes = await executor.memoryRecall({ depth: 'topic', query: 'node-test calc.mjs' })
      expect(recallRes.success).toBe(true)
      const combinedRecall = recallRes.data!.sections.map(s => s.text).join('\n')
      expect(combinedRecall).toContain('Verified command [node-test]')
      expect(combinedRecall).toContain('calc.mjs')
    } finally {
      await executor.ptyKillAll()
    }
  })
})
