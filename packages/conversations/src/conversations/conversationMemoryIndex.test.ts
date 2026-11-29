import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConversationMemoryHistory } from './conversationMemoryHistory'
import { ConversationMemoryIndex } from './conversationMemoryIndex'
import { ConversationRepositoryV2 } from './conversationRepositoryV2'
import type { AnyAppendConversationEventV2Input, ConversationRecordV2 } from './conversationV2Types'
const roots: string[] = []
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })))
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'flux-memory-index-')); roots.push(root)
  const repo = new ConversationRepositoryV2(join(root, 'conversations'))
  return { repo, root, index: new ConversationMemoryIndex(repo, join(root, 'index')) }
}
function add(repo: ConversationRepositoryV2, id: string, workspaceId: string, text: string, title = `Task ${id}`) {
  const record: ConversationRecordV2 = { schemaVersion: 2, id, profileId: 'p', workspaceId, title, titleSource: 'custom', mode: 'vibe', provider: 'openai', model: 'test', status: 'idle', createdAt: 1, updatedAt: 1, lastEventSeq: 0, turnCount: 0, runCount: 0, tags: [] }
  repo.append([{ eventId: `${id}-created`, conversationId: id, profileId: 'p', workspaceId, source: 'user', provenance: 'live', at: 1, type: 'conversation.created', payload: { record } },
    { eventId: `${id}-message`, conversationId: id, profileId: 'p', workspaceId, source: 'user', provenance: 'live', at: 2, itemId: `${id}-item`, type: 'item.created', payload: { item: { schemaVersion: 1, id: `${id}-item`, conversationId: id, kind: 'user_message', status: 'completed', createdAt: 2, updatedAt: 2, payload: { text } } } }])
}
function redact(repo: ConversationRepositoryV2, id: string): void {
  repo.append([{ eventId: `${id}-redact`, conversationId: id, profileId: 'p', workspaceId: 'a', source: 'user', provenance: 'live', at: 3, itemId: `${id}-item`, type: 'item.redacted', payload: { reason: 'forgotten', redactedAt: 3 } }])
}
describe('conversation memory index', () => {
  it.each(['readProjectTaskHistory', 'readprojecttaskhistory', 'READPROJECTTASKHISTORY'])('finds full identifiers independently of query casing: %s', query => {
    const { repo, index } = setup()
    add(repo, 'identifier', 'a', 'The failing entry point is readProjectTaskHistory.')
    expect(index.search('a', { query, acrossProjects: false, limit: 5 }).map(hit => hit.conversationId)).toEqual(['identifier'])
  })

  it('finds a single Chinese character present only in a conversation title', () => {
    const { repo, index } = setup()
    add(repo, 'login', 'a', 'Authentication work details', '修复登录')
    expect(index.search('a', { query: '登', acrossProjects: false, limit: 5 }).map(hit => hit.conversationId)).toEqual(['login'])
  })

  it('finds late exact details, Chinese and identifiers without indexing a truncated preview', () => {
    const { repo, index } = setup()
    add(repo, 'long', 'a', '普通背景文字'.repeat(2000) + '\n最终部署端口为 43891，服务入口 runtimeHost。')
    const hit = index.search('a', { query: '部署 43891', acrossProjects: false, limit: 5 })[0]
    expect(hit.text).toContain('43891'); expect(hit.offset).toBeGreaterThan(1000)
    expect(index.read('a', { conversationId: hit.conversationId, messageId: hit.messageId, offset: hit.offset, acrossProjects: false })).toEqual({ ...hit, score: 0 })
    expect(index.search('a', { query: 'Host', acrossProjects: false, limit: 1 })[0].text).toContain('runtimeHost')
  })
  it('does not copy common credential forms into recall shards or model input', () => {
    const { repo, index, root } = setup()
    add(repo, 'secret', 'a', '部署使用 API_KEY=sk-testabcdefghijklmnopqrst；端口 43891')
    const hits = index.search('a', { query: '43891', acrossProjects: false, limit: 5 })
    expect(hits[0].text).toContain('[REDACTED]')
    expect(JSON.stringify(index.pending('a', {}, 24000))).not.toContain('sk-testabcdefghijklmnopqrst')
    for (const file of readdirSync(join(root, 'index'))) expect(readFileSync(join(root, 'index', file), 'utf8')).not.toContain('sk-testabcdefghijklmnopqrst')
  })
  it('enforces project boundaries for search, read and background batches', () => {
    const { repo, index } = setup(); add(repo, 'one', 'a', '隔离部署 5000'); add(repo, 'two', 'b', '隔离部署 6000')
    expect(index.search('a', { query: '隔离部署', acrossProjects: false, limit: 10 }).map(h => h.conversationId)).toEqual(['one'])
    expect(index.search('a', { query: '隔离部署', acrossProjects: true, limit: 10 })).toHaveLength(2)
    expect(index.read('a', { conversationId: 'two', messageId: 'two-item', offset: 0, acrossProjects: false })).toBeUndefined()
    expect(index.pending('a', {}, 24000).map(h => h.conversationId)).toEqual(['one'])
  })
  it('invalidates deleted or edited evidence and replaces stale derived shards', () => {
    const { repo, index, root } = setup(); add(repo, 'one', 'a', '保密细节 48765')
    const [hit] = index.search('a', { query: '48765', acrossProjects: false, limit: 1 })
    redact(repo, 'one')
    expect(index.search('a', { query: '48765', acrossProjects: true, limit: 1 })).toEqual([])
    expect(index.read('a', { conversationId: 'one', messageId: hit.messageId, offset: 0, acrossProjects: true })).toBeUndefined()
    for (const file of readdirSync(join(root, 'index'))) expect(readFileSync(join(root, 'index', file), 'utf8')).not.toContain('48765')
  })
  it('validates only the referenced conversation without refreshing search shards', () => {
    const { repo, index, root } = setup()
    add(repo, 'source', 'b', '初始内容'.repeat(400) + '唯一标记 beyond-first-chunk')
    const [hit] = index.search('a', { query: 'beyond-first-chunk', acrossProjects: true, limit: 1 })
    expect(hit.offset).toBeGreaterThan(0)
    add(repo, 'unrelated', 'a', 'This conversation should not enter evidence validation.')
    const isolated = new ConversationMemoryIndex(repo, join(root, 'validation-only'))
    const list = vi.spyOn(repo, 'list')
    const select = vi.spyOn(repo, 'selectProjection')
    const ref = { kind: 'conversation' as const, conversationId: hit.conversationId, messageId: hit.messageId, offset: hit.offset, digest: hit.digest }
    expect(isolated.validate([])).toEqual([])
    expect(isolated.validate([ref, { ...ref, offset: hit.offset + 1 }, { ...ref, digest: 'stale' }, ref])).toEqual([true, false, false, true])
    expect(list).not.toHaveBeenCalled()
    expect(select.mock.calls.map(([id]) => id)).toEqual(['source'])
    expect(readdirSync(root)).not.toContain('validation-only')
  })
  it('detects physical journal privacy rewrites even when sequence and timestamps are unchanged', () => {
    const { repo, index } = setup(); add(repo, 'one', 'a', '隐私信息 old-43891')
    const [hit] = index.search('a', { query: 'old-43891', acrossProjects: false, limit: 1 })
    const file = join(repo.eventsRoot, 'one.jsonl')
    writeFileSync(file, readFileSync(file, 'utf8').replace('old-43891', 'redacted!'))
    expect(index.validate([{ kind: 'conversation', conversationId: hit.conversationId, messageId: hit.messageId, offset: hit.offset, digest: hit.digest }])).toEqual([false])
    expect(index.search('a', { query: 'old-43891', acrossProjects: false, limit: 1 })).toEqual([])
  })
  it('keeps unchanged search results when a shard gains and loses messages', () => {
    const { repo, index } = setup()
    add(repo, 'one', 'a', 'existingEndpoint')
    const search = (query: string) => index.search('a', { query, acrossProjects: false, limit: 5 })
    const before = search('existingEndpoint')
    repo.append([{
      eventId: 'follow-up', conversationId: 'one', profileId: 'p', workspaceId: 'a', source: 'user', provenance: 'live',
      at: 3, itemId: 'follow-up', type: 'item.created',
      payload: { item: { schemaVersion: 1, id: 'follow-up', conversationId: 'one', kind: 'user_message',
        status: 'completed', createdAt: 3, updatedAt: 3, payload: { text: 'secondEntry' } } },
    }])
    expect(search('existingEndpoint').map(hit => hit.id)).toEqual(before.map(hit => hit.id))
    const [added] = search('secondEntry')
    expect(added.messageId).toBe('follow-up')
    redact(repo, 'one')
    expect(search('existingEndpoint')).toEqual([])
    expect(search('secondEntry').map(hit => hit.id)).toEqual([added.id])
  })
  it('recovers corrupt derived shards and skips suppressed messages before budgeting', () => {
    const { repo, index, root } = setup(); add(repo, 'one', 'a', '大段历史'.repeat(1800)); add(repo, 'two', 'a', '后来的关键点')
    index.search('a', { query: '关键点', acrossProjects: false, limit: 5 })
    for (const file of readdirSync(join(root, 'index'))) writeFileSync(join(root, 'index', file), '{broken')
    const reopened = new ConversationMemoryIndex(repo, join(root, 'index'))
    expect(reopened.search('a', { query: '关键点', acrossProjects: false, limit: 5 })[0].conversationId).toBe('two')
    expect(reopened.pending('a', {}, 2500, ['one:one-item']).map(hit => hit.conversationId)).toEqual(['two'])
  })
  it('paginates beyond 200 conversations and reuses unchanged shard projections', () => {
    const { repo, index } = setup()
    for (let i = 0; i < 205; i++) add(repo, `conv-${i}`, 'a', `历史特征编号${i}`)
    const projection = vi.spyOn(repo, 'projection')
    expect(index.search('a', { query: '历史特征编号0', acrossProjects: false, limit: 1 })[0].text).toBe('历史特征编号0')
    const count = projection.mock.calls.length
    index.search('a', { query: '历史特征编号204', acrossProjects: false, limit: 1 })
    expect(projection).toHaveBeenCalledTimes(count)
  }, 15000)
})

describe('conversation history worker', () => {
  it('serves scoped searches and maintenance without scanning the catalog in the caller', async () => {
    const { repo, root } = setup()
    add(repo, 'one', 'a', 'deployment endpoint alpha')
    add(repo, 'two', 'b', 'deployment endpoint beta')
    const list = vi.spyOn(repo, 'list')
    const indexRoot = join(root, 'index')
    const a = new ConversationMemoryHistory(repo, indexRoot, 'a')
    const b = new ConversationMemoryHistory(repo, indexRoot, 'b')
    const request = { query: 'deployment endpoint', acrossProjects: false, limit: 10 }
    try {
      const [result, batch] = await Promise.all([a.search(request), b.pending({}, 10000)])
      expect(result.map(hit => hit.conversationId)).toEqual(['one'])
      expect(batch.map(hit => hit.conversationId)).toEqual(['two'])
      const abort = new AbortController()
      const cancelled = a.search(request, abort.signal)
      // Let the request reach the worker before cancelling the caller.
      await Promise.resolve()
      abort.abort()
      await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
      a.close()
      expect((await b.search(request)).map(hit => hit.conversationId)).toEqual(['two'])
      expect(list).not.toHaveBeenCalled()
    } finally {
      a.close()
      b.close()
    }
  })

  it('drops a search result redacted before it can return to the caller', async () => {
    const { repo, root } = setup()
    add(repo, 'one', 'a', 'private deployment detail')
    const history = new ConversationMemoryHistory(repo, join(root, 'index'), 'a')
    const select = repo.selectProjection.bind(repo)
    try {
      vi.spyOn(repo, 'selectProjection').mockImplementationOnce((id, selector) => {
        redact(repo, 'one')
        return select(id, selector)
      })
      await expect(history.search({ query: 'private deployment detail', acrossProjects: false, limit: 1 })).resolves.toEqual([])
    } finally {
      history.close()
    }
  })
})
