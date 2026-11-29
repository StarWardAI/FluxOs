import type { ToolCall } from './agentTypes'

export interface TextToolCallParseResult {
  toolCalls: ToolCall[]
  cleanedText: string
  containsToolMarkup: boolean
}

// Orphan closing tags are presentation noise and never create tool calls.
const DSML_CLOSING_TAGS = [
  /<\s*\/\s*(?:[|｜]\s*){2}DSML\s*(?:[|｜]\s*){2}(?:tool_calls|calls|invoke|parameter)\s*>/gi,
  /<\s*\/\s*(?:[|｜]\s*){2}DSML\b[^<>]*$/i,
]

const DSML_OPEN_INVOKE = /<\s*(?:[|｜]\s*){2}DSML\s*(?:[|｜]\s*){2}invoke\b([^>]*)>/gi
const DSML_CLOSE_INVOKE = /<\s*\/\s*(?:[|｜]\s*){2}DSML\s*(?:[|｜]\s*){2}invoke\s*>/gi
const DSML_OPEN_PARAMETER = /<\s*(?:[|｜]\s*){2}DSML\s*(?:[|｜]\s*){2}parameter\b([^>]*)>/gi
const DSML_CLOSE_PARAMETER = /<\s*\/\s*(?:[|｜]\s*){2}DSML\s*(?:[|｜]\s*){2}parameter\s*>/gi

const PLAIN_OPEN_INVOKE = /<\s*invoke\b([^>]*)>/gi
const PLAIN_CLOSE_INVOKE = /<\s*\/\s*invoke\s*>/gi
const PLAIN_OPEN_PARAMETER = /<\s*parameter\b([^>]*)>/gi
const PLAIN_CLOSE_PARAMETER = /<\s*\/\s*parameter\s*>/gi

const BLOCK_STRIP_PAIRS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/<\s*tool_calls\s*>/gi, /<\s*\/\s*tool_calls\s*>/gi],
  [PLAIN_OPEN_INVOKE, PLAIN_CLOSE_INVOKE],
  [/<\s*(?:[|｜]\s*){2}DSML\s*(?:[|｜]\s*){2}tool_calls\s*>/gi, /<\s*\/\s*(?:[|｜]\s*){2}DSML\s*(?:[|｜]\s*){2}tool_calls\s*>/gi],
  [DSML_OPEN_INVOKE, DSML_CLOSE_INVOKE],
  [/<\s*runtime_context\s*>/gi, /<\s*\/\s*runtime_context\s*>/gi],
  [/<\s*additional_instructions\s*>/gi, /<\s*\/\s*additional_instructions\s*>/gi],
  [/<\s*recent_files\s*>/gi, /<\s*\/\s*recent_files\s*>/gi],
]

const TOOL_MARKUP_START = /<\s*(?:tool_calls|invoke)\b|<\s*(?:[|｜]\s*){2}DSML\s*(?:[|｜]\s*){2}(?:tool_calls|invoke)\b/i

function decodeEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function getAttr(attrs: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(['"])(.*?)\\1`, 'i').exec(attrs)
  return match?.[2]
}

function coerceParameterValue(rawValue: string, attrs: string): unknown {
  const value = decodeEntities(rawValue.trim())
  const stringAttr = getAttr(attrs, 'string')?.toLowerCase()
  const typeAttr = getAttr(attrs, 'type')?.toLowerCase()
  const jsonAttr = getAttr(attrs, 'json')?.toLowerCase()
  if ((stringAttr === 'true' || typeAttr === 'string') && jsonAttr !== 'true') {
    return value
  }
  const shouldParse =
    stringAttr === 'false' ||
    jsonAttr === 'true' ||
    typeAttr === 'json' ||
    typeAttr === 'object' ||
    typeAttr === 'array' ||
    typeAttr === 'number' ||
    typeAttr === 'integer' ||
    typeAttr === 'boolean' ||
    /^[[{"]/.test(value)

  if (shouldParse) {
    try {
      return JSON.parse(value)
    } catch {
      if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value)
      if (/^(true|false)$/i.test(value)) return value.toLowerCase() === 'true'
      if (value === 'null') return null
    }
  }

  return value
}

function scanTagPairs(
  text: string,
  openPattern: RegExp,
  closePattern: RegExp,
): Array<{ start: number; end: number; attrs: string; body: string }> {
  const openRegex = new RegExp(openPattern.source, openPattern.flags)
  const closeRegex = new RegExp(closePattern.source, closePattern.flags)
  const blocks: Array<{ start: number; end: number; attrs: string; body: string }> = []
  let cursor = 0
  while (cursor < text.length) {
    openRegex.lastIndex = cursor
    const openMatch = openRegex.exec(text)
    if (!openMatch) break
    const bodyStart = openMatch.index + openMatch[0].length
    closeRegex.lastIndex = bodyStart
    const closeMatch = closeRegex.exec(text)
    if (!closeMatch) break
    const blockEnd = closeMatch.index + closeMatch[0].length
    blocks.push({
      start: openMatch.index,
      end: blockEnd,
      attrs: openMatch[1] ?? '',
      body: text.slice(bodyStart, closeMatch.index),
    })
    cursor = blockEnd
  }
  return blocks
}

function stripPairedBlocks(text: string, openPattern: RegExp, closePattern: RegExp): string {
  const blocks = scanTagPairs(text, openPattern, closePattern)
  if (blocks.length === 0) return text
  let result = ''
  let cursor = 0
  for (const block of blocks) {
    result += text.slice(cursor, block.start)
    cursor = block.end
  }
  result += text.slice(cursor)
  return result
}

const FORBIDDEN_ARG_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function parseInvokes(
  text: string,
  openInvoke: RegExp,
  closeInvoke: RegExp,
  openParam: RegExp,
  closeParam: RegExp,
  idOffset = 0,
): ToolCall[] {
  const toolCalls: ToolCall[] = []
  const now = Date.now()
  for (const invokeBlock of scanTagPairs(text, openInvoke, closeInvoke)) {
    const name = getAttr(invokeBlock.attrs, 'name')
    if (!name) continue

    const args: Record<string, unknown> = {}
    for (const paramBlock of scanTagPairs(invokeBlock.body, openParam, closeParam)) {
      const paramName = getAttr(paramBlock.attrs, 'name')
      if (!paramName || FORBIDDEN_ARG_KEYS.has(paramName)) continue
      Object.defineProperty(args, paramName, {
        value: coerceParameterValue(paramBlock.body, paramBlock.attrs),
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }

    toolCalls.push({
      id: `text_tool_${now}_${idOffset + toolCalls.length}`,
      name,
      arguments: args,
    })
  }

  return toolCalls
}

export function stripTextToolCallMarkup(
  text: string,
  options: { stripIncomplete?: boolean } = {},
): string {
  let cleaned = text
  for (let pass = 0; pass < 16; pass += 1) {
    const previous = cleaned
    for (const [openPattern, closePattern] of BLOCK_STRIP_PAIRS) {
      cleaned = stripPairedBlocks(cleaned, openPattern, closePattern)
    }
    for (const pattern of DSML_CLOSING_TAGS) {
      cleaned = cleaned.replace(pattern, '')
    }
    if (cleaned === previous) break
  }

  if (options.stripIncomplete) {
    const start = cleaned.search(TOOL_MARKUP_START)
    if (start >= 0) cleaned = cleaned.slice(0, start)
  }

  return cleaned.trim()
}

export function parseTextToolCalls(text: string): TextToolCallParseResult {
  const plainCalls = parseInvokes(
    text,
    PLAIN_OPEN_INVOKE,
    PLAIN_CLOSE_INVOKE,
    PLAIN_OPEN_PARAMETER,
    PLAIN_CLOSE_PARAMETER,
    0,
  )
  const dsmlCalls = parseInvokes(
    text,
    DSML_OPEN_INVOKE,
    DSML_CLOSE_INVOKE,
    DSML_OPEN_PARAMETER,
    DSML_CLOSE_PARAMETER,
    plainCalls.length,
  )
  const toolCalls = [...plainCalls, ...dsmlCalls]
  const containsToolMarkup = toolCalls.length > 0
    || TOOL_MARKUP_START.test(text)
    || DSML_CLOSING_TAGS.some(pattern => text.search(pattern) >= 0)

  return {
    toolCalls,
    cleanedText: stripTextToolCallMarkup(text),
    containsToolMarkup,
  }
}
