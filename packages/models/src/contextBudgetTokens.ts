import { createRequire } from 'node:module'
import { Worker } from 'node:worker_threads'
import { MODEL_MESSAGE_TOKEN_OVERHEAD } from './tokenCounter'

export type ContextBudgetRequest = { id: number; texts: string[] }
export type ContextBudgetReply = { id: number } & ({ tokens: number[] } | { error: string })

class ContextBudgetWorker {
  private currentWorker?: Worker
  private sequence = 0
  private pending = new Map<number, (reply: ContextBudgetReply) => void>()

  count(texts: string[], signal?: AbortSignal): Promise<number[]> {
    const worker = this.currentWorker ?? this.start()
    const id = ++this.sequence
    worker.ref()
    return new Promise((resolve, reject) => {
      const complete = (reply: ContextBudgetReply) => {
        this.pending.delete(id)
        signal?.removeEventListener('abort', cancel)
        if (!this.pending.size) worker.unref()
        if ('tokens' in reply) resolve(reply.tokens)
        else reject(new Error(reply.error))
      }
      const cancel = () => {
        this.pending.delete(id)
        if (!this.pending.size) worker.unref()
        reject(signal?.reason)
      }
      this.pending.set(id, complete)
      signal?.addEventListener('abort', cancel, { once: true })
      try { worker.postMessage({ id, texts } satisfies ContextBudgetRequest) }
      catch (error) { complete({ id, error: String(error) }) }
    })
  }

  private start(): Worker {
    const workerPath = createRequire(import.meta.url).resolve('@fluxos/models/contextBudgetWorker')
    const worker = new Worker(workerPath)
    this.currentWorker = worker
    const fail = (error: string) => {
      if (this.currentWorker !== worker) return
      this.currentWorker = undefined
      for (const [id, complete] of this.pending) complete({ id, error })
    }
    worker.on('message', (reply: ContextBudgetReply) => {
      if (this.currentWorker === worker) this.pending.get(reply.id)?.(reply)
    })
    worker.on('error', error => fail(error.message))
    worker.on('exit', code => fail(`Context budget worker exited (${code})`))
    return worker
  }
}

const budgetWorker = new ContextBudgetWorker()

/** Return exact token costs for the rendered messages, in message order. */
export async function countContextMessageTokens(messages: readonly Record<string, unknown>[], signal?: AbortSignal): Promise<number[]> {
  signal?.throwIfAborted()
  const serialized = messages.map(message => JSON.stringify(message) ?? '')
  const counts = await countContextTextTokens(serialized, signal)
  return counts.map(tokens => tokens + MODEL_MESSAGE_TOKEN_OVERHEAD)
}

export async function countContextTextTokens(texts: string[], signal?: AbortSignal): Promise<number[]> {
  signal?.throwIfAborted()
  return texts.length ? budgetWorker.count(texts, signal) : []
}
