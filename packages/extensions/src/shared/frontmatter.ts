export type FrontmatterScalar = string | number | boolean | null
export type FrontmatterValue = FrontmatterScalar | FrontmatterScalar[] | Record<string, unknown>

export interface ParsedFrontmatter {
  meta: Record<string, FrontmatterValue>
  body: string
}

const KEY_VALUE_RE = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/
const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/

function stripInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote === '"') {
      if (ch === '\\' && i + 1 < raw.length) {
        i += 1
        continue
      }
      if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") {
        i += 1
        continue
      }
      if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd()
    }
  }
  return raw.trimEnd()
}

function parseQuotedString(raw: string, lineNumber: number): string {
  const quote = raw[0]
  if (raw.length < 2 || raw[raw.length - 1] !== quote) {
    throw new Error(`Unterminated quoted string on frontmatter line ${lineNumber}`)
  }
  const inner = raw.slice(1, -1)
  if (quote === "'") {
    return inner.replace(/''/g, "'")
  }
  let result = ''
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '\\') {
      if (i + 1 >= inner.length) {
        throw new Error(`Invalid escape sequence on frontmatter line ${lineNumber}`)
      }
      const next = inner[++i]
      if (next === 'n') result += '\n'
      else if (next === 'r') result += '\r'
      else if (next === 't') result += '\t'
      else if (next === '"' || next === '\\' || next === '/') result += next
      else result += `\\${next}`
    } else if (ch === '"') {
      throw new Error(`Unescaped quote on frontmatter line ${lineNumber}`)
    } else {
      result += ch
    }
  }
  return result
}

function parseScalar(raw: string, lineNumber: number): FrontmatterScalar {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    return parseQuotedString(trimmed, lineNumber)
  }
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'null' || trimmed === '~') return null
  if (NUMBER_RE.test(trimmed)) {
    const num = Number(trimmed)
    if (Number.isFinite(num)) return num
  }
  return trimmed
}

function parseInlineArray(raw: string, lineNumber: number): FrontmatterScalar[] {
  if (!raw.endsWith(']')) {
    throw new Error(`Unterminated inline array on frontmatter line ${lineNumber}`)
  }
  const inner = raw.slice(1, -1).trim()
  if (!inner) return []

  const items: FrontmatterScalar[] = []
  let current = ''
  let quote: '"' | "'" | null = null

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (quote === '"') {
      current += ch
      if (ch === '\\' && i + 1 < inner.length) {
        current += inner[++i]
      } else if (ch === '"') {
        quote = null
      }
      continue
    }
    if (quote === "'") {
      current += ch
      if (ch === "'" && inner[i + 1] === "'") {
        current += inner[++i]
      } else if (ch === "'") {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === ',') {
      const token = current.trim()
      if (!token) {
        throw new Error(`Empty element in inline array on frontmatter line ${lineNumber}`)
      }
      items.push(parseScalar(token, lineNumber))
      current = ''
      continue
    }
    current += ch
  }

  if (quote !== null) {
    throw new Error(`Unterminated quoted string in inline array on frontmatter line ${lineNumber}`)
  }
  const last = current.trim()
  if (!last) {
    throw new Error(`Trailing comma in inline array on frontmatter line ${lineNumber}`)
  }
  items.push(parseScalar(last, lineNumber))
  return items
}

function parseInlineObject(raw: string, lineNumber: number): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Fall through to unified error below
  }
  throw new Error(`Invalid inline object on frontmatter line ${lineNumber}`)
}

export function parseFrontmatter(content: string): ParsedFrontmatter {
  const normalized = content.startsWith('\uFEFF') ? content.slice(1) : content
  if (!normalized.startsWith('---\n') && !normalized.startsWith('---\r\n')) {
    return { meta: {}, body: content }
  }

  const openEnd = normalized.indexOf('\n') + 1
  const rest = normalized.slice(openEnd)
  const lines = rest.split(/\r?\n/)

  let closeIndex = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      closeIndex = i
      break
    }
  }
  if (closeIndex === -1) {
    throw new Error('Unterminated YAML frontmatter block')
  }

  const yamlLines = lines.slice(0, closeIndex)
  const body = lines.slice(closeIndex + 1).join('\n')
  const meta: Record<string, FrontmatterValue> = {}

  let currentListKey: string | null = null
  let currentList: FrontmatterScalar[] | null = null

  const flushList = () => {
    if (currentListKey !== null && currentList !== null) {
      meta[currentListKey] = currentList
      currentListKey = null
      currentList = null
    }
  }

  for (let i = 0; i < yamlLines.length; i += 1) {
    const lineNumber = i + 2
    const rawLine = yamlLines[i]
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const listMatch = rawLine.match(/^\s*-\s+(.*)$/)
    if (listMatch) {
      if (!currentListKey || !currentList) {
        throw new Error(`Unexpected list item without parent key on frontmatter line ${lineNumber}`)
      }
      const cleaned = stripInlineComment(listMatch[1]).trim()
      if (!cleaned) {
        throw new Error(`Empty list item on frontmatter line ${lineNumber}`)
      }
      currentList.push(parseScalar(cleaned, lineNumber))
      continue
    }

    flushList()

    const kvMatch = rawLine.match(KEY_VALUE_RE)
    if (!kvMatch) {
      throw new Error(`Malformed frontmatter line ${lineNumber}: ${trimmed}`)
    }

    const [, key, rawValue] = kvMatch
    const cleaned = stripInlineComment(rawValue).trim()

    if (cleaned === '') {
      currentListKey = key
      currentList = []
      continue
    }

    if (cleaned.startsWith('[')) {
      meta[key] = parseInlineArray(cleaned, lineNumber)
      continue
    }

    if (cleaned.startsWith('{')) {
      meta[key] = parseInlineObject(cleaned, lineNumber)
      continue
    }

    meta[key] = parseScalar(cleaned, lineNumber)
  }

  flushList()

  return { meta, body }
}
