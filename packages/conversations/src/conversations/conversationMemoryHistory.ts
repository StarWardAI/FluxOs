import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { MemoryHistoryHit, MemoryHistorySource } from '@fluxos/contracts/memoryTypes'
import { ConversationMemoryIndex } from './conversationMemoryIndex'
import type { ConversationRepositoryV2 } from './conversationRepositoryV2'

export type HistoryWorkerRoots = { conversationsRoot: string; indexRoot: string }
type SearchRequest = Parameters<MemoryHistorySource['search']>[0]
type ReadRequest = Parameters<MemoryHistorySource['read']>[0]
export type HistoryWorkerRequest = { workspaceId: string } & (
  | { operation: 'search'; request: SearchRequest }
  | { operation: 'pending'; checkpoints: Record<string, string>; maxCharacters: number; excludedMessages?: string[] }
)
export type HistoryWorkerReply = { hits: MemoryHistoryHit[] } | { error: string }

const profileWorkers = new Map<string, HistoryIndexWorker>()

class HistoryIndexWorker {
  owners = 0
  private worker?: Worker
  private tail = Promise.resolve()
  private receive?: (reply: HistoryWorkerReply) => void

  constructor(private readonly roots: HistoryWorkerRoots) {}

  request(request: HistoryWorkerRequest, signal: AbortSignal): Promise<MemoryHistoryHit[]> {
    signal.throwIfAborted()
    const reply = this.tail.then(() => {
      signal.throwIfAborted()
      return this.dispatch(request)
    })
    this.tail = reply.then(() => {}, () => {})

    // Cancellation settles the caller immediately. A started operation must
    // finish releasing repository locks before the worker can be retired.
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      void reply.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
  }

  release(key: string): void {
    if (--this.owners !== 0) return
    const finalRequest = this.tail
    void finalRequest.then(() => {
      if (this.owners || this.tail !== finalRequest) return
      profileWorkers.delete(key)
      void this.worker?.terminate()
    })
  }

  private dispatch(request: HistoryWorkerRequest): Promise<MemoryHistoryHit[]> {
    const worker = this.worker ?? this.start()
    worker.ref()
    return new Promise((resolve, reject) => {
      this.receive = reply => {
        this.receive = undefined
        worker.unref()
        if ('hits' in reply) resolve(reply.hits)
        else reject(new Error(reply.error))
      }
      try {
        worker.postMessage(request)
      } catch (error) {
        this.receive({ error: String(error) })
      }
    })
  }

  private start(): Worker {
    const workerPath = createRequire(import.meta.url).resolve('@fluxos/conversations/conversations/conversationMemoryHistoryWorker')
    const worker = new Worker(workerPath, { workerData: this.roots })
    this.worker = worker
    const failed = (error: string) => {
      if (this.worker !== worker) return
      this.worker = undefined
      void worker.terminate()
      this.receive?.({ error })
    }
    worker.on('message', (reply: HistoryWorkerReply) => {
      if (this.worker === worker) this.receive?.(reply)
    })
    worker.on('error', error => failed(error.message))
    worker.on('exit', code => failed(`Conversation history worker exited (${code})`))
    return worker
  }
}

/** Workspace-scoped history access with one indexing worker per profile. */
export class ConversationMemoryHistory implements MemoryHistorySource {
  private readonly local: ConversationMemoryIndex
  private readonly worker: HistoryIndexWorker
  private readonly key: string
  private readonly lifetime = new AbortController()

  constructor(repository: ConversationRepositoryV2, indexRoot: string, private readonly workspaceId: string) {
    const roots = { conversationsRoot: realpathSync.native(dirname(repository.eventsRoot)), indexRoot: resolve(indexRoot) }
    this.local = new ConversationMemoryIndex(repository, roots.indexRoot)
    this.key = JSON.stringify(roots)
    this.worker = profileWorkers.get(this.key) ?? new HistoryIndexWorker(roots)
    this.worker.owners++
    profileWorkers.set(this.key, this.worker)
  }

  close(): void {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    this.worker.release(this.key)
  }

  validate(refs: Parameters<NonNullable<MemoryHistorySource['validate']>>[0]): boolean[] {
    return this.local.validate(refs)
  }

  read(request: ReadRequest): MemoryHistoryHit | undefined {
    return this.local.read(this.workspaceId, request)
  }

  search(request: SearchRequest, signal?: AbortSignal): Promise<MemoryHistoryHit[]> {
    return this.request({ operation: 'search', workspaceId: this.workspaceId, request }, signal)
  }

  pending(checkpoints: Record<string, string>, maxCharacters: number, excludedMessages?: string[], signal?: AbortSignal): Promise<MemoryHistoryHit[]> {
    return this.request({ operation: 'pending', workspaceId: this.workspaceId, checkpoints, maxCharacters, excludedMessages }, signal)
  }

  private async request(request: HistoryWorkerRequest, signal?: AbortSignal): Promise<MemoryHistoryHit[]> {
    const lifetime = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    const hits = await this.worker.request(request, lifetime)
    lifetime.throwIfAborted()
    // A privacy edit may land while a result is passing between threads.
    const live = this.local.validate(hits.map(({ conversationId, messageId, offset, digest }) => ({
      kind: 'conversation', conversationId, messageId, offset, digest,
    })), (current, index) => current.workspaceId === hits[index].workspaceId && current.title === hits[index].title)
    return hits.filter((_, index) => live[index])
  }
}
