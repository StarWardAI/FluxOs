import { parentPort, workerData } from 'node:worker_threads'
import type { HistoryWorkerReply, HistoryWorkerRequest, HistoryWorkerRoots } from './conversationMemoryHistory'
import { ConversationMemoryIndex } from './conversationMemoryIndex'
import { ConversationRepositoryV2 } from './conversationRepositoryV2'

if (!parentPort) throw new Error('Conversation history worker requires a parent port')
const port = parentPort
const roots = workerData as HistoryWorkerRoots
const index = new ConversationMemoryIndex(new ConversationRepositoryV2(roots.conversationsRoot), roots.indexRoot)

port.on('message', (request: HistoryWorkerRequest) => {
  let reply: HistoryWorkerReply
  try {
    const hits = request.operation === 'search'
      ? index.search(request.workspaceId, request.request)
      : index.pending(request.workspaceId, request.checkpoints, request.maxCharacters, request.excludedMessages)
    reply = { hits }
  } catch (error) {
    reply = { error: error instanceof Error ? error.message : String(error) }
  }
  port.postMessage(reply)
})
