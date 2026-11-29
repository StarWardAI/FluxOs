import { lstatSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { AgentAttachment, AgentTurn } from '@fluxos/contracts/agentTypes'
import { isConversationV2Id } from './conversationV2Ids'
import type { ConversationAttachmentV2 } from './conversationV2Types'

const UNSAFE_ATTACHMENT_PATH = /[:\\\u0000-\u001f\u007f]/u

function isAttachmentPath(value: unknown): value is string {
  return typeof value === 'string' && !UNSAFE_ATTACHMENT_PATH.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..' && !/[. ]$/u.test(part))
}

export function isConversationAttachment(value: unknown): value is ConversationAttachmentV2 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  return isAttachmentPath(item.relativePath) && typeof item.id === 'string' && isConversationV2Id(item.id)
    && (item.type === 'image' || item.type === 'file')
    && typeof item.filename === 'string' && isAttachmentPath(item.filename)
    && !item.filename.includes('/') && !/["<>]/u.test(item.filename)
    && typeof item.mime === 'string' && /^[\w.+-]+\/[\w.+-]+$/u.test(item.mime)
    && typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size > 0
}

function canonicalRoot(attachmentRoot: string | undefined): string | undefined {
  if (!attachmentRoot) return undefined
  try {
    return lstatSync(attachmentRoot).isDirectory() ? realpathSync.native(attachmentRoot) : undefined
  } catch {
    return undefined
  }
}

function attachmentFile(root: string, sourcePath: string, size: number) {
  try {
    const path = realpathSync.native(sourcePath)
    const child = relative(root, path)
    if (isAbsolute(child)) return undefined
    const relativePath = child.split(sep).join('/')
    if (!isAttachmentPath(relativePath)) return undefined
    const info = statSync(path)
    if (!info.isFile() || info.size !== size) return undefined
    return { path, relativePath }
  } catch {
    return undefined
  }
}

export function conversationUserMessage(turn: AgentTurn, attachmentRoot?: string): { text: string; attachments?: ConversationAttachmentV2[] } {
  const text = turn.content
  if (!turn.metadata?.attachments?.length) return { text }
  const root = canonicalRoot(attachmentRoot)
  if (!root) return { text }
  const attachments = turn.metadata.attachments.flatMap(({ id, type, mime, filename, size, path }) => {
    const file = attachmentFile(root, path, size)
    const ref = { id, type, mime, filename, size, relativePath: file?.relativePath }
    return isConversationAttachment(ref) ? [ref] : []
  })
  return attachments.length ? { text, attachments } : { text }
}

export function restoreConversationAttachments(refs: ConversationAttachmentV2[] | undefined, attachmentRoot?: string): AgentAttachment[] {
  if (!refs?.length) return []
  const root = canonicalRoot(attachmentRoot)
  if (!root) return []
  return refs.flatMap(ref => {
    if (!isConversationAttachment(ref)) return []
    const file = attachmentFile(root, resolve(root, ref.relativePath), ref.size)
    if (!file) return []
    const { id, type, mime, filename, size } = ref
    return [{ id, type, mime, filename, size, path: file.path }]
  })
}
