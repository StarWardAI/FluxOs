const HASH_LINE_COMMENT_EXTS = new Set(['.py', '.pyi', '.rb', '.php', '.ex', '.exs'])
const DOUBLE_DASH_COMMENT_EXTS = new Set(['.lua', '.sql'])
const SLASH_COMMENT_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte',
  '.rs', '.go', '.java', '.kt', '.kts', '.scala', '.dart',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx',
  '.cs', '.swift', '.php', '.zig', '.proto',
])
const SLASH_STAR_COMMENT_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte',
  '.rs', '.go', '.java', '.kt', '.kts', '.scala', '.dart',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx',
  '.cs', '.swift', '.php', '.sql', '.proto',
])
const NESTED_BLOCK_COMMENT_EXTS = new Set(['.rs', '.swift', '.kt', '.kts', '.scala'])
const TRIPLE_QUOTE_DOC_EXTS = new Set(['.py', '.pyi', '.ex', '.exs'])
const TRIPLE_QUOTE_STRING_EXTS = new Set(['.kt', '.kts', '.scala', '.swift', '.dart'])
const TEMPLATE_INTERP_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte'])
const MULTILINE_QUOTED_STRING_EXTS = new Set(['.rb', '.php', '.sql', '.ex', '.exs'])

export type StructuralMaskLanguage =
  | 'python'
  | 'rust'
  | 'go'
  | 'java'
  | 'cpp'
  | 'csharp'
  | 'swift'

const LANGUAGE_TO_EXTENSION: Readonly<Record<StructuralMaskLanguage, string>> = {
  python: '.py',
  rust: '.rs',
  go: '.go',
  java: '.java',
  cpp: '.cpp',
  csharp: '.cs',
  swift: '.swift',
}

function maskRangePreserveNewlines(out: string[], start: number, endExclusive: number): void {
  for (let idx = start; idx < endExclusive; idx += 1) {
    if (out[idx] !== '\n' && out[idx] !== '\r') out[idx] = ' '
  }
}

function consumeTemplateLiteralTail(
  out: string[],
  startIdx: number,
  len: number,
  maskStrings: boolean,
  allowInterpolation: boolean,
  onEnterInterpolation: () => void,
): number {
  let i = startIdx
  while (i < len && out[i] !== '`') {
    if (out[i] === '\\' && i + 1 < len) {
      if (maskStrings) {
        if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
        if (out[i + 1] !== '\n' && out[i + 1] !== '\r') out[i + 1] = ' '
      }
      i += 2
      continue
    }
    if (allowInterpolation && out[i] === '$' && out[i + 1] === '{') {
      if (maskStrings) {
        out[i] = ' '
        out[i + 1] = ' '
      }
      onEnterInterpolation()
      return i + 2
    }
    if (maskStrings && out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
    i += 1
  }
  if (i < len && out[i] === '`') {
    if (maskStrings) out[i] = ' '
    i += 1
  }
  return i
}

/**
 * Masks single-line comments, multi-line block comments, docstrings, and (when
 * `maskStrings` is true) string/template/raw literals with spaces while preserving
 * exact line breaks and 1:1 UTF-16 character offsets so commented-out or
 * string-embedded text never pollutes symbol extraction or identifier scans.
 */
export function maskPolyglotComments(content: string, ext: string, maskStrings: boolean): string {
  const out = content.split('')
  const len = out.length
  const hasHashComment = HASH_LINE_COMMENT_EXTS.has(ext)
  const hasDoubleDashComment = DOUBLE_DASH_COMMENT_EXTS.has(ext)
  const hasSlashComment = SLASH_COMMENT_EXTS.has(ext)
  const hasSlashStarComment = SLASH_STAR_COMMENT_EXTS.has(ext)
  const supportsNestedBlockComments = NESTED_BLOCK_COMMENT_EXTS.has(ext)
  const hasTripleQuoteDocs = TRIPLE_QUOTE_DOC_EXTS.has(ext)
  const hasTripleQuoteStrings = TRIPLE_QUOTE_STRING_EXTS.has(ext)
  const hasTemplateInterp = TEMPLATE_INTERP_EXTS.has(ext)
  const allowMultilineQuotes = MULTILINE_QUOTED_STRING_EXTS.has(ext)
  const isHtmlSfc = ext === '.vue' || ext === '.svelte'

  let i = 0
  let interpBraceStack: number[] | undefined

  while (i < len) {
    const ch = out[i]!
    const next = out[i + 1]

    // Resume template literal masking when closing `${ ... }` expression in JS/TS
    if (interpBraceStack && interpBraceStack.length > 0) {
      if (ch === '{') {
        interpBraceStack[interpBraceStack.length - 1]! += 1
        i += 1
        continue
      }
      if (ch === '}') {
        const nextDepth = interpBraceStack[interpBraceStack.length - 1]! - 1
        if (nextDepth <= 0) {
          interpBraceStack.pop()
          if (maskStrings) out[i] = ' '
          i += 1
          i = consumeTemplateLiteralTail(out, i, len, maskStrings, hasTemplateInterp, () => {
            if (!interpBraceStack) interpBraceStack = []
            interpBraceStack.push(1)
          })
          continue
        }
        interpBraceStack[interpBraceStack.length - 1] = nextDepth
        i += 1
        continue
      }
    }

    // HTML comments `<!-- ... -->` in Vue/Svelte
    if (isHtmlSfc && ch === '<' && next === '!' && out[i + 2] === '-' && out[i + 3] === '-') {
      maskRangePreserveNewlines(out, i, Math.min(len, i + 4))
      i += 4
      while (i < len && !(out[i] === '-' && out[i + 1] === '-' && out[i + 2] === '>')) {
        if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
        i += 1
      }
      if (i < len) {
        maskRangePreserveNewlines(out, i, Math.min(len, i + 3))
        i += 3
      }
      continue
    }

    // Ruby `=begin ... =end` block comments at start of line
    if (
      ext === '.rb' &&
      ch === '=' &&
      (i === 0 || out[i - 1] === '\n' || out[i - 1] === '\r') &&
      content.startsWith('=begin', i) &&
      (i + 6 >= len || /\s/.test(content[i + 6]!))
    ) {
      while (i < len) {
        if (
          (out[i] === '=' && (i === 0 || out[i - 1] === '\n' || out[i - 1] === '\r')) &&
          content.startsWith('=end', i) &&
          (i + 4 >= len || /\s/.test(content[i + 4]!))
        ) {
          while (i < len && out[i] !== '\n' && out[i] !== '\r') {
            out[i] = ' '
            i += 1
          }
          break
        }
        if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
        i += 1
      }
      continue
    }

    // Lua `--[[ ... ]]` or `--[=[ ... ]=]` block comments + Lua/SQL `--` line comments
    if (hasDoubleDashComment && ch === '-' && next === '-') {
      if (ext === '.lua' && out[i + 2] === '[') {
        let eqCount = 0
        let cursor = i + 3
        while (cursor < len && out[cursor] === '=') {
          eqCount += 1
          cursor += 1
        }
        if (cursor < len && out[cursor] === '[') {
          maskRangePreserveNewlines(out, i, cursor + 1)
          i = cursor + 1
          const closing = `]${'='.repeat(eqCount)}]`
          while (i < len && !content.startsWith(closing, i)) {
            if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
            i += 1
          }
          if (i < len) {
            maskRangePreserveNewlines(out, i, Math.min(len, i + closing.length))
            i += closing.length
          }
          continue
        }
      }
      while (i < len && out[i] !== '\n' && out[i] !== '\r') {
        out[i] = ' '
        i += 1
      }
      continue
    }

    // `#` line comments (skipping PHP 8 `#[Attribute]` syntax)
    if (hasHashComment && ch === '#' && !(ext === '.php' && next === '[')) {
      while (i < len && out[i] !== '\n' && out[i] !== '\r') {
        out[i] = ' '
        i += 1
      }
      continue
    }

    // `//` line comments
    if (hasSlashComment && ch === '/' && next === '/') {
      while (i < len && out[i] !== '\n' && out[i] !== '\r') {
        out[i] = ' '
        i += 1
      }
      continue
    }

    // `/* ... */` block comments (with nesting in Rust, Swift, Kotlin, Scala)
    if (hasSlashStarComment && ch === '/' && next === '*') {
      out[i] = ' '
      out[i + 1] = ' '
      i += 2
      let depth = 1
      while (i < len && depth > 0) {
        if (supportsNestedBlockComments && out[i] === '/' && out[i + 1] === '*') {
          out[i] = ' '
          out[i + 1] = ' '
          i += 2
          depth += 1
          continue
        }
        if (out[i] === '*' && out[i + 1] === '/') {
          out[i] = ' '
          out[i + 1] = ' '
          i += 2
          depth -= 1
          continue
        }
        if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
        i += 1
      }
      continue
    }

    // Rust raw string literals: `r"..."`, `r#"..."#`, `br#"..."#`
    if (
      ext === '.rs' &&
      (ch === 'r' || (ch === 'b' && next === 'r')) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(content[i - 1]!))
    ) {
      let cursor = ch === 'b' ? i + 2 : i + 1
      let hashes = 0
      while (cursor < len && out[cursor] === '#') {
        hashes += 1
        cursor += 1
      }
      if (cursor < len && out[cursor] === '"') {
        if (maskStrings) maskRangePreserveNewlines(out, i, cursor + 1)
        i = cursor + 1
        const closing = `"${'#'.repeat(hashes)}`
        while (i < len && !content.startsWith(closing, i)) {
          if (maskStrings && out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
          i += 1
        }
        if (i < len) {
          if (maskStrings) maskRangePreserveNewlines(out, i, Math.min(len, i + closing.length))
          i += closing.length
        }
        continue
      }
    }

    // C# verbatim strings `@"..."`
    if (ext === '.cs' && ch === '@' && next === '"') {
      if (maskStrings) {
        out[i] = ' '
        out[i + 1] = ' '
      }
      i += 2
      while (i < len) {
        if (out[i] === '"' && out[i + 1] === '"') {
          if (maskStrings) {
            out[i] = ' '
            out[i + 1] = ' '
          }
          i += 2
          continue
        }
        if (out[i] === '"') {
          if (maskStrings) out[i] = ' '
          i += 1
          break
        }
        if (maskStrings && out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
        i += 1
      }
      continue
    }

    // Triple-quoted docstrings & multi-line strings (`"""..."""` / `'''...'''`)
    if (
      (hasTripleQuoteDocs || hasTripleQuoteStrings) &&
      (ch === '"' || (hasTripleQuoteDocs && ch === "'")) &&
      next === ch &&
      out[i + 2] === ch
    ) {
      const q = ch
      const shouldMask = hasTripleQuoteDocs || maskStrings
      if (shouldMask) {
        out[i] = ' '
        out[i + 1] = ' '
        out[i + 2] = ' '
      }
      i += 3
      while (i < len && !(out[i] === q && out[i + 1] === q && out[i + 2] === q)) {
        if (out[i] === '\\' && i + 1 < len) {
          if (shouldMask) {
            if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
            if (out[i + 1] !== '\n' && out[i + 1] !== '\r') out[i + 1] = ' '
          }
          i += 2
          continue
        }
        if (shouldMask && out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
        i += 1
      }
      for (let k = 0; k < 3 && i < len; k += 1, i += 1) {
        if (shouldMask) out[i] = ' '
      }
      continue
    }

    // Backtick template/raw strings in TS/JS/Vue/Svelte and Go
    if (ch === '`' && (hasTemplateInterp || ext === '.go')) {
      if (maskStrings) out[i] = ' '
      i += 1
      if (ext === '.go') {
        while (i < len && out[i] !== '`') {
          if (maskStrings && out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
          i += 1
        }
        if (i < len && out[i] === '`') {
          if (maskStrings) out[i] = ' '
          i += 1
        }
      } else {
        i = consumeTemplateLiteralTail(out, i, len, maskStrings, true, () => {
          if (!interpBraceStack) interpBraceStack = []
          interpBraceStack.push(1)
        })
      }
      continue
    }

    // Standard single/double quoted strings
    if (ch === '"' || ch === "'") {
      // Skip Rust lifetime annotations (`'a`, `'static`)
      if (ext === '.rs' && ch === "'" && /[A-Za-z_]/.test(next ?? '') && out[i + 2] !== "'") {
        i += 1
        continue
      }
      const q = ch
      if (maskStrings) out[i] = ' '
      i += 1
      while (i < len && out[i] !== q) {
        if (!allowMultilineQuotes && (out[i] === '\n' || out[i] === '\r')) break
        if (out[i] === '\\' && i + 1 < len) {
          if (maskStrings) {
            out[i] = ' '
            if (out[i + 1] !== '\n' && out[i + 1] !== '\r') out[i + 1] = ' '
          }
          i += 2
          continue
        }
        if (maskStrings && out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
        i += 1
      }
      if (i < len && out[i] === q) {
        if (maskStrings) out[i] = ' '
        i += 1
      }
      continue
    }

    i += 1
  }

  return out.join('')
}

/**
 * Convenience wrapper used by structural code navigation to mask comments and
 * string literals by language identifier while keeping 1:1 UTF-16 offsets.
 */
export function maskCommentsAndStringsByLanguage(
  code: string,
  lang: StructuralMaskLanguage,
): string {
  return maskPolyglotComments(code, LANGUAGE_TO_EXTENSION[lang], true)
}

/**
 * Neutral factual metadata string attached to read-only external/dependency declarations.
 */
export function formatExternalDeclarationHint(originRelPath: string): string {
  return `External declaration referenced from ${originRelPath}`
}
