import { randomUUID } from 'node:crypto'

export type SessionFlavor = 'standard' | 'red'

export const RED_CONVERSATION_PREFIX = 'red-'

/** Creates an immutable Geek Mode (`red`) conversation identifier compatible with Conversation V1 & V2 stores. */
export function createRedConversationId(): string {
  return `${RED_CONVERSATION_PREFIX}${randomUUID()}`
}

/** True iff the conversation was created as an isolated Geek Mode (`red`) session. */
export function isRedConversationId(conversationId: string | undefined | null): boolean {
  if (!conversationId) return false
  return /^red-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(conversationId.trim())
}

export function resolveSessionFlavor(conversationId?: string | null, requestedFlavor?: SessionFlavor): SessionFlavor {
  if (conversationId) return isRedConversationId(conversationId) ? 'red' : 'standard'
  return requestedFlavor === 'red' ? 'red' : 'standard'
}
