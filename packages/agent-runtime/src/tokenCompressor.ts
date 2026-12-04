/**
 * Non-destructive tool_result compression & 50/50 Head+Tail preservation.
 *
 * Design invariants:
 * - Zero middle keyword-selective deletion: never strip middle Python/Rust/Go/C++
 *   test assertions, compiler frames, or tracebacks based on JS syntax heuristics.
 * - Deterministic UTF-16 surrogate-safe, line-aligned 50% head + 50% tail budget
 *   with an explicit `\n\n[... omitted N chars (M lines) ...]\n\n` marker.
 */

const MIN_TEXT_FOR_COMPRESSION = 800

export interface CompressOptions {
  /** Target retention ratio (0-1) when `maxChars` is not explicitly provided. Defaults to 0.5. */
  targetRatio?: number
  /** Kept for caller compatibility. */
  headTailKeep?: number
  /** Maximum UTF-16 character length allowed for the compressed output. */
  maxChars?: number
}

export interface CompressionReport {
  compressed: string
  originalLength: number
  compressedLength: number
  ratio: number
  method: 'skipped' | 'line_prune' | 'span_fold'
}

export interface HeadTailTruncationResult {
  text: string
  omittedChars: number
  omittedLines: number
  truncated: boolean
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Adjusts an exclusive end index backwards if it would split a UTF-16 surrogate pair. */
export function safeUtf16PrefixEnd(text: string, rawEnd: number): number {
  let end = Math.max(0, Math.min(text.length, Math.floor(rawEnd)))
  if (end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1
  }
  return end
}

/** Adjusts an inclusive start index forwards if it would split a UTF-16 surrogate pair. */
export function safeUtf16SuffixStart(text: string, rawStart: number): number {
  let start = Math.max(0, Math.min(text.length, Math.floor(rawStart)))
  if (start > 0 && start < text.length && isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start))) {
    start += 1
  }
  return start
}

function countOmittedLines(text: string, headEnd: number, tailStart: number): number {
  const omittedSlice = text.slice(headEnd, tailStart)
  if (!omittedSlice.includes('\n')) return 0
  let inner = omittedSlice
  if (headEnd > 0 && inner.startsWith('\r\n')) inner = inner.slice(2)
  else if (headEnd > 0 && inner.startsWith('\n')) inner = inner.slice(1)
  if (tailStart < text.length && inner.endsWith('\r\n')) inner = inner.slice(0, -2)
  else if (tailStart < text.length && inner.endsWith('\n')) inner = inner.slice(0, -1)
  if (inner.length === 0) return 0
  let lines = 1
  for (let i = 0; i < inner.length; i += 1) {
    if (inner.charCodeAt(i) === 10) lines += 1
  }
  return lines
}

/**
 * Deterministic UTF-16 surrogate-safe, line-aligned 50% head + 50% tail truncation.
 */
export function truncateHeadTailUtf16(text: string, maxChars: number): HeadTailTruncationResult {
  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    return { text: '', omittedChars: text.length, omittedLines: text ? text.split(/\r?\n/).length : 0, truncated: text.length > 0 }
  }
  if (text.length <= maxChars) {
    return { text, omittedChars: 0, omittedLines: 0, truncated: false }
  }

  const markerReserve = 64
  if (maxChars <= markerReserve + 4) {
    const end = safeUtf16PrefixEnd(text, maxChars)
    const sliced = text.slice(0, end)
    return {
      text: sliced,
      omittedChars: text.length - sliced.length,
      omittedLines: countOmittedLines(text, end, text.length),
      truncated: true,
    }
  }

  const contentBudget = Math.max(2, maxChars - markerReserve)
  const headBudget = Math.floor(contentBudget / 2)
  const tailBudget = contentBudget - headBudget

  // Prefer cutting cleanly at a line boundary within the outer half of each budget
  let headEnd = safeUtf16PrefixEnd(text, headBudget)
  const lastNewline = text.lastIndexOf('\n', headEnd)
  if (lastNewline >= Math.floor(headBudget * 0.5)) {
    headEnd = lastNewline > 0 && text.charCodeAt(lastNewline - 1) === 13 ? lastNewline - 1 : lastNewline
  }

  const rawTailStart = Math.max(headEnd + 1, text.length - tailBudget)
  let tailStart = safeUtf16SuffixStart(text, rawTailStart)
  const firstNewline = text.indexOf('\n', tailStart)
  if (firstNewline !== -1 && firstNewline + 1 < text.length && firstNewline - tailStart <= Math.floor(tailBudget * 0.5)) {
    tailStart = firstNewline + 1
  }

  if (tailStart <= headEnd) {
    return { text, omittedChars: 0, omittedLines: 0, truncated: false }
  }

  const omittedChars = tailStart - headEnd
  const omittedLines = countOmittedLines(text, headEnd, tailStart)
  const marker = `\n\n[... omitted ${omittedChars} chars (${omittedLines} lines) ...]\n\n`
  let combined = `${text.slice(0, headEnd)}${marker}${text.slice(tailStart)}`

  // Guarantee strict adherence to maxChars even when numbers have many digits
  if (combined.length > maxChars) {
    const overflow = combined.length - maxChars
    const trimmedHeadEnd = safeUtf16PrefixEnd(text, Math.max(1, headEnd - overflow))
    const finalOmittedChars = tailStart - trimmedHeadEnd
    const finalOmittedLines = countOmittedLines(text, trimmedHeadEnd, tailStart)
    const finalMarker = `\n\n[... omitted ${finalOmittedChars} chars (${finalOmittedLines} lines) ...]\n\n`
    combined = `${text.slice(0, trimmedHeadEnd)}${finalMarker}${text.slice(tailStart)}`
    return {
      text: combined,
      omittedChars: finalOmittedChars,
      omittedLines: finalOmittedLines,
      truncated: true,
    }
  }

  return {
    text: combined,
    omittedChars,
    omittedLines,
    truncated: true,
  }
}

export function compressToolResult(
  toolName: string,
  output: string,
  options: CompressOptions = {},
): CompressionReport {
  if (!output) {
    return { compressed: output, originalLength: 0, compressedLength: 0, ratio: 1, method: 'skipped' }
  }
  if (output.length < MIN_TEXT_FOR_COMPRESSION) {
    return {
      compressed: output,
      originalLength: output.length,
      compressedLength: output.length,
      ratio: 1,
      method: 'skipped',
    }
  }
  if (options.maxChars !== undefined && output.length <= options.maxChars) {
    return {
      compressed: output,
      originalLength: output.length,
      compressedLength: output.length,
      ratio: 1,
      method: 'skipped',
    }
  }

  switch (toolName) {
    case 'read_file':
    case 'read_file_range':
      return headTailCompress(output, options, 'span_fold')
    default:
      return headTailCompress(output, options, 'line_prune')
  }
}

function resolveCharBudget(textLength: number, options: CompressOptions): number {
  if (typeof options.maxChars === 'number' && Number.isFinite(options.maxChars) && options.maxChars > 0) {
    return Math.floor(options.maxChars)
  }
  const ratio = options.targetRatio ?? 0.5
  return Math.max(400, Math.floor(textLength * ratio))
}

function headTailCompress(
  text: string,
  options: CompressOptions,
  method: 'line_prune' | 'span_fold',
): CompressionReport {
  const budget = resolveCharBudget(text.length, options)
  const truncated = truncateHeadTailUtf16(text, budget)
  if (!truncated.truncated) {
    return {
      compressed: text,
      originalLength: text.length,
      compressedLength: text.length,
      ratio: 1,
      method: 'skipped',
    }
  }
  return buildReport(text, truncated.text, method)
}

function buildReport(
  original: string,
  compressed: string,
  method: CompressionReport['method'],
): CompressionReport {
  const originalLength = original.length
  const compressedLength = compressed.length
  const ratio = originalLength === 0 ? 1 : compressedLength / originalLength
  return {
    compressed,
    originalLength,
    compressedLength,
    ratio,
    method,
  }
}
