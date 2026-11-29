import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConversationEventStoreV2 } from './conversationEventStoreV2'
import { ConversationRepositoryV2 } from './conversationRepositoryV2'
import { ConversationRuntimeRepositoryV2 } from './conversationRuntimeRepositoryV2'
import type { AnyConversationEvent } from '@fluxos/contracts/conversationEvent'
import type { AnyAppendConversationEventV2Input, ConversationRecordV2 } from './conversationV2Types'

vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs')>()
  return { ...original, renameSync: vi.fn(original.renameSync) }
})

const roots: string[] = []
function root() { const path = mkdtempSync(join(tmpdir(), 'fluxagent-projection-recovery-')); roots.push(path); return path }
afterEach(() => { vi.resetAllMocks(); for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }) })

function created(id = 'conversation-1', title = 'Before crash'): AnyAppendConversationEventV2Input {
  const record: ConversationRecordV2 = {
    schemaVersion: 2, id, profileId: 'profile-1', workspaceId: 'workspace-1', title, titleSource: 'custom', mode: 'vibe', provider: 'openai', model: 'test', status: 'idle',
    createdAt: 1, updatedAt: 1, lastEventSeq: 0, turnCount: 0, runCount: 0, tags: [],
  }
  return { eventId: `created-${id}`, profileId: 'profile-1', conversationId: id, source: 'user', provenance: 'live', type: 'conversation.created', at: 1, payload: { record } }
}

function renamed(id = 'conversation-1', title = 'After crash'): AnyAppendConversationEventV2Input {
  return { eventId: `renamed-${id}`, profileId: 'profile-1', conversationId: id, source: 'user', provenance: 'live', type: 'conversation.renamed', at: 2, payload: { title, titleSource: 'custom' } }
}

describe('projection recovery after journal commit', () => {
  it.each([false, true])('keeps one assistant message after duplicate writes and recovery (finished: %s)', finished => {
    const directory = root()
    const workspaceId = 'workspace-1'
    const runtime = new ConversationRuntimeRepositoryV2(directory, 'profile-1', workspaceId, process.cwd())
    const context = { id: 'conversation-stream', title: 'Stream', titleSource: 'custom' as const,
      mode: 'vibe' as const, model: 'fixture', provider: 'custom', createdAt: 1, updatedAt: 1 }
    const envelope = { schemaVersion: 1 as const, conversationId: context.id, threadId: context.id,
      runId: 'run-1', source: 'agent' as const, provenance: 'live' as const }
    runtime.appendCanonical({ ...envelope, seq: 1, at: 1, eventId: 'run-start', type: 'run.started', payload: { objective: 'Show an answer' } }, context, true)
    const appendText = (seq: number, text: string) => {
      const delta = { ...envelope, seq, at: seq, eventId: `delta-${seq}`, turnId: 'assistant-1', type: 'stream.delta',
        payload: { channel: 'answer', text } } satisfies AnyConversationEvent
      const rebuildContext = () => { throw new Error('Streaming should not rebuild conversation context') }
      runtime.appendCanonical(delta, rebuildContext, true)
      runtime.appendCanonical(delta, rebuildContext, true)
    }
    appendText(2, 'Shown')
    appendText(3, ' text')
    if (finished) {
      runtime.appendCanonical({ ...envelope, seq: 4, at: 4, eventId: 'turn-end', turnId: 'assistant-1', type: 'turn.completed',
        payload: { turn: { id: 'assistant-1', role: 'assistant', content: 'Shown text, now complete.', timestamp: 4 } } }, context, true)
    }

    const restarted = new ConversationRepositoryV2(directory)
    restarted.recoverInterruptedConversation(context.id)
    const throughSeq = restarted.projection(context.id).throughSeq
    restarted.recoverInterruptedConversation(context.id)
    const projection = restarted.projection(context.id)
    expect(projection.throughSeq).toBe(throughSeq)
    expect(projection.turns.map(turn => turn.status)).toEqual([finished ? 'completed' : 'interrupted'])
    expect(projection.items.filter(item => item.kind === 'assistant_message')).toMatchObject([
      { status: finished ? 'completed' : 'interrupted', payload: { text: finished ? 'Shown text, now complete.' : 'Shown text' } },
    ])
    const restored = runtime.load(context.id)
    expect(restored?.turns).toHaveLength(1)
    expect(restored?.turns[0]?.metadata?.interrupted).toBe(finished ? undefined : true)
  })

  for (const recovery of ['retry', 'projection', 'list', 'search'] as const) {
    it.each(['catalog.json', 'projection-watermarks.json'])(`repairs failure publishing %s through ${recovery}`, async target => {
      const directory = root()
      const repository = new ConversationRepositoryV2(directory)
      repository.append([created()])
      repository.append([created('conversation-2', 'Unaffected record')])
      const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
      vi.mocked(renameSync).mockImplementation((source, destination) => {
        if (basename(String(destination)) === target) throw new Error('Injected projection write failure')
        fs.renameSync(source, destination)
      })
      expect(() => repository.append([renamed()])).toThrow('Injected projection write failure')
      expect(repository.read('conversation-1').events).toHaveLength(2)
      vi.mocked(renameSync).mockReset()

      const restarted = new ConversationRepositoryV2(directory)
      if (recovery === 'retry') expect(restarted.append([renamed()])).toMatchObject({ appended: 0, lastSeq: 2 })
      if (recovery === 'projection') expect(restarted.projection('conversation-1').throughSeq).toBe(2)
      if (recovery === 'list') expect(restarted.list({ query: 'After crash' }).total).toBe(1)
      if (recovery === 'search') expect(restarted.search({ query: 'After crash' })).toHaveLength(1)
      expect(restarted.projection('conversation-1')).toMatchObject({ throughSeq: 2, conversation: { title: 'After crash' } })
      expect(restarted.list({ query: 'After crash' }).total).toBe(1)
      expect(restarted.search({ query: 'After crash' })).toHaveLength(1)
      expect(restarted.search({ query: 'Before crash' })).toEqual([])
      expect(restarted.search({ query: 'Unaffected record' })).toHaveLength(1)
      expect(restarted.append([renamed()]).appended).toBe(0)
      expect(restarted.read('conversation-1').events).toHaveLength(2)
      expect(readdirSync(directory, { recursive: true }).some(path => String(path).endsWith('.tmp'))).toBe(false)
    })
  }

  it('repairs legacy checkpoints and journals appended by another event-store instance', () => {
    const directory = root()
    const repository = new ConversationRepositoryV2(directory)
    repository.append([created()])
    rmSync(join(directory, 'projection-watermarks.json'))
    const journal = new ConversationEventStoreV2(join(directory, 'events'))
    journal.append([renamed()])
    expect(new ConversationRepositoryV2(directory).list().conversations[0]).toMatchObject({ title: 'After crash', lastEventSeq: 2 })
    journal.append([created('conversation-2', 'New external journal')])
    expect(repository.search({ query: 'New external journal' })).toHaveLength(1)
  })

  it('rebuilds a missing or corrupt search index without losing other conversations', () => {
    const directory = root()
    const repository = new ConversationRepositoryV2(directory)
    repository.append([created()])
    repository.append([created('conversation-2', 'Unaffected record')])
    repository.search({ query: 'Unaffected record' })
    writeFileSync(join(directory, 'search-index.json'), '{broken')
    repository.append([renamed()])
    expect(repository.search({ query: 'Unaffected record' })).toHaveLength(1)
    expect(repository.search({ query: 'After crash' })).toHaveLength(1)
  })

  it('retries a failed search index publication independently of the committed event', async () => {
    const directory = root()
    const repository = new ConversationRepositoryV2(directory)
    repository.append([created()])
    repository.search({ query: 'Before crash' })
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    vi.mocked(renameSync).mockImplementation((source, destination) => {
      if (basename(String(destination)) === 'search-index.json') throw new Error('Search publication failed')
      fs.renameSync(source, destination)
    })
    expect(repository.append([renamed()]).appended).toBe(1)
    expect(() => repository.search({ query: 'After crash' })).toThrow('Search publication failed')
    vi.mocked(renameSync).mockReset()
    expect(new ConversationRepositoryV2(directory).search({ query: 'After crash' })).toHaveLength(1)
  })

  it('rejects a stale but internally valid snapshot even if the checkpoint is current', () => {
    const directory = root()
    const repository = new ConversationRepositoryV2(directory)
    repository.append([created()])
    const snapshotPath = join(directory, 'snapshots', 'conversation-1.json')
    const oldSnapshot = readFileSync(snapshotPath)
    repository.append([renamed()])
    writeFileSync(snapshotPath, oldSnapshot)
    expect(new ConversationRepositoryV2(directory).projection('conversation-1')).toMatchObject({ throughSeq: 2, conversation: { title: 'After crash' } })
  })

  it('preserves catalogs and search entries written by concurrent repository processes', async () => {
    const directory = root()
    const repository = new ConversationRepositoryV2(directory)
    repository.append([created('conversation-a', 'Before A')])
    repository.append([created('conversation-b', 'Before B')])
    const moduleUrl = pathToFileURL(resolve('packages/conversations/src/conversations/conversationRepositoryV2.ts')).href
    const processes = ['a', 'b'].map(id => {
      const source = `import { ConversationRepositoryV2 } from ${JSON.stringify(moduleUrl)};
        const repository = new ConversationRepositoryV2(${JSON.stringify(directory)});
        process.send('ready');
        process.once('message', () => {
          repository.append([${JSON.stringify(renamed(`conversation-${id}`, `Concurrent ${id}`))}]);
          process.disconnect();
        });`
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
      let stderr = ''
      child.stderr!.on('data', chunk => { stderr += chunk })
      const ready = new Promise<void>((resolve, reject) => { child.once('message', () => resolve()); child.once('error', reject) })
      const done = new Promise<void>((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(stderr || `repository exit ${code}`)))
      })
      return { child, ready, done }
    })
    try {
      await Promise.all(processes.map(process => process.ready))
      for (const process of processes) process.child.send('start')
      await Promise.all(processes.map(process => process.done))
      const catalog = JSON.parse(readFileSync(join(directory, 'catalog.json'), 'utf8'))
      expect(catalog.records.map((record: ConversationRecordV2) => record.title).sort()).toEqual(['Concurrent a', 'Concurrent b'])
      const restarted = new ConversationRepositoryV2(directory)
      expect(restarted.search({ query: 'Concurrent' })).toHaveLength(2)
      expect(restarted.projection('conversation-a').throughSeq).toBe(2)
      expect(restarted.projection('conversation-b').throughSeq).toBe(2)
    } finally {
      for (const process of processes) if (process.child.exitCode === null) process.child.kill()
      await Promise.allSettled(processes.map(process => process.done))
    }
  }, 15_000)
})
