import { computeEditMissHint } from './editHelpers'

export type ApplyPatchOperation =
  | {
      kind: 'add'
      path: string
      content: string
    }
  | {
      kind: 'delete'
      path: string
    }
  | {
      kind: 'update'
      path: string
      moveTo?: string
      hunks: ApplyPatchHunk[]
    }

export interface ApplyPatchHunk {
  header: string
  lines: string[]
  endOfFile?: boolean
}

export const MAX_APPLY_PATCH_CHARS = 1_000_000
export const MAX_APPLY_PATCH_OPERATIONS = 200
export const MAX_APPLY_PATCH_HUNKS = 1_000
export const MAX_APPLY_PATCH_LINE_CHARS = 256_000

function stripLenientOuterHeredoc(rawLines: string[]): string[] {
  if (rawLines.length < 3 || rawLines[0] === '*** Begin Patch') {
    return rawLines
  }
  const firstLine = rawLines[0] ?? ''
  const heredocMatch = firstLine.match(
    /^(?:(?:cat|apply_patch|applypatch)\s+)?<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_]+))\s*$/,
  )
  if (!heredocMatch) {
    return rawLines
  }
  const delimiter = heredocMatch[1] || heredocMatch[2] || heredocMatch[3]
  const lastLine = rawLines[rawLines.length - 1] ?? ''
  if (!delimiter || lastLine.trim() !== delimiter) {
    return rawLines
  }
  const inner = rawLines.slice(1, -1)
  if (inner.length > 0 && inner[inner.length - 1] === '') {
    inner.pop()
  }
  return inner
}

export function parseApplyPatch(source: string): ApplyPatchOperation[] {
  if (typeof source !== 'string' || source.trim().length === 0) {
    throw new Error('Patch must be a non-empty string')
  }
  if (source.length > MAX_APPLY_PATCH_CHARS) {
    throw new Error(`Patch exceeds the ${MAX_APPLY_PATCH_CHARS.toLocaleString()} character limit`)
  }

  let lines = source.replace(/\r\n?/g, '\n').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  lines = stripLenientOuterHeredoc(lines)
  if (lines[0] !== '*** Begin Patch') {
    throw new Error("Patch must start with '*** Begin Patch'")
  }
  if (lines[lines.length - 1] === '') lines.pop()
  if (lines[lines.length - 1] !== '*** End Patch') {
    throw new Error("Patch must end with '*** End Patch'")
  }

  const operations: ApplyPatchOperation[] = []
  const seenPaths = new Set<string>()
  let index = 1
  while (index < lines.length - 1) {
    if (operations.length >= MAX_APPLY_PATCH_OPERATIONS) {
      throw new Error(`Patch exceeds the ${MAX_APPLY_PATCH_OPERATIONS} file operation limit`)
    }
    const header = lines[index]
    const match = header.match(/^\*\*\* (Add|Delete|Update) File: (.+)$/)
    if (!match) throw new Error(`Invalid patch header on line ${index + 1}: ${header || '(empty)'}`)

    const kind = match[1].toLowerCase() as 'add' | 'delete' | 'update'
    const path = match[2]
    if (!path.trim()) throw new Error(`Patch path is empty on line ${index + 1}`)
    // Only literal duplicates are parser errors. Native path identity belongs
    // to the executor that owns the target filesystem.
    const pathKey = path
    if (seenPaths.has(pathKey)) throw new Error(`Patch contains duplicate file path: ${path}`)
    seenPaths.add(pathKey)
    index += 1

    if (kind === 'add') {
      const contentLines: string[] = []
      while (index < lines.length - 1 && !isFileHeader(lines[index])) {
        const line = lines[index]
        if (line.length > MAX_APPLY_PATCH_LINE_CHARS) {
          throw new Error(`Patch line ${index + 1} exceeds the ${MAX_APPLY_PATCH_LINE_CHARS.toLocaleString()} character limit`)
        }
        if (!line.startsWith('+')) {
          throw new Error(`Add file content must use '+' prefixes on line ${index + 1}`)
        }
        contentLines.push(line.slice(1))
        index += 1
      }
      operations.push({ kind, path, content: contentLines.map(line => `${line}\n`).join('') })
      continue
    }

    if (kind === 'delete') {
      if (index < lines.length - 1 && !isFileHeader(lines[index])) {
        throw new Error(`Delete file entry cannot contain content on line ${index + 1}`)
      }
      operations.push({ kind, path })
      continue
    }

    let moveTo: string | undefined
    if (index < lines.length - 1 && lines[index].startsWith('*** Move to: ')) {
      moveTo = lines[index].slice('*** Move to: '.length)
      if (!moveTo.trim()) throw new Error(`Move destination is empty on line ${index + 1}`)
      index += 1
    }

    const hunks: ApplyPatchHunk[] = []
    while (index < lines.length - 1 && !isFileHeader(lines[index])) {
      const hunkHeader = lines[index]
      const location = parseHunkLocation(hunkHeader)
      index += 1
      const hunkLines: string[] = []
      let endOfFile = false
      while (index < lines.length - 1 && !isFileHeader(lines[index]) && !lines[index].startsWith('@@')) {
        const line = lines[index]
        if (line === '*** End of File') {
          endOfFile = true
          index += 1
          if (index < lines.length - 1 && !isFileHeader(lines[index])) {
            throw new Error(`End of File must be the final marker for '${path}'`)
          }
          break
        }
        if (line.length > MAX_APPLY_PATCH_LINE_CHARS) {
          throw new Error(`Patch line ${index + 1} exceeds the ${MAX_APPLY_PATCH_LINE_CHARS.toLocaleString()} character limit`)
        }
        if (!line.startsWith(' ') && !line.startsWith('+') && !line.startsWith('-')) {
          throw new Error(`Invalid patch line on line ${index + 1}: ${line || '(empty)'}`)
        }
        hunkLines.push(line)
        index += 1
      }
      const anchorOnly = location.kind === 'anchor' && hunkLines.length === 0 && !endOfFile
      if (!anchorOnly && !hunkLines.some(line => line.startsWith('+') || line.startsWith('-'))) {
        throw new Error(`Update hunk on line ${index} must contain an addition or deletion`)
      }
      if (hunks.length >= MAX_APPLY_PATCH_HUNKS) {
        throw new Error(`Patch exceeds the ${MAX_APPLY_PATCH_HUNKS.toLocaleString()} hunk limit`)
      }
      hunks.push({ header: hunkHeader, lines: hunkLines, ...(endOfFile ? { endOfFile: true } : {}) })
    }
    if (hunks.length === 0) throw new Error(`Update file '${path}' has no hunks`)
    if (!hunks.some(hunk => hunk.lines.some(line => line.startsWith('+') || line.startsWith('-')))) {
      throw new Error(`Update file '${path}' must contain an addition or deletion`)
    }
    operations.push({ kind, path, ...(moveTo ? { moveTo } : {}), hunks })
  }

  if (operations.length === 0) throw new Error('Patch contains no file operations')
  return operations
}

export function applyPatchHunks(original: string, hunks: ApplyPatchHunk[], path: string): string {
  const sourceLines = splitSourceLines(original)
  const lines = sourceLines.map(line => line.text)
  const result: SourceLine[] = []
  const preferredEnding = detectDominantEnding(sourceLines)
  let cursor = 0
  let copiedUntil = 0

  for (const hunk of hunks) {
    const cleanHunkLines = hunk.lines.map(line => line.replace(/\r$/, ''))
    const oldLines = cleanHunkLines
      .filter(line => line.startsWith(' ') || line.startsWith('-'))
      .map(line => line.slice(1))
    const newLines = cleanHunkLines
      .filter(line => line.startsWith(' ') || line.startsWith('+'))
      .map(line => line.slice(1))
    const location = parseHunkLocation(hunk.header)
    let anchorMatch: { start: number; passIndex: number } | undefined
    if (location.kind === 'anchor') {
      anchorMatch = findUniqueSequence(lines, [location.text], path, `anchor '${location.text}'`, cursor)
      cursor = anchorMatch.start + 1
      if (cleanHunkLines.length === 0) continue
    }

    let start: number
    let matchedPass = 0
    if (location.kind === 'line') {
      start = location.start
      if (location.oldCount !== oldLines.length || location.newCount !== newLines.length) {
        throw new Error(`Patch hunk line count does not match ${hunk.header} in ${path}`)
      }
      const pass = matchesAtProgressive(lines, oldLines, start)
      if (start < cursor || start > lines.length || pass < 0) {
        throw new Error(`Patch location does not match ${hunk.header} in ${path}`)
      }
      matchedPass = pass
    } else if (hunk.endOfFile) {
      start = lines.length - oldLines.length
      const pass = matchesAtProgressive(lines, oldLines, start)
      if (start < cursor || pass < 0) {
        throw new Error(`Failed to find expected lines at end of file in ${path}`)
      }
      matchedPass = pass
    } else if (oldLines.length === 0) {
      // Codex's unlocated pure additions append. Explicit numeric locations
      // remain available for insertion before a specific original source line.
      start = lines.length
      matchedPass = anchorMatch ? anchorMatch.passIndex : 0
    } else if (location.kind === 'anchor') {
      const adjPass = matchesAtProgressive(lines, oldLines, cursor)
      if (adjPass >= 0) {
        // The unique anchor and adjacent context form one exact location, even
        // when the same body appears in a later declaration.
        start = cursor
        matchedPass = adjPass
      } else {
        const seq = findUniqueSequence(lines, oldLines, path, hunk.header, cursor)
        start = seq.start
        matchedPass = seq.passIndex
      }
    } else {
      const seq = findUniqueSequence(lines, oldLines, path, hunk.header, cursor)
      start = seq.start
      matchedPass = seq.passIndex
    }
    if (hunk.endOfFile && start + oldLines.length !== lines.length) {
      throw new Error(`Patch location is not at end of file in ${path}`)
    }
    const addedRawLines = cleanHunkLines
      .filter(line => line.startsWith('+'))
      .map(line => line.slice(1))
    const indentShift =
      matchedPass >= 2
        ? computeUniformIndentShift(
            lines,
            start,
            oldLines,
            addedRawLines,
            location.kind === 'anchor' && anchorMatch !== undefined
              ? { actualLine: lines[anchorMatch.start]!, patternLine: location.text }
              : undefined,
          )
        : { char: ' ' as const, delta: 0 }
    for (let index = copiedUntil; index < start; index += 1) result.push(sourceLines[index])
    let sourceIndex = start
    let removed = 0
    let added: string[] = []
    const flushChange = () => {
      if (removed === 0 && added.length === 0) return
      const fallbackEnding = removed > 0
        ? (sourceLines[sourceIndex + removed - 1]?.ending || preferredEnding)
        : (sourceLines[sourceIndex - 1]?.ending || sourceLines[sourceIndex]?.ending || preferredEnding)
      const generated = added.map((text, idx) => ({
        text,
        ending: idx < removed
          ? (sourceLines[sourceIndex + idx]?.ending || fallbackEnding)
          : fallbackEnding,
      }))
      if (generated.length > 0 && sourceIndex + removed === sourceLines.length && sourceLines.length > 0) {
        generated[generated.length - 1].ending = sourceLines[sourceLines.length - 1].ending
      }
      for (const line of generated) result.push(line)
      sourceIndex += removed
      removed = 0
      added = []
    }
    for (const line of cleanHunkLines) {
      if (line.startsWith(' ')) {
        flushChange()
        result.push(sourceLines[sourceIndex++])
      } else if (line.startsWith('-')) removed += 1
      else if (line.startsWith('+')) added.push(shiftAddedLineIndent(line.slice(1), indentShift))
    }
    flushChange()
    copiedUntil = start + oldLines.length
    cursor = copiedUntil
  }

  for (let index = copiedUntil; index < lines.length; index += 1) result.push(sourceLines[index])
  // An unterminated original last line needs a separator only if an append
  // moved it into the interior. The resulting last line keeps its convention.
  return result.map((line, index) => line.text + (line.ending || (index < result.length - 1 ? preferredEnding : ''))).join('')
}

function isFileHeader(line: string): boolean {
  return /^\*\*\* (?:Add|Delete|Update) File: /.test(line) || line === '*** End Patch'
}

interface SourceLine { text: string; ending: string }

function splitSourceLines(content: string): SourceLine[] {
  const lines: SourceLine[] = []
  let start = 0
  for (const match of content.matchAll(/\r\n|\r|\n/g)) {
    lines.push({ text: content.slice(start, match.index), ending: match[0] })
    start = match.index + match[0].length
  }
  if (start < content.length) lines.push({ text: content.slice(start), ending: '' })
  return lines
}

function detectDominantEnding(sourceLines: SourceLine[]): string {
  let crlfCount = 0
  let lfCount = 0
  for (const line of sourceLines) {
    if (line.ending === '\r\n') crlfCount += 1
    else if (line.ending === '\n') lfCount += 1
  }
  if (crlfCount > 0 && crlfCount >= lfCount) return '\r\n'
  if (lfCount > 0) return '\n'
  return sourceLines.find(line => line.ending)?.ending || '\n'
}

function normalizeUnicodePunctuation(value: string): string {
  return value
    .replace(/[\u201C\u201D\u201E\u201F\uFF02]/g, '"')
    .replace(/[\u2018\u2019\u201A\u201B\uFF07]/g, "'")
    .replace(/[\u2014\u2013\u2212\u2010\u2011\u2012\u2015]/g, '-')
    .replace(/[\u00A0\u202F\u2007]/g, ' ')
}

const PROGRESSIVE_NORMALIZERS: ReadonlyArray<(line: string) => string> = [
  line => line,
  line => line.trimEnd(),
  line => line.trim(),
  line => normalizeUnicodePunctuation(line).trim(),
]

function findAllKmpMatches(
  lines: string[],
  expected: string[],
  from: number,
  normalize: (line: string) => string,
): number[] {
  if (expected.length === 0) return [from]
  const normExpected = expected.map(normalize)
  const prefix = new Array<number>(normExpected.length).fill(0)
  for (let index = 1, matched = 0; index < normExpected.length; index += 1) {
    while (matched > 0 && normExpected[index] !== normExpected[matched]) {
      matched = prefix[matched - 1]!
    }
    if (normExpected[index] === normExpected[matched]) matched += 1
    prefix[index] = matched
  }

  const starts: number[] = []
  for (let index = from, matched = 0; index < lines.length; index += 1) {
    const current = normalize(lines[index]!)
    while (matched > 0 && current !== normExpected[matched]) {
      matched = prefix[matched - 1]!
    }
    if (current === normExpected[matched]) matched += 1
    if (matched === normExpected.length) {
      starts.push(index - normExpected.length + 1)
      matched = prefix[matched - 1]!
    }
  }
  return starts
}

function countNonOverlapping(starts: readonly number[], length: number): number[] {
  const nonOverlapping: number[] = []
  let nextAllowed = -1
  for (const pos of starts) {
    if (pos >= nextAllowed) {
      nonOverlapping.push(pos)
      nextAllowed = pos + Math.max(1, length)
    }
  }
  return nonOverlapping
}

interface UniformIndentShift {
  char: ' ' | '\t'
  delta: number
}

function countLeadingCharIfPure(line: string, code: 0x20 | 0x09): number | null {
  const trimmedStart = line.trimStart()
  const leadLen = line.length - trimmedStart.length
  for (let i = 0; i < leadLen; i += 1) {
    if (line.charCodeAt(i) !== code) {
      return null
    }
  }
  return leadLen
}

function computeUniformIndentDeltaForChar(
  code: 0x20 | 0x09,
  lines: readonly string[],
  start: number,
  oldLines: readonly string[],
  addedRawLines: readonly string[],
  anchorFallback?: { actualLine: string; patternLine: string },
): number {
  for (const addedLine of addedRawLines) {
    if (addedLine.trim().length > 0 && countLeadingCharIfPure(addedLine, code) === null) {
      return 0
    }
  }

  let uniformDelta: number | undefined
  for (let i = 0; i < oldLines.length; i += 1) {
    const actual = lines[start + i]!
    const pattern = oldLines[i]!
    if (actual.trim().length === 0 || pattern.trim().length === 0) {
      continue
    }
    const actualCount = countLeadingCharIfPure(actual, code)
    const patternCount = countLeadingCharIfPure(pattern, code)
    if (actualCount === null || patternCount === null) {
      return 0
    }
    const delta = actualCount - patternCount
    if (uniformDelta === undefined) {
      uniformDelta = delta
    } else if (uniformDelta !== delta) {
      return 0
    }
  }

  if (uniformDelta === undefined && anchorFallback) {
    const { actualLine, patternLine } = anchorFallback
    if (actualLine.trim().length > 0 && patternLine.trim().length > 0) {
      const actualCount = countLeadingCharIfPure(actualLine, code)
      const patternCount = countLeadingCharIfPure(patternLine, code)
      if (actualCount !== null && patternCount !== null) {
        uniformDelta = actualCount - patternCount
      }
    }
  }

  return uniformDelta ?? 0
}

function computeUniformIndentShift(
  lines: readonly string[],
  start: number,
  oldLines: readonly string[],
  addedRawLines: readonly string[],
  anchorFallback?: { actualLine: string; patternLine: string },
): UniformIndentShift {
  const spaceDelta = computeUniformIndentDeltaForChar(0x20, lines, start, oldLines, addedRawLines, anchorFallback)
  if (spaceDelta !== 0) {
    return { char: ' ', delta: spaceDelta }
  }
  const tabDelta = computeUniformIndentDeltaForChar(0x09, lines, start, oldLines, addedRawLines, anchorFallback)
  if (tabDelta !== 0) {
    return { char: '\t', delta: tabDelta }
  }
  return { char: ' ', delta: 0 }
}

function shiftAddedLineIndent(line: string, shift: UniformIndentShift): string {
  if (shift.delta === 0 || line.trim().length === 0) return line
  const code = shift.char === '\t' ? 0x09 : 0x20
  const existingCount = countLeadingCharIfPure(line, code)
  if (existingCount === null) return line
  const nextCount = Math.max(0, existingCount + shift.delta)
  return shift.char.repeat(nextCount) + line.slice(existingCount)
}

function findUniqueSequence(
  lines: string[],
  expected: string[],
  path: string,
  header: string,
  from: number,
): { start: number; passIndex: number } {
  for (let passIndex = 0; passIndex < PROGRESSIVE_NORMALIZERS.length; passIndex += 1) {
    const normalize = PROGRESSIVE_NORMALIZERS[passIndex]!
    const allStarts = findAllKmpMatches(lines, expected, from, normalize)
    if (allStarts.length === 0) continue
    if (allStarts.length === 1) return { start: allStarts[0]!, passIndex }
    const nonOverlapping = countNonOverlapping(allStarts, expected.length)
    const reported = nonOverlapping.length > 1 ? nonOverlapping : allStarts
    const candidateLines = reported.map(idx => idx + 1)
    throw new Error(
      `Patch context is ambiguous in ${path}: found ${reported.length} matching locations for ${header} (at lines ${candidateLines.join(', ')})`,
    )
  }

  const missHint = computeEditMissHint(lines.slice(from).join('\n'), expected.join('\n'), undefined, path)
  const adjustedHint = missHint && from > 0
    ? missHint.replace(/\(lines (\d+)-(\d+)\)/g, (_m, a, b) => `(lines ${Number(a) + from}-${Number(b) + from})`)
      .replace(/^([ ]*)(\d+)(\u2192)/gm, (_m, pad, n, arrow) => `${String(Number(n) + from).padStart(pad.length + n.length, ' ')}${arrow}`)
    : missHint
  throw new Error(
    `Failed to find expected lines for ${header} in ${path}:\n${expected.join('\n')}${adjustedHint ? `\n${adjustedHint}` : ''}`,
  )
}

function matchesAtProgressive(lines: string[], expected: string[], start: number): number {
  if (start < 0 || start + expected.length > lines.length) return -1
  if (expected.length === 0) return 0
  for (let passIndex = 0; passIndex < PROGRESSIVE_NORMALIZERS.length; passIndex += 1) {
    const normalize = PROGRESSIVE_NORMALIZERS[passIndex]!
    if (expected.every((line, offset) => normalize(lines[start + offset]!) === normalize(line))) {
      return passIndex
    }
  }
  return -1
}

type HunkLocation = { kind: 'plain' } | { kind: 'anchor'; text: string }
  | { kind: 'line'; start: number; oldCount: number; newCount: number }

function parseHunkLocation(header: string): HunkLocation {
  const cleanHeader = header.replace(/\r$/, '')
  if (cleanHeader === '@@') return { kind: 'plain' }
  const range = cleanHeader.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/)
  if (range) {
    const numbers = range.slice(1).map(value => value === undefined ? 1 : Number(value))
    if (numbers.some(value => !Number.isSafeInteger(value))) throw new Error(`Invalid patch location: ${cleanHeader}`)
    return { kind: 'line', start: Math.max(0, numbers[0] - 1), oldCount: numbers[1], newCount: numbers[3] }
  }
  if (cleanHeader.startsWith('@@ ') && cleanHeader.slice(3).trim()) return { kind: 'anchor', text: cleanHeader.slice(3) }
  throw new Error(`Invalid patch hunk header: ${cleanHeader}. Use '@@' or '@@ <exact source line>'.`)
}
