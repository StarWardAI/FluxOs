import type { ToolResult } from '@fluxos/contracts/agentTypes'
import { looksLikeDeepSeekModel, looksLikeGlmModel, looksLikeKimiModel } from './modelFamily'

export type ModelMessage = Record<string, unknown>

export interface NormalizeOpenAIToolMessagesOptions {
  provider?: string
  model?: string
  reasoningEnabled?: boolean
  interleavedReasoningField?: string
}

export type QuoteToolOutput = (result: ToolResult) => string | undefined

/** Raw UTF-8 tool payload for the model wire; structured receipts remain on ToolResult for UI/CAS. */
export function formatToolResultForModel(result: ToolResult, _quoteOutput?: QuoteToolOutput): string {
  const rawBody = typeof result.output === 'string' ? result.output : String(result.output ?? '')
  const lines: string[] = []

  if (result.isError) {
    const trimmed = rawBody.trim()
    lines.push(
      trimmed.startsWith('Error:') || trimmed.startsWith('[error]')
        ? trimmed
        : `Error: ${trimmed || 'Tool execution failed.'}`,
    )
  } else {
    lines.push(rawBody)
  }

  const guidance = result.recovery?.guidance?.trim()
  if (guidance && !rawBody.includes(guidance)) {
    lines.push(guidance)
  }

  const outputSource = result.outputSource as { truncated?: boolean; spillPath?: string } | undefined
  if (outputSource?.truncated && outputSource.spillPath && !rawBody.includes(outputSource.spillPath)) {
    lines.push(
      `(Full output saved to: ${outputSource.spillPath}. Use search_content or read_file with offset/limit on this path to inspect.)`,
    )
  }

  if (lines.length === 1) {
    return lines[0]!
  }
  return lines.filter(Boolean).join('\n\n')
}

export const UNAVAILABLE_TOOL_RESULT_TEXT = 'The tool result is unavailable. Inspect current state before deciding whether any work can be retried.'

function contentBlocks(message: Record<string, unknown>): Array<Record<string, unknown>> {
  if (Array.isArray(message.content)) {
    return message.content.filter(block => block && typeof block === 'object') as Array<Record<string, unknown>>
  }
  if (typeof message.content === 'string' && message.content) {
    return [{ type: 'text', text: message.content }]
  }
  return []
}

export function normalizeAnthropicToolMessages(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const normalized: Array<Record<string, unknown>> = []

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    const blocks = contentBlocks(message)
    const toolUseIds = message.role === 'assistant'
      ? blocks
          .filter(block => block.type === 'tool_use' && typeof block.id === 'string')
          .map(block => block.id as string)
      : []

    if (toolUseIds.length === 0) {
      if (message.role === 'user' && blocks.some(block => block.type === 'tool_result')) {
        const nonToolBlocks = blocks.filter(block => block.type !== 'tool_result')
        if (nonToolBlocks.length > 0) normalized.push({ ...message, content: nonToolBlocks })
      } else {
        normalized.push(message)
      }
      continue
    }

    normalized.push(message)
    const expectedIds = new Set(toolUseIds)
    const resultsById = new Map<string, Record<string, unknown>>()
    const trailingUserBlocks: Array<Record<string, unknown>> = []
    let mergedCompactedStub = false
    let nextIndex = index + 1

    while (nextIndex < messages.length && messages[nextIndex]?.role === 'user') {
      if (messages[nextIndex]?.isCompactedStub === true) mergedCompactedStub = true
      for (const block of contentBlocks(messages[nextIndex])) {
        const resultId = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
        if (block.type === 'tool_result' && expectedIds.has(resultId)) {
          if (!resultsById.has(resultId)) resultsById.set(resultId, block)
        } else if (block.type !== 'tool_result') {
          trailingUserBlocks.push(block)
        }
      }
      nextIndex += 1
    }

    const resultBlocks = toolUseIds.map(toolUseId => resultsById.get(toolUseId) ?? {
      type: 'tool_result',
      tool_use_id: toolUseId,
      // Protocol pairing repair is not evidence of success, cancellation, or absence of effects.
      content: formatToolResultForModel({ toolCallId: toolUseId, name: '', output: UNAVAILABLE_TOOL_RESULT_TEXT,
        isError: true, errorKind: 'environment', recovery: { effects: 'unknown', retry: 'after_inspection' } }),
      is_error: true,
    })
    normalized.push({
      role: 'user',
      content: [...resultBlocks, ...trailingUserBlocks],
      ...(mergedCompactedStub ? { isCompactedStub: true } : {}),
    })
    index = nextIndex - 1
  }

  return normalized.map(stripSyntheticContextMarker)
}

const SYNTHETIC_PREFIX_RE = /^<(?:model_context\s|system-reminder[\s>]|fact_ledger_gate[\s>]|subagent_[a-z0-9_-]*[\s>])/i
const SYNTHETIC_WRAPPED_RUNTIME_RE = /^<runtime_context>\s*<(?:model_context\s|system-reminder[\s>]|fact_ledger_gate[\s>]|subagent_[a-z0-9_-]*[\s>])/i
const SYNTHETIC_BLOCK_RE = /^\s*(?:<model_context\b[^>]*\/>|<model_context\b[^>]*>[\s\S]*?<\/model_context>|<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>|<fact_ledger_gate\b[^>]*>[\s\S]*?<\/fact_ledger_gate>|<subagent_[a-z0-9_-]*\b[^>]*>[\s\S]*?<\/subagent_[a-z0-9_-]*>)\s*/i

export function isSyntheticContextText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  let candidate = trimmed
  if (SYNTHETIC_WRAPPED_RUNTIME_RE.test(candidate) && candidate.endsWith('</runtime_context>')) {
    candidate = candidate
      .replace(/^<runtime_context>\s*/i, '')
      .replace(/\s*<\/runtime_context>$/i, '')
      .trim()
  }
  if (!SYNTHETIC_PREFIX_RE.test(candidate)) return false

  let rest = candidate
  let matchedBlock = false
  while (rest.length > 0) {
    const match = rest.match(SYNTHETIC_BLOCK_RE)
    if (!match) break
    matchedBlock = true
    rest = rest.slice(match[0].length).trim()
  }
  if (matchedBlock) {
    return rest.length === 0
  }
  return !candidate.includes('\n\n')
}

export function stripSyntheticContextMarker(message: Record<string, unknown>): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(message, 'isSyntheticContext')) return message
  const { isSyntheticContext: _synthetic, ...clean } = message
  return clean
}

export const TOOL_VISUAL_EVIDENCE_PREFIX = 'Visual evidence returned by a tool is attached below.'

export function isGenuineUserMessage(message: Record<string, unknown>): boolean {
  if (message.role !== 'user') return false
  if (message.isSyntheticContext === true) return false
  if (typeof message.content === 'string') {
    return !isSyntheticContextText(message.content)
  }
  if (Array.isArray(message.content)) {
    const blocks = message.content.filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object'))
    if (blocks.length === 0) return true
    if (blocks.every(b => b.type === 'tool_result')) return false
    const textBlocks = blocks.filter(
      b => (b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string',
    )
    const firstText = textBlocks[0]?.text as string | undefined
    if (firstText?.startsWith(TOOL_VISUAL_EVIDENCE_PREFIX)) return false
    const hasNonTextMedia = blocks.some(
      b => b.type !== 'text' && b.type !== 'input_text' && b.type !== 'tool_result',
    )
    if (!hasNonTextMedia && textBlocks.length > 0 && textBlocks.every(b => isSyntheticContextText(b.text as string))) {
      return false
    }
    return true
  }
  return true
}

export const isGenuineOpenAIUserMessage = isGenuineUserMessage

export function normalizeOpenAIToolMessages(
  messages: Array<Record<string, unknown>>,
  options?: NormalizeOpenAIToolMessagesOptions,
): Array<Record<string, unknown>> {
  const normalized: Array<Record<string, unknown>> = []

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    const rawToolCalls = message.role === 'assistant' && Array.isArray(message.tool_calls)
      ? message.tool_calls
      : []
    const toolCallIds = rawToolCalls
      .filter((tc): tc is Record<string, unknown> => Boolean(tc && typeof tc === 'object'))
      .map(tc => typeof tc.id === 'string' && tc.id ? tc.id : '')
      .filter(Boolean)

    if (toolCallIds.length === 0) {
      if (message.role === 'tool') continue
      normalized.push(message)
      continue
    }

    normalized.push(message)
    const expectedIds = new Set(toolCallIds)
    const resultsById = new Map<string, Record<string, unknown>>()
    const nonToolTrailing: Array<Record<string, unknown>> = []
    let nextIndex = index + 1

    while (nextIndex < messages.length) {
      const candidate = messages[nextIndex]!
      if (candidate.role === 'tool') {
        const callId = typeof candidate.tool_call_id === 'string' ? candidate.tool_call_id : ''
        if (expectedIds.has(callId) && !resultsById.has(callId)) {
          resultsById.set(callId, candidate)
        }
        nextIndex += 1
        continue
      }
      if (candidate.role === 'user' && Array.isArray(candidate.content) && resultsById.size > 0 && nextIndex + 1 < messages.length && messages[nextIndex + 1]?.role === 'tool') {
        nonToolTrailing.push(candidate)
        nextIndex += 1
        continue
      }
      break
    }

    for (const callId of toolCallIds) {
      normalized.push(resultsById.get(callId) ?? {
        role: 'tool',
        tool_call_id: callId,
        content: formatToolResultForModel({
          toolCallId: callId,
          name: '',
          output: UNAVAILABLE_TOOL_RESULT_TEXT,
          isError: true,
          errorKind: 'environment',
          recovery: { effects: 'unknown', retry: 'after_inspection' },
        }),
      })
    }
    normalized.push(...nonToolTrailing)
    index = nextIndex - 1
  }

  let lastGenuineUserIndex = -1
  for (let index = normalized.length - 1; index >= 0; index -= 1) {
    if (isGenuineUserMessage(normalized[index]!)) {
      lastGenuineUserIndex = index
      break
    }
  }

  const rawInterleavedField = typeof options?.interleavedReasoningField === 'string'
    ? options.interleavedReasoningField.trim()
    : ''
  const declaredInterleavedField = rawInterleavedField
    && rawInterleavedField !== '__proto__'
    && rawInterleavedField !== 'constructor'
    && rawInterleavedField !== 'prototype'
    ? rawInterleavedField
    : ''
  const targetReasoningField = declaredInterleavedField || 'reasoning_content'

  const isDeepSeek = options?.provider === 'deepseek'
    || (typeof options?.model === 'string' && looksLikeDeepSeekModel(options.model))
  const requiresInterleavedReasoningContent = isDeepSeek
    || Boolean(declaredInterleavedField)
    || (options?.reasoningEnabled === true && (
      options.provider === 'kimi'
      || options.provider === 'glm'
      || (typeof options.model === 'string' && (looksLikeKimiModel(options.model) || looksLikeGlmModel(options.model)))
    ))
  const reasoningAllowed = options?.reasoningEnabled !== false

  const stripReasoningFields = (record: Record<string, unknown>): Record<string, unknown> => {
    const hasReasoningProp = Object.prototype.hasOwnProperty.call(record, 'reasoning')
    const hasReasoningContentProp = Object.prototype.hasOwnProperty.call(record, 'reasoning_content')
    const hasDeclaredProp = Boolean(
      declaredInterleavedField && Object.prototype.hasOwnProperty.call(record, declaredInterleavedField),
    )
    if (!hasReasoningProp && !hasReasoningContentProp && !hasDeclaredProp) return record
    const clean = { ...record }
    delete clean.reasoning
    delete clean.reasoning_content
    if (declaredInterleavedField) {
      delete clean[declaredInterleavedField]
    }
    return clean
  }

  return normalized.map((rawMsg, index) => {
    const msg = stripSyntheticContextMarker(rawMsg)
    if (msg.role !== 'assistant') return msg

    if (lastGenuineUserIndex >= 0 && index < lastGenuineUserIndex) {
      return stripReasoningFields(msg)
    }

    if (!reasoningAllowed) {
      return stripReasoningFields(msg)
    }

    const explicitReasoning = declaredInterleavedField && typeof msg[declaredInterleavedField] === 'string'
      ? (msg[declaredInterleavedField] as string)
      : typeof msg.reasoning_content === 'string'
        ? msg.reasoning_content
        : typeof msg.reasoning === 'string'
          ? msg.reasoning
          : undefined
    const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0

    if (hasToolCalls && (requiresInterleavedReasoningContent || explicitReasoning !== undefined)) {
      const clean = stripReasoningFields(msg)
      clean[targetReasoningField] = explicitReasoning ?? ''
      return clean
    }

    if (explicitReasoning !== undefined) {
      const clean = stripReasoningFields(msg)
      clean[targetReasoningField] = explicitReasoning
      return clean
    }

    return msg
  })
}

export function appendRuntimeContextToLatestUserMessage(
  messages: Array<Record<string, unknown>>,
  text: string,
  provider: 'openai' | 'anthropic',
): boolean {
  if (!text.trim()) return false

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== 'user') continue

    if (typeof message.content === 'string') {
      message.content = `${message.content}\n\n${text}`
      return true
    }

    if (Array.isArray(message.content)) {
      ;(message.content as Array<Record<string, unknown>>).push({
        type: 'text',
        text,
      })
      return true
    }
  }

  return false
}
