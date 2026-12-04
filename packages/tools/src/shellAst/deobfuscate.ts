export interface AnsiCDecodeResult {
  value: string
  hasNullByte: boolean
}

/**
 * Decodes the interior of a Bash/Zsh ANSI-C `$'...'` string literal.
 */
export function decodeAnsiCString(interior: string): AnsiCDecodeResult {
  let out = ''
  let hasNullByte = false
  let i = 0

  while (i < interior.length) {
    const ch = interior[i]!
    if (ch !== '\\') {
      if (ch === '\0') hasNullByte = true
      out += ch
      i += 1
      continue
    }

    const esc = interior[i + 1]
    if (esc === undefined) {
      out += '\\'
      i += 1
      continue
    }

    switch (esc) {
      case 'a':
        out += '\x07'
        i += 2
        break
      case 'b':
        out += '\b'
        i += 2
        break
      case 'e':
      case 'E':
        out += '\x1b'
        i += 2
        break
      case 'f':
        out += '\f'
        i += 2
        break
      case 'n':
        out += '\n'
        i += 2
        break
      case 'r':
        out += '\r'
        i += 2
        break
      case 't':
        out += '\t'
        i += 2
        break
      case 'v':
        out += '\v'
        i += 2
        break
      case '\\':
      case "'":
      case '"':
      case '?':
        out += esc
        i += 2
        break
      case 'x': {
        const hexMatch = /^[0-9a-fA-F]{1,2}/.exec(interior.slice(i + 2))
        if (hexMatch) {
          const code = Number.parseInt(hexMatch[0], 16)
          if (code === 0) hasNullByte = true
          out += String.fromCharCode(code)
          i += 2 + hexMatch[0].length
        } else {
          out += '\\x'
          i += 2
        }
        break
      }
      case 'u': {
        const uMatch = /^[0-9a-fA-F]{1,4}/.exec(interior.slice(i + 2))
        if (uMatch) {
          const code = Number.parseInt(uMatch[0], 16)
          if (code === 0) hasNullByte = true
          out += String.fromCodePoint(code)
          i += 2 + uMatch[0].length
        } else {
          out += '\\u'
          i += 2
        }
        break
      }
      case 'U': {
        const u8Match = /^[0-9a-fA-F]{1,8}/.exec(interior.slice(i + 2))
        if (u8Match) {
          const code = Number.parseInt(u8Match[0], 16)
          if (code === 0) hasNullByte = true
          if (code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
            out += String.fromCodePoint(code)
          } else {
            out += '\ufffd'
          }
          i += 2 + u8Match[0].length
        } else {
          out += '\\U'
          i += 2
        }
        break
      }
      case 'c': {
        const ctrl = interior[i + 2]
        if (ctrl !== undefined) {
          const code = ctrl.charCodeAt(0) & 0x1f
          if (code === 0) hasNullByte = true
          out += String.fromCharCode(code)
          i += 3
        } else {
          out += '\\c'
          i += 2
        }
        break
      }
      default: {
        if (esc >= '0' && esc <= '7') {
          const octMatch = /^[0-7]{1,3}/.exec(interior.slice(i + 1))!
          const code = Number.parseInt(octMatch[0], 8) & 0xff
          if (code === 0) hasNullByte = true
          out += String.fromCharCode(code)
          i += 1 + octMatch[0].length
        } else {
          out += `\\${esc}`
          i += 2
        }
        break
      }
    }
  }

  return { value: out, hasNullByte }
}

/**
 * Scans forward from `openQuoteIdx` (pointing right after `$'`) to find the closing `'`.
 * Returns `{ interior, endIdx }` where `endIdx` is the index right after the closing `'`,
 * or `null` if unterminated.
 */
export function scanAnsiCQuoteSpan(src: string, afterOpenQuoteIdx: number): { interior: string; endIdx: number } | null {
  let i = afterOpenQuoteIdx
  while (i < src.length) {
    const ch = src[i]!
    if (ch === '\\') {
      if (i + 1 >= src.length) return null
      i += 2
      continue
    }
    if (ch === "'") {
      return {
        interior: src.slice(afterOpenQuoteIdx, i),
        endIdx: i + 1,
      }
    }
    i += 1
  }
  return null
}

export type DeobfuscationTechnique =
  | 'backslash-newline'
  | 'backslash-escape'
  | 'ansi-c-quote'
  | 'quote-concatenation'
  | 'ifs-splitting'

export interface ShellDeobfuscationResult {
  normalized: string
  wasObfuscated: boolean
  techniques: DeobfuscationTechnique[]
}

const SAFE_UNQUOTED_WORD_RE = /^[A-Za-z0-9_./:@%+=-]+$/
const ESCAPABLE_PLAIN_CHAR_RE = /^[A-Za-z0-9_/-]$/

function singleQuoteShellLiteral(value: string): string {
  if (value.length > 0 && SAFE_UNQUOTED_WORD_RE.test(value)) {
    return value
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}

interface WordFragment {
  kind: 'unquoted' | 'single' | 'double' | 'escaped-plain' | 'other-raw'
  value: string
  raw: string
}

/**
 * Produces a de-obfuscated secondary shell command view for dual-view security analysis:
 * 1. Strips unquoted & double-quoted `\<newline>` continuations (flagging mid-word splits)
 * 2. Replaces unquoted `${IFS...}` / `$IFS` separators with space
 * 3. Decodes static ANSI-C `$'...'` literals
 * 4. Collapses unquoted character escapes (`r\m` -> `rm`)
 * 5. Collapses adjacent quote concatenations (`"r"'m'`, `"r"m`, `r""m` -> `rm`)
 *
 * Preserves content inside single quotes `'...'` and safe flag/env assignments (`--k="v"`, `K="v"`).
 */
export function deobfuscateShellCommand(raw: string): ShellDeobfuscationResult {
  const techniques = new Set<DeobfuscationTechnique>()

  // Pass 1: Strip `\<newline>` outside single quotes & expand unquoted `$IFS` / `${IFS...}`
  let pass1 = ''
  let i = 0
  let inSingle = false
  let inDouble = false

  while (i < raw.length) {
    const ch = raw[i]!
    const next = raw[i + 1]

    if (inSingle) {
      if (ch === "'") inSingle = false
      pass1 += ch
      i += 1
      continue
    }

    if (inDouble) {
      if (ch === '\\') {
        if (next === '\n') {
          const prevChar = pass1[pass1.length - 1] ?? ''
          const afterChar = raw[i + 2] ?? ''
          if (/[A-Za-z0-9_.-]/.test(prevChar) && /[A-Za-z0-9_.-]/.test(afterChar)) {
            techniques.add('backslash-newline')
          }
          i += 2
          continue
        }
        if (next === '\r' && raw[i + 2] === '\n') {
          const prevChar = pass1[pass1.length - 1] ?? ''
          const afterChar = raw[i + 3] ?? ''
          if (/[A-Za-z0-9_.-]/.test(prevChar) && /[A-Za-z0-9_.-]/.test(afterChar)) {
            techniques.add('backslash-newline')
          }
          i += 3
          continue
        }
        if (next !== undefined) {
          pass1 += ch + next
          i += 2
          continue
        }
      }
      if (ch === '"') inDouble = false
      pass1 += ch
      i += 1
      continue
    }

    // Outside quotes: check comment
    if (ch === '#' && (i === 0 || /[\s;&|()]/.test(raw[i - 1]!))) {
      const nl = raw.indexOf('\n', i)
      if (nl < 0) {
        pass1 += raw.slice(i)
        break
      }
      pass1 += raw.slice(i, nl + 1)
      i = nl + 1
      continue
    }

    // Outside quotes: ANSI-C `$'...'`
    if (ch === '$' && next === "'") {
      const span = scanAnsiCQuoteSpan(raw, i + 2)
      if (span) {
        techniques.add('ansi-c-quote')
        const decoded = decodeAnsiCString(span.interior)
        pass1 += singleQuoteShellLiteral(decoded.value)
        i = span.endIdx
        continue
      }
    }

    // Outside quotes: `${IFS}` or `${IFS:...}` or `$IFS`
    if (ch === '$') {
      const bracedIfs = /^\$\{IFS(?::?[-=?+%#/][^}]*)?\}/.exec(raw.slice(i))
      if (bracedIfs) {
        techniques.add('ifs-splitting')
        pass1 += ' '
        i += bracedIfs[0].length
        continue
      }
      const plainIfs = /^\$IFS(?![A-Za-z0-9_])/.exec(raw.slice(i))
      if (plainIfs) {
        techniques.add('ifs-splitting')
        pass1 += ' '
        i += plainIfs[0].length
        continue
      }
    }

    // Outside quotes: `\<newline>`
    if (ch === '\\' && next === '\n') {
      const prevChar = pass1[pass1.length - 1] ?? ''
      const afterChar = raw[i + 2] ?? ''
      if (/[A-Za-z0-9_./-]/.test(prevChar) && /[A-Za-z0-9_./-]/.test(afterChar)) {
        techniques.add('backslash-newline')
      }
      i += 2
      continue
    }
    if (ch === '\\' && next === '\r' && raw[i + 2] === '\n') {
      const prevChar = pass1[pass1.length - 1] ?? ''
      const afterChar = raw[i + 3] ?? ''
      if (/[A-Za-z0-9_./-]/.test(prevChar) && /[A-Za-z0-9_./-]/.test(afterChar)) {
        techniques.add('backslash-newline')
      }
      i += 3
      continue
    }

    if (ch === '\\' && next !== undefined) {
      pass1 += ch + next
      i += 2
      continue
    }

    if (ch === "'") {
      inSingle = true
      pass1 += ch
      i += 1
      continue
    }

    if (ch === '"') {
      inDouble = true
      pass1 += ch
      i += 1
      continue
    }

    pass1 += ch
    i += 1
  }

  // Pass 2: Word-level unquoted backslash collapse (`r\m` -> `rm`) & quote-concatenation collapse (`"r"m`, `r""m` -> `rm`)
  let out = ''
  let pos = 0

  const isDelimiter = ( idx: number ): boolean => {
    if (idx >= pass1.length) return true
    const c = pass1[idx]!
    const n = pass1[idx + 1]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ';' || c === '&' || c === '|' || c === '(' || c === ')') {
      return true
    }
    if ((c === '<' || c === '>') && n !== '(') return true
    return false
  }

  while (pos < pass1.length) {
    const ch = pass1[pos]!

    // Copy delimiters & operators verbatim
    if (isDelimiter(pos)) {
      out += ch
      pos += 1
      continue
    }

    // Comments at word boundary
    if (ch === '#') {
      const nl = pass1.indexOf('\n', pos)
      if (nl < 0) {
        out += pass1.slice(pos)
        break
      }
      out += pass1.slice(pos, nl + 1)
      pos = nl + 1
      continue
    }

    // Scan one full word into fragments
    const wordStart = pos
    const fragments: WordFragment[] = []

    while (pos < pass1.length && !isDelimiter(pos)) {
      const c = pass1[pos]!
      const n = pass1[pos + 1]

      if (c === "'") {
        const close = pass1.indexOf("'", pos + 1)
        if (close < 0) {
          fragments.push({ kind: 'other-raw', value: pass1.slice(pos), raw: pass1.slice(pos) })
          pos = pass1.length
          break
        }
        const val = pass1.slice(pos + 1, close)
        fragments.push({ kind: 'single', value: val, raw: pass1.slice(pos, close + 1) })
        pos = close + 1
        continue
      }

      if (c === '"') {
        let j = pos + 1
        let dval = ''
        let hasExpansion = false
        let closed = false
        while (j < pass1.length) {
          const dc = pass1[j]!
          const dn = pass1[j + 1]
          if (dc === '"') {
            closed = true
            j += 1
            break
          }
          if (dc === '\\' && dn !== undefined) {
            if (dn === '"' || dn === '\\' || dn === '$' || dn === '`') {
              dval += dn
            } else {
              dval += `\\${dn}`
            }
            j += 2
            continue
          }
          if (dc === '$' || dc === '`') {
            hasExpansion = true
          }
          dval += dc
          j += 1
        }
        const rawSlice = pass1.slice(pos, j)
        if (!closed || hasExpansion) {
          fragments.push({ kind: 'other-raw', value: rawSlice, raw: rawSlice })
        } else {
          fragments.push({ kind: 'double', value: dval, raw: rawSlice })
        }
        pos = j
        continue
      }

      if (c === '\\' && n !== undefined) {
        if (ESCAPABLE_PLAIN_CHAR_RE.test(n)) {
          techniques.add('backslash-escape')
          fragments.push({ kind: 'escaped-plain', value: n, raw: `\\${n}` })
        } else {
          fragments.push({ kind: 'other-raw', value: `\\${n}`, raw: `\\${n}` })
        }
        pos += 2
        continue
      }

      // `$` or `` ` `` or `<(` / `>(` — consume balanced subexpression if needed so quotes inside `$(...)` stay intact
      if ((c === '$' || c === '<' || c === '>') && n === '(') {
        let depth = 1
        let j = pos + 2
        let subS = false
        let subD = false
        while (j < pass1.length && depth > 0) {
          const sc = pass1[j]!
          if (subS) {
            if (sc === "'") subS = false
          } else if (subD) {
            if (sc === '\\' && j + 1 < pass1.length) {
              j += 2
              continue
            }
            if (sc === '"') subD = false
          } else {
            if (sc === '\\' && j + 1 < pass1.length) {
              j += 2
              continue
            }
            if (sc === "'") subS = true
            else if (sc === '"') subD = true
            else if (sc === '(') depth += 1
            else if (sc === ')') depth -= 1
          }
          j += 1
        }
        const rawSub = pass1.slice(pos, j)
        fragments.push({ kind: 'other-raw', value: rawSub, raw: rawSub })
        pos = j
        continue
      }

      if (c === '$' && n === '{') {
        let depth = 1
        let j = pos + 2
        while (j < pass1.length && depth > 0) {
          const sc = pass1[j]!
          if (sc === '\\' && j + 1 < pass1.length) {
            j += 2
            continue
          }
          if (sc === '{') depth += 1
          else if (sc === '}') depth -= 1
          j += 1
        }
        const rawParam = pass1.slice(pos, j)
        fragments.push({ kind: 'other-raw', value: rawParam, raw: rawParam })
        pos = j
        continue
      }

      if (c === '`') {
        let j = pos + 1
        while (j < pass1.length && pass1[j] !== '`') {
          if (pass1[j] === '\\' && j + 1 < pass1.length) {
            j += 2
            continue
          }
          j += 1
        }
        if (j < pass1.length) j += 1
        const rawBt = pass1.slice(pos, j)
        fragments.push({ kind: 'other-raw', value: rawBt, raw: rawBt })
        pos = j
        continue
      }

      // Plain unquoted run
      let j = pos
      while (j < pass1.length && !isDelimiter(j)) {
        const uc = pass1[j]!
        const un = pass1[j + 1]
        if (uc === "'" || uc === '"' || uc === '\\' || uc === '`') break
        if (uc === '$' && (un === '(' || un === '{')) break
        if ((uc === '<' || uc === '>') && un === '(') break
        j += 1
      }
      const sliceVal = pass1.slice(pos, j)
      fragments.push({ kind: 'unquoted', value: sliceVal, raw: sliceVal })
      pos = j
    }

    const originalWord = pass1.slice(wordStart, pos)
    if (fragments.length === 0) {
      out += originalWord
      continue
    }

    const allCollapsibleLiteral = fragments.every(
      f => f.kind === 'unquoted' || f.kind === 'single' || f.kind === 'double' || f.kind === 'escaped-plain',
    )

    if (!allCollapsibleLiteral) {
      // Still replace `escaped-plain` fragments (`r\m$(foo)` -> `rm$(foo)`)
      out += fragments.map(f => (f.kind === 'escaped-plain' ? f.value : f.raw)).join('')
      continue
    }

    const hasQuotedFrag = fragments.some(f => f.kind === 'single' || f.kind === 'double')
    const hasEscapedFrag = fragments.some(f => f.kind === 'escaped-plain')

    // Check if this is normal `--flag="val"` or `KEY="val"` (exact 2 fragments: `...=` followed by single/double quote)
    const isNormalKeyValueQuote = fragments.length === 2
      && fragments[0]!.kind === 'unquoted'
      && fragments[0]!.value.endsWith('=')
      && (fragments[1]!.kind === 'single' || fragments[1]!.kind === 'double')

    if (fragments.length > 1 && hasQuotedFrag && !isNormalKeyValueQuote) {
      techniques.add('quote-concatenation')
    }

    const hasUnquotedBraces = fragments.some(f => f.kind === 'unquoted' && /[{,}]/.test(f.value))

    if ((hasEscapedFrag || (fragments.length > 1 && hasQuotedFrag && !isNormalKeyValueQuote))) {
      if (hasUnquotedBraces) {
        out += fragments
          .map(f => {
            if (f.kind === 'unquoted' || f.kind === 'escaped-plain') return f.value
            if ((f.kind === 'single' || f.kind === 'double') && f.value.length > 0 && SAFE_UNQUOTED_WORD_RE.test(f.value)) {
              return f.value
            }
            return f.raw
          })
          .join('')
      } else {
        const combined = fragments.map(f => f.value).join('')
        if (combined.length > 0 && SAFE_UNQUOTED_WORD_RE.test(combined)) {
          out += combined
        } else {
          out += singleQuoteShellLiteral(combined)
        }
      }
    } else {
      out += originalWord
    }
  }

  return {
    normalized: out,
    wasObfuscated: techniques.size > 0,
    techniques: [...techniques],
  }
}
