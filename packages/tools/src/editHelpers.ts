// ============================================================================
// 8-Stage Progressive Fuzzy Edit Engine & Typo Hint Helpers
// ----------------------------------------------------------------------------
// Cascade:
//   1. exact                       — exact substring match (supports replace_all)
//   2. line_number_prefix_stripped — strips `^\s*L?\d+(?::\s?|→)` prefixes
//   3. crlf_normalized             — LF <-> CRLF transparent matching
//   4. quote_normalized            — smart quote / dash / NBSP match + preserveQuoteStyle
//   5. escape_normalized           — unescapes over-escaped `\n`, `\t`, `\"`, `\'`, etc.
//   6. line_trimmed                — trailing-whitespace-tolerant line match
//   7. indentation_flexible        — block indent shift + auto-reindentation
//   8. block_anchor                — exact first/last anchor + middle similarity >= 0.8
//                                    (disabled when replace_all=true; rejects multi-match)
// ============================================================================

import { existsSync, readdirSync } from 'node:fs'
import { basename, dirname, extname, join, relative } from 'node:path'
import { shouldSkipWorkspaceTraversalEntry } from './workspacePathPolicy'

const LINE_NUMBER_ARROW = '\u2192'
const LEGACY_ARROW_PREFIX_RE = new RegExp(`^[ \\t]*\\d+${LINE_NUMBER_ARROW}`)
const ASCII_L_PREFIX_RE = /^[ \t]*L\d+:(?: ?|$)/
const ANY_LINE_PREFIX_RE = new RegExp(`^[ \\t]*L?\\d+(?:: ?|${LINE_NUMBER_ARROW})`)
const EMPTY_L_LINE_RE = /^[ \t]*L\d+:[ \t]*$/

export type EditMatchStage =
  | 'exact'
  | 'line_number_prefix_stripped'
  | 'crlf_normalized'
  | 'quote_normalized'
  | 'escape_normalized'
  | 'line_trimmed'
  | 'indentation_flexible'
  | 'block_anchor'

export type EditStepResult =
  | { content: string; replacements: number }
  | { error: string }

export type StagedEditStepResult =
  | { content: string; replacements: number; stage: EditMatchStage }
  | { error: string }

/**
 * Defensively strip `read_file` line-number prefixes (`L12: ` or legacy `   12→`)
 * from a snippet.
 *
 *  - Rejects non-string inputs with TypeError so invalid inputs never become deletions.
 *  - Only strips when EVERY non-empty line carries a consistent prefix, keeping
 *    legitimate arrows or labels in source code untouched.
 */
export function stripLineNumberPrefix(value: string): string {
  if (typeof value !== 'string') throw new TypeError('Edit content must be a string')
  if (!value) return value
  const lines = value.split('\n')
  const nonEmpty = lines.filter(l => l.trim().length > 0)
  if (nonEmpty.length === 0) return value

  if (nonEmpty.every(l => ASCII_L_PREFIX_RE.test(l))) {
    return lines
      .map(l => (EMPTY_L_LINE_RE.test(l) ? '' : l.replace(/^[ \t]*L\d+: ?/, '')))
      .join('\n')
  }

  if (value.includes(LINE_NUMBER_ARROW) && nonEmpty.every(l => LEGACY_ARROW_PREFIX_RE.test(l))) {
    return lines.map(l => l.replace(LEGACY_ARROW_PREFIX_RE, '')).join('\n')
  }

  return value
}

function stripAnyNumberedPrefixBlock(value: string): string | null {
  if (!value) return null
  const lines = value.split(/\r?\n/)
  const nonEmpty = lines.filter(l => l.trim().length > 0)
  if (nonEmpty.length === 0) return null
  if (!nonEmpty.every(l => ANY_LINE_PREFIX_RE.test(l) || EMPTY_L_LINE_RE.test(l))) {
    return null
  }
  const ending = value.includes('\r\n') ? '\r\n' : '\n'
  const stripped = lines
    .map(l => (EMPTY_L_LINE_RE.test(l) ? '' : l.replace(ANY_LINE_PREFIX_RE, '')))
    .join(ending)
  return stripped !== value ? stripped : null
}

/**
 * Normalize BMP smart quotes, typographic apostrophes, dashes, and non-breaking
 * spaces. Every replacement maps 1 UTF-16 code unit to 1 UTF-16 code unit so
 * string offsets remain 1:1 with the original source.
 */
export function normalizeEditUnicodePunctuation(value: string): string {
  return value
    .replace(/[\u201C\u201D\u201E\u201F\uFF02]/g, '"')
    .replace(/[\u2018\u2019\u201A\u201B\uFF07]/g, "'")
    .replace(/[\u2014\u2013\u2212\u2010\u2011\u2012\u2015]/g, '-')
    .replace(/[\u00A0\u202F\u2007]/g, ' ')
}

const PROSE_QUOTE_STYLE_EXTENSIONS = new Set(['.md', '.mdx', '.txt'])

function isProseQuoteStylePath(pathLabel?: string): boolean {
  if (!pathLabel) return true
  return PROSE_QUOTE_STYLE_EXTENSIONS.has(extname(pathLabel).toLowerCase())
}

/**
 * Preserve curly quote / typographic apostrophe style from `matchedOriginal`
 * when the model flattened curly quotes into straight ASCII quotes in `oldText`
 * and `newText`. When `pathLabel` is provided, only applies to prose/markdown
 * files (`.md`, `.mdx`, `.txt`) so straight quotes in source code are never mutated.
 */
export function preserveQuoteStyle(
  matchedOriginal: string,
  oldText: string,
  newText: string,
  pathLabel?: string,
): string {
  if (!newText || !matchedOriginal || !isProseQuoteStylePath(pathLabel)) return newText
  let out = newText

  // 1. Curly double quotes (“...”)
  const origHasCurlyDouble = /[\u201C\u201D]/.test(matchedOriginal)
  const oldFlattenedDouble = origHasCurlyDouble && !/[\u201C\u201D]/.test(oldText) && oldText.includes('"')
  if (oldFlattenedDouble && !/[\u201C\u201D]/.test(out) && out.includes('"')) {
    const doubleCount = (out.match(/"/g) || []).length
    if (doubleCount >= 2 && doubleCount % 2 === 0) {
      let open = true
      out = out.replace(/"/g, () => {
        const ch = open ? '\u201C' : '\u201D'
        open = !open
        return ch
      })
    }
  }

  // 2. Curly apostrophes inside words (e.g. don't -> don’t, Gen's -> Gen’s)
  const origHasCurlyApostrophe = /(?<=[A-Za-z0-9])\u2019(?=[A-Za-z0-9])/.test(matchedOriginal)
  const oldFlattenedApostrophe = origHasCurlyApostrophe
    && !/\u2019/.test(oldText)
    && /(?<=[A-Za-z0-9])'(?=[A-Za-z0-9])/.test(oldText)
  if (oldFlattenedApostrophe && !/\u2019/.test(out)) {
    out = out.replace(/(?<=[A-Za-z0-9])'(?=[A-Za-z0-9])/g, '\u2019')
  }

  // 3. Curly single quote pairs (‘...’)
  const origHasCurlySinglePair = /\u2018[^\u2019]*\u2019/.test(matchedOriginal)
  const oldFlattenedSinglePair = origHasCurlySinglePair && !/[\u2018\u2019]/.test(oldText) && oldText.includes("'")
  if (oldFlattenedSinglePair && !/[\u2018\u2019]/.test(out) && out.includes("'")) {
    const singleCount = (out.match(/'/g) || []).length
    if (singleCount >= 2 && singleCount % 2 === 0) {
      let open = true
      out = out.replace(/'/g, () => {
        const ch = open ? '\u2018' : '\u2019'
        open = !open
        return ch
      })
    }
  }

  return out
}

export function unescapeOverEscapedText(value: string): string {
  return value.replace(/\\(n|t|r|'|"|`|\\|\$)/g, (_match, ch: string) => {
    switch (ch) {
      case 'n': return '\n'
      case 't': return '\t'
      case 'r': return '\r'
      case "'": return "'"
      case '"': return '"'
      case '`': return '`'
      case '$': return '$'
      case '\\': return '\\'
      default: return _match
    }
  })
}

interface LfIndexMap {
  lfText: string
  toSourceOffset: Int32Array
}

function buildLfIndexMap(source: string): LfIndexMap {
  const offsets = new Int32Array(source.length + 1)
  const chars: string[] = []
  let lfPos = 0
  for (let i = 0; i < source.length; i += 1) {
    offsets[lfPos] = i
    if (source[i] === '\r' && source[i + 1] === '\n') {
      chars.push('\n')
      lfPos += 1
      i += 1
    } else {
      chars.push(source[i]!)
      lfPos += 1
    }
  }
  offsets[lfPos] = source.length
  return {
    lfText: chars.join(''),
    toSourceOffset: offsets.subarray(0, lfPos + 1),
  }
}

interface IndexedSourceLine {
  text: string
  ending: string
  startOffset: number
  textEndOffset: number
  fullEndOffset: number
}

function splitIndexedSourceLines(source: string): IndexedSourceLine[] {
  const lines: IndexedSourceLine[] = []
  let start = 0
  for (const match of source.matchAll(/\r\n|\r|\n/g)) {
    const idx = match.index!
    const ending = match[0]
    lines.push({
      text: source.slice(start, idx),
      ending,
      startOffset: start,
      textEndOffset: idx,
      fullEndOffset: idx + ending.length,
    })
    start = idx + ending.length
  }
  if (start < source.length || lines.length === 0) {
    lines.push({
      text: source.slice(start),
      ending: '',
      startOffset: start,
      textEndOffset: source.length,
      fullEndOffset: source.length,
    })
  }
  return lines
}

function detectDominantLineEnding(lines: readonly IndexedSourceLine[]): string {
  let crlf = 0
  let lf = 0
  for (const line of lines) {
    if (line.ending === '\r\n') crlf += 1
    else if (line.ending === '\n') lf += 1
  }
  if (crlf > 0 && crlf >= lf) return '\r\n'
  return '\n'
}

function stripSingleTrailingNewline(value: string): { body: string; trailingEnding: string } {
  if (value.endsWith('\r\n')) {
    return { body: value.slice(0, -2), trailingEnding: '\r\n' }
  }
  if (value.endsWith('\n') || value.endsWith('\r')) {
    return { body: value.slice(0, -1), trailingEnding: value.slice(-1) }
  }
  return { body: value, trailingEnding: '' }
}

function leadingWhitespace(line: string): string {
  const match = line.match(/^[ \t]*/)
  return match ? match[0] : ''
}

function extractRelativeIndentSignature(lines: readonly string[]): {
  baseIndent: string
  relativeLines: string[]
} | null {
  let minIndent: string | null = null
  for (const line of lines) {
    if (line.trim().length === 0) continue
    const ws = leadingWhitespace(line)
    if (minIndent === null) {
      minIndent = ws
    } else {
      let common = 0
      const maxLen = Math.min(minIndent.length, ws.length)
      while (common < maxLen && minIndent[common] === ws[common]) {
        common += 1
      }
      if (common < minIndent.length && common < ws.length) {
        return null
      }
      minIndent = minIndent.slice(0, common)
    }
  }
  const baseIndent = minIndent ?? ''
  const relativeLines = lines.map(line => {
    const trimmedEnd = normalizeEditUnicodePunctuation(line).trimEnd()
    if (trimmedEnd.length === 0) return ''
    return trimmedEnd.slice(baseIndent.length)
  })
  return { baseIndent, relativeLines }
}

function reindentReplacementLines(
  newBody: string,
  oldBaseIndent: string,
  actualBaseIndent: string,
  dominantEnding: string,
): string {
  if (oldBaseIndent === actualBaseIndent || newBody.length === 0) {
    return newBody.replace(/\r?\n/g, dominantEnding)
  }
  const rawNewLines = newBody.split(/\r?\n/)
  const bothSpaces = /^[ ]*$/.test(oldBaseIndent) && /^[ ]*$/.test(actualBaseIndent)
  const bothTabs = /^\t*$/.test(oldBaseIndent) && /^\t*$/.test(actualBaseIndent)

  const adjusted = rawNewLines.map(line => {
    if (line.trim().length === 0) return ''
    if (bothSpaces || bothTabs) {
      const unit = actualBaseIndent[0] || oldBaseIndent[0] || ' '
      let leadingCount = 0
      while (leadingCount < line.length && line[leadingCount] === unit) {
        leadingCount += 1
      }
      const delta = actualBaseIndent.length - oldBaseIndent.length
      const nextCount = Math.max(0, leadingCount + delta)
      return unit.repeat(nextCount) + line.slice(leadingCount)
    }
    if (line.startsWith(oldBaseIndent)) {
      return actualBaseIndent + line.slice(oldBaseIndent.length)
    }
    return actualBaseIndent + line
  })
  return adjusted.join(dominantEnding)
}

function countOverlappingOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let cursor = 0
  while ((cursor = haystack.indexOf(needle, cursor)) !== -1) {
    count += 1
    cursor += 1
  }
  return count
}

/**
 * Bounded Levenshtein edit distance (O(min(M, N)) space, early exit past maxDist).
 */
export function levenshteinDistance(a: string, b: string, maxDist = Infinity): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length

  const short = a.length <= b.length ? a : b
  const long = a.length <= b.length ? b : a
  const m = short.length
  const n = long.length

  let prev = new Int32Array(m + 1)
  let curr = new Int32Array(m + 1)
  for (let j = 0; j <= m; j += 1) prev[j] = j

  for (let i = 1; i <= n; i += 1) {
    curr[0] = i
    let rowMin = curr[0]
    const longCode = long.charCodeAt(i - 1)
    for (let j = 1; j <= m; j += 1) {
      const cost = short.charCodeAt(j - 1) === longCode ? 0 : 1
      const del = prev[j]! + 1
      const ins = curr[j - 1]! + 1
      const sub = prev[j - 1]! + cost
      const best = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub)
      curr[j] = best
      if (best < rowMin) rowMin = best
    }
    if (rowMin > maxDist) return maxDist + 1
    const tmp = prev
    prev = curr
    curr = tmp
  }

  return prev[m]!
}

function normalizedSimilarity(a: string, b: string): number {
  if (a === b) return 1
  const maxLen = Math.max(a.length, b.length)
  if (maxLen === 0) return 1
  const maxAllowedEdits = Math.floor(maxLen * 0.25) + 1
  const dist = levenshteinDistance(a, b, maxAllowedEdits)
  if (dist > maxAllowedEdits) return 0
  return 1 - dist / maxLen
}

function tryExactOrMultiReplace(
  source: string,
  needle: string,
  replacement: string,
  replaceAll: boolean,
  pathLabel: string,
  stage: EditMatchStage,
): StagedEditStepResult | null {
  const firstMatch = source.indexOf(needle)
  if (firstMatch < 0) return null
  if (!replaceAll) {
    const secondMatch = source.indexOf(needle, firstMatch + 1)
    if (secondMatch >= 0) {
      const count = countOverlappingOccurrences(source, needle)
      return {
        error: `found ${count} occurrences of old_string in ${pathLabel}. Either add more surrounding context to make the match unique, or pass replace_all=true.`,
      }
    }
    const updated = source.slice(0, firstMatch) + replacement + source.slice(firstMatch + needle.length)
    if (updated === source) {
      return { error: `old_string and new_string produce an identical result - no-op edit not allowed (${pathLabel})` }
    }
    return { content: updated, replacements: 1, stage }
  }
  const occurrenceCount = source.split(needle).length - 1
  const updated = source.split(needle).join(replacement)
  if (updated === source) {
    return { error: `old_string and new_string produce an identical result - no-op edit not allowed (${pathLabel})` }
  }
  return { content: updated, replacements: occurrenceCount, stage }
}

function charTrigramDice(a: string, b: string): number {
  if (a === b) return 1
  if (a.length < 3 || b.length < 3) return 0
  const gramsA = new Map<string, number>()
  for (let i = 0; i <= a.length - 3; i += 1) {
    const g = a.slice(i, i + 3)
    gramsA.set(g, (gramsA.get(g) ?? 0) + 1)
  }
  let shared = 0
  for (let i = 0; i <= b.length - 3; i += 1) {
    const g = b.slice(i, i + 3)
    const rem = gramsA.get(g) ?? 0
    if (rem > 0) {
      shared += 1
      gramsA.set(g, rem - 1)
    }
  }
  return (2 * shared) / ((a.length - 2) + (b.length - 2))
}

/**
 * Compute a compact, receipt-grade diagnostic hint when old_string misses:
 *  1. Checks whether new_string is already present in source (idempotent retry guard).
 *  2. Uses Line-Offset Consensus Voting + trigram fallback to locate the closest
 *     source region and emits compact `L1: ` numbered lines so the model can
 *     immediately issue a corrected edit without an extra read_file round-trip.
 */
export function computeEditMissHint(
  source: string,
  oldContent: string,
  newContent?: string,
  pathLabel = 'file',
): string {
  if (!source || !oldContent) return ''
  const hints: string[] = []

  if (newContent && newContent.trim().length >= 16) {
    const existingIdx = source.indexOf(newContent)
    if (existingIdx >= 0) {
      const lineNum = source.slice(0, existingIdx).split('\n').length
      hints.push(`Hint: new_string is already present in ${pathLabel} starting at line ${lineNum} (edit may already be applied).`)
    }
  }

  const sourceLines = source.replace(/\r\n?/g, '\n').split('\n')
  if (sourceLines.length === 0 || sourceLines.length > 25_000) {
    return hints.join('\n')
  }

  const oldLines = stripSingleTrailingNewline(oldContent).body.replace(/\r\n?/g, '\n').split('\n')
  const normSource = sourceLines.map(l => normalizeEditUnicodePunctuation(l).trim())
  const normOld = oldLines.map(l => normalizeEditUnicodePunctuation(l).trim())

  const inverted = new Map<string, number[]>()
  for (let i = 0; i < normSource.length; i += 1) {
    const key = normSource[i]!
    if (key.length < 4) continue
    let list = inverted.get(key)
    if (!list) {
      list = []
      inverted.set(key, list)
    }
    if (list.length <= 20) list.push(i)
  }

  const votes = new Map<number, number>()
  let meaningfulOldCount = 0
  for (let oldIdx = 0; oldIdx < normOld.length; oldIdx += 1) {
    const key = normOld[oldIdx]!
    if (key.length < 4) continue
    meaningfulOldCount += 1
    const postings = inverted.get(key)
    if (!postings || postings.length > 20) continue
    const weight = 1 + Math.min(2, key.length / 24)
    for (const srcIdx of postings) {
      const candidateStart = Math.max(0, srcIdx - oldIdx)
      votes.set(candidateStart, (votes.get(candidateStart) ?? 0) + weight)
    }
  }

  let bestStart = -1
  let bestScore = 0
  for (const [candidate, score] of votes) {
    if (score > bestScore) {
      bestScore = score
      bestStart = candidate
    }
  }

  if (bestStart < 0 && meaningfulOldCount > 0 && sourceLines.length <= 5_000) {
    const anchorIdx = normOld.findIndex(l => l.length >= 8)
    if (anchorIdx >= 0) {
      const anchor = normOld[anchorIdx]!
      let bestSim = 0.48
      for (let i = 0; i < normSource.length; i += 1) {
        const candidate = normSource[i]!
        if (candidate.length < 6) continue
        if (Math.abs(candidate.length - anchor.length) > Math.max(anchor.length, candidate.length) * 0.65) continue
        const sim = charTrigramDice(anchor, candidate)
        if (sim > bestSim) {
          bestSim = sim
          bestStart = Math.max(0, i - anchorIdx)
        }
      }
    }
  }

  if (bestStart >= 0) {
    const previewStart = Math.max(0, bestStart - 2)
    const previewEnd = Math.min(sourceLines.length, bestStart + Math.min(oldLines.length + 2, 12))
    const snippet: string[] = []
    for (let idx = previewStart; idx < previewEnd; idx += 1) {
      const raw = sourceLines[idx]!
      const clipped = raw.length > 180 ? `${raw.slice(0, 177)}...` : raw
      snippet.push(`L${idx + 1}: ${clipped}`)
    }
    if (snippet.length > 0) {
      hints.push(`Closest match in ${pathLabel} (lines ${previewStart + 1}-${previewEnd}):\n${snippet.join('\n')}`)
    }
  }

  return hints.join('\n')
}

/**
 * Execute the 8-stage progressive edit cascade and return the winning stage.
 */
export function applyEditWithStage(
  source: string,
  oldContent: string,
  newContent: string,
  replaceAll: boolean,
  pathLabel: string,
): StagedEditStepResult {
  if (typeof oldContent !== 'string' || oldContent.length === 0) {
    return { error: `old_string cannot be empty (${pathLabel})` }
  }
  if (typeof newContent !== 'string') {
    return { error: `new_string must be a string (${pathLabel})` }
  }
  if (oldContent === newContent) {
    return { error: `old_string and new_string are identical - no-op edit not allowed (${pathLabel})` }
  }

  // --------------------------------------------------------------------------
  // Stage 1: exact
  // --------------------------------------------------------------------------
  const stage1 = tryExactOrMultiReplace(source, oldContent, newContent, replaceAll, pathLabel, 'exact')
  if (stage1) return stage1

  // --------------------------------------------------------------------------
  // Stage 2: line_number_prefix_stripped (`^\s*L?\d+(?::\s?|→)`)
  // --------------------------------------------------------------------------
  let workingOld = oldContent
  let workingNew = newContent
  const strippedOld = stripAnyNumberedPrefixBlock(oldContent)
  if (strippedOld !== null && strippedOld.length > 0) {
    const strippedNew = stripAnyNumberedPrefixBlock(newContent)
    workingOld = strippedOld
    workingNew = strippedNew !== null ? strippedNew : newContent
    if (workingOld === workingNew) {
      return { error: `old_string and new_string are identical - no-op edit not allowed (${pathLabel})` }
    }
    const stage2 = tryExactOrMultiReplace(
      source,
      workingOld,
      workingNew,
      replaceAll,
      pathLabel,
      'line_number_prefix_stripped',
    )
    if (stage2) return stage2
  }

  const sourceLines = splitIndexedSourceLines(source)
  const dominantEnding = detectDominantLineEnding(sourceLines)
  const lfMap = buildLfIndexMap(source)
  const lfOld = workingOld.replace(/\r\n/g, '\n')
  const lfNew = workingNew.replace(/\r\n/g, '\n')

  // --------------------------------------------------------------------------
  // Stage 3: crlf_normalized
  // --------------------------------------------------------------------------
  if (lfMap.lfText !== source || lfOld !== workingOld || lfNew !== workingNew) {
    const firstLf = lfMap.lfText.indexOf(lfOld)
    if (firstLf >= 0) {
      if (replaceAll) {
        const formattedNew = lfNew.replace(/\n/g, dominantEnding)
        let count = 0
        let cursor = 0
        let out = ''
        let lastSrcPos = 0
        while (true) {
          const idx = lfMap.lfText.indexOf(lfOld, cursor)
          if (idx === -1) break
          const srcStart = lfMap.toSourceOffset[idx]!
          const srcEnd = lfMap.toSourceOffset[idx + lfOld.length]!
          out += source.slice(lastSrcPos, srcStart) + formattedNew
          lastSrcPos = srcEnd
          cursor = idx + lfOld.length
          count += 1
        }
        out += source.slice(lastSrcPos)
        if (out === source) {
          return { error: `old_string and new_string produce an identical result - no-op edit not allowed (${pathLabel})` }
        }
        return { content: out, replacements: count, stage: 'crlf_normalized' }
      }

      const secondLf = lfMap.lfText.indexOf(lfOld, firstLf + 1)
      if (secondLf >= 0) {
        const count = countOverlappingOccurrences(lfMap.lfText, lfOld)
        return {
          error: `found ${count} occurrences of old_string in ${pathLabel} (after CRLF normalization). Either add more surrounding context to make the match unique, or pass replace_all=true.`,
        }
      }
      const srcStart = lfMap.toSourceOffset[firstLf]!
      const srcEnd = lfMap.toSourceOffset[firstLf + lfOld.length]!
      const formattedNew = lfNew.replace(/\n/g, dominantEnding)
      const updated = source.slice(0, srcStart) + formattedNew + source.slice(srcEnd)
      if (updated === source) {
        return { error: `old_string and new_string produce an identical result - no-op edit not allowed (${pathLabel})` }
      }
      return { content: updated, replacements: 1, stage: 'crlf_normalized' }
    }
  }

  // Fuzzy stages 4..8 are strictly disabled when replace_all=true.
  if (replaceAll) {
    const missHint = computeEditMissHint(source, workingOld, workingNew, pathLabel)
    return {
      error: `old_string not found in ${pathLabel}. Match must be exact when replace_all=true.${missHint ? `\n${missHint}` : ''}`,
    }
  }

  // --------------------------------------------------------------------------
  // Stage 4: quote_normalized (with curly-quote style preservation!)
  // --------------------------------------------------------------------------
  const normLfOld = normalizeEditUnicodePunctuation(lfOld)
  const normLfSource = normalizeEditUnicodePunctuation(lfMap.lfText)
  if (
    (normLfOld !== lfOld || normLfSource !== lfMap.lfText)
    && normLfOld.length === lfOld.length
    && normLfSource.length === lfMap.lfText.length
  ) {
    const firstQuoteIdx = normLfSource.indexOf(normLfOld)
    if (firstQuoteIdx >= 0) {
      const secondQuoteIdx = normLfSource.indexOf(normLfOld, firstQuoteIdx + 1)
      if (secondQuoteIdx >= 0) {
        const count = countOverlappingOccurrences(normLfSource, normLfOld)
        return {
          error: `found ${count} occurrences of old_string in ${pathLabel} (after Unicode punctuation normalization). Add more surrounding context to make the match unique.`,
        }
      }
      const srcStart = lfMap.toSourceOffset[firstQuoteIdx]!
      const srcEnd = lfMap.toSourceOffset[firstQuoteIdx + lfOld.length]!
      const matchedOriginal = source.slice(srcStart, srcEnd)
      const quotePreservedNew = preserveQuoteStyle(matchedOriginal, lfOld, lfNew, pathLabel).replace(/\n/g, dominantEnding)
      const replaced = source.slice(0, srcStart) + quotePreservedNew + source.slice(srcEnd)
      if (replaced === source) {
        return { error: `old_string and new_string produce an identical result - no-op edit not allowed (${pathLabel})` }
      }
      return { content: replaced, replacements: 1, stage: 'quote_normalized' }
    }
  }

  // --------------------------------------------------------------------------
  // Stage 5: escape_normalized
  // --------------------------------------------------------------------------
  const unescapedOld = unescapeOverEscapedText(lfOld)
  if (unescapedOld !== lfOld && unescapedOld.length > 0) {
    const firstEscIdx = lfMap.lfText.indexOf(unescapedOld)
    if (firstEscIdx >= 0) {
      const secondEscIdx = lfMap.lfText.indexOf(unescapedOld, firstEscIdx + 1)
      if (secondEscIdx >= 0) {
        const count = countOverlappingOccurrences(lfMap.lfText, unescapedOld)
        return {
          error: `found ${count} occurrences of old_string in ${pathLabel} (after escape normalization). Add more surrounding context to make the match unique.`,
        }
      }
      const srcStart = lfMap.toSourceOffset[firstEscIdx]!
      const srcEnd = lfMap.toSourceOffset[firstEscIdx + unescapedOld.length]!
      const matchedOriginal = source.slice(srcStart, srcEnd)
      const shouldUnescapeNew = (!lfNew.includes('\n') && lfNew.includes('\\n'))
        || (lfOld.includes('\\"') && !matchedOriginal.includes('\\"') && lfNew.includes('\\"'))
        || (lfOld.includes("\\'") && !matchedOriginal.includes("\\'") && lfNew.includes("\\'"))
        || (lfOld.includes('\\t') && !matchedOriginal.includes('\\t') && lfNew.includes('\\t'))
      const effectiveNew = (shouldUnescapeNew ? unescapeOverEscapedText(lfNew) : lfNew)
        .replace(/\n/g, dominantEnding)
      const replaced = source.slice(0, srcStart) + effectiveNew + source.slice(srcEnd)
      if (replaced === source) {
        return { error: `old_string and new_string produce an identical result - no-op edit not allowed (${pathLabel})` }
      }
      return { content: replaced, replacements: 1, stage: 'escape_normalized' }
    }
  }

  // Line-aligned stages 6..8 require meaningful content
  if (workingOld.trim().length < 3) {
    const missHint = computeEditMissHint(source, workingOld, workingNew, pathLabel)
    return {
      error: `old_string not found in ${pathLabel}. Match must be unique.${missHint ? `\n${missHint}` : ''}`,
    }
  }

  const { body: oldBody, trailingEnding: oldTrailingEnding } = stripSingleTrailingNewline(lfOld)
  const oldLines = oldBody.split('\n')
  if (oldLines.length === 0 || oldLines.length > sourceLines.length) {
    const missHint = computeEditMissHint(source, workingOld, workingNew, pathLabel)
    return {
      error: `old_string not found in ${pathLabel}. Match must be unique.${missHint ? `\n${missHint}` : ''}`,
    }
  }
  const { body: newBody, trailingEnding: newTrailingEnding } = stripSingleTrailingNewline(lfNew)

  // --------------------------------------------------------------------------
  // Stage 6: line_trimmed (trailing-whitespace tolerant, exact leading indent)
  // --------------------------------------------------------------------------
  const normOldTrimEnd = oldLines.map(l => normalizeEditUnicodePunctuation(l).trimEnd())
  const stage6Matches: number[] = []
  for (let start = 0; start + oldLines.length <= sourceLines.length; start += 1) {
    if (oldTrailingEnding && sourceLines[start + oldLines.length - 1]!.ending === '') {
      continue
    }
    let ok = true
    for (let offset = 0; offset < oldLines.length; offset += 1) {
      if (normalizeEditUnicodePunctuation(sourceLines[start + offset]!.text).trimEnd() !== normOldTrimEnd[offset]) {
        ok = false
        break
      }
    }
    if (ok) stage6Matches.push(start)
  }

  if (stage6Matches.length > 1) {
    const lineNums = stage6Matches.slice(0, 6).map(idx => idx + 1).join(', ')
    return {
      error: `found ${stage6Matches.length} occurrences of old_string in ${pathLabel} (at lines ${lineNums}). Either add more surrounding context to make the match unique, or pass replace_all=true.`,
    }
  }
  if (stage6Matches.length === 1) {
    const start = stage6Matches[0]!
    const endLine = sourceLines[start + oldLines.length - 1]!
    const spanStart = sourceLines[start]!.startOffset
    const spanEnd = oldTrailingEnding ? endLine.fullEndOffset : endLine.textEndOffset
    const matchedOriginal = source.slice(spanStart, spanEnd)
    const styledBody = preserveQuoteStyle(matchedOriginal, oldBody, newBody, pathLabel)
    const formattedNew = workingNew.length === 0
      ? ''
      : styledBody.replace(/\n/g, dominantEnding) + (newTrailingEnding ? (endLine.ending || dominantEnding) : '')
    const replaced = source.slice(0, spanStart) + formattedNew + source.slice(spanEnd)
    if (replaced === source) {
      return { error: `old_string and new_string produce an identical result - no-op edit not allowed (${pathLabel})` }
    }
    return { content: replaced, replacements: 1, stage: 'line_trimmed' }
  }

  // --------------------------------------------------------------------------
  // Stage 7: indentation_flexible (leading/relative indent tolerant + reindent)
  // --------------------------------------------------------------------------
  const oldRel = extractRelativeIndentSignature(oldLines)
  const normOldTrimBoth = oldLines.map(l => normalizeEditUnicodePunctuation(l).trim())
  const relMatches: Array<{ start: number; actualBaseIndent: string }> = []
  const looseTrimMatches: Array<{ start: number; actualBaseIndent: string }> = []

  for (let start = 0; start + oldLines.length <= sourceLines.length; start += 1) {
    if (oldTrailingEnding && sourceLines[start + oldLines.length - 1]!.ending === '') {
      continue
    }
    let trimMatch = true
    for (let offset = 0; offset < oldLines.length; offset += 1) {
      if (normalizeEditUnicodePunctuation(sourceLines[start + offset]!.text).trim() !== normOldTrimBoth[offset]) {
        trimMatch = false
        break
      }
    }
    if (!trimMatch) continue

    const windowTexts = sourceLines.slice(start, start + oldLines.length).map(l => l.text)
    const winRel = extractRelativeIndentSignature(windowTexts)
    if (oldRel && winRel && winRel.relativeLines.every((rel, idx) => rel === oldRel.relativeLines[idx])) {
      relMatches.push({ start, actualBaseIndent: winRel.baseIndent })
    } else {
      const firstNonEmpty = windowTexts.find(l => l.trim().length > 0) ?? ''
      looseTrimMatches.push({ start, actualBaseIndent: leadingWhitespace(firstNonEmpty) })
    }
  }

  const stage7Candidates = relMatches.length > 0 ? relMatches : looseTrimMatches
  if (stage7Candidates.length > 1) {
    const lineNums = stage7Candidates.slice(0, 6).map(m => m.start + 1).join(', ')
    return {
      error: `found ${stage7Candidates.length} indentation-shifted occurrences of old_string in ${pathLabel} (at lines ${lineNums}). Add surrounding context lines (such as the enclosing function/class header) to disambiguate.`,
    }
  }
  if (stage7Candidates.length === 1) {
    const { start, actualBaseIndent } = stage7Candidates[0]!
    const endLine = sourceLines[start + oldLines.length - 1]!
    const spanStart = sourceLines[start]!.startOffset
    const spanEnd = oldTrailingEnding ? endLine.fullEndOffset : endLine.textEndOffset
    const matchedOriginal = source.slice(spanStart, spanEnd)
    const oldBaseIndent = oldRel
      ? oldRel.baseIndent
      : leadingWhitespace(oldLines.find(l => l.trim().length > 0) ?? '')
    const styledBody = preserveQuoteStyle(matchedOriginal, oldBody, newBody, pathLabel)
    const reindentedBody = reindentReplacementLines(styledBody, oldBaseIndent, actualBaseIndent, dominantEnding)
    const formattedNew = workingNew.length === 0
      ? ''
      : reindentedBody + (newTrailingEnding ? (endLine.ending || dominantEnding) : '')
    const replaced = source.slice(0, spanStart) + formattedNew + source.slice(spanEnd)
    if (replaced === source) {
      return { error: `old_string and new_string produce an identical result - no-op edit not allowed (${pathLabel})` }
    }
    return { content: replaced, replacements: 1, stage: 'indentation_flexible' }
  }

  // --------------------------------------------------------------------------
  // Stage 8: block_anchor (first/last line exact + middle similarity >= 0.8)
  // --------------------------------------------------------------------------
  if (oldLines.length >= 3) {
    const firstAnchor = normOldTrimBoth[0]!
    const lastAnchor = normOldTrimBoth[oldLines.length - 1]!
    if (firstAnchor.length > 0 && lastAnchor.length > 0 && (firstAnchor.length >= 2 || lastAnchor.length >= 2)) {
      const oldMidLines = normOldTrimBoth.slice(1, -1)
      const oldMiddleJoined = oldMidLines.join('\n')
      const minSpan = Math.max(3, oldLines.length - 2)
      const maxSpan = oldLines.length + 2
      const anchorMatches: Array<{ start: number; end: number; similarity: number }> = []

      for (let start = 0; start + minSpan <= sourceLines.length; start += 1) {
        if (normalizeEditUnicodePunctuation(sourceLines[start]!.text).trim() !== firstAnchor) continue
        const maxEnd = Math.min(sourceLines.length - 1, start + maxSpan - 1)
        for (let end = start + minSpan - 1; end <= maxEnd; end += 1) {
          if (oldTrailingEnding && sourceLines[end]!.ending === '') continue
          if (normalizeEditUnicodePunctuation(sourceLines[end]!.text).trim() !== lastAnchor) continue
          const srcMidLines = sourceLines
            .slice(start + 1, end)
            .map(l => normalizeEditUnicodePunctuation(l.text).trim())

          let sim: number
          if (srcMidLines.length === oldMidLines.length && oldMidLines.length > 0) {
            let sum = 0
            let minLineSim = 1
            for (let k = 0; k < oldMidLines.length; k += 1) {
              const lineSim = normalizedSimilarity(oldMidLines[k]!, srcMidLines[k]!)
              sum += lineSim
              if (lineSim < minLineSim) minLineSim = lineSim
            }
            sim = minLineSim < 0.5 ? 0 : sum / oldMidLines.length
          } else {
            sim = normalizedSimilarity(oldMiddleJoined, srcMidLines.join('\n'))
          }

          if (sim >= 0.8) {
            anchorMatches.push({ start, end, similarity: sim })
          }
        }
      }

      if (anchorMatches.length > 1) {
        const lineNums = anchorMatches.slice(0, 6).map(m => m.start + 1).join(', ')
        return {
          error: `found ${anchorMatches.length} ambiguous block-anchor occurrences of old_string in ${pathLabel} (at lines ${lineNums}). Add more surrounding context to disambiguate.`,
        }
      }
      if (anchorMatches.length === 1) {
        const { start, end } = anchorMatches[0]!
        const endLine = sourceLines[end]!
        const spanStart = sourceLines[start]!.startOffset
        const spanEnd = oldTrailingEnding ? endLine.fullEndOffset : endLine.textEndOffset
        const matchedOriginal = source.slice(spanStart, spanEnd)
        const actualBaseIndent = leadingWhitespace(sourceLines[start]!.text)
        const oldBaseIndent = leadingWhitespace(oldLines[0]!)
        const styledBody = preserveQuoteStyle(matchedOriginal, oldBody, newBody, pathLabel)
        const reindentedBody = reindentReplacementLines(styledBody, oldBaseIndent, actualBaseIndent, dominantEnding)
        const formattedNew = workingNew.length === 0
          ? ''
          : reindentedBody + (newTrailingEnding ? (endLine.ending || dominantEnding) : '')
        const replaced = source.slice(0, spanStart) + formattedNew + source.slice(spanEnd)
        if (replaced === source) {
          return { error: `old_string and new_string produce an identical result - no-op edit not allowed (${pathLabel})` }
        }
        return { content: replaced, replacements: 1, stage: 'block_anchor' }
      }
    }
  }

  const missHint = computeEditMissHint(source, workingOld, workingNew, pathLabel)
  return {
    error: `old_string not found in ${pathLabel}. Match must be unique.${missHint ? `\n${missHint}` : ''}`,
  }
}

/**
 * Apply a single targeted edit to a source string using the 8-stage progressive
 * edit cascade.
 */
export function applyEdit(
  source: string,
  oldContent: string,
  newContent: string,
  replaceAll: boolean,
  pathLabel: string,
): EditStepResult {
  const result = applyEditWithStage(source, oldContent, newContent, replaceAll, pathLabel)
  if ('error' in result) return result
  return { content: result.content, replacements: result.replacements }
}

function stripFileExtension(fileName: string): string {
  const ext = extname(fileName)
  return ext ? fileName.slice(0, -ext.length) : fileName
}

export const DEFAULT_CLOSEST_FILE_MAX_VISITED = 400
export const DEFAULT_CLOSEST_FILE_MAX_DEPTH = 3

/**
 * Search sibling/parent and shallow workspace directories (bounded to <= 400 entries
 * by default) for the closest stem or Levenshtein <= 3 filename candidate when
 * `read_file` or `edit_file` encounters ENOENT.
 */
export function findClosestWorkspaceFile(
  workspaceRoot: string,
  missingAbsOrRelPath: string,
  options?: {
    shouldSkipEntry?: (name: string) => boolean
    maxVisited?: number
    maxDepth?: number
  },
): string | undefined {
  if (!workspaceRoot || !missingAbsOrRelPath) return undefined
  const targetBase = basename(missingAbsOrRelPath)
  if (!targetBase || targetBase === '.' || targetBase === '..') return undefined

  const targetBaseLower = targetBase.toLowerCase()
  const targetStemLower = stripFileExtension(targetBase).toLowerCase()
  const maxAllowedDist = targetBaseLower.length <= 3 ? 1 : 3
  const maxVisited = Math.max(1, Math.min(options?.maxVisited ?? DEFAULT_CLOSEST_FILE_MAX_VISITED, DEFAULT_CLOSEST_FILE_MAX_VISITED))
  const maxDepth = Math.max(0, options?.maxDepth ?? DEFAULT_CLOSEST_FILE_MAX_DEPTH)
  const skip = options?.shouldSkipEntry ?? shouldSkipWorkspaceTraversalEntry

  const requestedRel = (missingAbsOrRelPath.startsWith(workspaceRoot)
    ? relative(workspaceRoot, missingAbsOrRelPath)
    : missingAbsOrRelPath
  ).replace(/\\/g, '/')
  const requestedDirRel = dirname(requestedRel).replace(/\\/g, '/')

  let bestRelPath: string | undefined
  let bestRank = Infinity

  const considerFile = (absFile: string): void => {
    const rel = relative(workspaceRoot, absFile).replace(/\\/g, '/')
    if (!rel || rel.startsWith('..')) return
    const candBase = basename(absFile)
    const candBaseLower = candBase.toLowerCase()
    const candStemLower = stripFileExtension(candBase).toLowerCase()
    const candDirRel = dirname(rel).replace(/\\/g, '/')
    const sameDir = candDirRel === requestedDirRel

    let score: number | undefined
    if (candBaseLower === targetBaseLower) {
      // Exact filename in another directory (or case-only difference in same dir)
      score = sameDir ? 0.05 : 0.2
    } else if (targetStemLower.length >= 2 && candStemLower === targetStemLower) {
      // Same stem, different extension (e.g. foo.js -> foo.ts)
      score = sameDir ? 0.3 : 0.8
    } else {
      const baseDist = levenshteinDistance(targetBaseLower, candBaseLower, maxAllowedDist)
      const stemDist = targetStemLower.length >= 3
        ? levenshteinDistance(targetStemLower, candStemLower, maxAllowedDist)
        : Infinity
      const minDist = Math.min(baseDist, stemDist + 0.25)
      if (minDist <= maxAllowedDist) {
        score = minDist + (sameDir ? 0 : 0.6)
      }
    }

    if (score === undefined) return
    // Tie-break by directory suffix similarity and shorter path
    const rank = score * 100 + (sameDir ? 0 : Math.min(20, rel.length * 0.1))
    if (rank < bestRank) {
      bestRank = rank
      bestRelPath = rel
    }
  }

  // 1. Check immediate sibling and parent directories first if inside workspaceRoot
  const missingAbs = missingAbsOrRelPath.startsWith(workspaceRoot)
    ? missingAbsOrRelPath
    : join(workspaceRoot, missingAbsOrRelPath)
  const parentDir = dirname(missingAbs)
  const nearDirs = [parentDir, dirname(parentDir)]
  const scannedDirs = new Set<string>()
  let visited = 0

  for (const dir of nearDirs) {
    if (visited >= maxVisited || scannedDirs.has(dir)) continue
    const relDir = relative(workspaceRoot, dir)
    if (relDir.startsWith('..') || !existsSync(dir)) continue
    scannedDirs.add(dir)
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (visited >= maxVisited) break
        if (entry.isSymbolicLink() || skip(entry.name)) continue
        visited += 1
        if (entry.isFile()) considerFile(join(dir, entry.name))
      }
    } catch {
      // Ignore unreadable directories
    }
  }

  // 2. Shallow, tightly bounded BFS across workspaceRoot
  const queue: Array<{ dir: string; depth: number }> = [{ dir: workspaceRoot, depth: 0 }]
  while (queue.length > 0 && visited < maxVisited) {
    const { dir: currentDir, depth } = queue.shift()!
    const alreadyScannedFiles = scannedDirs.has(currentDir)
    scannedDirs.add(currentDir)
    let entries
    try {
      entries = readdirSync(currentDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (visited >= maxVisited) break
      if (entry.isSymbolicLink() || skip(entry.name)) continue
      const fullPath = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          visited += 1
          queue.push({ dir: fullPath, depth: depth + 1 })
        }
      } else if (entry.isFile() && !alreadyScannedFiles) {
        visited += 1
        considerFile(fullPath)
      }
    }
  }

  return bestRelPath
}
