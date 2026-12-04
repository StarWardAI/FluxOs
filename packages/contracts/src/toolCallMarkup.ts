import type { ToolCall } from './agentTypes'

export interface TextToolCallParseResult {
  toolCalls: ToolCall[]
  cleanedText: string
  containsToolMarkup: boolean
}

// Orphan closing tags are presentation noise and never create tool calls.
const DSML_CLOSING_TAGS = [
  /<\s*\/\s*(?:[|｜]\s*){1,2}DSML\s*(?:[|｜]\s*){1,2}(?:function_calls|tool_calls|calls|invoke|parameter)\s*>/gi,
  /<\s*\/\s*(?:[|｜]\s*){1,2}DSML\b[^<>]*$/i,
]

const DSML_OPEN_INVOKE = /<\s*(?:[|｜]\s*){1,2}DSML\s*(?:[|｜]\s*){1,2}invoke\b([^>]*)>/gi
const DSML_CLOSE_INVOKE = /<\s*\/\s*(?:[|｜]\s*){1,2}DSML\s*(?:[|｜]\s*){1,2}invoke\s*>/gi
const DSML_OPEN_PARAMETER = /<\s*(?:[|｜]\s*){1,2}DSML\s*(?:[|｜]\s*){1,2}parameter\b([^>]*)>/gi
const DSML_CLOSE_PARAMETER = /<\s*\/\s*(?:[|｜]\s*){1,2}DSML\s*(?:[|｜]\s*){1,2}parameter\s*>/gi

const PLAIN_OPEN_INVOKE = /<\s*invoke\b([^>]*)>/gi
const PLAIN_CLOSE_INVOKE = /<\s*\/\s*invoke\s*>/gi
const PLAIN_OPEN_PARAMETER = /<\s*parameter\b([^>]*)>/gi
const PLAIN_CLOSE_PARAMETER = /<\s*\/\s*parameter\s*>/gi

const BLOCK_STRIP_PAIRS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/<\s*tool_calls\s*>/gi, /<\s*\/\s*tool_calls\s*>/gi],
  [PLAIN_OPEN_INVOKE, PLAIN_CLOSE_INVOKE],
  [/<\s*(?:[|｜]\s*){1,2}DSML\s*(?:[|｜]\s*){1,2}(?:function_calls|tool_calls)\s*>/gi, /<\s*\/\s*(?:[|｜]\s*){1,2}DSML\s*(?:[|｜]\s*){1,2}(?:function_calls|tool_calls)\s*>/gi],
  [DSML_OPEN_INVOKE, DSML_CLOSE_INVOKE],
  [/<\s*runtime_context\s*>/gi, /<\s*\/\s*runtime_context\s*>/gi],
  [/<\s*additional_instructions\s*>/gi, /<\s*\/\s*additional_instructions\s*>/gi],
  [/<\s*recent_files\s*>/gi, /<\s*\/\s*recent_files\s*>/gi],
]

const TOOL_MARKUP_START = /<\s*(?:tool_calls|invoke)\b|<\s*(?:[|｜]\s*){1,2}DSML\s*(?:[|｜]\s*){1,2}(?:function_calls|tool_calls|invoke)\b/i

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

/**
 * Mask Markdown fenced code blocks (``` / ~~~) and inline code spans (`...`)
 * with equal-length whitespace so literal tool-call examples discussed in prose
 * are never executed as synthetic tool invocations.
 */
function maskMarkdownCodeRanges(text: string): string {
  if (!text.includes('`') && !text.includes('~')) return text
  const chars = text.split('')
  let i = 0
  while (i < chars.length) {
    const ch = chars[i]
    // Check fenced code blocks at start of string or start of line (allowing up to 3 leading spaces)
    const atLineStart = i === 0 || chars[i - 1] === '\n'
    if (atLineStart) {
      let indent = i
      while (indent < chars.length && indent - i < 4 && chars[indent] === ' ') indent += 1
      const fenceChar = chars[indent]
      if (fenceChar === '`' || fenceChar === '~') {
        let fenceLen = 0
        while (indent + fenceLen < chars.length && chars[indent + fenceLen] === fenceChar) fenceLen += 1
        if (fenceLen >= 3) {
          // Find end of opening fence line
          let cursor = indent + fenceLen
          while (cursor < chars.length && chars[cursor] !== '\n') cursor += 1
          let closeEnd = chars.length
          let linePos = cursor + 1
          while (linePos < chars.length) {
            let closeIndent = linePos
            while (closeIndent < chars.length && closeIndent - linePos < 4 && chars[closeIndent] === ' ') closeIndent += 1
            let closeTicks = 0
            while (closeIndent + closeTicks < chars.length && chars[closeIndent + closeTicks] === fenceChar) closeTicks += 1
            if (closeTicks >= fenceLen) {
              let trail = closeIndent + closeTicks
              while (trail < chars.length && (chars[trail] === ' ' || chars[trail] === '\t' || chars[trail] === '\r')) trail += 1
              if (trail >= chars.length || chars[trail] === '\n') {
                closeEnd = trail
                break
              }
            }
            while (linePos < chars.length && chars[linePos] !== '\n') linePos += 1
            linePos += 1
          }
          for (let k = i; k < closeEnd; k += 1) {
            if (chars[k] !== '\n') chars[k] = ' '
          }
          i = closeEnd
          continue
        }
      }
    }

    // Inline code spans `...` (single line or paragraph-bounded, not crossing blank lines)
    if (ch === '`') {
      let tickLen = 0
      while (i + tickLen < chars.length && chars[i + tickLen] === '`') tickLen += 1
      let closePos = -1
      let cursor = i + tickLen
      while (cursor < chars.length) {
        if (chars[cursor] === '\n' && chars[cursor + 1] === '\n') break
        if (chars[cursor] === '`') {
          let run = 0
          while (cursor + run < chars.length && chars[cursor + run] === '`') run += 1
          if (run === tickLen) {
            closePos = cursor + run
            break
          }
          cursor += run
          continue
        }
        cursor += 1
      }
      if (closePos > i) {
        for (let k = i; k < closePos; k += 1) {
          if (chars[k] !== '\n') chars[k] = ' '
        }
        i = closePos
        continue
      }
      i += tickLen
      continue
    }

    i += 1
  }
  return chars.join('')
}

function parseInvokesFromMasked(
  rawText: string,
  maskedText: string,
  openInvoke: RegExp,
  closeInvoke: RegExp,
  openParam: RegExp,
  closeParam: RegExp,
  idOffset = 0,
): { calls: ToolCall[]; spans: Array<{ start: number; end: number }> } {
  const toolCalls: ToolCall[] = []
  const spans: Array<{ start: number; end: number }> = []
  const now = Date.now()
  for (const invokeBlock of scanTagPairs(maskedText, openInvoke, closeInvoke)) {
    const rawOpen = rawText.slice(invokeBlock.start, invokeBlock.end)
    const rawBlocks = scanTagPairs(rawOpen, openInvoke, closeInvoke)
    const target = rawBlocks[0]
    if (!target) continue
    const name = getAttr(target.attrs, 'name')
    if (!name) continue

    const args: Record<string, unknown> = {}
    for (const paramBlock of scanTagPairs(target.body, openParam, closeParam)) {
      const paramName = getAttr(paramBlock.attrs, 'name')
      if (!paramName || FORBIDDEN_ARG_KEYS.has(paramName)) continue
      Object.defineProperty(args, paramName, {
        value: coerceParameterValue(paramBlock.body, paramBlock.attrs),
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }

    spans.push({ start: invokeBlock.start, end: invokeBlock.end })
    toolCalls.push({
      id: `text_tool_${now}_${idOffset + toolCalls.length}`,
      name,
      arguments: args,
    })
  }

  return { calls: toolCalls, spans }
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
  const masked = maskMarkdownCodeRanges(text)
  const plain = parseInvokesFromMasked(
    text,
    masked,
    PLAIN_OPEN_INVOKE,
    PLAIN_CLOSE_INVOKE,
    PLAIN_OPEN_PARAMETER,
    PLAIN_CLOSE_PARAMETER,
    0,
  )
  const dsml = parseInvokesFromMasked(
    text,
    masked,
    DSML_OPEN_INVOKE,
    DSML_CLOSE_INVOKE,
    DSML_OPEN_PARAMETER,
    DSML_CLOSE_PARAMETER,
    plain.calls.length,
  )
  const toolCalls = [...plain.calls, ...dsml.calls]
  const containsToolMarkup = toolCalls.length > 0
    || TOOL_MARKUP_START.test(masked)
    || DSML_CLOSING_TAGS.some(pattern => masked.search(pattern) >= 0)

  return {
    toolCalls,
    cleanedText: containsToolMarkup ? stripTextToolCallMarkup(text) : text.trim(),
    containsToolMarkup,
  }
}
