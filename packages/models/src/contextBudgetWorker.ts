import { parentPort } from 'node:worker_threads'
import type { ContextBudgetReply, ContextBudgetRequest } from './contextBudgetTokens'
import { countTextTokens } from './tokenCounter'

if (!parentPort) throw new Error('Context budget worker requires a parent port')
const port = parentPort
port.on('message', ({ id, texts }: ContextBudgetRequest) => {
  let reply: ContextBudgetReply
  try {
    reply = { id, tokens: texts.map(text => countTextTokens(text).tokens) }
  } catch (error) {
    reply = { id, error: error instanceof Error ? error.message : String(error) }
  }
  port.postMessage(reply)
})
