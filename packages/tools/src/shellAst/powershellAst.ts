import { performance } from 'node:perf_hooks'
import {
  DEFAULT_MAX_SHELL_AST_BYTES,
  DEFAULT_MAX_SHELL_AST_DEPTH,
  DEFAULT_MAX_SHELL_AST_NODES,
  DEFAULT_MAX_SHELL_AST_PARSE_MS,
  type ExtractedShellCommand,
  type ExtractedShellRedirection,
  type ShellAstBudgetOptions,
} from './bashAst'

export type PowerShellWordPart =
  | { type: 'literal'; value: string; quoted: 'none' | 'single' | 'double'; hadBacktickEscape: boolean }
  | { type: 'var'; name: string; scopePrefix?: string; raw: string; quoted: boolean }
  | { type: 'subexpr'; kind: 'dollar-paren' | 'at-paren' | 'paren' | 'scriptblock'; raw: string; program: PowerShellProgramNode }

export interface PowerShellWordNode {
  type: 'PsWord'
  raw: string
  parts: PowerShellWordPart[]
}

export interface PowerShellRedirectionNode {
  type: 'PsRedirection'
  stream?: string
  op: '>' | '>>' | '>&1'
  target?: PowerShellWordNode
  isOutput: boolean
}

export type PowerShellStatementNode =
  | {
      type: 'PsSimpleCommand'
      callOperator?: '&' | '.'
      words: PowerShellWordNode[]
      redirections: PowerShellRedirectionNode[]
    }
  | {
      type: 'PsVarAssignment'
      name: string
      scopePrefix?: string
      valueExpr: PowerShellProgramNode
    }
  | {
      type: 'PsControlFlow'
      keyword: string
      clauses: PowerShellProgramNode[]
    }

export interface PowerShellPipelineNode {
  type: 'PsPipeline'
  stages: PowerShellStatementNode[]
}

export interface PowerShellChainNode {
  type: 'PsChain'
  first: PowerShellPipelineNode
  rest: Array<{ op: '&&' | '||'; right: PowerShellPipelineNode }>
}

export interface PowerShellProgramNode {
  type: 'PsProgram'
  items: Array<{ chain: PowerShellChainNode; background: boolean }>
}

export type PowerShellAstParseResult =
  | {
      kind: 'ok'
      program: PowerShellProgramNode
      commands: ExtractedShellCommand[]
      allRedirections: ExtractedShellRedirection[]
      nodeCount: number
      elapsedMs: number
      hasDotNetStaticInvoke: boolean
    }
  | {
      kind: 'too-complex'
      reason: string
      partialCommands: ExtractedShellCommand[]
      hasDotNetStaticInvoke: boolean
    }

class PsTooComplexError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PsTooComplexError'
  }
}

interface PsTracker {
  readonly startMs: number
  readonly maxNodes: number
  readonly maxParseMs: number
  readonly maxDepth: number
  nodeCount: number
  hasDotNetStaticInvoke: boolean
  tick(): void
  allocNode(): void
}

type PsToken =
  | { kind: 'eof' }
  | { kind: 'newline' }
  | { kind: 'op'; value: ';' | '|' | '&&' | '||' | '&' | '.' | '=' }
  | { kind: 'redir'; stream?: string; op: '>' | '>>' | '>&1' }
  | { kind: 'group'; groupKind: 'paren' | 'scriptblock' | 'dollar-paren' | 'at-paren'; raw: string; program: PowerShellProgramNode }
  | { kind: 'word'; word: PowerShellWordNode }

function decodePowerShellBacktickChar(ch: string): string {
  switch (ch) {
    case 'n':
      return '\n'
    case 'r':
      return '\r'
    case 't':
      return '\t'
    case '0':
      return '\0'
    case 'a':
      return '\x07'
    case 'b':
      return '\b'
    case 'f':
      return '\f'
    case 'v':
      return '\v'
    default:
      // In PowerShell, backtick before any ordinary character (`i`e`x) yields the literal character!
      return ch
  }
}

function findBalancedPowerShellSpan(
  src: string,
  openIdx: number,
  openChar: '(' | '{',
  closeChar: ')' | '}',
  tracker: PsTracker,
): number {
  let i = openIdx
  let depth = 1
  let inSingle = false
  let inDouble = false

  while (i < src.length) {
    tracker.tick()
    const ch = src[i]!
    const next = src[i + 1]

    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 2
        continue
      }
      if (ch === "'") inSingle = false
      i += 1
      continue
    }

    if (inDouble) {
      if (ch === '`' && next !== undefined) {
        i += 2
        continue
      }
      if (ch === '"' && next === '"') {
        i += 2
        continue
      }
      if (ch === '"') inDouble = false
      i += 1
      continue
    }

    if (ch === '<' && next === '#') {
      const endComment = src.indexOf('#>', i + 2)
      if (endComment < 0) throw new PsTooComplexError('Unterminated <# ... #> block comment')
      i = endComment + 2
      continue
    }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i += 1
      continue
    }
    if (ch === '`' && next !== undefined) {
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
    if (ch === openChar) {
      depth += 1
      i += 1
      continue
    }
    if (ch === closeChar) {
      depth -= 1
      if (depth === 0) return i
      i += 1
      continue
    }
    i += 1
  }

  throw new PsTooComplexError(`Unclosed PowerShell "${openChar}...${closeChar}" expression`)
}

class PowerShellLexer {
  private pos = 0

  constructor(
    private readonly src: string,
    private readonly tracker: PsTracker,
    private readonly depth: number,
  ) {
    if (depth > tracker.maxDepth) {
      throw new PsTooComplexError('Exceeded maximum PowerShell AST recursion depth')
    }
  }

  tokenizeAll(): PsToken[] {
    const tokens: PsToken[] = []
    while (true) {
      this.tracker.tick()
      const tok = this.nextToken()
      tokens.push(tok)
      if (tok.kind === 'eof') break
    }
    return tokens
  }

  private skipHorizontalSpaceAndComments(): void {
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!
      const next = this.src[this.pos + 1]
      if (ch === ' ' || ch === '\t') {
        this.pos += 1
        continue
      }
      // Line continuation with backtick + newline
      if (ch === '`' && next === '\n') {
        this.pos += 2
        continue
      }
      if (ch === '`' && next === '\r' && this.src[this.pos + 2] === '\n') {
        this.pos += 3
        continue
      }
      // Block comment `<# ... #>`
      if (ch === '<' && next === '#') {
        const close = this.src.indexOf('#>', this.pos + 2)
        if (close < 0) {
          throw new PsTooComplexError('Unterminated PowerShell <# ... #> block comment')
        }
        this.pos = close + 2
        continue
      }
      // Single-line comment `# ...`
      if (ch === '#') {
        while (this.pos < this.src.length && this.src[this.pos] !== '\n') {
          this.pos += 1
        }
        break
      }
      break
    }
  }

  private nextToken(): PsToken {
    this.skipHorizontalSpaceAndComments()
    if (this.pos >= this.src.length) return { kind: 'eof' }

    const ch = this.src[this.pos]!
    const next = this.src[this.pos + 1]

    if (ch === '\n') {
      this.pos += 1
      return { kind: 'newline' }
    }
    if (ch === '\r' && next === '\n') {
      this.pos += 2
      return { kind: 'newline' }
    }

    if (ch === ';') {
      this.pos += 1
      return { kind: 'op', value: ';' }
    }
    if (ch === '|') {
      if (next === '|') {
        this.pos += 2
        return { kind: 'op', value: '||' }
      }
      this.pos += 1
      return { kind: 'op', value: '|' }
    }
    if (ch === '&') {
      if (next === '&') {
        this.pos += 2
        return { kind: 'op', value: '&&' }
      }
      this.pos += 1
      return { kind: 'op', value: '&' }
    }
    if (ch === '=') {
      this.pos += 1
      return { kind: 'op', value: '=' }
    }

    // Dot-source operator `. <space>` vs relative path `.\foo` or `./foo` or `..`
    if (ch === '.' && (next === undefined || next === ' ' || next === '\t' || next === '(' || next === '{' || next === '"' || next === "'" || next === '$')) {
      this.pos += 1
      return { kind: 'op', value: '.' }
    }

    // Subexpressions & blocks at token boundary
    if (ch === '$' && next === '(') {
      const end = findBalancedPowerShellSpan(this.src, this.pos + 2, '(', ')', this.tracker)
      const inner = this.src.slice(this.pos + 2, end)
      const raw = this.src.slice(this.pos, end + 1)
      const program = parsePsSubprogram(inner, this.tracker, this.depth + 1)
      this.pos = end + 1
      this.tracker.allocNode()
      return { kind: 'group', groupKind: 'dollar-paren', raw, program }
    }
    if (ch === '@' && next === '(') {
      const end = findBalancedPowerShellSpan(this.src, this.pos + 2, '(', ')', this.tracker)
      const inner = this.src.slice(this.pos + 2, end)
      const raw = this.src.slice(this.pos, end + 1)
      const program = parsePsSubprogram(inner, this.tracker, this.depth + 1)
      this.pos = end + 1
      this.tracker.allocNode()
      return { kind: 'group', groupKind: 'at-paren', raw, program }
    }
    if (ch === '(') {
      const end = findBalancedPowerShellSpan(this.src, this.pos + 1, '(', ')', this.tracker)
      const inner = this.src.slice(this.pos + 1, end)
      const raw = this.src.slice(this.pos, end + 1)
      const program = parsePsSubprogram(inner, this.tracker, this.depth + 1)
      this.pos = end + 1
      this.tracker.allocNode()
      return { kind: 'group', groupKind: 'paren', raw, program }
    }
    if (ch === '{') {
      const end = findBalancedPowerShellSpan(this.src, this.pos + 1, '{', '}', this.tracker)
      const inner = this.src.slice(this.pos + 1, end)
      const raw = this.src.slice(this.pos, end + 1)
      const program = parsePsSubprogram(inner, this.tracker, this.depth + 1)
      this.pos = end + 1
      this.tracker.allocNode()
      return { kind: 'group', groupKind: 'scriptblock', raw, program }
    }

    // Stream redirections: `>`, `>>`, `2>`, `2>>`, `*>`, `*>>`, `2>&1`, `*>&1`
    if (
      ch === '>'
      || ((ch === '*' || (ch >= '1' && ch <= '6')) && next === '>')
    ) {
      const stream = ch === '>' ? undefined : ch
      if (stream) this.pos += 1
      // Now `this.src[this.pos]` === `>`
      if (this.src[this.pos + 1] === '&' && this.src[this.pos + 2] >= '1' && this.src[this.pos + 2] <= '6') {
        this.pos += 3
        return { kind: 'redir', stream, op: '>&1' }
      }
      if (this.src[this.pos + 1] === '>') {
        this.pos += 2
        return { kind: 'redir', stream, op: '>>' }
      }
      this.pos += 1
      return { kind: 'redir', stream, op: '>' }
    }

    // Here-strings `@'\n...\n'@` and `@"\n...\n"@`
    if (ch === '@' && (next === "'" || next === '"') && (this.src[this.pos + 2] === '\n' || (this.src[this.pos + 2] === '\r' && this.src[this.pos + 3] === '\n'))) {
      return { kind: 'word', word: this.lexHereString(next) }
    }

    return { kind: 'word', word: this.lexWord() }
  }

  private lexHereString(quoteChar: "'" | '"'): PowerShellWordNode {
    const start = this.pos
    this.pos += 2
    if (this.src[this.pos] === '\r') this.pos += 1
    this.pos += 1 // skip `\n`
    const closeSeq = `\n${quoteChar}@`
    let body = ''
    let matched = false

    while (this.pos < this.src.length) {
      this.tracker.tick()
      const lineEnd = this.src.indexOf('\n', this.pos)
      const rawLine = lineEnd >= 0 ? this.src.slice(this.pos, lineEnd) : this.src.slice(this.pos)
      this.pos = lineEnd >= 0 ? lineEnd + 1 : this.src.length
      const cleanLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (cleanLine === `${quoteChar}@`) {
        matched = true
        break
      }
      body += `${cleanLine}\n`
    }
    if (!matched && !body.endsWith(closeSeq)) {
      throw new PsTooComplexError(`Unterminated PowerShell @${quoteChar} ... ${quoteChar}@ here-string`)
    }

    const parts: PowerShellWordPart[] = []
    if (quoteChar === "'") {
      this.tracker.allocNode()
      parts.push({ type: 'literal', value: body, quoted: 'single', hadBacktickEscape: false })
    } else {
      this.parseExpandableDoubleContentInto(body, parts)
    }
    this.tracker.allocNode()
    return {
      type: 'PsWord',
      raw: this.src.slice(start, this.pos),
      parts,
    }
  }

  private parseExpandableDoubleContentInto(content: string, parts: PowerShellWordPart[]): void {
    let i = 0
    let lit = ''
    let hadBacktick = false
    const flushLit = () => {
      if (lit.length > 0) {
        this.tracker.allocNode()
        parts.push({ type: 'literal', value: lit, quoted: 'double', hadBacktickEscape: hadBacktick })
        lit = ''
        hadBacktick = false
      }
    }

    while (i < content.length) {
      this.tracker.tick()
      const ch = content[i]!
      const next = content[i + 1]
      if (ch === '`' && next !== undefined) {
        hadBacktick = true
        lit += decodePowerShellBacktickChar(next)
        i += 2
        continue
      }
      if (ch === '$' && next === '(') {
        flushLit()
        const end = findBalancedPowerShellSpan(content, i + 2, '(', ')', this.tracker)
        const inner = content.slice(i + 2, end)
        const raw = content.slice(i, end + 1)
        const program = parsePsSubprogram(inner, this.tracker, this.depth + 1)
        this.tracker.allocNode()
        parts.push({ type: 'subexpr', kind: 'dollar-paren', raw, program })
        i = end + 1
        continue
      }
      if (ch === '$') {
        flushLit()
        const consumed = this.readVariableFrom(content, i, true)
        parts.push(consumed.part)
        i = consumed.nextIdx
        continue
      }
      lit += ch
      i += 1
    }
    flushLit()
    if (parts.length === 0) {
      this.tracker.allocNode()
      parts.push({ type: 'literal', value: '', quoted: 'double', hadBacktickEscape: false })
    }
  }

  private readVariableFrom(
    text: string,
    dollarIdx: number,
    quoted: boolean,
  ): { part: PowerShellWordPart; nextIdx: number } {
    // Handles `${name}`, `$env:FOO`, `$global:bar`, `$foo`, `$?`, `$_`
    if (text[dollarIdx + 1] === '{') {
      const close = text.indexOf('}', dollarIdx + 2)
      if (close < 0) throw new PsTooComplexError('Unterminated ${...} PowerShell variable')
      const inner = text.slice(dollarIdx + 2, close)
      const colonIdx = inner.indexOf(':')
      this.tracker.allocNode()
      return {
        part: {
          type: 'var',
          name: colonIdx >= 0 ? inner.slice(colonIdx + 1) : inner,
          scopePrefix: colonIdx >= 0 ? inner.slice(0, colonIdx).toLowerCase() : undefined,
          raw: text.slice(dollarIdx, close + 1),
          quoted,
        },
        nextIdx: close + 1,
      }
    }

    let end = dollarIdx + 1
    while (end < text.length && /[A-Za-z0-9_?:]/.test(text[end]!)) {
      // Stop if `::` (.NET static member call `$type::Method`)
      if (text[end] === ':' && text[end + 1] === ':') break
      end += 1
    }
    if (end === dollarIdx + 1) {
      this.tracker.allocNode()
      return {
        part: { type: 'literal', value: '$', quoted: quoted ? 'double' : 'none', hadBacktickEscape: false },
        nextIdx: dollarIdx + 1,
      }
    }
    const ident = text.slice(dollarIdx + 1, end)
    const colonIdx = ident.indexOf(':')
    this.tracker.allocNode()
    return {
      part: {
        type: 'var',
        name: colonIdx >= 0 ? ident.slice(colonIdx + 1) : ident,
        scopePrefix: colonIdx >= 0 ? ident.slice(0, colonIdx).toLowerCase() : undefined,
        raw: `$${ident}`,
        quoted,
      },
      nextIdx: end,
    }
  }

  private lexWord(): PowerShellWordNode {
    const start = this.pos
    const parts: PowerShellWordPart[] = []
    let lit = ''
    let hadBacktick = false
    let bracketDepth = 0

    const flushLit = () => {
      if (lit.length > 0) {
        this.tracker.allocNode()
        parts.push({ type: 'literal', value: lit, quoted: 'none', hadBacktickEscape: hadBacktick })
        lit = ''
        hadBacktick = false
      }
    }

    while (this.pos < this.src.length) {
      this.tracker.tick()
      const ch = this.src[this.pos]!
      const next = this.src[this.pos + 1]

      if (bracketDepth === 0) {
        if (
          ch === ' '
          || ch === '\t'
          || ch === '\n'
          || ch === '\r'
          || ch === ';'
          || ch === '|'
          || ch === '&'
          || ch === '('
          || ch === ')'
          || ch === '{'
          || ch === '}'
          || ch === '>'
        ) {
          break
        }
        // Check `=` assignment delimiter when word so far is purely a `$var`
        if (ch === '=' && lit.length === 0 && parts.length === 1 && parts[0]?.type === 'var') {
          break
        }
      }

      if (ch === '[') bracketDepth += 1
      else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1

      if (ch === ':' && next === ':') {
        this.tracker.hasDotNetStaticInvoke = true
      }

      // PowerShell backtick escape in bare word (e.g. i`e`x -> iex)
      if (ch === '`') {
        if (next === undefined) {
          throw new PsTooComplexError('Trailing backtick escape at end of PowerShell command')
        }
        hadBacktick = true
        lit += decodePowerShellBacktickChar(next)
        this.pos += 2
        continue
      }

      if (ch === "'") {
        flushLit()
        this.pos += 1
        let sq = ''
        let closed = false
        while (this.pos < this.src.length) {
          this.tracker.tick()
          if (this.src[this.pos] === "'" && this.src[this.pos + 1] === "'") {
            sq += "'"
            this.pos += 2
            continue
          }
          if (this.src[this.pos] === "'") {
            this.pos += 1
            closed = true
            break
          }
          sq += this.src[this.pos]!
          this.pos += 1
        }
        if (!closed) throw new PsTooComplexError('Unbalanced single quote in PowerShell command')
        this.tracker.allocNode()
        parts.push({ type: 'literal', value: sq, quoted: 'single', hadBacktickEscape: false })
        continue
      }

      if (ch === '"') {
        flushLit()
        this.pos += 1
        let dqRaw = ''
        let closed = false
        while (this.pos < this.src.length) {
          this.tracker.tick()
          const c = this.src[this.pos]!
          const n = this.src[this.pos + 1]
          if (c === '`' && n !== undefined) {
            dqRaw += c + n
            this.pos += 2
            continue
          }
          if (c === '$' && n === '(') {
            const subEnd = findBalancedPowerShellSpan(this.src, this.pos + 2, '(', ')', this.tracker)
            dqRaw += this.src.slice(this.pos, subEnd + 1)
            this.pos = subEnd + 1
            continue
          }
          if (c === '"' && n === '"') {
            dqRaw += '`"'
            this.pos += 2
            continue
          }
          if (c === '"') {
            this.pos += 1
            closed = true
            break
          }
          dqRaw += c
          this.pos += 1
        }
        if (!closed) throw new PsTooComplexError('Unbalanced double quote in PowerShell command')
        this.parseExpandableDoubleContentInto(dqRaw, parts)
        continue
      }

      if (ch === '$' && next === '(') {
        flushLit()
        const end = findBalancedPowerShellSpan(this.src, this.pos + 2, '(', ')', this.tracker)
        const inner = this.src.slice(this.pos + 2, end)
        const raw = this.src.slice(this.pos, end + 1)
        const program = parsePsSubprogram(inner, this.tracker, this.depth + 1)
        this.tracker.allocNode()
        parts.push({ type: 'subexpr', kind: 'dollar-paren', raw, program })
        this.pos = end + 1
        continue
      }

      if (ch === '$') {
        flushLit()
        const v = this.readVariableFrom(this.src, this.pos, false)
        parts.push(v.part)
        this.pos = v.nextIdx
        continue
      }

      lit += ch
      this.pos += 1
    }

    if (bracketDepth !== 0) {
      throw new PsTooComplexError('Unbalanced "[" type/index bracket in PowerShell command')
    }
    flushLit()
    this.tracker.allocNode()
    return {
      type: 'PsWord',
      raw: this.src.slice(start, this.pos),
      parts,
    }
  }
}

const PS_CONTROL_KEYWORDS = new Set([
  'if',
  'elseif',
  'else',
  'foreach',
  'for',
  'while',
  'do',
  'switch',
  'try',
  'catch',
  'finally',
  'trap',
])

function getPlainPsKeyword(tok: PsToken): string | null {
  if (tok.kind !== 'word' || tok.word.parts.length !== 1) return null
  const p = tok.word.parts[0]!
  if (p.type !== 'literal' || p.quoted !== 'none') return null
  return p.value.toLowerCase()
}

class PowerShellParser {
  private idx = 0

  constructor(
    private readonly tokens: readonly PsToken[],
    private readonly tracker: PsTracker,
  ) {}

  private peek(offset = 0): PsToken {
    return this.tokens[this.idx + offset] ?? { kind: 'eof' }
  }

  private advance(): PsToken {
    const tok = this.peek()
    if (this.idx < this.tokens.length) this.idx += 1
    return tok
  }

  private skipNewlines(): void {
    while (this.peek().kind === 'newline') this.advance()
  }

  parseProgram(): PowerShellProgramNode {
    this.tracker.allocNode()
    const items: Array<{ chain: PowerShellChainNode; background: boolean }> = []
    this.skipNewlines()

    while (this.peek().kind !== 'eof') {
      this.tracker.tick()
      const maybeSemi = this.peek()
      if (maybeSemi.kind === 'op' && maybeSemi.value === ';') {
        this.advance()
        this.skipNewlines()
        continue
      }
      const chain = this.parseChain()
      let background = false
      const sep = this.peek()
      if (sep.kind === 'op' && sep.value === ';') {
        this.advance()
      } else if (sep.kind === 'op' && sep.value === '&') {
        // Trailing `&` background operator in PowerShell 7+
        const afterAmp = this.peek(1)
        if (afterAmp.kind === 'eof' || afterAmp.kind === 'newline' || (afterAmp.kind === 'op' && afterAmp.value === ';')) {
          background = true
          this.advance()
        }
      } else if (sep.kind === 'newline') {
        this.advance()
      }
      items.push({ chain, background })
      this.skipNewlines()
    }

    return { type: 'PsProgram', items }
  }

  private parseChain(): PowerShellChainNode {
    this.tracker.allocNode()
    const first = this.parsePipeline()
    const rest: Array<{ op: '&&' | '||'; right: PowerShellPipelineNode }> = []
    while (true) {
      const tok = this.peek()
      if (tok.kind === 'op' && (tok.value === '&&' || tok.value === '||')) {
        this.advance()
        this.skipNewlines()
        rest.push({ op: tok.value, right: this.parsePipeline() })
        continue
      }
      break
    }
    return { type: 'PsChain', first, rest }
  }

  private parsePipeline(): PowerShellPipelineNode {
    this.tracker.allocNode()
    const stages: PowerShellStatementNode[] = [this.parseStatement()]
    while (true) {
      const pipeTok = this.peek()
      if (pipeTok.kind !== 'op' || pipeTok.value !== '|') break
      this.advance()
      this.skipNewlines()
      stages.push(this.parseStatement())
    }
    return { type: 'PsPipeline', stages }
  }

  private parseStatement(): PowerShellStatementNode {
    this.tracker.tick()
    const first = this.peek()
    const second = this.peek(1)

    // Variable assignment `$foo = ...`
    if (
      first.kind === 'word'
      && first.word.parts.length === 1
      && first.word.parts[0]?.type === 'var'
      && second.kind === 'op'
      && second.value === '='
    ) {
      const varPart = first.word.parts[0]!
      this.advance() // `$var`
      this.advance() // `=`
      // Collect RHS tokens up to `;` or `\n` or EOF into a subprogram
      const rhsWords: PowerShellWordNode[] = []
      const subClauses: PowerShellProgramNode[] = []
      while (true) {
        const t = this.peek()
        if (t.kind === 'eof' || t.kind === 'newline' || (t.kind === 'op' && t.value === ';')) break
        this.advance()
        if (t.kind === 'group') {
          subClauses.push(t.program)
        } else if (t.kind === 'word') {
          rhsWords.push(t.word)
        }
      }
      this.tracker.allocNode()
      const syntheticProg: PowerShellProgramNode = {
        type: 'PsProgram',
        items: [
          ...(rhsWords.length > 0
            ? [{
                chain: {
                  type: 'PsChain' as const,
                  first: {
                    type: 'PsPipeline' as const,
                    stages: [{ type: 'PsSimpleCommand' as const, words: rhsWords, redirections: [] }],
                  },
                  rest: [],
                },
                background: false,
              }]
            : []),
          ...subClauses.flatMap(p => p.items),
        ],
      }
      return {
        type: 'PsVarAssignment',
        name: varPart.name,
        scopePrefix: varPart.scopePrefix,
        valueExpr: syntheticProg,
      }
    }

    // Control flow (`if`, `foreach`, `for`, `while`, `do`, `switch`, `try`, `trap`)
    const kw = getPlainPsKeyword(first)
    if (kw && PS_CONTROL_KEYWORDS.has(kw)) {
      return this.parseControlFlow(kw)
    }

    // Call operator `&` or dot-source `.`
    let callOperator: '&' | '.' | undefined
    if (first.kind === 'op' && (first.value === '&' || first.value === '.')) {
      callOperator = first.value
      this.advance()
    }

    const words: PowerShellWordNode[] = []
    const redirections: PowerShellRedirectionNode[] = []

    while (true) {
      this.tracker.tick()
      const tok = this.peek()
      if (tok.kind === 'eof' || tok.kind === 'newline') break
      if (tok.kind === 'op' && (tok.value === ';' || tok.value === '|' || tok.value === '&&' || tok.value === '||')) {
        break
      }
      if (tok.kind === 'op' && tok.value === '&') {
        const nxt = this.peek(1)
        if (nxt.kind === 'eof' || nxt.kind === 'newline' || (nxt.kind === 'op' && nxt.value === ';')) {
          break
        }
      }
      if (tok.kind === 'redir') {
        this.advance()
        if (tok.op === '>&1') {
          this.tracker.allocNode()
          redirections.push({ type: 'PsRedirection', stream: tok.stream, op: tok.op, isOutput: false })
          continue
        }
        const targetTok = this.advance()
        if (targetTok.kind !== 'word') {
          throw new PsTooComplexError(`Missing target path for PowerShell "${tok.op}" redirection`)
        }
        this.tracker.allocNode()
        redirections.push({
          type: 'PsRedirection',
          stream: tok.stream,
          op: tok.op,
          target: targetTok.word,
          isOutput: true,
        })
        continue
      }
      if (tok.kind === 'group') {
        this.advance()
        this.tracker.allocNode()
        words.push({
          type: 'PsWord',
          raw: tok.raw,
          parts: [{ type: 'subexpr', kind: tok.groupKind, raw: tok.raw, program: tok.program }],
        })
        continue
      }
      if (tok.kind === 'word') {
        this.advance()
        words.push(tok.word)
        continue
      }
      if (tok.kind === 'op') {
        // E.g. `=` inside `-Filter a=b`
        this.advance()
        this.tracker.allocNode()
        words.push({
          type: 'PsWord',
          raw: tok.value,
          parts: [{ type: 'literal', value: tok.value, quoted: 'none', hadBacktickEscape: false }],
        })
        continue
      }
      break
    }

    if (!callOperator && words.length === 0 && redirections.length === 0) {
      throw new PsTooComplexError('Unexpected token in PowerShell pipeline')
    }

    this.tracker.allocNode()
    return {
      type: 'PsSimpleCommand',
      callOperator,
      words,
      redirections,
    }
  }

  private parseControlFlow(firstKeyword: string): PowerShellStatementNode {
    this.tracker.allocNode()
    this.advance() // consume initial keyword
    const clauses: PowerShellProgramNode[] = []

    const consumeAttachedGroups = () => {
      this.skipNewlines()
      while (this.peek().kind === 'group') {
        const g = this.advance()
        if (g.kind === 'group') clauses.push(g.program)
        this.skipNewlines()
      }
    }

    if (firstKeyword === 'trap') {
      // `trap [ExceptionType] { ... }` — always treated as dynamic hook via synthetic `trap` command
      if (this.peek().kind === 'word') this.advance()
      consumeAttachedGroups()
      clauses.unshift({
        type: 'PsProgram',
        items: [{
          chain: {
            type: 'PsChain',
            first: {
              type: 'PsPipeline',
              stages: [{
                type: 'PsSimpleCommand',
                words: [{
                  type: 'PsWord',
                  raw: 'trap',
                  parts: [{ type: 'literal', value: 'trap', quoted: 'none', hadBacktickEscape: false }],
                }],
                redirections: [],
              }],
            },
            rest: [],
          },
          background: false,
        }],
      })
      return { type: 'PsControlFlow', keyword: firstKeyword, clauses }
    }

    consumeAttachedGroups()

    while (true) {
      this.skipNewlines()
      const followKw = getPlainPsKeyword(this.peek())
      if (
        followKw === 'elseif'
        || followKw === 'else'
        || followKw === 'catch'
        || followKw === 'finally'
        || (firstKeyword === 'do' && (followKw === 'while' || followKw === 'until'))
      ) {
        this.advance()
        if (followKw === 'catch' && this.peek().kind === 'word') {
          this.advance() // optional `[Exception]` type literal
        }
        consumeAttachedGroups()
        continue
      }
      break
    }

    return { type: 'PsControlFlow', keyword: firstKeyword, clauses }
  }
}

function parsePsSubprogram(src: string, tracker: PsTracker, depth: number): PowerShellProgramNode {
  const lexer = new PowerShellLexer(src, tracker, depth)
  const tokens = lexer.tokenizeAll()
  const parser = new PowerShellParser(tokens, tracker)
  return parser.parseProgram()
}

type PsVarBinding = { status: 'literal'; value: string } | { status: 'uncertain' }
type PsScope = Map<string, PsVarBinding>

function resetPsScope(scope: PsScope): void {
  for (const k of scope.keys()) scope.set(k, { status: 'uncertain' })
}

interface PsWalkContext {
  inSubshell: boolean
  inBackground: boolean
  receivesPipeInput?: boolean
  upstreamPipeLiteral?: string
}

function resolvePsStaticStdout(stmt: PowerShellStatementNode): string | null {
  if (stmt.type !== 'PsSimpleCommand' || stmt.callOperator || stmt.redirections.length > 0 || stmt.words.length === 0) {
    return null
  }
  const litWords: string[] = []
  for (const w of stmt.words) {
    if (!w.parts.every(p => p.type === 'literal')) return null
    litWords.push(w.parts.map(p => (p.type === 'literal' ? p.value : '')).join(''))
  }
  if (litWords.length === 1) return litWords[0]!
  const head = litWords[0]!.toLowerCase()
  if (head === 'echo' || head === 'write-output') {
    return litWords.slice(1).filter(a => !a.startsWith('-')).join(' ')
  }
  return null
}

function walkPsProgram(
  program: PowerShellProgramNode,
  scope: PsScope,
  ctx: PsWalkContext,
  commandsOut: ExtractedShellCommand[],
  redirsOut: ExtractedShellRedirection[],
): void {
  for (const item of program.items) {
    const itemCtx: PsWalkContext = item.background ? { ...ctx, inBackground: true } : ctx
    walkPsChain(item.chain, scope, itemCtx, commandsOut, redirsOut)
    if (item.background) resetPsScope(scope)
  }
}

function walkPsChain(
  chain: PowerShellChainNode,
  scope: PsScope,
  ctx: PsWalkContext,
  commandsOut: ExtractedShellCommand[],
  redirsOut: ExtractedShellRedirection[],
): void {
  walkPsPipeline(chain.first, scope, ctx, commandsOut, redirsOut)
  for (const link of chain.rest) {
    if (link.op === '||') resetPsScope(scope)
    walkPsPipeline(link.right, scope, ctx, commandsOut, redirsOut)
  }
}

function walkPsPipeline(
  pipeline: PowerShellPipelineNode,
  scope: PsScope,
  ctx: PsWalkContext,
  commandsOut: ExtractedShellCommand[],
  redirsOut: ExtractedShellRedirection[],
): void {
  if (pipeline.stages.length === 1) {
    walkPsStatement(pipeline.stages[0]!, scope, ctx, commandsOut, redirsOut)
    return
  }
  let prevStatic: string | undefined
  for (let i = 0; i < pipeline.stages.length; i += 1) {
    if (i > 0) resetPsScope(scope)
    const stageCtx: PsWalkContext = i > 0
      ? { ...ctx, receivesPipeInput: true, upstreamPipeLiteral: prevStatic }
      : ctx
    walkPsStatement(pipeline.stages[i]!, new Map(scope), stageCtx, commandsOut, redirsOut)
    prevStatic = resolvePsStaticStdout(pipeline.stages[i]!) ?? undefined
  }
  resetPsScope(scope)
}

function evaluatePsWord(
  word: PowerShellWordNode,
  scope: PsScope,
  ctx: PsWalkContext,
  commandsOut: ExtractedShellCommand[],
  redirsOut: ExtractedShellRedirection[],
): {
  value: string
  hadBacktickEscape: boolean
  hasSubexpr: boolean
  hasVar: boolean
  hasUncertainVar: boolean
  isPureSubexprGroup: boolean
} {
  let value = ''
  let hadBacktickEscape = false
  let hasSubexpr = false
  let hasVar = false
  let hasUncertainVar = false
  const isPureSubexprGroup = word.parts.length === 1 && word.parts[0]?.type === 'subexpr'

  for (const part of word.parts) {
    if (part.type === 'literal') {
      value += part.value
      if (part.hadBacktickEscape) hadBacktickEscape = true
      continue
    }
    if (part.type === 'var') {
      hasVar = true
      const key = part.name.toLowerCase()
      if (!part.scopePrefix) {
        const bound = scope.get(key)
        if (bound?.status === 'literal') {
          value += bound.value
          continue
        }
      }
      hasUncertainVar = true
      value += part.raw
      continue
    }
    if (part.type === 'subexpr') {
      hasSubexpr = true
      walkPsProgram(part.program, new Map(scope), { ...ctx, inSubshell: true }, commandsOut, redirsOut)
      value += part.raw
    }
  }

  return {
    value,
    hadBacktickEscape,
    hasSubexpr,
    hasVar,
    hasUncertainVar,
    isPureSubexprGroup,
  }
}

const KNOWN_POWERSHELL_SAFE_LITERAL_INVOKE_VERBS = new Set([
  'get-',
  'write-',
  'select-',
  'where-',
  'foreach-',
  'measure-',
  'format-',
  'out-',
  'test-',
  'remove-',
  'invoke-',
  'start-',
  'stop-',
  'set-',
  'new-',
  'add-',
  'clear-',
])

function looksLikeExpressionOnlyWord(word: PowerShellWordNode): boolean {
  if (word.parts.length !== 1 || word.parts[0]?.type !== 'literal') return false
  const v = word.parts[0].value
  return /^-?\d+(?:\.\d+)?$/.test(v) || v.startsWith('$')
}

function walkPsStatement(
  stmt: PowerShellStatementNode,
  scope: PsScope,
  ctx: PsWalkContext,
  commandsOut: ExtractedShellCommand[],
  redirsOut: ExtractedShellRedirection[],
): void {
  if (stmt.type === 'PsVarAssignment') {
    const subCmds: ExtractedShellCommand[] = []
    walkPsProgram(stmt.valueExpr, new Map(scope), ctx, subCmds, redirsOut)
    const key = stmt.name.toLowerCase()
    // Check if RHS was a single literal token (e.g. `$flag = "-Recurse"`)
    const firstItem = stmt.valueExpr.items[0]
    const firstStage = firstItem?.chain.first.stages[0]
    if (
      !stmt.scopePrefix
      && subCmds.length <= 1
      && firstStage?.type === 'PsSimpleCommand'
      && !firstStage.callOperator
      && firstStage.words.length === 1
      && firstStage.words[0]!.parts.every(p => p.type === 'literal')
    ) {
      const litVal = firstStage.words[0]!.parts.map(p => (p.type === 'literal' ? p.value : '')).join('')
      scope.set(key, { status: 'literal', value: litVal })
    } else {
      for (const c of subCmds) {
        const lowerHead = (c.argv[0] ?? '').toLowerCase()
        if (
          c.argv.length > 1
          || KNOWN_POWERSHELL_SAFE_LITERAL_INVOKE_VERBS.has(lowerHead.slice(0, lowerHead.indexOf('-') + 1))
          || /^[a-z]+-[a-z]/i.test(lowerHead)
          || ['iex', 'iwr', 'irm', 'ri', 'del', 'rm', 'rd', 'rmdir', 'curl', 'wget', 'saps', 'icm'].includes(lowerHead)
        ) {
          commandsOut.push(c)
        }
      }
      scope.set(key, { status: 'uncertain' })
    }
    return
  }

  if (stmt.type === 'PsControlFlow') {
    const branchScopes: PsScope[] = []
    for (const clause of stmt.clauses) {
      const clauseScope = new Map(scope)
      walkPsProgram(clause, clauseScope, ctx, commandsOut, redirsOut)
      branchScopes.push(clauseScope)
    }
    if (branchScopes.length > 0) resetPsScope(scope)
    return
  }

  // `PsSimpleCommand`
  // If no call operator and only a single `( ... )` parenthesized group, the group's inner commands were already walked!
  if (
    !stmt.callOperator
    && stmt.words.length === 1
    && stmt.words[0]!.parts.length === 1
    && stmt.words[0]!.parts[0]?.type === 'subexpr'
    && stmt.words[0]!.parts[0].kind === 'paren'
    && stmt.redirections.length === 0
  ) {
    walkPsProgram(stmt.words[0]!.parts[0].program, scope, { ...ctx, inSubshell: true }, commandsOut, redirsOut)
    return
  }

  if (!stmt.callOperator && stmt.words.length === 1 && looksLikeExpressionOnlyWord(stmt.words[0]!) && stmt.redirections.length === 0) {
    return
  }

  const redirs: ExtractedShellRedirection[] = []
  let redirHasSubexpr = false
  for (const r of stmt.redirections) {
    if (!r.target) continue
    const ev = evaluatePsWord(r.target, scope, ctx, commandsOut, redirsOut)
    if (ev.hasSubexpr) redirHasSubexpr = true
    const extracted: ExtractedShellRedirection = {
      op: r.op,
      target: ev.value,
      isOutput: r.isOutput,
      hasDynamicTarget: ev.hasSubexpr || ev.hasVar,
    }
    redirs.push(extracted)
    redirsOut.push(extracted)
  }

  const argv: string[] = []
  const rawArgv: string[] = []
  let hasCommandSubstitution = redirHasSubexpr
  let hasDynamicCommandName = stmt.callOperator === '.'
  let hasDynamicFlagExpansion = false
  let hasUncertainVarExpansion = false
  let hasAnyVarExpansion = false
  let hasBacktickObfuscation = false

  if (stmt.callOperator === '.') {
    argv.push('.')
    rawArgv.push('.')
  }

  for (let i = 0; i < stmt.words.length; i += 1) {
    const w = stmt.words[i]!
    const ev = evaluatePsWord(w, scope, ctx, commandsOut, redirsOut)
    argv.push(ev.value)
    rawArgv.push(w.raw)
    if (ev.hasSubexpr) hasCommandSubstitution = true
    if (ev.hasVar) hasAnyVarExpansion = true
    if (ev.hasUncertainVar) hasUncertainVarExpansion = true
    if (i === 0) {
      if (ev.hadBacktickEscape) hasBacktickObfuscation = true
      if (ev.hasSubexpr || ev.hasVar) hasDynamicCommandName = true
    } else {
      if (ev.hadBacktickEscape && ev.value.startsWith('-')) hasBacktickObfuscation = true
      if (ev.hasVar && ev.value.startsWith('-')) hasDynamicFlagExpansion = true
    }
  }

  if (argv.length === 0) return

  commandsOut.push({
    argv,
    rawArgv,
    envAssignments: [],
    redirections: redirs,
    hasOutputRedirect: redirs.some(r => r.isOutput),
    hasCommandSubstitution,
    hasProcessSubstitution: false,
    inSubshell: ctx.inSubshell,
    inBackground: ctx.inBackground,
    inFunctionDef: false,
    hasDynamicCommandName,
    hasDynamicFlagExpansion,
    hasUncertainVarExpansion,
    hasAnyVarExpansion,
    hasBacktickObfuscation,
    hasCallOperator: Boolean(stmt.callOperator),
    ...(ctx.receivesPipeInput ? { receivesPipeInput: true } : {}),
    ...(ctx.upstreamPipeLiteral !== undefined ? { upstreamPipeLiteral: ctx.upstreamPipeLiteral } : {}),
  })
}

export function parsePowerShellAst(
  command: string,
  options: ShellAstBudgetOptions = {},
): PowerShellAstParseResult {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_SHELL_AST_BYTES
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_SHELL_AST_NODES
  const maxParseMs = options.maxParseMs ?? DEFAULT_MAX_SHELL_AST_PARSE_MS
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_SHELL_AST_DEPTH

  if (command.length > maxBytes || Buffer.byteLength(command, 'utf8') > maxBytes) {
    return {
      kind: 'too-complex',
      reason: `PowerShell command exceeds ${maxBytes}-byte AST budget`,
      partialCommands: [],
      hasDotNetStaticInvoke: command.includes('::'),
    }
  }

  const startMs = performance.now()
  let ticks = 0
  const tracker: PsTracker = {
    startMs,
    maxNodes,
    maxParseMs,
    maxDepth,
    nodeCount: 0,
    hasDotNetStaticInvoke: false,
    tick() {
      ticks += 1
      if ((ticks & 63) === 0 && performance.now() - startMs > maxParseMs) {
        throw new PsTooComplexError(`PowerShell AST parse time exceeded ${maxParseMs}ms budget`)
      }
    },
    allocNode() {
      this.nodeCount += 1
      if (this.nodeCount > maxNodes) {
        throw new PsTooComplexError(`PowerShell AST node count exceeded ${maxNodes} budget`)
      }
      if ((this.nodeCount & 63) === 0 && performance.now() - startMs > maxParseMs) {
        throw new PsTooComplexError(`PowerShell AST parse time exceeded ${maxParseMs}ms budget`)
      }
    },
  }

  const commands: ExtractedShellCommand[] = []
  const allRedirections: ExtractedShellRedirection[] = []
  try {
    const program = parsePsSubprogram(command, tracker, 0)
    walkPsProgram(program, new Map(), { inSubshell: false, inBackground: false }, commands, allRedirections)
    const elapsedMs = performance.now() - startMs
    if (elapsedMs > maxParseMs) {
      return {
        kind: 'too-complex',
        reason: `PowerShell AST parse time exceeded ${maxParseMs}ms budget`,
        partialCommands: commands,
        hasDotNetStaticInvoke: tracker.hasDotNetStaticInvoke,
      }
    }
    return {
      kind: 'ok',
      program,
      commands,
      allRedirections,
      nodeCount: tracker.nodeCount,
      elapsedMs,
      hasDotNetStaticInvoke: tracker.hasDotNetStaticInvoke,
    }
  } catch (error) {
    return {
      kind: 'too-complex',
      reason: error instanceof Error ? error.message : 'Unparseable PowerShell syntax',
      partialCommands: commands,
      hasDotNetStaticInvoke: tracker.hasDotNetStaticInvoke,
    }
  }
}
