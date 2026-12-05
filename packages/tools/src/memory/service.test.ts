import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Memory } from '@fluxos/contracts/memoryTypes'
import {
  MemoryService,
  getAnchorDigestDiskReadCount,
  resetAnchorDigestMemo,
  verifyMemoryAnchorFreshness,
} from './service'
import { codeNavigationResult, formatCodeNavigation } from '../retrievalResults'

const roots: string[] = []
function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'fluxagent-memory-service-'))
  roots.push(root)
  return root
}
function fact(id: number, text = `Fact number ${id}`): Memory {
  return {
    id: `fact-${id}`,
    text,
    scope: 'workspace_private',
    kind: 'fact',
    source: 'test',
    evidence: [],
    confidence: 'observed',
    createdAt: id,
    updatedAt: id,
    pinned: false,
    tags: [],
    reviewState: 'auto',
    status: 'active',
  }
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('persistent memory retrieval', () => {
  it('queries, updates, pins, and forgets facts across large stores', async () => {
    const root = workspace()
    const store = join(root, '.fluxagent', 'memory', 'facts.jsonl')
    mkdirSync(dirname(store), { recursive: true })
    writeFileSync(
      store,
      Array.from({ length: 500 }, (_, i) => JSON.stringify(fact(i, i === 499 ? 'lateuniquetarget' : undefined))).join('\n') + '\n',
    )
    const service = new MemoryService()
    expect((await service.getSnapshot(root)).totalCount).toBe(500)
    expect(await service.query({ workspacePath: root, query: 'lateuniquetarget' })).toEqual([
      expect.objectContaining({ id: 'fact-499' }),
    ])
    expect(await service.pin(root, 'fact-499', true)).toEqual({ success: true })
    expect((await service.getRelevantInjection(root, 'lateuniquetarget', { baselineRules: 0 })).text).toContain('lateuniquetarget')
    expect(await service.forget({ workspacePath: root, id: 'fact-499' })).toEqual({ success: true })
    expect(await service.query({ workspacePath: root, query: 'lateuniquetarget' })).toEqual([])
    expect(await service.query({ workspacePath: root, query: 'lateuniquetarget', includeStale: true })).toEqual([
      expect.objectContaining({ status: 'rejected', pinned: true }),
    ])
  })

  it('finds Chinese words and single characters inside unsegmented text using deterministic term filtering', async () => {
    const root = workspace()
    const service = new MemoryService()
    await service.remember({ workspacePath: root, text: '项目部署需要先构建再上传服务器。' + '其他上下文'.repeat(60) })
    await service.remember({ workspacePath: root, text: '界面使用蓝色主题' })
    for (const query of ['部署', '部署 构建', '项目部署', '服']) {
      expect(await service.query({ workspacePath: root, query })).toEqual([
        expect.objectContaining({ text: expect.stringContaining('项目部署') }),
      ])
      expect((await service.getRelevantInjection(root, query, { baselineRules: 0 })).text).toContain('项目部署')
    }
    expect(await service.query({ workspacePath: root, query: '数据库' })).toEqual([])
  })

  it('matches camel case names and mixed Chinese and English queries case-insensitively', async () => {
    const root = workspace()
    const service = new MemoryService()
    await service.remember({ workspacePath: root, text: '部署由 runtimeHost 管理' })
    expect(await service.query({ workspacePath: root, query: '部署 host' })).toHaveLength(1)
    expect(await service.query({ workspacePath: root, query: 'Host' })).toHaveLength(1)
  })

  it('keeps project rules and pinned facts ahead of a large fact history within token budget', async () => {
    const root = workspace()
    const service = new MemoryService()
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
    expect(relevant.text).toBe(snapshot.injectionText)
    expect(relevant.text).toContain('Mandatory rule 7')
    expect(relevant.text).toContain('Pinned preference')
    const bounded = await service.getRelevantInjection(root, 'history', { tokenBudget: 200 })
    expect(bounded.includedCount).toBeLessThan(41)
    expect(bounded.includedCount).toBeGreaterThan(0)
  })

  it('renders AGENTS.md, CLAUDE.md, and .fluxagent/instructions.md as clean verbatim Markdown up to 32 KiB without JSON-XML shredding or <workspace_memory> double-wrapping', async () => {
    const root = workspace()
    const service = new MemoryService()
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
    expect(snapshot.injectionText).not.toContain('<rule ')
    expect(snapshot.injectionText).not.toContain('"updatedAt":')
    expect(snapshot.injectionText).not.toContain('<workspace_memory>')
    expect(snapshot.injectionText).not.toContain('</workspace_memory>')

    const largeMd =
      '# Large Spec\n\n' +
      Array.from({ length: 60 }, (_, i) => `### Section ${i + 1}\n- Guideline item ${i + 1} with detailed technical context.\n`).join('\n')
    expect(Buffer.byteLength(largeMd, 'utf8')).toBeGreaterThan(3_000)
    writeFileSync(join(root, 'CLAUDE.md'), largeMd, 'utf8')
    service.invalidate(root)
    const snapLarge = await service.getSnapshot(root)
    expect(snapLarge.injectionText).toContain('### Section 60')
    expect(snapLarge.injectionText).toContain('Guideline item 60')
  })

  it('enforces VERBATIM_INSTRUCTION_TOKEN_ALLOWANCE across multiple large rule files', async () => {
    const root = workspace()
    const service = new MemoryService()
    const chunk = (label: string) => `# ${label}\n` + `${label} rule content line.\n`.repeat(1_000)
    writeFileSync(join(root, 'FLUXAGENT.md'), chunk('FLUX_RULE'), 'utf8')
    writeFileSync(join(root, 'CLAUDE.md'), chunk('CLAUDE_RULE'), 'utf8')
    writeFileSync(join(root, 'AGENTS.md'), chunk('AGENTS_RULE'), 'utf8')

    const snapshot = await service.getSnapshot(root)
    expect(snapshot.injectionText).toContain('FLUX_RULE')
    // Combined size exceeds VERBATIM_INSTRUCTION_TOKEN_ALLOWANCE (~13,108 tokens), so later rule files must be omitted
    expect(snapshot.injectionText).not.toContain('AGENTS_RULE')
    expect(snapshot.injectionTokens).toBeLessThanOrEqual(14_000)
  })

  it('strips 64-char SHA-256 source_version / project_version hex noise from model-facing formatCodeNavigation text while retaining structured retrieval metadata', () => {
    const shaA = 'a'.repeat(64)
    const shaB = 'b'.repeat(64)
    const retrieval = codeNavigationResult(
      {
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
        locations: [
          {
            path: '/ws/src/caller.ts',
            line: 12,
            column: 5,
            endLine: 12,
            endColumn: 15,
            sourceVersion: shaA,
            preview: 'const res = runCore()',
          },
        ],
      },
      p => p.replace(/^\/ws\//, ''),
    )

    expect(retrieval.resources[0]?.sourceVersion).toBe(shaA)
    expect(retrieval.navigation?.projectVersion).toBe(shaB)

    const formatted = formatCodeNavigation(retrieval)
    expect(formatted).toContain('src/caller.ts:12:5-12:15')
    expect(formatted).toContain('const res = runCore()')
    expect(formatted).not.toContain('source_version')
    expect(formatted).not.toContain('project_version')
    expect(formatted).not.toContain(shaA)
    expect(formatted).not.toContain(shaB)
  })

  it('explains that rule-file memories are read-only instead of claiming they are missing', async () => {
    const root = workspace()
    const service = new MemoryService()
    writeFileSync(join(root, 'AGENTS.md'), '- Mandatory rule 0')
    const rule = (await service.getSnapshot(root)).groups.flatMap(group => group.items).find(item => item.id.startsWith('mem_'))!
    expect(rule.readOnly).toBe(true)
    expect(await service.forget({ workspacePath: root, id: rule.id })).toEqual({
      success: false,
      error: expect.stringContaining('AGENTS.md'),
    })
    expect(await service.update({ workspacePath: root, id: rule.id, pinned: true })).toEqual({
      success: false,
      error: expect.stringContaining('read-only'),
    })
    expect((await service.getSnapshot(root)).groups.flatMap(group => group.items)).toHaveLength(1)
  })

  it.each(['FLUXAGENT.md', 'fluxagent.md', '.fluxagent/FLUXAGENT.md'])(
    'refreshes cached %s rules after edits and deletion',
    async file => {
      const root = workspace()
      const source = join(root, file)
      const service = new MemoryService()
      mkdirSync(dirname(source), { recursive: true })
      writeFileSync(source, '- Build before deploy')
      expect((await service.getSnapshot(root)).injectionText).toContain('Build before deploy')
      writeFileSync(source, '- Verify before publish')
      expect((await service.getSnapshot(root)).injectionText).toContain('Verify before publish')
      rmSync(source)
      expect((await service.getSnapshot(root)).injectionText).not.toContain('Verify before publish')
    },
  )
})

describe('profile global memory', () => {
  it('shares global changes across workspaces and service caches while keeping private memories and profiles isolated', async () => {
    const root = workspace()
    const global = join(root, 'profile-a', 'memory')
    const a = new MemoryService(join(root, 'a-private'), global)
    const b = new MemoryService(join(root, 'b-private'), global)
    const otherProfile = new MemoryService(join(root, 'other-private'), join(root, 'profile-b', 'memory'))
    await b.getSnapshot(root)
    await a.remember({ workspacePath: root, text: 'Project private preference' })
    const created = await a.remember({ workspacePath: root, text: 'Prefer Chinese replies', scope: 'global' })
    expect(created.success).toBe(true)
    expect((await b.getSnapshot(root)).groups.flatMap(group => group.items)).toEqual([
      expect.objectContaining({ id: created.id, scope: 'global' }),
    ])
    expect(await otherProfile.query({ workspacePath: root })).toEqual([])
    expect(readFileSync(join(global, 'facts.jsonl'), 'utf8')).toContain(created.id)
    expect(readFileSync(join(root, 'a-private', 'facts.jsonl'), 'utf8')).not.toContain(created.id)
    expect(await b.update({ workspacePath: root, id: created.id!, text: 'Prefer concise Chinese replies', pinned: true })).toEqual({
      success: true,
    })
    expect(await a.query({ workspacePath: root, query: 'concise' })).toEqual([
      expect.objectContaining({ id: created.id, pinned: true }),
    ])
    expect(await b.forget({ workspacePath: root, id: created.id! })).toEqual({ success: true })
    expect(await a.query({ workspacePath: root, scope: 'global' })).toEqual([])
    expect(await a.query({ workspacePath: root, scope: 'global', includeStale: true })).toHaveLength(1)
    expect(await b.update({ workspacePath: root, id: created.id!, status: 'active' })).toEqual({ success: true })
    expect((await a.getRelevantInjection(root, 'Chinese')).text).toContain('Prefer concise Chinese replies')
  })

  it('rejects unavailable global storage and cross-store scope edits without silently filing memories in the wrong store', async () => {
    const root = workspace()
    const service = new MemoryService()
    expect(await service.remember({ workspacePath: root, text: 'Global preference', scope: 'global' })).toMatchObject({ success: false })
    const created = await service.remember({ workspacePath: root, text: 'Private preference' })
    expect(await service.update({ workspacePath: root, id: created.id!, scope: 'global' })).toMatchObject({ success: false })
    expect(await service.query({ workspacePath: root })).toEqual([expect.objectContaining({ scope: 'workspace_private' })])
  })
})

describe('evidence-anchored memory & live freshness verification', () => {
  it('captures SHA-256 on explicit anchor write, persists anchor in facts.jsonl, and transitions fresh -> stale_modified -> stale_deleted -> fresh', async () => {
    const root = workspace()
    const service = new MemoryService()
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

    const persistedLine = JSON.parse(readFileSync(join(root, '.fluxagent', 'memory', 'facts.jsonl'), 'utf8').trim()) as Memory
    expect(persistedLine.anchor).toEqual({
      path: 'src/auth/jwt.ts',
      symbol: 'verifyJwtToken',
      line: 1,
      sourceSha256: expectedSha,
    })
    expect(persistedLine.freshness).toBeUndefined()

    await service.remember({
      workspacePath: root,
      text: 'Fresh unanchored API timeout fact is 30s',
    })

    const snap1 = await service.getSnapshot(root)
    const item1 = snap1.groups.flatMap(g => g.items).find(m => m.id === writeRes.id)!
    expect(item1.freshness).toBe('fresh')
    expect(snap1.injectionText).toContain('verifyJwtToken')
    expect(snap1.injectionText).not.toContain('freshness="stale_modified"')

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

    rmSync(jwtPath)
    const snap3 = await service.getSnapshot(root)
    const item3 = snap3.groups.flatMap(g => g.items).find(m => m.id === writeRes.id)!
    expect(item3.freshness).toBe('stale_deleted')
    expect(snap3.injectionText).not.toContain('verifyJwtToken')
    const relevantDeleted = await service.getRelevantInjection(root, 'verifyJwtToken', { baselineRules: 0 })
    expect(relevantDeleted.text).not.toContain('verifyJwtToken')

    writeFileSync(jwtPath, initialSource, 'utf8')
    const snap4 = await service.getSnapshot(root)
    const item4 = snap4.groups.flatMap(g => g.items).find(m => m.id === writeRes.id)!
    expect(item4.freshness).toBe('fresh')
    expect(snap4.injectionText).toContain('verifyJwtToken')
    expect(snap4.injectionText).not.toContain('freshness="stale_modified"')
  })

  it('does not guess anchors from text without explicit anchor, and memoizes SHA-256 by path:size:mtimeMs on explicit anchors', async () => {
    resetAnchorDigestMemo()
    const root = workspace()
    const service = new MemoryService()
    const configPath = join(root, 'src', 'config.ts')
    mkdirSync(dirname(configPath), { recursive: true })
    writeFileSync(configPath, 'export const MAX_RETRIES = 3\n', 'utf8')

    const unanchored = await service.remember({
      workspacePath: root,
      text: 'Retry ceiling is defined in src/config.ts:1 as MAX_RETRIES = 3',
    })
    expect(unanchored.success).toBe(true)
    const snapUnanchored = await service.getSnapshot(root)
    expect(snapUnanchored.groups.flatMap(g => g.items).find(m => m.id === unanchored.id)?.anchor).toBeUndefined()

    const created = await service.remember({
      workspacePath: root,
      text: 'MAX_RETRIES ceiling is 3',
      anchor: { path: 'src/config.ts', line: 1 },
    })
    expect(created.success).toBe(true)
    const readsAfterWrite = getAnchorDigestDiskReadCount()
    expect(readsAfterWrite).toBe(1)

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
    const root = workspace()
    const outside = workspace()
    const secretFile = join(outside, 'secret.txt')
    writeFileSync(secretFile, 'top-secret-token', 'utf8')
    const linkInside = join(root, 'linked-secret.txt')
    symlinkSync(secretFile, linkInside)

    const service = new MemoryService()
    expect(
      await service.remember({
        workspacePath: root,
        text: 'Attempt parent escape',
        anchor: { path: '../secret.txt' },
      }),
    ).toMatchObject({ success: false })

    expect(
      await service.remember({
        workspacePath: root,
        text: 'Attempt absolute path',
        anchor: { path: secretFile },
      }),
    ).toMatchObject({ success: false })

    expect(
      await service.remember({
        workspacePath: root,
        text: 'Attempt symlink escape',
        anchor: { path: 'linked-secret.txt' },
      }),
    ).toMatchObject({ success: false })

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
    const root = workspace()
    const service = new MemoryService()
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

  it('renders deterministic prompt injection across arbitrary queries without <today_rollup>, <conversation_recall>, or <continuity_hints>', async () => {
    const root = workspace()
    const service = new MemoryService()
    writeFileSync(join(root, 'AGENTS.md'), '# Project Rules\n- Always run targeted tests.\n', 'utf8')
    const pinnedRes = await service.remember({ workspacePath: root, text: 'Pinned team deployment window is UTC 02:00' })
    await service.pin(root, pinnedRes.id!, true)
    await service.remember({ workspacePath: root, text: 'Redis cache TTL is 600 seconds in cacheClient.ts' })

    const snapshot = await service.getSnapshot(root)
    for (const q of ['', 'continue from last time', '继续之前的进展', 'Redis cacheClient.ts']) {
      const injected = await service.getRelevantInjection(root, q)
      expect(injected.text).toBe(snapshot.injectionText)
      expect(injected.text).not.toContain('<today_rollup>')
      expect(injected.text).not.toContain('<conversation_recall>')
      expect(injected.text).not.toContain('<continuity_hints>')
    }
  })
})
