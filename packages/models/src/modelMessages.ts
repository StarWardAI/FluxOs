import type { ToolResult } from '@fluxos/contracts/agentTypes'
import { toolResultExecutionStatus } from '@fluxos/contracts/toolResultData'

export type QuoteToolOutput = (result: ToolResult) => string | undefined

/** Provider-independent control metadata; output stays a quoted, uninterpreted payload. */
export function formatToolResultForModel(result: ToolResult, quoteOutput?: QuoteToolOutput): string {
  const data = result.data
  const receipt = data?.kind === 'patch' ? {
    kind: data.kind, status: data.status,
    counts: { committed: data.committed.length, pending: data.pending.length, unknown: data.unknown.length },
    ...(data.failure ? { failureStage: data.failure.stage } : {}),
  } : data?.kind === 'tasks' ? {
    kind: data.kind, status: data.status, acknowledgedTasks: data.tasks.length, failures: data.failures.length,
  } : undefined
  const file = result.retrieval?.operation === 'read_file' && result.retrieval.resources[0]
  const change = result.changeSummary
  const metadata = {
    status: toolResultExecutionStatus(result),
    isError: result.isError,
    ...(result.errorKind ? { errorKind: result.errorKind } : {}),
    ...(result.recovery ? { recovery: result.recovery } : {}),
    ...(result.operation ? { operation: result.operation } : {}),
    ...(result.interruption ? { interruption: result.interruption } : {}),
    ...(result.outputSource ? { outputSource: result.outputSource } : {}),
    ...(result.retrieval?.navigation ? { navigation: result.retrieval.navigation } : {}),
    ...(result.retrieval?.snapshot ? { search: { snapshot: result.retrieval.snapshot, nextCursor: result.retrieval.nextCursor,
      total: result.retrieval.total, totalIsExact: result.retrieval.totalIsExact, truncated: result.retrieval.truncated, incompleteReasons: result.retrieval.incompleteReasons } } : {}),
    ...(result.retrieval?.byteRange ? { byteRange: result.retrieval.byteRange } : {}),
    ...(file && file.sourceVersion ? { file: { path: file.path, sourceVersion: file.sourceVersion } } : {}),
    ...(change?.afterVersion ? { fileChange: { path: change.path, beforeVersion: change.beforeVersion, afterVersion: change.afterVersion } } : {}),
    ...(data?.kind === 'command' ? { process: data.process, expectedExitCodes: data.expectedExitCodes,
      ...(data.sessionId ? { sessionId: data.sessionId } : {}), ...(data.verification ? { verification: data.verification } : {}) } : {}),
    ...(data?.kind === 'verification_check' ? { verificationCheck: data } : {}),
    ...(receipt ? { receipt } : {}),
  }
  const quotedOutput = typeof result.output === 'string' ? quoteOutput?.(result) : undefined
  if (quotedOutput === undefined) return JSON.stringify(Object.assign(metadata, { output: result.output }))
  return `${JSON.stringify(metadata).slice(0, -1)},"output":${quotedOutput}}`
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
    let nextIndex = index + 1

    while (nextIndex < messages.length && messages[nextIndex]?.role === 'user') {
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
    normalized.push({ role: 'user', content: [...resultBlocks, ...trailingUserBlocks] })
    index = nextIndex - 1
  }

  return normalized
}

export function normalizeOpenAIToolMessages(
  messages: Array<Record<string, unknown>>,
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

  return normalized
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
