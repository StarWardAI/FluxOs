/**
 * Non-destructive tool_result compression & 50/50 Head+Tail preservation (`SPEC-20`).
 *
 * Design invariants:
 * - Zero middle keyword-selective deletion: never strip middle Python/Rust/Go/C++
 *   test assertions, compiler frames, or tracebacks based on JS syntax heuristics.
 * - Deterministic UTF-16 surrogate-safe, line-aligned 50% head + 50% tail budget
 *   with an explicit `\n\n[... omitted N chars (M lines) ...]\n\n` marker.
 * - `search_content` aggregation supports both `path:line: text` and `path:line\ntext`
 *   formats (`retrievalResults.ts`) and falls back to 50/50 head+tail when needed.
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
  method: 'skipped' | 'line_prune' | 'span_fold' | 'search_aggregate'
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
    case 'search_content':
    case 'grep':
      return searchAggregateCompress(output, options)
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

const METADATA_LINE_PREFIX_RE = /^(?:Scope:|Returned \d+|No results in this page\.|Capture started:|More captured results available\.|Results are incomplete\.|\[Text preview shortened)/
const INLINE_HIT_RE = /^([^\s:][^:\r\n]*?):(\d+):(.*)$/
const DOT_HIT_RE = /^([^\s·][^·\r\n]*?)\s*·\s*L(\d+)\b/
const MULTILINE_HIT_HEADER_RE = /^([^\s:][^:\r\n]*?):(\d+)$/
const URL_SCHEME_RE = /^(?:https?|ftp|file|ws|wss)$/i

function isLikelyPathToken(candidate: string): boolean {
  if (!candidate || URL_SCHEME_RE.test(candidate)) return false
  return candidate.includes('/') || candidate.includes('\\') || candidate.includes('.')
}

/**
 * Aggregates `search_content` results across both `path:line: text` and
 * `path:line\ntext` (`retrievalResults.ts`) formats, keeping up to K hits per file
 * and applying 50/50 head+tail preservation if the summary still exceeds `maxChars`.
 */
function searchAggregateCompress(text: string, options: CompressOptions): CompressionReport {
  const lines = text.split(/\r?\n/)
  const byFile = new Map<string, string[]>()
  const headerLines: string[] = []
  const footerLines: string[] = []
  let seenAnyHit = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (METADATA_LINE_PREFIX_RE.test(line)) {
      if (!seenAnyHit) headerLines.push(line)
      else footerLines.push(line)
      continue
    }

    const inlineMatch = INLINE_HIT_RE.exec(line)
    if (inlineMatch && isLikelyPathToken(inlineMatch[1]!)) {
      seenAnyHit = true
      const file = inlineMatch[1]!
      const list = byFile.get(file) ?? []
      list.push(line)
      byFile.set(file, list)
      continue
    }

    const dotMatch = DOT_HIT_RE.exec(line)
    if (dotMatch && isLikelyPathToken(dotMatch[1]!.trim())) {
      seenAnyHit = true
      const file = dotMatch[1]!.trim()
      const list = byFile.get(file) ?? []
      list.push(line)
      byFile.set(file, list)
      continue
    }

    const multiHeader = MULTILINE_HIT_HEADER_RE.exec(line)
    if (multiHeader && isLikelyPathToken(multiHeader[1]!) && i + 1 < lines.length) {
      seenAnyHit = true
      const file = multiHeader[1]!
      const blockLines = [line]
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1]!
        if (METADATA_LINE_PREFIX_RE.test(nextLine)) break
        const nextInline = INLINE_HIT_RE.exec(nextLine)
        if (nextInline && isLikelyPathToken(nextInline[1]!)) break
        const nextDot = DOT_HIT_RE.exec(nextLine)
        if (nextDot && isLikelyPathToken(nextDot[1]!.trim())) break
        const nextMulti = MULTILINE_HIT_HEADER_RE.exec(nextLine)
        if (nextMulti && isLikelyPathToken(nextMulti[1]!)) break
        blockLines.push(nextLine)
        i += 1
      }
      const list = byFile.get(file) ?? []
      list.push(blockLines.join('\n'))
      byFile.set(file, list)
      continue
    }

    if (!seenAnyHit) headerLines.push(line)
    else footerLines.push(line)
  }

  if (byFile.size === 0) {
    return headTailCompress(text, options, 'line_prune')
  }

  const maxPerFile = 3
  const keptBlocks: string[] = []
  const filesCount = byFile.size
  const hitsCount = Array.from(byFile.values()).reduce((sum, arr) => sum + arr.length, 0)
  keptBlocks.push(`<search_summary>${hitsCount} matches across ${filesCount} file${filesCount === 1 ? '' : 's'}</search_summary>`)
  if (headerLines.length > 0) {
    keptBlocks.push(...headerLines.filter(Boolean).slice(0, 2))
  }
  for (const [file, hits] of byFile) {
    keptBlocks.push(...hits.slice(0, maxPerFile))
    if (hits.length > maxPerFile) {
      const remaining = hits.length - maxPerFile
      keptBlocks.push(`  … ${remaining} more match${remaining === 1 ? '' : 'es'} in ${file}`)
    }
  }
  if (footerLines.length > 0) {
    keptBlocks.push(...footerLines.filter(Boolean).slice(-3))
  }

  let compressed = keptBlocks.join('\n')
  if (options.maxChars && compressed.length > options.maxChars) {
    compressed = truncateHeadTailUtf16(compressed, options.maxChars).text
  }
  if (compressed.length >= text.length && (!options.maxChars || text.length <= options.maxChars)) {
    return {
      compressed: text,
      originalLength: text.length,
      compressedLength: text.length,
      ratio: 1,
      method: 'skipped',
    }
  }
  return buildReport(text, compressed, 'search_aggregate')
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
