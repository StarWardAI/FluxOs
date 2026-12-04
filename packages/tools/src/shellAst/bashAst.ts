import { performance } from 'node:perf_hooks'
import { decodeAnsiCString, scanAnsiCQuoteSpan } from './deobfuscate'

export const DEFAULT_MAX_SHELL_AST_BYTES = 16_384
export const DEFAULT_MAX_SHELL_AST_NODES = 40_000
export const DEFAULT_MAX_SHELL_AST_PARSE_MS = 40
export const DEFAULT_MAX_SHELL_AST_DEPTH = 32
export const MAX_STATIC_BRACE_EXPANSIONS = 32

export interface ShellAstBudgetOptions {
  maxBytes?: number
  maxNodes?: number
  maxParseMs?: number
  maxDepth?: number
}

export interface BashRedirectionNode {
  type: 'Redirection'
  fd?: number
  op: string
  target: BashWordNode
  isOutput: boolean
}

export type BashWordPart =
  | { type: 'literal'; value: string; quoted: 'none' | 'single' | 'double' | 'escaped' }
  | { type: 'param'; name: string; raw: string; quoted: boolean; complex: boolean }
  | { type: 'command-sub'; raw: string; style: 'dollar-paren' | 'backtick'; quoted: boolean; program: BashProgramNode }
  | { type: 'arith-sub'; raw: string; quoted: boolean; embeddedPrograms: BashProgramNode[] }
  | { type: 'proc-sub'; raw: string; direction: '<' | '>'; program: BashProgramNode }

export interface BashWordNode {
  type: 'Word'
  raw: string
  parts: BashWordPart[]
  heredocBody?: string
}

export interface BashAssignmentNode {
  type: 'Assignment'
  name: string
  append: boolean
  value: BashWordNode
}

export type BashCommandNode =
  | BashSimpleCommandNode
  | BashSubshellNode
  | BashBraceGroupNode
  | BashIfClauseNode
  | BashForClauseNode
  | BashWhileClauseNode
  | BashCaseClauseNode
  | BashConditionalNode
  | BashArithmeticCommandNode
  | BashFunctionDefNode

export interface BashSimpleCommandNode {
  type: 'SimpleCommand'
  assignments: BashAssignmentNode[]
  words: BashWordNode[]
  redirections: BashRedirectionNode[]
}

export interface BashSubshellNode {
  type: 'Subshell'
  body: BashProgramNode
  redirections: BashRedirectionNode[]
}

export interface BashBraceGroupNode {
  type: 'BraceGroup'
  body: BashProgramNode
  redirections: BashRedirectionNode[]
}

export interface BashIfClauseNode {
  type: 'IfClause'
  branches: Array<{ condition: BashProgramNode; body: BashProgramNode }>
  elseBody?: BashProgramNode
  redirections: BashRedirectionNode[]
}

export interface BashForClauseNode {
  type: 'ForClause'
  variable: string
  items?: BashWordNode[]
  arithmeticHeaderPrograms?: BashProgramNode[]
  body: BashProgramNode
  redirections: BashRedirectionNode[]
}

export interface BashWhileClauseNode {
  type: 'WhileClause'
  kind: 'while' | 'until'
  condition: BashProgramNode
  body: BashProgramNode
  redirections: BashRedirectionNode[]
}

export interface BashCaseClauseNode {
  type: 'CaseClause'
  word: BashWordNode
  arms: Array<{ patterns: BashWordNode[]; body: BashProgramNode }>
  redirections: BashRedirectionNode[]
}

export interface BashConditionalNode {
  type: 'ConditionalCommand'
  words: BashWordNode[]
  redirections: BashRedirectionNode[]
}

export interface BashArithmeticCommandNode {
  type: 'ArithmeticCommand'
  raw: string
  embeddedPrograms: BashProgramNode[]
  redirections: BashRedirectionNode[]
}

export interface BashFunctionDefNode {
  type: 'FunctionDef'
  name: string
  body: BashCommandNode
  redirections: BashRedirectionNode[]
}

export interface BashPipelineNode {
  type: 'Pipeline'
  negated: boolean
  commands: BashCommandNode[]
  pipeOps: Array<'|' | '|&'>
}

export interface BashAndOrNode {
  type: 'AndOr'
  first: BashPipelineNode
  rest: Array<{ op: '&&' | '||'; right: BashPipelineNode }>
}

export interface BashProgramNode {
  type: 'Program'
  items: Array<{ andOr: BashAndOrNode; background: boolean }>
}

export interface ExtractedShellRedirection {
  op: string
  target: string
  isOutput: boolean
  hasDynamicTarget: boolean
  heredocBody?: string
}

export interface ExtractedShellCommand {
  argv: string[]
  rawArgv: string[]
  envAssignments: Array<{ name: string; value: string; hasDynamicPart: boolean }>
  redirections: ExtractedShellRedirection[]
  hasOutputRedirect: boolean
  hasCommandSubstitution: boolean
  hasProcessSubstitution: boolean
  inSubshell: boolean
  inBackground: boolean
  inFunctionDef: boolean
  hasDynamicCommandName: boolean
  hasDynamicFlagExpansion: boolean
  hasUncertainVarExpansion: boolean
  hasAnyVarExpansion: boolean
  hasDynamicExpansion?: boolean
  hasBraceExpansion?: boolean
  receivesPipeInput?: boolean
  upstreamPipeLiteral?: string
  hasBacktickObfuscation?: boolean
  hasCallOperator?: boolean
}

export type BashAstParseResult =
  | {
      kind: 'ok'
      program: BashProgramNode
      commands: ExtractedShellCommand[]
      allRedirections: ExtractedShellRedirection[]
      nodeCount: number
      elapsedMs: number
      hadUnsafeHeredoc: boolean
    }
  | {
      kind: 'too-complex'
      reason: string
      partialCommands: ExtractedShellCommand[]
    }

class AstTooComplexError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AstTooComplexError'
  }
}

interface ParseTracker {
  readonly startMs: number
  readonly maxBytes: number
  readonly maxNodes: number
  readonly maxParseMs: number
  readonly maxDepth: number
  nodeCount: number
  hadUnsafeHeredoc: boolean
  tick(): void
  allocNode(): void
}

type LexToken =
  | { kind: 'eof' }
  | { kind: 'newline' }
  | { kind: 'op'; value: ';' | ';;' | ';&' | ';;&' | '&' | '&&' | '||' | '|' | '|&' | '(' | ')' }
  | { kind: 'redir'; fd?: number; op: string }
  | { kind: 'word'; word: BashWordNode }

interface PendingHeredoc {
  delimiter: string
  stripTabs: boolean
  quoted: boolean
  embeddedTarget: BashWordNode
}

function isSimpleLiteralWord(word: BashWordNode): string | null {
  if (word.parts.length === 0) return ''
  let acc = ''
  for (const part of word.parts) {
    if (part.type !== 'literal') return null
    acc += part.value
  }
  return acc
}

function isPlainUnquotedKeyword(token: LexToken | undefined): string | null {
  if (!token || token.kind !== 'word') return null
  if (token.word.parts.length !== 1) return null
  const part = token.word.parts[0]!
  if (part.type !== 'literal' || part.quoted !== 'none') return null
  return part.value
}

const VALID_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const ASSIGNMENT_PREFIX_RE = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=/

function splitAssignmentWord(word: BashWordNode, tracker: ParseTracker): BashAssignmentNode | null {
  if (word.parts.length === 0) return null
  const first = word.parts[0]!
  if (first.type !== 'literal' || first.quoted !== 'none') return null
  const match = ASSIGNMENT_PREFIX_RE.exec(first.value)
  if (!match) return null
  const name = match[1]!
  const append = match[2] === '+'
  const prefixLen = match[0].length
  const restFirst = first.value.slice(prefixLen)
  const valueParts: BashWordPart[] = []
  if (restFirst.length > 0) {
    valueParts.push({ type: 'literal', value: restFirst, quoted: 'none' })
  }
  for (let i = 1; i < word.parts.length; i += 1) {
    valueParts.push(word.parts[i]!)
  }
  tracker.allocNode()
  const rawEqIdx = word.raw.indexOf('=')
  const valueWord: BashWordNode = {
    type: 'Word',
    raw: rawEqIdx >= 0 ? word.raw.slice(rawEqIdx + 1) : '',
    parts: valueParts,
  }
  tracker.allocNode()
  return {
    type: 'Assignment',
    name,
    append,
    value: valueWord,
  }
}

function findMatchingCommandSubEnd(src: string, openIdx: number, tracker: ParseTracker): number {
  // `openIdx` points to the character immediately after `$(` or `<(` or `>(`
  let i = openIdx
  let depth = 1
  let inSingle = false
  let inDouble = false
  let inBacktick = false

  while (i < src.length) {
    tracker.tick()
    const ch = src[i]!
    const next = src[i + 1]

    if (inSingle) {
      if (ch === "'") inSingle = false
      i += 1
      continue
    }
    if (inBacktick) {
      if (ch === '\\' && next !== undefined) {
        i += 2
        continue
      }
      if (ch === '`') inBacktick = false
      i += 1
      continue
    }
    if (inDouble) {
      if (ch === '\\' && next !== undefined) {
        i += 2
        continue
      }
      if (ch === '"') {
        inDouble = false
        i += 1
        continue
      }
      if (ch === '$' && next === '(') {
        depth += 1
        i += 2
        continue
      }
      if (ch === '`') {
        inBacktick = true
        i += 1
        continue
      }
      i += 1
      continue
    }

    if (ch === '\\' && next !== undefined) {
      i += 2
      continue
    }
    if (ch === "'") {
      inSingle = true
      i += 1
      continue
    }
    if (ch === '"') {
      inDouble = true
      i += 1
      continue
    }
    if (ch === '`') {
      inBacktick = true
      i += 1
      continue
    }
    if (ch === '#' && (i === openIdx || /\s|[;&|()]/.test(src[i - 1]!))) {
      while (i < src.length && src[i] !== '\n') i += 1
      continue
    }
    if (ch === '(') {
      depth += 1
      i += 1
      continue
    }
    if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
      i += 1
      continue
    }
    i += 1
  }

  throw new AstTooComplexError('Unterminated $(...) command or process substitution')
}

function findMatchingDoubleParenEnd(src: string, openIdx: number, tracker: ParseTracker): number {
  // `openIdx` is right after `((` or `$((`
  let i = openIdx
  let parenDepth = 0
  let inSingle = false
  let inDouble = false

  while (i < src.length) {
    tracker.tick()
    const ch = src[i]!
    const next = src[i + 1]
    if (inSingle) {
      if (ch === "'") inSingle = false
      i += 1
      continue
    }
    if (inDouble) {
      if (ch === '\\' && next !== undefined) {
        i += 2
        continue
      }
      if (ch === '"') inDouble = false
      i += 1
      continue
    }
    if (ch === '\\' && next !== undefined) {
      i += 2
      continue
    }
    if (ch === "'") {
      inSingle = true
      i += 1
      continue
    }
    if (ch === '"') {
      inDouble = true
      i += 1
      continue
    }
    if (ch === ')' && next === ')' && parenDepth === 0) {
      return i
    }
    if (ch === '(') {
      parenDepth += 1
      i += 1
      continue
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1
      i += 1
      continue
    }
    i += 1
  }
  throw new AstTooComplexError('Unterminated ((...)) arithmetic expression')
}

function extractEmbeddedSubstitutionsFromRaw(
  rawText: string,
  tracker: ParseTracker,
  depth: number,
): BashProgramNode[] {
  if (depth > tracker.maxDepth) {
    throw new AstTooComplexError('Exceeded maximum shell AST recursion depth')
  }
  const programs: BashProgramNode[] = []
  let i = 0
  while (i < rawText.length) {
    tracker.tick()
    const ch = rawText[i]!
    const next = rawText[i + 1]
    if (ch === '\\' && next !== undefined) {
      i += 2
      continue
    }
    if (ch === '$' && next === '(' && rawText[i + 2] !== '(') {
      const end = findMatchingCommandSubEnd(rawText, i + 2, tracker)
      const inner = rawText.slice(i + 2, end)
      programs.push(parseBashSubprogram(inner, tracker, depth + 1))
      i = end + 1
      continue
    }
    if (ch === '`') {
      let j = i + 1
      let inner = ''
      while (j < rawText.length && rawText[j] !== '`') {
        tracker.tick()
        if (rawText[j] === '\\' && rawText[j + 1] !== undefined) {
          const esc = rawText[j + 1]!
          if (esc === '$' || esc === '`' || esc === '\\') {
            inner += esc
          } else if (esc !== '\n') {
            inner += `\\${esc}`
          }
          j += 2
          continue
        }
        inner += rawText[j]!
        j += 1
      }
      if (j >= rawText.length) {
        throw new AstTooComplexError('Unterminated backtick command substitution')
      }
      programs.push(parseBashSubprogram(inner, tracker, depth + 1))
      i = j + 1
      continue
    }
    i += 1
  }
  return programs
}

class BashLexer {
  private pos = 0
  private readonly pendingHeredocs: PendingHeredoc[] = []

  constructor(
    private readonly src: string,
    private readonly tracker: ParseTracker,
    private readonly depth: number,
  ) {}

  tokenizeAll(): LexToken[] {
    const tokens: LexToken[] = []
    while (true) {
      this.tracker.tick()
      const tok = this.nextToken()
      tokens.push(tok)
      if (tok.kind === 'eof') break
      if (tok.kind === 'redir' && (tok.op === '<<' || tok.op === '<<-')) {
        // Immediately lex the delimiter word on the same line if next non-space is a word
        this.skipHorizontalSpace()
        if (this.pos >= this.src.length || this.src[this.pos] === '\n') {
          throw new AstTooComplexError('Missing heredoc delimiter')
        }
        const delimTok = this.nextToken()
        if (delimTok.kind !== 'word') {
          throw new AstTooComplexError('Invalid heredoc delimiter token')
        }
        tokens.push(delimTok)
        const quoted = delimTok.word.parts.some(p => p.type !== 'literal' || p.quoted !== 'none')
        const delimiter = delimTok.word.parts
          .map(p => (p.type === 'literal' ? p.value : p.raw))
          .join('')
        if (!delimiter) {
          throw new AstTooComplexError('Empty heredoc delimiter')
        }
        this.pendingHeredocs.push({
          delimiter,
          stripTabs: tok.op === '<<-',
          quoted,
          embeddedTarget: delimTok.word,
        })
      }
      if (tok.kind === 'newline' && this.pendingHeredocs.length > 0) {
        this.consumePendingHeredocs()
      }
    }
    if (this.pendingHeredocs.length > 0) {
      throw new AstTooComplexError('Unterminated heredoc body before EOF')
    }
    return tokens
  }

  private skipHorizontalSpace(): void {
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!
      if (ch === ' ' || ch === '\t') {
        this.pos += 1
        continue
      }
      if (ch === '\\' && this.src[this.pos + 1] === '\n') {
        this.pos += 2
        continue
      }
      break
    }
  }

  private consumePendingHeredocs(): void {
    while (this.pendingHeredocs.length > 0) {
      const spec = this.pendingHeredocs.shift()!
      let matched = false
      let bodyText = ''
      while (this.pos < this.src.length) {
        this.tracker.tick()
        const lineEnd = this.src.indexOf('\n', this.pos)
        const rawLine = lineEnd >= 0 ? this.src.slice(this.pos, lineEnd) : this.src.slice(this.pos)
        this.pos = lineEnd >= 0 ? lineEnd + 1 : this.src.length
        const cleanLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        const candidate = spec.stripTabs ? cleanLine.replace(/^\t+/, '') : cleanLine
        if (candidate === spec.delimiter) {
          matched = true
          break
        }
        bodyText += `${cleanLine}\n`
      }
      if (!matched) {
        throw new AstTooComplexError(`Unterminated heredoc (expected "${spec.delimiter}")`)
      }
      spec.embeddedTarget.heredocBody = bodyText
      if (!spec.quoted) {
        this.tracker.hadUnsafeHeredoc = true
        const embedded = extractEmbeddedSubstitutionsFromRaw(bodyText, this.tracker, this.depth + 1)
        for (const prog of embedded) {
          spec.embeddedTarget.parts.push({
            type: 'command-sub',
            raw: bodyText,
            style: 'dollar-paren',
            quoted: true,
            program: prog,
          })
        }
      }
    }
  }

  private nextToken(): LexToken {
    this.skipHorizontalSpace()
    if (this.pos >= this.src.length) {
      return { kind: 'eof' }
    }

    const ch = this.src[this.pos]!
    const next = this.src[this.pos + 1]

    // Comments
    if (ch === '#') {
      while (this.pos < this.src.length && this.src[this.pos] !== '\n') {
        this.pos += 1
      }
      return this.nextToken()
    }

    if (ch === '\n') {
      this.pos += 1
      return { kind: 'newline' }
    }
    if (ch === '\r' && next === '\n') {
      this.pos += 2
      return { kind: 'newline' }
    }

    // Multi-char & single-char operators
    if (ch === ';') {
      if (next === ';' && this.src[this.pos + 2] === '&') {
        this.pos += 3
        return { kind: 'op', value: ';;&' }
      }
      if (next === ';') {
        this.pos += 2
        return { kind: 'op', value: ';;' }
      }
      if (next === '&') {
        this.pos += 2
        return { kind: 'op', value: ';&' }
      }
      this.pos += 1
      return { kind: 'op', value: ';' }
    }

    if (ch === '&') {
      if (next === '&') {
        this.pos += 2
        return { kind: 'op', value: '&&' }
      }
      if (next === '>' && this.src[this.pos + 2] === '>') {
        this.pos += 3
        return { kind: 'redir', op: '&>>' }
      }
      if (next === '>') {
        this.pos += 2
        return { kind: 'redir', op: '&>' }
      }
      this.pos += 1
      return { kind: 'op', value: '&' }
    }

    if (ch === '|') {
      if (next === '|') {
        this.pos += 2
        return { kind: 'op', value: '||' }
      }
      if (next === '&') {
        this.pos += 2
        return { kind: 'op', value: '|&' }
      }
      this.pos += 1
      return { kind: 'op', value: '|' }
    }

    if (ch === '(') {
      this.pos += 1
      return { kind: 'op', value: '(' }
    }
    if (ch === ')') {
      this.pos += 1
      return { kind: 'op', value: ')' }
    }

    // Process substitution `<(` or `>(` starts a word, NOT a redirection
    if ((ch === '<' || ch === '>') && next !== '(') {
      return this.lexRedirection(undefined)
    }

    // Leading fd digits immediately followed by `<` or `>` (not `<(` or `>(`)
    if (ch >= '0' && ch <= '9') {
      let digitEnd = this.pos
      while (digitEnd < this.src.length && this.src[digitEnd]! >= '0' && this.src[digitEnd]! <= '9') {
        digitEnd += 1
      }
      const afterDigits = this.src[digitEnd]
      if ((afterDigits === '<' || afterDigits === '>') && this.src[digitEnd + 1] !== '(') {
        const fd = Number.parseInt(this.src.slice(this.pos, digitEnd), 10)
        this.pos = digitEnd
        return this.lexRedirection(fd)
      }
    }

    return { kind: 'word', word: this.lexWord() }
  }

  private lexRedirection(fd: number | undefined): LexToken {
    const ch = this.src[this.pos]!
    const next = this.src[this.pos + 1]
    const third = this.src[this.pos + 2]

    if (ch === '<') {
      if (next === '<' && third === '<') {
        this.pos += 3
        return { kind: 'redir', fd, op: '<<<' }
      }
      if (next === '<' && third === '-') {
        this.pos += 3
        return { kind: 'redir', fd, op: '<<-' }
      }
      if (next === '<') {
        this.pos += 2
        return { kind: 'redir', fd, op: '<<' }
      }
      if (next === '&') {
        this.pos += 2
        return { kind: 'redir', fd, op: '<&' }
      }
      if (next === '>') {
        this.pos += 2
        return { kind: 'redir', fd, op: '<>' }
      }
      this.pos += 1
      return { kind: 'redir', fd, op: '<' }
    }

    // ch === '>'
    if (next === '>') {
      this.pos += 2
      return { kind: 'redir', fd, op: '>>' }
    }
    if (next === '|') {
      this.pos += 2
      return { kind: 'redir', fd, op: '>|' }
    }
    if (next === '&') {
      this.pos += 2
      return { kind: 'redir', fd, op: '>&' }
    }
    this.pos += 1
    return { kind: 'redir', fd, op: '>' }
  }

  private lexWord(): BashWordNode {
    const startPos = this.pos
    const parts: BashWordPart[] = []
    let literalBuf = ''

    const flushLiteral = () => {
      if (literalBuf.length > 0) {
        this.tracker.allocNode()
        parts.push({ type: 'literal', value: literalBuf, quoted: 'none' })
        literalBuf = ''
      }
    }

    while (this.pos < this.src.length) {
      this.tracker.tick()
      const ch = this.src[this.pos]!
      const next = this.src[this.pos + 1]

      if (
        ch === ' '
        || ch === '\t'
        || ch === '\n'
        || ch === '\r'
        || ch === ';'
        || ch === '&'
        || ch === '|'
        || ch === '('
        || ch === ')'
      ) {
        break
      }

      if ((ch === '<' || ch === '>') && next !== '(') {
        break
      }

      if (ch === '\\') {
        if (next === undefined) {
          throw new AstTooComplexError('Trailing unescaped backslash at end of command')
        }
        if (next === '\n') {
          this.pos += 2
          continue
        }
        flushLiteral()
        this.tracker.allocNode()
        parts.push({ type: 'literal', value: next, quoted: 'escaped' })
        this.pos += 2
        continue
      }

      if (ch === "'") {
        flushLiteral()
        const closeIdx = this.src.indexOf("'", this.pos + 1)
        if (closeIdx < 0) {
          throw new AstTooComplexError('Unbalanced single quote')
        }
        this.tracker.allocNode()
        parts.push({
          type: 'literal',
          value: this.src.slice(this.pos + 1, closeIdx),
          quoted: 'single',
        })
        this.pos = closeIdx + 1
        continue
      }

      if (ch === '"') {
        flushLiteral()
        this.lexDoubleQuotedInto(parts)
        continue
      }

      if (ch === '$' && next === "'") {
        flushLiteral()
        const span = scanAnsiCQuoteSpan(this.src, this.pos + 2)
        if (!span) {
          throw new AstTooComplexError('Unbalanced ANSI-C ($\'...\') quote')
        }
        const decoded = decodeAnsiCString(span.interior)
        if (decoded.hasNullByte) {
          throw new AstTooComplexError('Null byte in ANSI-C ($\'...\') string')
        }
        this.tracker.allocNode()
        parts.push({
          type: 'literal',
          value: decoded.value,
          quoted: 'single',
        })
        this.pos = span.endIdx
        continue
      }

      if (ch === '$' && next === '"') {
        flushLiteral()
        this.pos += 1
        this.lexDoubleQuotedInto(parts)
        continue
      }

      if ((ch === '<' || ch === '>') && next === '(') {
        flushLiteral()
        const endIdx = findMatchingCommandSubEnd(this.src, this.pos + 2, this.tracker)
        const innerSrc = this.src.slice(this.pos + 2, endIdx)
        const rawSub = this.src.slice(this.pos, endIdx + 1)
        const program = parseBashSubprogram(innerSrc, this.tracker, this.depth + 1)
        this.tracker.allocNode()
        parts.push({
          type: 'proc-sub',
          raw: rawSub,
          direction: ch,
          program,
        })
        this.pos = endIdx + 1
        continue
      }

      if (ch === '$') {
        flushLiteral()
        this.lexDollarExpansionInto(parts, false)
        continue
      }

      if (ch === '`') {
        flushLiteral()
        this.lexBacktickInto(parts, false)
        continue
      }

      literalBuf += ch
      this.pos += 1
    }

    flushLiteral()
    this.tracker.allocNode()
    return {
      type: 'Word',
      raw: this.src.slice(startPos, this.pos),
      parts,
    }
  }

  private lexDoubleQuotedInto(parts: BashWordPart[]): void {
    // `this.pos` is at opening `"`
    this.pos += 1
    let lit = ''
    let emitted = false
    const flushLit = () => {
      if (lit.length > 0) {
        this.tracker.allocNode()
        parts.push({ type: 'literal', value: lit, quoted: 'double' })
        lit = ''
        emitted = true
      }
    }

    while (this.pos < this.src.length) {
      this.tracker.tick()
      const ch = this.src[this.pos]!
      const next = this.src[this.pos + 1]

      if (ch === '"') {
        flushLit()
        if (!emitted) {
          this.tracker.allocNode()
          parts.push({ type: 'literal', value: '', quoted: 'double' })
        }
        this.pos += 1
        return
      }

      if (ch === '\\') {
        if (next === undefined) {
          throw new AstTooComplexError('Unbalanced double quote after backslash')
        }
        if (next === '\n') {
          this.pos += 2
          continue
        }
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          lit += next
        } else {
          lit += `\\${next}`
        }
        this.pos += 2
        continue
      }

      if (ch === '$') {
        flushLit()
        emitted = true
        this.lexDollarExpansionInto(parts, true)
        continue
      }

      if (ch === '`') {
        flushLit()
        emitted = true
        this.lexBacktickInto(parts, true)
        continue
      }

      lit += ch
      this.pos += 1
    }

    throw new AstTooComplexError('Unbalanced double quote')
  }

  private lexDollarExpansionInto(parts: BashWordPart[], quoted: boolean): void {
    // `this.pos` is at `$`
    const next = this.src[this.pos + 1]
    if (next === undefined) {
      this.tracker.allocNode()
      parts.push({ type: 'literal', value: '$', quoted: quoted ? 'double' : 'none' })
      this.pos += 1
      return
    }

    // Arithmetic expansion `$(( ... ))`
    if (next === '(' && this.src[this.pos + 2] === '(') {
      const endIdx = findMatchingDoubleParenEnd(this.src, this.pos + 3, this.tracker)
      const innerRaw = this.src.slice(this.pos + 3, endIdx)
      const fullRaw = this.src.slice(this.pos, endIdx + 2)
      const embeddedPrograms = extractEmbeddedSubstitutionsFromRaw(innerRaw, this.tracker, this.depth + 1)
      this.tracker.allocNode()
      parts.push({
        type: 'arith-sub',
        raw: fullRaw,
        quoted,
        embeddedPrograms,
      })
      this.pos = endIdx + 2
      return
    }

    // Command substitution `$( ... )`
    if (next === '(') {
      const endIdx = findMatchingCommandSubEnd(this.src, this.pos + 2, this.tracker)
      const innerSrc = this.src.slice(this.pos + 2, endIdx)
      const fullRaw = this.src.slice(this.pos, endIdx + 1)
      const program = parseBashSubprogram(innerSrc, this.tracker, this.depth + 1)
      this.tracker.allocNode()
      parts.push({
        type: 'command-sub',
        raw: fullRaw,
        style: 'dollar-paren',
        quoted,
        program,
      })
      this.pos = endIdx + 1
      return
    }

    // Braced parameter `${ ... }`
    if (next === '{') {
      let i = this.pos + 2
      let braceDepth = 1
      while (i < this.src.length && braceDepth > 0) {
        this.tracker.tick()
        const c = this.src[i]!
        if (c === '\\' && this.src[i + 1] !== undefined) {
          i += 2
          continue
        }
        if (c === '{') braceDepth += 1
        else if (c === '}') braceDepth -= 1
        if (braceDepth === 0) break
        i += 1
      }
      if (braceDepth !== 0) {
        throw new AstTooComplexError('Unterminated ${...} parameter expansion')
      }
      const inner = this.src.slice(this.pos + 2, i)
      const fullRaw = this.src.slice(this.pos, i + 1)
      const embedded = extractEmbeddedSubstitutionsFromRaw(inner, this.tracker, this.depth + 1)
      for (const prog of embedded) {
        this.tracker.allocNode()
        parts.push({
          type: 'command-sub',
          raw: fullRaw,
          style: 'dollar-paren',
          quoted,
          program: prog,
        })
      }
      const simpleIdent = VALID_IDENT_RE.test(inner)
      const nameMatch = /^[!#]?([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])/.exec(inner)
      this.tracker.allocNode()
      parts.push({
        type: 'param',
        name: nameMatch?.[1] ?? inner,
        raw: fullRaw,
        quoted,
        complex: !simpleIdent,
      })
      this.pos = i + 1
      return
    }

    // Simple `$VAR` or special parameter `$?`, `$@`, `$*`, `$#`, `$$`, `$!`, `$0..9`
    if (/[A-Za-z_]/.test(next)) {
      let end = this.pos + 2
      while (end < this.src.length && /[A-Za-z0-9_]/.test(this.src[end]!)) {
        end += 1
      }
      const name = this.src.slice(this.pos + 1, end)
      this.tracker.allocNode()
      parts.push({
        type: 'param',
        name,
        raw: `$${name}`,
        quoted,
        complex: false,
      })
      this.pos = end
      return
    }

    if (/[0-9@*#?$!-]/.test(next)) {
      this.tracker.allocNode()
      parts.push({
        type: 'param',
        name: next,
        raw: `$${next}`,
        quoted,
        complex: true,
      })
      this.pos += 2
      return
    }

    // Bare `$` before quote/delimiter
    this.tracker.allocNode()
    parts.push({ type: 'literal', value: '$', quoted: quoted ? 'double' : 'none' })
    this.pos += 1
  }

  private lexBacktickInto(parts: BashWordPart[], quoted: boolean): void {
    // `this.pos` is at opening `` ` ``
    const startPos = this.pos
    let i = this.pos + 1
    let inner = ''
    while (i < this.src.length && this.src[i] !== '`') {
      this.tracker.tick()
      const ch = this.src[i]!
      const next = this.src[i + 1]
      if (ch === '\\' && next !== undefined) {
        if (next === '$' || next === '`' || next === '\\') {
          inner += next
          i += 2
          continue
        }
        if (next === '\n') {
          i += 2
          continue
        }
      }
      inner += ch
      i += 1
    }
    if (i >= this.src.length) {
      throw new AstTooComplexError('Unterminated backtick command substitution')
    }
    const rawSub = this.src.slice(startPos, i + 1)
    const program = parseBashSubprogram(inner, this.tracker, this.depth + 1)
    this.tracker.allocNode()
    parts.push({
      type: 'command-sub',
      raw: rawSub,
      style: 'backtick',
      quoted,
      program,
    })
    this.pos = i + 1
  }
}

const RESERVED_STOP_KEYWORDS = new Set([
  'then',
  'elif',
  'else',
  'fi',
  'do',
  'done',
  'esac',
  '}',
])

class BashParser {
  private idx = 0

  constructor(
    private readonly tokens: readonly LexToken[],
    private readonly src: string,
    private readonly tracker: ParseTracker,
    private readonly depth: number,
  ) {
    if (depth > tracker.maxDepth) {
      throw new AstTooComplexError('Exceeded maximum shell AST recursion depth')
    }
  }

  private peek(offset = 0): LexToken {
    return this.tokens[this.idx + offset] ?? { kind: 'eof' }
  }

  private advance(): LexToken {
    const tok = this.peek()
    if (this.idx < this.tokens.length) this.idx += 1
    return tok
  }

  private skipNewlines(): void {
    while (this.peek().kind === 'newline') {
      this.advance()
    }
  }

  private isAtStop(stopKeywords: ReadonlySet<string>, stopOps: ReadonlySet<string>): boolean {
    const tok = this.peek()
    if (tok.kind === 'eof') return true
    if (tok.kind === 'op' && stopOps.has(tok.value)) return true
    const kw = isPlainUnquotedKeyword(tok)
    if (kw && stopKeywords.has(kw)) return true
    return false
  }

  parseProgram(
    stopKeywords: ReadonlySet<string> = new Set(),
    stopOps: ReadonlySet<string> = new Set(),
  ): BashProgramNode {
    this.tracker.allocNode()
    const items: Array<{ andOr: BashAndOrNode; background: boolean }> = []
    this.skipNewlines()

    while (!this.isAtStop(stopKeywords, stopOps)) {
      this.tracker.tick()
      const andOr = this.parseAndOr()
      let background = false
      const sep = this.peek()
      if (sep.kind === 'op' && (sep.value === ';' || sep.value === '&')) {
        background = sep.value === '&'
        this.advance()
      } else if (sep.kind === 'newline') {
        this.advance()
      }
      items.push({ andOr, background })
      this.skipNewlines()
    }

    return { type: 'Program', items }
  }

  private parseAndOr(): BashAndOrNode {
    this.tracker.allocNode()
    const first = this.parsePipeline()
    const rest: Array<{ op: '&&' | '||'; right: BashPipelineNode }> = []

    while (true) {
      const tok = this.peek()
      if (tok.kind === 'op' && (tok.value === '&&' || tok.value === '||')) {
        this.advance()
        this.skipNewlines()
        const right = this.parsePipeline()
        rest.push({ op: tok.value, right })
        continue
      }
      break
    }

    return { type: 'AndOr', first, rest }
  }

  private parsePipeline(): BashPipelineNode {
    this.tracker.allocNode()
    let negated = false
    if (isPlainUnquotedKeyword(this.peek()) === '!') {
      negated = true
      this.advance()
    }

    const commands: BashCommandNode[] = [this.parseCommand()]
    const pipeOps: Array<'|' | '|&'> = []

    while (true) {
      const tok = this.peek()
      if (tok.kind === 'op' && (tok.value === '|' || tok.value === '|&')) {
        this.advance()
        this.skipNewlines()
        pipeOps.push(tok.value)
        commands.push(this.parseCommand())
        continue
      }
      break
    }

    return { type: 'Pipeline', negated, commands, pipeOps }
  }

  private parseTrailingRedirections(): BashRedirectionNode[] {
    const redirs: BashRedirectionNode[] = []
    while (this.peek().kind === 'redir') {
      redirs.push(this.parseRedirection())
    }
    return redirs
  }

  private parseRedirection(): BashRedirectionNode {
    const tok = this.advance()
    if (tok.kind !== 'redir') {
      throw new AstTooComplexError('Expected redirection operator')
    }
    const targetTok = this.advance()
    if (targetTok.kind !== 'word') {
      throw new AstTooComplexError(`Missing target word for redirection "${tok.op}"`)
    }
    const litTarget = isSimpleLiteralWord(targetTok.word)
    const isFdDup = (tok.op === '>&' || tok.op === '<&') && litTarget !== null && /^(?:\d+|-)$/.test(litTarget)
    const isOutput = !isFdDup && (
      tok.op === '>'
      || tok.op === '>>'
      || tok.op === '>|'
      || tok.op === '&>'
      || tok.op === '&>>'
      || tok.op === '<>'
      || tok.op === '>&'
    )
    this.tracker.allocNode()
    return {
      type: 'Redirection',
      fd: tok.fd,
      op: tok.op,
      target: targetTok.word,
      isOutput,
    }
  }

  private parseCommand(): BashCommandNode {
    this.tracker.tick()
    const tok = this.peek()

    if (tok.kind === 'op' && tok.value === '(') {
      // Check `(( ... ))` arithmetic command vs `(...)` subshell
      const nextTok = this.peek(1)
      if (nextTok.kind === 'op' && nextTok.value === '(') {
        return this.parseArithmeticCommandFromTokens()
      }
      return this.parseSubshell()
    }

    const kw = isPlainUnquotedKeyword(tok)
    if (kw === '{') return this.parseBraceGroup()
    if (kw === '[[') return this.parseConditionalCommand()
    if (kw === 'if') return this.parseIfClause()
    if (kw === 'for') return this.parseForClause()
    if (kw === 'while' || kw === 'until') return this.parseWhileClause(kw)
    if (kw === 'case') return this.parseCaseClause()
    if (kw === 'select' || kw === 'coproc') {
      throw new AstTooComplexError(`Interactive or asynchronous "${kw}" construct requires review`)
    }
    if (kw === 'function') {
      return this.parseFunctionDefWithKeyword()
    }
    if (kw && VALID_IDENT_RE.test(kw)) {
      const t1 = this.peek(1)
      const t2 = this.peek(2)
      if (t1.kind === 'op' && t1.value === '(' && t2.kind === 'op' && t2.value === ')') {
        return this.parseFunctionDefShort()
      }
    }

    if (kw && RESERVED_STOP_KEYWORDS.has(kw)) {
      throw new AstTooComplexError(`Unexpected shell keyword "${kw}"`)
    }

    return this.parseSimpleCommand()
  }

  private parseSubshell(): BashSubshellNode {
    this.tracker.allocNode()
    this.advance() // consume `(`
    const body = this.parseProgram(new Set(), new Set([')']))
    const close = this.advance()
    if (close.kind !== 'op' || close.value !== ')') {
      throw new AstTooComplexError('Unclosed subshell "("')
    }
    const redirections = this.parseTrailingRedirections()
    return { type: 'Subshell', body, redirections }
  }

  private parseArithmeticCommandFromTokens(): BashArithmeticCommandNode {
    // Fallback token-based `(( ... ))`: collect balanced parens
    this.tracker.allocNode()
    this.advance() // `(`
    this.advance() // `(`
    let parenDepth = 0
    const embeddedPrograms: BashProgramNode[] = []
    const rawParts: string[] = []
    while (this.peek().kind !== 'eof') {
      this.tracker.tick()
      const cur = this.peek()
      const nxt = this.peek(1)
      if (cur.kind === 'op' && cur.value === ')' && nxt.kind === 'op' && nxt.value === ')' && parenDepth === 0) {
        this.advance()
        this.advance()
        const redirections = this.parseTrailingRedirections()
        return {
          type: 'ArithmeticCommand',
          raw: rawParts.join(' '),
          embeddedPrograms,
          redirections,
        }
      }
      this.advance()
      if (cur.kind === 'op') {
        if (cur.value === '(') parenDepth += 1
        else if (cur.value === ')' && parenDepth > 0) parenDepth -= 1
        rawParts.push(cur.value)
      } else if (cur.kind === 'word') {
        rawParts.push(cur.word.raw)
        for (const p of cur.word.parts) {
          if (p.type === 'command-sub' || p.type === 'proc-sub') {
            embeddedPrograms.push(p.program)
          } else if (p.type === 'arith-sub') {
            embeddedPrograms.push(...p.embeddedPrograms)
          }
        }
      }
    }
    throw new AstTooComplexError('Unclosed (( ... )) arithmetic command')
  }

  private parseBraceGroup(): BashBraceGroupNode {
    this.tracker.allocNode()
    this.advance() // `{`
    const body = this.parseProgram(new Set(['}']))
    if (isPlainUnquotedKeyword(this.peek()) !== '}') {
      throw new AstTooComplexError('Unclosed brace group "{"')
    }
    this.advance() // `}`
    const redirections = this.parseTrailingRedirections()
    return { type: 'BraceGroup', body, redirections }
  }

  private parseConditionalCommand(): BashConditionalNode {
    this.tracker.allocNode()
    this.advance() // `[[`
    const words: BashWordNode[] = []
    while (this.peek().kind !== 'eof') {
      this.tracker.tick()
      const tok = this.peek()
      if (isPlainUnquotedKeyword(tok) === ']]') {
        this.advance()
        const redirections = this.parseTrailingRedirections()
        return { type: 'ConditionalCommand', words, redirections }
      }
      this.advance()
      if (tok.kind === 'word') {
        words.push(tok.word)
      } else if (tok.kind === 'redir') {
        const nextTok = this.peek()
        if (nextTok.kind === 'word') {
          this.advance()
          words.push(nextTok.word)
        }
      }
    }
    throw new AstTooComplexError('Unclosed "[[" conditional expression')
  }

  private parseIfClause(): BashIfClauseNode {
    this.tracker.allocNode()
    this.advance() // `if`
    const branches: Array<{ condition: BashProgramNode; body: BashProgramNode }> = []

    const firstCond = this.parseProgram(new Set(['then']))
    if (isPlainUnquotedKeyword(this.peek()) !== 'then') {
      throw new AstTooComplexError('Expected "then" in if clause')
    }
    this.advance() // `then`
    const firstBody = this.parseProgram(new Set(['elif', 'else', 'fi']))
    branches.push({ condition: firstCond, body: firstBody })

    while (isPlainUnquotedKeyword(this.peek()) === 'elif') {
      this.advance() // `elif`
      const elifCond = this.parseProgram(new Set(['then']))
      if (isPlainUnquotedKeyword(this.peek()) !== 'then') {
        throw new AstTooComplexError('Expected "then" after "elif"')
      }
      this.advance() // `then`
      const elifBody = this.parseProgram(new Set(['elif', 'else', 'fi']))
      branches.push({ condition: elifCond, body: elifBody })
    }

    let elseBody: BashProgramNode | undefined
    if (isPlainUnquotedKeyword(this.peek()) === 'else') {
      this.advance() // `else`
      elseBody = this.parseProgram(new Set(['fi']))
    }

    if (isPlainUnquotedKeyword(this.peek()) !== 'fi') {
      throw new AstTooComplexError('Expected "fi" to close if clause')
    }
    this.advance() // `fi`
    const redirections = this.parseTrailingRedirections()
    return { type: 'IfClause', branches, elseBody, redirections }
  }

  private parseForClause(): BashForClauseNode {
    this.tracker.allocNode()
    this.advance() // `for`
    this.skipNewlines()

    // C-style `for (( expr1; expr2; expr3 )); do ... done`
    const cFor0 = this.peek(0)
    const cFor1 = this.peek(1)
    if (cFor0.kind === 'op' && cFor0.value === '(' && cFor1.kind === 'op' && cFor1.value === '(') {
      const arith = this.parseArithmeticCommandFromTokens()
      const afterArith = this.peek()
      if (afterArith.kind === 'op' && afterArith.value === ';') this.advance()
      this.skipNewlines()
      if (isPlainUnquotedKeyword(this.peek()) !== 'do') {
        throw new AstTooComplexError('Expected "do" in C-style for loop')
      }
      this.advance()
      const body = this.parseProgram(new Set(['done']))
      if (isPlainUnquotedKeyword(this.peek()) !== 'done') {
        throw new AstTooComplexError('Expected "done" in C-style for loop')
      }
      this.advance()
      const redirections = this.parseTrailingRedirections()
      return {
        type: 'ForClause',
        variable: '_',
        arithmeticHeaderPrograms: arith.embeddedPrograms,
        body,
        redirections,
      }
    }

    const nameKw = isPlainUnquotedKeyword(this.peek())
    if (!nameKw || !VALID_IDENT_RE.test(nameKw)) {
      throw new AstTooComplexError('Invalid loop variable name in for clause')
    }
    this.advance()
    this.skipNewlines()

    let items: BashWordNode[] | undefined
    if (isPlainUnquotedKeyword(this.peek()) === 'in') {
      this.advance() // `in`
      items = []
      while (true) {
        const cur = this.peek()
        if (cur.kind === 'word') {
          items.push(cur.word)
          this.advance()
          continue
        }
        break
      }
    }

    const optSemi = this.peek()
    if (optSemi.kind === 'op' && optSemi.value === ';') {
      this.advance()
    }
    this.skipNewlines()

    if (isPlainUnquotedKeyword(this.peek()) !== 'do') {
      throw new AstTooComplexError('Expected "do" in for clause')
    }
    this.advance() // `do`
    const body = this.parseProgram(new Set(['done']))
    if (isPlainUnquotedKeyword(this.peek()) !== 'done') {
      throw new AstTooComplexError('Expected "done" to close for clause')
    }
    this.advance() // `done`
    const redirections = this.parseTrailingRedirections()
    return { type: 'ForClause', variable: nameKw, items, body, redirections }
  }

  private parseWhileClause(kind: 'while' | 'until'): BashWhileClauseNode {
    this.tracker.allocNode()
    this.advance() // `while` | `until`
    const condition = this.parseProgram(new Set(['do']))
    if (isPlainUnquotedKeyword(this.peek()) !== 'do') {
      throw new AstTooComplexError(`Expected "do" in ${kind} clause`)
    }
    this.advance() // `do`
    const body = this.parseProgram(new Set(['done']))
    if (isPlainUnquotedKeyword(this.peek()) !== 'done') {
      throw new AstTooComplexError(`Expected "done" to close ${kind} clause`)
    }
    this.advance() // `done`
    const redirections = this.parseTrailingRedirections()
    return { type: 'WhileClause', kind, condition, body, redirections }
  }

  private parseCaseClause(): BashCaseClauseNode {
    this.tracker.allocNode()
    this.advance() // `case`
    this.skipNewlines()
    const wordTok = this.advance()
    if (wordTok.kind !== 'word') {
      throw new AstTooComplexError('Expected subject word after "case"')
    }
    this.skipNewlines()
    if (isPlainUnquotedKeyword(this.peek()) !== 'in') {
      throw new AstTooComplexError('Expected "in" in case clause')
    }
    this.advance() // `in`
    this.skipNewlines()

    const arms: Array<{ patterns: BashWordNode[]; body: BashProgramNode }> = []
    while (isPlainUnquotedKeyword(this.peek()) !== 'esac') {
      this.tracker.tick()
      if (this.peek().kind === 'eof') {
        throw new AstTooComplexError('Expected "esac" to close case clause')
      }
      const leadParen = this.peek()
      if (leadParen.kind === 'op' && leadParen.value === '(') {
        this.advance()
      }
      const patterns: BashWordNode[] = []
      const firstPat = this.advance()
      if (firstPat.kind !== 'word') {
        throw new AstTooComplexError('Expected case pattern word')
      }
      patterns.push(firstPat.word)
      while (true) {
        const barTok = this.peek()
        if (barTok.kind !== 'op' || barTok.value !== '|') break
        this.advance()
        const nextPat = this.advance()
        if (nextPat.kind !== 'word') {
          throw new AstTooComplexError('Expected pattern after "|" in case arm')
        }
        patterns.push(nextPat.word)
      }
      const closeParen = this.advance()
      if (closeParen.kind !== 'op' || closeParen.value !== ')') {
        throw new AstTooComplexError('Expected ")" after case pattern')
      }
      const armBody = this.parseProgram(new Set(['esac']), new Set([';;', ';&', ';;&']))
      arms.push({ patterns, body: armBody })
      const term = this.peek()
      if (term.kind === 'op' && (term.value === ';;' || term.value === ';&' || term.value === ';;&')) {
        this.advance()
      }
      this.skipNewlines()
    }

    this.advance() // `esac`
    const redirections = this.parseTrailingRedirections()
    return { type: 'CaseClause', word: wordTok.word, arms, redirections }
  }

  private parseFunctionDefWithKeyword(): BashFunctionDefNode {
    this.tracker.allocNode()
    this.advance() // `function`
    const name = isPlainUnquotedKeyword(this.advance())
    if (!name || !VALID_IDENT_RE.test(name)) {
      throw new AstTooComplexError('Invalid function name')
    }
    const fnP0 = this.peek(0)
    const fnP1 = this.peek(1)
    if (fnP0.kind === 'op' && fnP0.value === '(' && fnP1.kind === 'op' && fnP1.value === ')') {
      this.advance()
      this.advance()
    }
    this.skipNewlines()
    const body = this.parseCommand()
    const redirections = this.parseTrailingRedirections()
    return { type: 'FunctionDef', name, body, redirections }
  }

  private parseFunctionDefShort(): BashFunctionDefNode {
    this.tracker.allocNode()
    const name = isPlainUnquotedKeyword(this.advance())!
    this.advance() // `(`
    this.advance() // `)`
    this.skipNewlines()
    const body = this.parseCommand()
    const redirections = this.parseTrailingRedirections()
    return { type: 'FunctionDef', name, body, redirections }
  }

  private parseSimpleCommand(): BashSimpleCommandNode {
    this.tracker.allocNode()
    const assignments: BashAssignmentNode[] = []
    const words: BashWordNode[] = []
    const redirections: BashRedirectionNode[] = []

    while (true) {
      this.tracker.tick()
      const tok = this.peek()
      if (tok.kind === 'redir') {
        redirections.push(this.parseRedirection())
        continue
      }
      if (tok.kind === 'word') {
        this.advance()
        if (words.length === 0) {
          const asgn = splitAssignmentWord(tok.word, this.tracker)
          if (asgn) {
            assignments.push(asgn)
            continue
          }
        }
        words.push(tok.word)
        continue
      }
      break
    }

    if (assignments.length === 0 && words.length === 0 && redirections.length === 0) {
      throw new AstTooComplexError(`Unexpected token in command stream (${this.src.slice(0, 64)})`)
    }

    return {
      type: 'SimpleCommand',
      assignments,
      words,
      redirections,
    }
  }
}

function parseBashSubprogram(src: string, tracker: ParseTracker, depth: number): BashProgramNode {
  const lexer = new BashLexer(src, tracker, depth)
  const tokens = lexer.tokenizeAll()
  const parser = new BashParser(tokens, src, tracker, depth)
  return parser.parseProgram()
}

// ─── Branch-Aware Variable Scope & Command Extraction ───────────────────────

type VarBinding =
  | { status: 'literal'; value: string }
  | { status: 'loop-var' }
  | { status: 'uncertain' }

type VariableScope = Map<string, VarBinding>

function cloneScope(scope: VariableScope): VariableScope {
  return new Map(scope)
}

function resetScopeAcrossBranchBoundary(scope: VariableScope): void {
  for (const key of scope.keys()) {
    scope.set(key, { status: 'uncertain' })
  }
}

function mergeBranchScopes(base: VariableScope, branches: readonly VariableScope[]): VariableScope {
  const merged = cloneScope(base)
  const touchedKeys = new Set<string>()
  for (const br of branches) {
    for (const k of br.keys()) touchedKeys.add(k)
  }
  for (const key of touchedKeys) {
    const firstVal = branches[0]?.get(key)
    const allIdenticalLiteral = branches.length > 0
      && firstVal?.status === 'literal'
      && branches.every(b => {
        const v = b.get(key)
        return v?.status === 'literal' && v.value === firstVal.value
      })
    if (allIdenticalLiteral && firstVal?.status === 'literal') {
      merged.set(key, firstVal)
    } else {
      merged.set(key, { status: 'uncertain' })
    }
  }
  return merged
}

/**
 * If a command substitution is a single literal `echo <lit>` or `printf '%s' <lit>`,
 * returns its static output so `$(echo curl) evil.com` or `$(echo rm) -rf /` resolves to the real binary!
 */
function resolveSimpleEchoCommandSub(program: BashProgramNode): string | null {
  if (program.items.length !== 1 || program.items[0]!.background) return null
  const andOr = program.items[0]!.andOr
  if (andOr.rest.length > 0) return null
  const pipe = andOr.first
  if (pipe.negated || pipe.commands.length !== 1) return null
  return resolveStaticCommandStdout(pipe.commands[0]!, new Map())
}

function resolveStaticCommandStdout(cmd: BashCommandNode, scope: VariableScope): string | null {
  if (cmd.type !== 'SimpleCommand' || cmd.redirections.length > 0 || cmd.words.length < 2) return null
  const expandedArgs: string[] = []
  let budget = MAX_STATIC_BRACE_EXPANSIONS
  for (const rawWord of cmd.words) {
    const braceRes = expandWordBraces(rawWord, budget)
    if (braceRes.overflowed) return null
    budget = Math.max(1, Math.floor(budget / Math.max(1, braceRes.words.length)))
    for (const w of braceRes.words) {
      let acc = ''
      for (const p of w.parts) {
        if (p.type === 'literal') {
          acc += p.value
        } else if (p.type === 'param' && !p.complex) {
          const b = scope.get(p.name)
          if (b?.status !== 'literal') return null
          acc += b.value
        } else {
          return null
        }
      }
      expandedArgs.push(acc)
    }
  }
  if (expandedArgs.length < 2) return null
  const head = expandedArgs[0]!.replace(/^.*[\\/]/, '')
  if (head === 'echo') {
    let idx = 1
    let interpretEscapes = false
    while (idx < expandedArgs.length && /^-[neE]+$/.test(expandedArgs[idx]!)) {
      const fl = expandedArgs[idx]!
      if (fl.includes('e')) interpretEscapes = true
      if (fl.includes('E')) interpretEscapes = false
      idx += 1
    }
    const joined = expandedArgs.slice(idx).join(' ')
    return interpretEscapes ? decodeAnsiCString(joined).value : joined
  }
  if (head === 'printf') {
    let idx = 1
    if (expandedArgs[idx] === '--') idx += 1
    const fmt = expandedArgs[idx]
    if (fmt === undefined) return null
    const rest = expandedArgs.slice(idx + 1)
    if (rest.length === 0 && !fmt.includes('%')) {
      return decodeAnsiCString(fmt).value
    }
    if ((fmt === '%s' || fmt === '%s\\n' || fmt === '%s\\0' || fmt === '%b') && rest.length >= 1) {
      const vals = fmt === '%b' ? rest.map(r => decodeAnsiCString(r).value) : rest
      const sep = fmt === '%s\\n' ? '\n' : fmt === '%s\\0' ? ' ' : ''
      return vals.join(sep).trim()
    }
  }
  return null
}

// ─── Unquoted Brace Expansion (`{a,b}`, `{1..5}`, `prefix{a,b}suffix`) ──────

type BraceAtom =
  | { kind: 'char'; ch: '{' | ',' | '}' }
  | { kind: 'part'; part: BashWordPart }

function wordPartsToBraceAtoms(parts: readonly BashWordPart[]): BraceAtom[] {
  const atoms: BraceAtom[] = []
  for (const part of parts) {
    if (part.type !== 'literal' || part.quoted !== 'none') {
      atoms.push({ kind: 'part', part })
      continue
    }
    let buf = ''
    for (let i = 0; i < part.value.length; i += 1) {
      const ch = part.value[i]!
      if (ch === '{' || ch === ',' || ch === '}') {
        if (buf.length > 0) {
          atoms.push({ kind: 'part', part: { type: 'literal', value: buf, quoted: 'none' } })
          buf = ''
        }
        atoms.push({ kind: 'char', ch })
      } else {
        buf += ch
      }
    }
    if (buf.length > 0) {
      atoms.push({ kind: 'part', part: { type: 'literal', value: buf, quoted: 'none' } })
    }
  }
  return atoms
}

function braceAtomsToWord(atoms: readonly BraceAtom[], rawFallback: string): BashWordNode {
  const parts: BashWordPart[] = []
  let unquotedBuf = ''
  const flush = () => {
    if (unquotedBuf.length > 0) {
      parts.push({ type: 'literal', value: unquotedBuf, quoted: 'none' })
      unquotedBuf = ''
    }
  }
  for (const atom of atoms) {
    if (atom.kind === 'char') {
      unquotedBuf += atom.ch
    } else if (atom.part.type === 'literal' && atom.part.quoted === 'none') {
      unquotedBuf += atom.part.value
    } else {
      flush()
      parts.push(atom.part)
    }
  }
  flush()
  const raw = parts
    .map(p => (p.type === 'literal' ? p.value : p.raw))
    .join('')
  return {
    type: 'Word',
    raw: raw || rawFallback,
    parts,
  }
}

function isPrioritySecurityAtomList(atoms: readonly BraceAtom[]): boolean {
  const text = atoms
    .map(a => (a.kind === 'char' ? a.ch : a.part.type === 'literal' ? a.part.value : a.part.raw))
    .join('')
  return (
    text === '/'
    || text === '/*'
    || text === '~'
    || text.startsWith('-')
    || /\.(?:git|fluxagent|husky|githooks|ssh|zshrc|zshenv|bashrc|npmrc)/i.test(text)
  )
}

function capBraceAtomBranches(branches: BraceAtom[][], limit: number): { capped: BraceAtom[][]; overflowed: boolean } {
  if (branches.length <= limit) {
    return { capped: branches, overflowed: false }
  }
  const priority: BraceAtom[][] = []
  const normal: BraceAtom[][] = []
  for (const br of branches) {
    if (isPrioritySecurityAtomList(br)) priority.push(br)
    else normal.push(br)
  }
  const merged = [...priority, ...normal].slice(0, limit)
  return { capped: merged, overflowed: true }
}

function tryExpandSequenceInterior(
  interior: readonly BraceAtom[],
  limit: number,
): { kind: 'not-sequence' } | { kind: 'expanded'; branches: BraceAtom[][]; overflowed: boolean } {
  const hasUnquotedDotDot = interior.some(
    a => a.kind === 'part' && a.part.type === 'literal' && a.part.quoted === 'none' && a.part.value.includes('..'),
  )
  if (!hasUnquotedDotDot) return { kind: 'not-sequence' }

  const hasDynamicAtom = interior.some(a => a.kind === 'part' && a.part.type !== 'literal')
  if (hasDynamicAtom) {
    return { kind: 'expanded', branches: [[...interior]], overflowed: true }
  }

  // Must be pure unquoted text for static POSIX/Zsh `{start..end[..step]}` sequence
  if (!interior.every(a => a.kind === 'part' && a.part.type === 'literal' && a.part.quoted === 'none')) {
    return { kind: 'not-sequence' }
  }
  const rawSeq = interior.map(a => (a.kind === 'part' && a.part.type === 'literal' ? a.part.value : '')).join('')

  const intMatch = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(rawSeq)
  if (intMatch) {
    const startStr = intMatch[1]!
    const endStr = intMatch[2]!
    const start = Number.parseInt(startStr, 10)
    const end = Number.parseInt(endStr, 10)
    const rawStep = intMatch[3] !== undefined ? Number.parseInt(intMatch[3], 10) : undefined
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      return { kind: 'expanded', branches: [[...interior]], overflowed: true }
    }
    if (rawStep === 0) return { kind: 'not-sequence' }
    const stepMag = rawStep !== undefined ? Math.abs(rawStep) : 1
    const dir = start <= end ? 1 : -1
    const step = dir * stepMag
    const count = Math.floor(Math.abs(end - start) / stepMag) + 1
    const padWidth = (
      (startStr.replace(/^-/, '').startsWith('0') && startStr.replace(/^-/, '').length > 1)
      || (endStr.replace(/^-/, '').startsWith('0') && endStr.replace(/^-/, '').length > 1)
    )
      ? Math.max(startStr.length, endStr.length)
      : 0
    const formatNum = (n: number): string => {
      if (padWidth <= 0) return String(n)
      if (n < 0) return `-${String(Math.abs(n)).padStart(Math.max(0, padWidth - 1), '0')}`
      return String(n).padStart(padWidth, '0')
    }

    if (count > limit) {
      return {
        kind: 'expanded',
        branches: [
          [{ kind: 'part', part: { type: 'literal', value: formatNum(start), quoted: 'none' } }],
          [{ kind: 'part', part: { type: 'literal', value: formatNum(end), quoted: 'none' } }],
        ],
        overflowed: true,
      }
    }

    const branches: BraceAtom[][] = []
    for (let k = 0; k < count; k += 1) {
      branches.push([{ kind: 'part', part: { type: 'literal', value: formatNum(start + k * step), quoted: 'none' } }])
    }
    return { kind: 'expanded', branches, overflowed: false }
  }

  const charMatch = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(rawSeq)
  if (charMatch) {
    const startCode = charMatch[1]!.charCodeAt(0)
    const endCode = charMatch[2]!.charCodeAt(0)
    const rawStep = charMatch[3] !== undefined ? Number.parseInt(charMatch[3], 10) : undefined
    if (rawStep === 0) return { kind: 'not-sequence' }
    const stepMag = rawStep !== undefined ? Math.abs(rawStep) : 1
    const dir = startCode <= endCode ? 1 : -1
    const step = dir * stepMag
    const count = Math.floor(Math.abs(endCode - startCode) / stepMag) + 1
    if (count > limit) {
      return {
        kind: 'expanded',
        branches: [
          [{ kind: 'part', part: { type: 'literal', value: String.fromCharCode(startCode), quoted: 'none' } }],
          [{ kind: 'part', part: { type: 'literal', value: String.fromCharCode(endCode), quoted: 'none' } }],
        ],
        overflowed: true,
      }
    }
    const branches: BraceAtom[][] = []
    for (let k = 0; k < count; k += 1) {
      branches.push([
        { kind: 'part', part: { type: 'literal', value: String.fromCharCode(startCode + k * step), quoted: 'none' } },
      ])
    }
    return { kind: 'expanded', branches, overflowed: false }
  }

  return { kind: 'not-sequence' }
}

function expandBraceAtomList(
  atoms: readonly BraceAtom[],
  limit: number,
): { lists: BraceAtom[][]; didExpand: boolean; overflowed: boolean } {
  for (let openIdx = 0; openIdx < atoms.length; openIdx += 1) {
    const openAtom = atoms[openIdx]!
    if (openAtom.kind !== 'char' || openAtom.ch !== '{') continue

    let depth = 1
    let closeIdx = -1
    const topCommas: number[] = []
    for (let j = openIdx + 1; j < atoms.length; j += 1) {
      const cur = atoms[j]!
      if (cur.kind === 'char') {
        if (cur.ch === '{') {
          depth += 1
        } else if (cur.ch === '}') {
          depth -= 1
          if (depth === 0) {
            closeIdx = j
            break
          }
        } else if (cur.ch === ',' && depth === 1) {
          topCommas.push(j)
        }
      }
    }

    if (closeIdx < 0) continue

    const prefix = atoms.slice(0, openIdx)
    const interior = atoms.slice(openIdx + 1, closeIdx)
    const suffix = atoms.slice(closeIdx + 1)

    let rawBranches: BraceAtom[][] | null = null
    let localOverflow = false

    if (topCommas.length > 0) {
      rawBranches = []
      let segStart = 0
      for (const commaAbs of topCommas) {
        const relIdx = commaAbs - (openIdx + 1)
        rawBranches.push(interior.slice(segStart, relIdx))
        segStart = relIdx + 1
      }
      rawBranches.push(interior.slice(segStart))
    } else {
      const seq = tryExpandSequenceInterior(interior, limit)
      if (seq.kind === 'expanded') {
        rawBranches = seq.branches
        localOverflow = seq.overflowed
      }
    }

    if (!rawBranches) {
      continue
    }

    const cappedTop = capBraceAtomBranches(rawBranches, limit)
    if (cappedTop.overflowed) localOverflow = true

    const combined: BraceAtom[][] = []
    for (const branch of cappedTop.capped) {
      const candidate = [...prefix, ...branch, ...suffix]
      const remBudget = Math.max(1, limit - combined.length)
      const sub = expandBraceAtomList(candidate, remBudget)
      if (sub.overflowed) localOverflow = true
      combined.push(...sub.lists)
      if (combined.length > limit) {
        const finalCap = capBraceAtomBranches(combined, limit)
        return { lists: finalCap.capped, didExpand: true, overflowed: true }
      }
    }

    return { lists: combined, didExpand: true, overflowed: localOverflow }
  }

  return { lists: [[...atoms]], didExpand: false, overflowed: false }
}

export function expandWordBraces(
  word: BashWordNode,
  maxCombinations = MAX_STATIC_BRACE_EXPANSIONS,
): { words: BashWordNode[]; didExpand: boolean; overflowed: boolean } {
  const hasUnquotedOpenBrace = word.parts.some(
    p => p.type === 'literal' && p.quoted === 'none' && p.value.includes('{'),
  )
  if (!hasUnquotedOpenBrace) {
    return { words: [word], didExpand: false, overflowed: false }
  }
  const atoms = wordPartsToBraceAtoms(word.parts)
  const expanded = expandBraceAtomList(atoms, maxCombinations)
  if (!expanded.didExpand) {
    return { words: [word], didExpand: false, overflowed: false }
  }
  return {
    words: expanded.lists.map(list => braceAtomsToWord(list, word.raw)),
    didExpand: true,
    overflowed: expanded.overflowed,
  }
}

interface WalkContext {
  inSubshell: boolean
  inBackground: boolean
  inFunctionDef: boolean
  receivesPipeInput: boolean
  upstreamPipeLiteral?: string
  enclosingRedirections: ExtractedShellRedirection[]
  functions: Map<string, BashFunctionDefNode>
  aliases: Map<string, string>
  activeFunctions: ReadonlySet<string>
  activeAliases: ReadonlySet<string>
  positionalArgs?: readonly string[]
  tracker: ParseTracker
  depth: number
}

interface EvaluatedWord {
  expandedTokens: string[]
  rawToken: string
  hasCommandSub: boolean
  hasProcSub: boolean
  hasVarExpansion: boolean
  hasUncertainVar: boolean
  hasFlagFromVar: boolean
}

function evaluateWordInScope(
  word: BashWordNode,
  scope: VariableScope,
  ctx: WalkContext,
  commandsOut: ExtractedShellCommand[],
  redirsOut: ExtractedShellRedirection[],
): EvaluatedWord {
  let hasCommandSub = false
  let hasProcSub = false
  let hasVarExpansion = false
  let hasUncertainVar = false
  let hasFlagFromVar = false
  let canSplitUnquoted = false
  let assembled = ''

  // Direct positional `"$@"` / `$@` / `$*` inside a known shell function call
  if (
    ctx.positionalArgs !== undefined
    && word.parts.length === 1
    && word.parts[0]!.type === 'param'
    && (word.parts[0]!.name === '@' || word.parts[0]!.name === '*')
  ) {
    const p = word.parts[0]!
    const expanded = p.name === '*' && p.quoted
      ? [ctx.positionalArgs.join(' ')]
      : [...ctx.positionalArgs]
    return {
      expandedTokens: expanded,
      rawToken: word.raw,
      hasCommandSub: false,
      hasProcSub: false,
      hasVarExpansion: true,
      hasUncertainVar: false,
      hasFlagFromVar: expanded.some(tok => tok.startsWith('-') && tok !== '-'),
    }
  }

  const subCtx: WalkContext = {
    ...ctx,
    inSubshell: true,
    receivesPipeInput: false,
    upstreamPipeLiteral: undefined,
  }

  for (const part of word.parts) {
    if (part.type === 'literal') {
      assembled += part.value
      continue
    }
    if (part.type === 'param') {
      hasVarExpansion = true
      if (ctx.positionalArgs !== undefined && (part.name === '@' || part.name === '*')) {
        const joined = ctx.positionalArgs.join(' ')
        if (!part.quoted && /\s/.test(joined.trim())) {
          canSplitUnquoted = true
        }
        if (ctx.positionalArgs.some(tok => tok.startsWith('-'))) {
          hasFlagFromVar = true
        }
        assembled += joined
        continue
      }
      if (ctx.positionalArgs !== undefined && /^[1-9]\d*$/.test(part.name) && (part.raw === `$${part.name}` || part.raw === `\${${part.name}}`)) {
        const posVal = ctx.positionalArgs[Number.parseInt(part.name, 10) - 1] ?? ''
        if (!part.quoted && /\s/.test(posVal.trim())) {
          canSplitUnquoted = true
        }
        if (posVal.trim().startsWith('-')) {
          hasFlagFromVar = true
        }
        assembled += posVal
        continue
      }
      if (part.complex) {
        hasUncertainVar = true
        assembled += part.raw
        continue
      }
      const binding = scope.get(part.name)
      if (binding?.status === 'literal') {
        if (!part.quoted && /\s/.test(binding.value.trim())) {
          canSplitUnquoted = true
        }
        if (binding.value.trim().startsWith('-')) {
          hasFlagFromVar = true
        }
        assembled += binding.value
      } else if (binding?.status === 'loop-var') {
        assembled += part.raw
      } else {
        hasUncertainVar = true
        assembled += part.raw
      }
      continue
    }
    if (part.type === 'command-sub') {
      hasCommandSub = true
      walkProgramNode(
        part.program,
        cloneScope(scope),
        subCtx,
        commandsOut,
        redirsOut,
      )
      const resolvedEcho = resolveSimpleEchoCommandSub(part.program)
      if (resolvedEcho !== null) {
        if (!part.quoted && /\s/.test(resolvedEcho.trim())) {
          canSplitUnquoted = true
        }
        if (resolvedEcho.trim().startsWith('-')) {
          hasFlagFromVar = true
        }
        assembled += resolvedEcho
      } else {
        assembled += part.raw
      }
      continue
    }
    if (part.type === 'proc-sub') {
      hasProcSub = true
      walkProgramNode(
        part.program,
        cloneScope(scope),
        subCtx,
        commandsOut,
        redirsOut,
      )
      assembled += part.raw
      continue
    }
    if (part.type === 'arith-sub') {
      hasVarExpansion = true
      for (const prog of part.embeddedPrograms) {
        hasCommandSub = true
        walkProgramNode(
          prog,
          cloneScope(scope),
          subCtx,
          commandsOut,
          redirsOut,
        )
      }
      assembled += part.raw
    }
  }

  const expandedTokens = canSplitUnquoted
    ? assembled.trim().split(/\s+/).filter(Boolean)
    : [assembled]

  if (hasVarExpansion && expandedTokens.some(tok => tok.startsWith('-') && tok !== '-')) {
    hasFlagFromVar = true
  }

  return {
    expandedTokens,
    rawToken: word.raw,
    hasCommandSub,
    hasProcSub,
    hasVarExpansion,
    hasUncertainVar,
    hasFlagFromVar,
  }
}

function evaluateRedirections(
  nodes: readonly BashRedirectionNode[],
  scope: VariableScope,
  ctx: WalkContext,
  commandsOut: ExtractedShellCommand[],
  redirsOut: ExtractedShellRedirection[],
): { list: ExtractedShellRedirection[]; hasCommandSub: boolean; hasProcSub: boolean; hasBraceOverflow: boolean } {
  const list: ExtractedShellRedirection[] = []
  let hasCommandSub = false
  let hasProcSub = false
  let hasBraceOverflow = false
  for (const r of nodes) {
    const braceRes = expandWordBraces(r.target, MAX_STATIC_BRACE_EXPANSIONS)
    if (braceRes.overflowed) hasBraceOverflow = true
    for (const targetWord of braceRes.words) {
      const evalTarget = evaluateWordInScope(targetWord, scope, ctx, commandsOut, redirsOut)
      if (evalTarget.hasCommandSub) hasCommandSub = true
      if (evalTarget.hasProcSub) hasProcSub = true
      const targets = evalTarget.expandedTokens.length > 0 ? evalTarget.expandedTokens : [targetWord.raw]
      for (const t of targets) {
        const extracted: ExtractedShellRedirection = {
          op: r.op,
          target: t,
          isOutput: r.isOutput,
          hasDynamicTarget: evalTarget.hasCommandSub || evalTarget.hasProcSub || evalTarget.hasVarExpansion || braceRes.overflowed,
          ...(r.target.heredocBody !== undefined ? { heredocBody: r.target.heredocBody } : {}),
        }
        list.push(extracted)
        redirsOut.push(extracted)
      }
    }
  }
  return { list, hasCommandSub, hasProcSub, hasBraceOverflow }
}

function walkProgramNode(
  program: BashProgramNode,
  scope: VariableScope,
  ctx: WalkContext,
  commandsOut: ExtractedShellCommand[],
  redirsOut: ExtractedShellRedirection[],
): void {
  for (const item of program.items) {
    const itemCtx: WalkContext = item.background ? { ...ctx, inBackground: true } : ctx
    walkAndOrNode(item.andOr, scope, itemCtx, commandsOut, redirsOut)
    if (item.background) {
      // Background `&` runs asynchronously in a subshell; reset uncertain bindings across `&`
      resetScopeAcrossBranchBoundary(scope)
    }
  }
}

function walkAndOrNode(
  andOr: BashAndOrNode,
  scope: VariableScope,
  ctx: WalkContext,
  commandsOut: ExtractedShellCommand[],
  redirsOut: ExtractedShellRedirection[],
): void {
  walkPipelineNode(andOr.first, scope, ctx, commandsOut, redirsOut)
  for (const link of andOr.rest) {
    if (link.op === '||') {
      // Left branch failed partway; reset variable assumptions across `||`
      resetScopeAcrossBranchBoundary(scope)
    }
    walkPipelineNode(link.right, scope, ctx, commandsOut, redirsOut)
  }
}

function walkPipelineNode(
  pipeline: BashPipelineNode,
  scope: VariableScope,
  ctx: WalkContext,
  commandsOut: ExtractedShellCommand[],
  redirsOut: ExtractedShellRedirection[],
): void {
  if (pipeline.commands.length === 1) {
    walkCommandNode(pipeline.commands[0]!, scope, ctx, commandsOut, redirsOut)
    return
  }
  // Multi-stage pipeline `A | B`: reset variable bindings across `|` and propagate upstream static stdout
  let prevStaticStdout: string | undefined
  for (let idx = 0; idx < pipeline.commands.length; idx += 1) {
    const preStageScope = cloneScope(scope)
    if (idx > 0) {
      resetScopeAcrossBranchBoundary(scope)
    }
    const stageScope = cloneScope(scope)
    const stageCtx: WalkContext = idx > 0
      ? {
          ...ctx,
          receivesPipeInput: true,
          upstreamPipeLiteral: prevStaticStdout,
        }
      : ctx
    walkCommandNode(pipeline.commands[idx]!, stageScope, stageCtx, commandsOut, redirsOut)
    prevStaticStdout = resolveStaticCommandStdout(pipeline.commands[idx]!, preStageScope) ?? undefined
  }
  resetScopeAcrossBranchBoundary(scope)
}

function shellQuoteArgForAliasExpansion(arg: string): string {
  if (arg.length > 0 && /^[A-Za-z0-9_./:@%+=-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

function walkCommandNode(
  node: BashCommandNode,
  scope: VariableScope,
  ctx: WalkContext,
  commandsOut: ExtractedShellCommand[],
  redirsOut: ExtractedShellRedirection[],
): void {
  switch (node.type) {
    case 'SimpleCommand': {
      const envAssignments: Array<{ name: string; value: string; hasDynamicPart: boolean }> = []
      let cmdSubInAssign = false
      let procSubInAssign = false

      for (const asgn of node.assignments) {
        const ev = evaluateWordInScope(asgn.value, scope, ctx, commandsOut, redirsOut)
        if (ev.hasCommandSub) cmdSubInAssign = true
        if (ev.hasProcSub) procSubInAssign = true
        const val = ev.expandedTokens.join(' ')
        const dynamic = ev.hasCommandSub || ev.hasProcSub || ev.hasVarExpansion
        envAssignments.push({ name: asgn.name, value: val, hasDynamicPart: dynamic })

        // Pure assignment statement (`FLAG=-rf`) mutates current shell variable scope
        if (node.words.length === 0) {
          if (!dynamic) {
            const prev = scope.get(asgn.name)
            const nextVal = asgn.append && prev?.status === 'literal' ? `${prev.value}${val}` : val
            scope.set(asgn.name, { status: 'literal', value: nextVal })
          } else {
            scope.set(asgn.name, { status: 'uncertain' })
          }
        }
      }

      const redirEval = evaluateRedirections(node.redirections, scope, ctx, commandsOut, redirsOut)
      const allRedirs = [...ctx.enclosingRedirections, ...redirEval.list]

      if (node.words.length === 0) {
        // Pure assignment or bare redirection without a command word
        return
      }

      const argv: string[] = []
      const rawArgv: string[] = []
      let hasCommandSubstitution = cmdSubInAssign || redirEval.hasCommandSub
      let hasProcessSubstitution = procSubInAssign || redirEval.hasProcSub
      let hasDynamicCommandName = false
      let hasDynamicFlagExpansion = false
      let hasUncertainVarExpansion = false
      let hasAnyVarExpansion = envAssignments.some(a => a.hasDynamicPart)
      let hasDynamicExpansion = redirEval.hasBraceOverflow
      let hasBraceExpansion = false
      let remainingBraceBudget = MAX_STATIC_BRACE_EXPANSIONS

      for (let wIdx = 0; wIdx < node.words.length; wIdx += 1) {
        const rawWord = node.words[wIdx]!
        rawArgv.push(rawWord.raw)

        const braceRes = expandWordBraces(rawWord, remainingBraceBudget)
        if (braceRes.didExpand) {
          hasBraceExpansion = true
        }
        if (braceRes.overflowed) {
          hasDynamicExpansion = true
        }
        const nextTotalEstimate = (argv.length + braceRes.words.length)
        if (nextTotalEstimate > MAX_STATIC_BRACE_EXPANSIONS * 2) {
          hasDynamicExpansion = true
        }
        remainingBraceBudget = Math.max(1, MAX_STATIC_BRACE_EXPANSIONS - Math.min(MAX_STATIC_BRACE_EXPANSIONS - 1, braceRes.words.length - 1))

        for (let bIdx = 0; bIdx < braceRes.words.length; bIdx += 1) {
          const word = braceRes.words[bIdx]!
          const ev = evaluateWordInScope(word, scope, ctx, commandsOut, redirsOut)
          argv.push(...ev.expandedTokens)
          if (ev.hasCommandSub) hasCommandSubstitution = true
          if (ev.hasProcSub) hasProcessSubstitution = true
          if (ev.hasVarExpansion) hasAnyVarExpansion = true
          if (ev.hasUncertainVar) hasUncertainVarExpansion = true
          const isCommandHeadToken = wIdx === 0 && bIdx === 0
          if (isCommandHeadToken && (ev.hasCommandSub || ev.hasProcSub || ev.hasVarExpansion)) {
            // Inside a known function call, `$1` resolved to a concrete literal arg is already expanded in `argv[0]`
            const resolvedFromPositional = ctx.positionalArgs !== undefined && !ev.hasUncertainVar && !ev.hasCommandSub && !ev.hasProcSub
            if (!resolvedFromPositional) {
              hasDynamicCommandName = true
            }
          }
          if (!isCommandHeadToken && ev.hasFlagFromVar) {
            const resolvedFromPositional = ctx.positionalArgs !== undefined && !ev.hasUncertainVar && !ev.hasCommandSub && !ev.hasProcSub
            if (!resolvedFromPositional) {
              hasDynamicFlagExpansion = true
            }
          }
        }
      }

      // Builtin export / local / declare / typeset / readonly / alias / unset tracking
      const headCmd = argv[0]
      if (headCmd === 'export' || headCmd === 'local' || headCmd === 'declare' || headCmd === 'typeset' || headCmd === 'readonly') {
        for (const w of node.words.slice(1)) {
          const asgn = splitAssignmentWord(w, {
            startMs: 0,
            maxBytes: 0,
            maxNodes: 0,
            maxParseMs: 0,
            maxDepth: 0,
            nodeCount: 0,
            hadUnsafeHeredoc: false,
            tick() {},
            allocNode() {},
          })
          if (asgn) {
            const lit = isSimpleLiteralWord(asgn.value)
            scope.set(asgn.name, lit !== null ? { status: 'literal', value: lit } : { status: 'uncertain' })
          }
        }
      } else if (headCmd === 'unset') {
        for (const arg of argv.slice(1)) {
          if (!arg.startsWith('-')) scope.delete(arg)
        }
      } else if (headCmd === 'alias') {
        for (const arg of argv.slice(1)) {
          if (arg.startsWith('-')) continue
          const eqIdx = arg.indexOf('=')
          if (eqIdx > 0) {
            const aliasName = arg.slice(0, eqIdx).trim()
            const aliasBody = arg.slice(eqIdx + 1)
            if (aliasName) {
              ctx.aliases.set(aliasName, aliasBody)
              if (aliasBody.trim().length > 0 && ctx.depth < ctx.tracker.maxDepth) {
                const aliasProg = parseBashSubprogram(aliasBody, ctx.tracker, ctx.depth + 1)
                walkProgramNode(
                  aliasProg,
                  cloneScope(scope),
                  {
                    ...ctx,
                    depth: ctx.depth + 1,
                    receivesPipeInput: false,
                    upstreamPipeLiteral: undefined,
                  },
                  commandsOut,
                  redirsOut,
                )
              }
            }
          }
        }
      } else if (headCmd === 'unalias') {
        if (argv.includes('-a')) {
          ctx.aliases.clear()
        } else {
          for (const arg of argv.slice(1)) {
            if (!arg.startsWith('-')) ctx.aliases.delete(arg)
          }
        }
      }

      commandsOut.push({
        argv,
        rawArgv,
        envAssignments,
        redirections: allRedirs,
        hasOutputRedirect: allRedirs.some(r => r.isOutput),
        hasCommandSubstitution,
        hasProcessSubstitution,
        inSubshell: ctx.inSubshell,
        inBackground: ctx.inBackground,
        inFunctionDef: ctx.inFunctionDef,
        hasDynamicCommandName,
        hasDynamicFlagExpansion,
        hasUncertainVarExpansion,
        hasAnyVarExpansion,
        ...(hasDynamicExpansion ? { hasDynamicExpansion: true } : {}),
        ...(hasBraceExpansion ? { hasBraceExpansion: true } : {}),
        ...(ctx.receivesPipeInput ? { receivesPipeInput: true } : {}),
        ...(ctx.upstreamPipeLiteral !== undefined ? { upstreamPipeLiteral: ctx.upstreamPipeLiteral } : {}),
      })

      // Propagate shell function call body with bound positional arguments (`f() { rm "$@"; }; f -rf /` -> `rm -rf /`)
      if (
        headCmd
        && ctx.functions.has(headCmd)
        && !ctx.activeFunctions.has(headCmd)
        && ctx.activeFunctions.size < 8
      ) {
        const fnDef = ctx.functions.get(headCmd)!
        const nextActive = new Set(ctx.activeFunctions)
        nextActive.add(headCmd)
        const callScope = cloneScope(scope)
        walkCommandNode(
          fnDef.body,
          callScope,
          {
            ...ctx,
            inFunctionDef: false,
            activeFunctions: nextActive,
            positionalArgs: argv.slice(1),
            enclosingRedirections: allRedirs,
          },
          commandsOut,
          redirsOut,
        )
      }

      // Propagate Zsh/Bash alias call expansion with caller arguments (`alias x='rm -rf'; x /` -> `rm -rf /`)
      if (
        headCmd
        && ctx.aliases.has(headCmd)
        && !ctx.activeAliases.has(headCmd)
        && ctx.activeAliases.size < 8
        && ctx.depth < ctx.tracker.maxDepth
      ) {
        const aliasBody = ctx.aliases.get(headCmd)!
        const nextAliases = new Set(ctx.activeAliases)
        nextAliases.add(headCmd)
        const trailing = argv.slice(1).map(shellQuoteArgForAliasExpansion).join(' ')
        const expandedScript = trailing ? `${aliasBody} ${trailing}` : aliasBody
        const aliasProg = parseBashSubprogram(expandedScript, ctx.tracker, ctx.depth + 1)
        walkProgramNode(
          aliasProg,
          cloneScope(scope),
          {
            ...ctx,
            depth: ctx.depth + 1,
            activeAliases: nextAliases,
            enclosingRedirections: allRedirs,
          },
          commandsOut,
          redirsOut,
        )
      }
      return
    }

    case 'Subshell': {
      const redirEval = evaluateRedirections(node.redirections, scope, ctx, commandsOut, redirsOut)
      const subScope = cloneScope(scope)
      walkProgramNode(
        node.body,
        subScope,
        {
          ...ctx,
          inSubshell: true,
          enclosingRedirections: [...ctx.enclosingRedirections, ...redirEval.list],
        },
        commandsOut,
        redirsOut,
      )
      return
    }

    case 'BraceGroup': {
      const redirEval = evaluateRedirections(node.redirections, scope, ctx, commandsOut, redirsOut)
      walkProgramNode(
        node.body,
        scope,
        {
          ...ctx,
          enclosingRedirections: [...ctx.enclosingRedirections, ...redirEval.list],
        },
        commandsOut,
        redirsOut,
      )
      return
    }

    case 'IfClause': {
      const redirEval = evaluateRedirections(node.redirections, scope, ctx, commandsOut, redirsOut)
      const nextCtx: WalkContext = {
        ...ctx,
        enclosingRedirections: [...ctx.enclosingRedirections, ...redirEval.list],
      }
      const branchScopes: VariableScope[] = []
      let rollingCondScope = cloneScope(scope)
      for (const br of node.branches) {
        walkProgramNode(br.condition, rollingCondScope, nextCtx, commandsOut, redirsOut)
        const bodyScope = cloneScope(rollingCondScope)
        walkProgramNode(br.body, bodyScope, nextCtx, commandsOut, redirsOut)
        branchScopes.push(bodyScope)
        resetScopeAcrossBranchBoundary(rollingCondScope)
      }
      if (node.elseBody) {
        const elseScope = cloneScope(rollingCondScope)
        walkProgramNode(node.elseBody, elseScope, nextCtx, commandsOut, redirsOut)
        branchScopes.push(elseScope)
      } else {
        branchScopes.push(cloneScope(scope))
      }
      const merged = mergeBranchScopes(scope, branchScopes)
      scope.clear()
      for (const [k, v] of merged) scope.set(k, v)
      return
    }

    case 'ForClause': {
      const redirEval = evaluateRedirections(node.redirections, scope, ctx, commandsOut, redirsOut)
      const nextCtx: WalkContext = {
        ...ctx,
        enclosingRedirections: [...ctx.enclosingRedirections, ...redirEval.list],
      }
      if (node.items) {
        for (const itemWord of node.items) {
          evaluateWordInScope(itemWord, scope, nextCtx, commandsOut, redirsOut)
        }
      }
      if (node.arithmeticHeaderPrograms) {
        for (const prog of node.arithmeticHeaderPrograms) {
          walkProgramNode(prog, cloneScope(scope), { ...nextCtx, inSubshell: true }, commandsOut, redirsOut)
        }
      }
      const loopScope = cloneScope(scope)
      loopScope.set(node.variable, { status: 'loop-var' })
      walkProgramNode(node.body, loopScope, nextCtx, commandsOut, redirsOut)
      const merged = mergeBranchScopes(scope, [scope, loopScope])
      scope.clear()
      for (const [k, v] of merged) scope.set(k, v)
      return
    }

    case 'WhileClause': {
      const redirEval = evaluateRedirections(node.redirections, scope, ctx, commandsOut, redirsOut)
      const nextCtx: WalkContext = {
        ...ctx,
        enclosingRedirections: [...ctx.enclosingRedirections, ...redirEval.list],
      }
      const loopScope = cloneScope(scope)
      walkProgramNode(node.condition, loopScope, nextCtx, commandsOut, redirsOut)
      walkProgramNode(node.body, loopScope, nextCtx, commandsOut, redirsOut)
      const merged = mergeBranchScopes(scope, [scope, loopScope])
      scope.clear()
      for (const [k, v] of merged) scope.set(k, v)
      return
    }

    case 'CaseClause': {
      const redirEval = evaluateRedirections(node.redirections, scope, ctx, commandsOut, redirsOut)
      const nextCtx: WalkContext = {
        ...ctx,
        enclosingRedirections: [...ctx.enclosingRedirections, ...redirEval.list],
      }
      evaluateWordInScope(node.word, scope, nextCtx, commandsOut, redirsOut)
      const armScopes: VariableScope[] = [cloneScope(scope)]
      for (const arm of node.arms) {
        for (const pat of arm.patterns) {
          evaluateWordInScope(pat, scope, nextCtx, commandsOut, redirsOut)
        }
        const armScope = cloneScope(scope)
        walkProgramNode(arm.body, armScope, nextCtx, commandsOut, redirsOut)
        armScopes.push(armScope)
      }
      const merged = mergeBranchScopes(scope, armScopes)
      scope.clear()
      for (const [k, v] of merged) scope.set(k, v)
      return
    }

    case 'ConditionalCommand': {
      const redirEval = evaluateRedirections(node.redirections, scope, ctx, commandsOut, redirsOut)
      const allRedirs = [...ctx.enclosingRedirections, ...redirEval.list]
      let hasCommandSub = redirEval.hasCommandSub
      let hasProcSub = redirEval.hasProcSub
      let hasVar = false
      let hasUncertain = false
      const argv: string[] = ['[[']
      const rawArgv: string[] = ['[[']
      for (const w of node.words) {
        const ev = evaluateWordInScope(w, scope, ctx, commandsOut, redirsOut)
        argv.push(...ev.expandedTokens)
        rawArgv.push(ev.rawToken)
        if (ev.hasCommandSub) hasCommandSub = true
        if (ev.hasProcSub) hasProcSub = true
        if (ev.hasVarExpansion) hasVar = true
        if (ev.hasUncertainVar) hasUncertain = true
      }
      argv.push(']]')
      rawArgv.push(']]')
      commandsOut.push({
        argv,
        rawArgv,
        envAssignments: [],
        redirections: allRedirs,
        hasOutputRedirect: allRedirs.some(r => r.isOutput),
        hasCommandSubstitution: hasCommandSub,
        hasProcessSubstitution: hasProcSub,
        inSubshell: ctx.inSubshell,
        inBackground: ctx.inBackground,
        inFunctionDef: ctx.inFunctionDef,
        hasDynamicCommandName: false,
        hasDynamicFlagExpansion: false,
        hasUncertainVarExpansion: hasUncertain,
        hasAnyVarExpansion: hasVar,
      })
      return
    }

    case 'ArithmeticCommand': {
      evaluateRedirections(node.redirections, scope, ctx, commandsOut, redirsOut)
      for (const prog of node.embeddedPrograms) {
        walkProgramNode(prog, cloneScope(scope), { ...ctx, inSubshell: true }, commandsOut, redirsOut)
      }
      return
    }

    case 'FunctionDef': {
      ctx.functions.set(node.name, node)
      const redirEval = evaluateRedirections(node.redirections, scope, ctx, commandsOut, redirsOut)
      const fnScope = cloneScope(scope)
      walkCommandNode(
        node.body,
        fnScope,
        {
          ...ctx,
          inFunctionDef: true,
          positionalArgs: undefined,
          enclosingRedirections: [...ctx.enclosingRedirections, ...redirEval.list],
        },
        commandsOut,
        redirsOut,
      )
      return
    }
  }
}

export function parseBashAst(
  command: string,
  options: ShellAstBudgetOptions = {},
): BashAstParseResult {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_SHELL_AST_BYTES
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_SHELL_AST_NODES
  const maxParseMs = options.maxParseMs ?? DEFAULT_MAX_SHELL_AST_PARSE_MS
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_SHELL_AST_DEPTH

  if (command.length > maxBytes || Buffer.byteLength(command, 'utf8') > maxBytes) {
    return {
      kind: 'too-complex',
      reason: `Shell command exceeds ${maxBytes}-byte AST budget`,
      partialCommands: [],
    }
  }

  const startMs = performance.now()
  let ticks = 0
  const tracker: ParseTracker = {
    startMs,
    maxBytes,
    maxNodes,
    maxParseMs,
    maxDepth,
    nodeCount: 0,
    hadUnsafeHeredoc: false,
    tick() {
      ticks += 1
      if ((ticks & 63) === 0 && performance.now() - startMs > maxParseMs) {
        throw new AstTooComplexError(`Shell AST parse time exceeded ${maxParseMs}ms budget`)
      }
    },
    allocNode() {
      this.nodeCount += 1
      if (this.nodeCount > maxNodes) {
        throw new AstTooComplexError(`Shell AST node count exceeded ${maxNodes} budget`)
      }
      if ((this.nodeCount & 63) === 0 && performance.now() - startMs > maxParseMs) {
        throw new AstTooComplexError(`Shell AST parse time exceeded ${maxParseMs}ms budget`)
      }
    },
  }

  const commands: ExtractedShellCommand[] = []
  const allRedirections: ExtractedShellRedirection[] = []
  try {
    const program = parseBashSubprogram(command, tracker, 0)
    const rootScope: VariableScope = new Map()
    walkProgramNode(
      program,
      rootScope,
      {
        inSubshell: false,
        inBackground: false,
        inFunctionDef: false,
        receivesPipeInput: false,
        enclosingRedirections: [],
        functions: new Map(),
        aliases: new Map(),
        activeFunctions: new Set(),
        activeAliases: new Set(),
        tracker,
        depth: 0,
      },
      commands,
      allRedirections,
    )
    const elapsedMs = performance.now() - startMs
    if (elapsedMs > maxParseMs) {
      return {
        kind: 'too-complex',
        reason: `Shell AST parse time exceeded ${maxParseMs}ms budget`,
        partialCommands: commands,
      }
    }
    return {
      kind: 'ok',
      program,
      commands,
      allRedirections,
      nodeCount: tracker.nodeCount,
      elapsedMs,
      hadUnsafeHeredoc: tracker.hadUnsafeHeredoc,
    }
  } catch (error) {
    return {
      kind: 'too-complex',
      reason: error instanceof Error ? error.message : 'Unparseable shell syntax',
      partialCommands: commands,
    }
  }
}
