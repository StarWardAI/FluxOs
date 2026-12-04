/**
 * Workspace memory loaders.
 *
 * Preserves verbatim Markdown structure (headings, lists, fenced code blocks)
 * up to 32 KiB for workspace instruction files (`AGENTS.md`, `CLAUDE.md`,
 * `FLUXAGENT.md`, `.fluxagent/instructions.md`, `.cursorrules`, etc.), while
 * parsing structured learned facts from `.fluxagent/memory/facts.jsonl`.
 */

import * as fs from 'fs'
import * as path from 'path'
import type { Memory, MemoryFileAnchor, MemoryGroup } from '@fluxos/contracts/memoryTypes'
import { sanitizeMemoryText } from './sanitizer'

interface LoaderContext {
  workspacePath: string
  allowedRoots: string[]
  warnings: string[]
}

interface ParseResult {
  text: string
  tags: string[]
}

export const MARKDOWN_INSTRUCTION_MAX_BYTES = 32 * 1024
const FILE_READ_CEILING_BYTES = 256 * 1024
const FACTS_JSONL_BYTES_MAX = 4 * 1024 * 1024

export const FLUXAGENT_RULE_FILES = [
  'FLUXAGENT.md',
  'fluxagent.md',
  '.fluxagent/FLUXAGENT.md',
  '.fluxagent/instructions.md',
]

const MARKDOWN_CONTROL_PATTERNS: RegExp[] = [
  /<\|im_start\|>/gi,
  /<\|im_end\|>/gi,
  /<\|begin_of_text\|>/gi,
  /<\|end_of_text\|>/gi,
  /<\|eot_id\|>/gi,
  /<\|start_header_id\|>/gi,
  /<\|end_header_id\|>/gi,
  /<\|fim_(prefix|middle|suffix)\|>/gi,
  /<\/?antml:[^>]+>/gi,
  /<\/?anthropic[^>]*>/gi,
  /<\/?human>/gi,
  /<\/?assistant>/gi,
  /<\/?thinking>/gi,
  /\[INST\]/gi,
  /\[\/INST\]/gi,
  /<\|tool_call_(start|end)\|>/gi,
  /<workspace_memory[^>]*>/gi,
  /<\/workspace_memory>/gi,
  /<\/?system-reminder[^>]*>/gi,
  /<\/?tool_retry_hint>/gi,
  /<\/?evidence_policy>/gi,
]

const INVISIBLE_CODEPOINTS = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g

function memoryId(absPath: string, index: number): string {
  let hash = 5381
  for (let i = 0; i < absPath.length; i += 1) {
    hash = ((hash << 5) + hash + absPath.charCodeAt(i)) | 0
  }
  return `mem_${(hash >>> 0).toString(36)}_${index}`
}

function toRelative(workspacePath: string, absPath: string): string {
  const rel = path.relative(workspacePath, absPath).replace(/\\/g, '/')
  return rel.startsWith('..') ? absPath.replace(/\\/g, '/') : rel
}

function isContainedInAllowedRoots(realTarget: string, allowedRoots: readonly string[]): boolean {
  return allowedRoots.some(root => {
    const rel = path.relative(root, realTarget)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  })
}

function readTextFileSafe(absPath: string, ctx: LoaderContext, maxBytes = FILE_READ_CEILING_BYTES): string | null {
  try {
    const stat = fs.lstatSync(absPath)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    const realPath = fs.realpathSync(absPath)
    if (!isContainedInAllowedRoots(realPath, ctx.allowedRoots)) return null
    if (stat.size > maxBytes) {
      ctx.warnings.push(`Skipped ${toRelative(ctx.workspacePath, absPath)}: file exceeds ${maxBytes} bytes`)
      return null
    }
    return fs.readFileSync(realPath, 'utf-8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code && code !== 'ENOENT' && code !== 'ENOTDIR') {
      ctx.warnings.push(`Failed to read ${toRelative(ctx.workspacePath, absPath)}: ${code}`)
    }
    return null
  }
}

function stripFrontmatter(content: string): ParseResult {
  if (!content.startsWith('---')) return { text: content, tags: [] }

  const endIdx = content.indexOf('\n---', 3)
  if (endIdx < 0) return { text: content, tags: [] }

  const body = content.slice(endIdx + 4).replace(/^\n+/, '')
  const head = content.slice(3, endIdx)
  const tags: string[] = []

  for (const line of head.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.+?)\s*$/.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].replace(/^["'`]|["'`]$/g, '')
    if (value && value !== 'true' && value !== 'false') {
      tags.push(`${key}:${value}`.slice(0, 64))
    } else if (value === 'true') {
      tags.push(key)
    }
  }

  return { text: body, tags }
}

/**
 * Sanitize dangerous control/envelope tokens from a Markdown instruction file
 * while preserving `#` headings, indentation, tables, and fenced code blocks
 * verbatim up to `maxBytes` (default 32 KiB).
 */
export function sanitizeInstructionMarkdown(
  raw: string,
  maxBytes = MARKDOWN_INSTRUCTION_MAX_BYTES,
): { text: string; truncated: boolean } {
  if (typeof raw !== 'string') return { text: '', truncated: false }
  let cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/\u001B\[[0-9;]*[A-Za-z]/g, '')
    .replace(INVISIBLE_CODEPOINTS, '')
    .replace(/\r\n?/g, '\n')

  for (const pattern of MARKDOWN_CONTROL_PATTERNS) {
    cleaned = cleaned.replace(pattern, '')
  }

  cleaned = cleaned
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()

  if (!cleaned) return { text: '', truncated: false }
  if (Buffer.byteLength(cleaned, 'utf8') <= maxBytes) {
    return { text: cleaned, truncated: false }
  }

  const buf = Buffer.from(cleaned, 'utf8')
  let end = maxBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  let sliced = buf.subarray(0, end).toString('utf8')
  const lastNewline = sliced.lastIndexOf('\n')
  if (lastNewline >= Math.floor(sliced.length * 0.7)) {
    sliced = sliced.slice(0, lastNewline)
  }
  return {
    text: sliced.trimEnd(),
    truncated: true,
  }
}

function buildVerbatimMarkdownMemory(
  absPath: string,
  body: string,
  extraTags: string[],
  ctx: LoaderContext,
  sourceOverride?: string,
  scope: Memory['scope'] = 'workspace_shared',
): Memory[] {
  const relSource = sourceOverride ?? toRelative(ctx.workspacePath, absPath)
  const { text, truncated } = sanitizeInstructionMarkdown(body, MARKDOWN_INSTRUCTION_MAX_BYTES)
  if (!text) return []

  if (truncated) {
    ctx.warnings.push(`Truncated ${relSource} to ${MARKDOWN_INSTRUCTION_MAX_BYTES} bytes`)
  }

  let mtime = Date.now()
  try {
    mtime = fs.statSync(absPath).mtimeMs
  } catch {
    // Use current time when stat fails.
  }

  return [{
    id: memoryId(absPath, 0),
    scope,
    kind: 'rule',
    text,
    source: relSource,
    evidence: [{ kind: 'file', path: relSource }],
    confidence: 'asserted',
    createdAt: mtime,
    updatedAt: mtime,
    pinned: false,
    tags: extraTags,
    reviewState: 'user_edited',
    status: 'active',
    readOnly: true,
  }]
}

function loadMarkdownRuleFile(
  absPath: string,
  groupLabel: string,
  loaderName: string,
  extraTags: string[],
  ctx: LoaderContext,
  sourceOverride?: string,
  scope: Memory['scope'] = 'workspace_shared',
): MemoryGroup | null {
  const raw = readTextFileSafe(absPath, ctx)
  if (raw == null) return null

  const { text, tags } = stripFrontmatter(raw)
  const items = buildVerbatimMarkdownMemory(absPath, text, [...extraTags, ...tags], ctx, sourceOverride, scope)
  if (items.length === 0) return null

  return {
    id: `grp_${memoryId(absPath, 0)}`,
    label: groupLabel,
    source: sourceOverride ?? toRelative(ctx.workspacePath, absPath),
    loader: loaderName,
    items,
  }
}

function loadRuleDirectory(
  absDirPath: string,
  groupLabel: string,
  loaderName: string,
  fileExtensions: string[],
  ctx: LoaderContext,
): MemoryGroup[] {
  let entries: fs.Dirent[]
  let realDirPath: string
  try {
    const stat = fs.lstatSync(absDirPath)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return []
    realDirPath = fs.realpathSync(absDirPath)
    if (!isContainedInAllowedRoots(realDirPath, ctx.allowedRoots)) return []
    entries = fs.readdirSync(realDirPath, { withFileTypes: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code && code !== 'ENOENT' && code !== 'ENOTDIR') {
      ctx.warnings.push(`Failed to scan ${toRelative(ctx.workspacePath, absDirPath)}: ${code}`)
    }
    return []
  }

  const groups: MemoryGroup[] = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue
    if (!fileExtensions.some(ext => entry.name.toLowerCase().endsWith(ext))) continue

    const group = loadMarkdownRuleFile(
      path.join(realDirPath, entry.name),
      `${groupLabel} - ${entry.name}`,
      loaderName,
      [],
      ctx,
    )
    if (group) groups.push(group)
  }
  return groups
}

function parseMemoryAnchor(raw: unknown): MemoryFileAnchor | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  if (typeof record.path !== 'string' || !record.path.trim()) return undefined
  const normalizedPath = record.path.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  if (!normalizedPath) return undefined
  return {
    path: normalizedPath,
    ...(typeof record.symbol === 'string' && record.symbol.trim() ? { symbol: record.symbol.trim() } : {}),
    ...(typeof record.sourceSha256 === 'string' && record.sourceSha256.trim() ? { sourceSha256: record.sourceSha256.trim() } : {}),
    ...(typeof record.line === 'number' && Number.isFinite(record.line) && record.line >= 1 ? { line: Math.floor(record.line) } : {}),
  }
}

function loadFluxAgentFactsJsonl(
  absPath: string,
  ctx: LoaderContext,
  includeInactive = false,
  sourceOverride?: string,
  scopeOverride?: Memory['scope'],
): MemoryGroup | null {
  const raw = readTextFileSafe(absPath, ctx, FACTS_JSONL_BYTES_MAX)
  if (raw == null) return null

  const relSource = sourceOverride ?? toRelative(ctx.workspacePath, absPath)
  let mtime = Date.now()
  try {
    mtime = fs.statSync(absPath).mtimeMs
  } catch {
    // Use current time when stat fails.
  }

  const byId = new Map<string, Memory>()
  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line || line.startsWith('//') || line.startsWith('#')) continue

    let parsed: Partial<Memory> | null = null
    try {
      parsed = JSON.parse(line) as Partial<Memory>
    } catch {
      continue
    }

    if (!parsed || typeof parsed.text !== 'string') continue
    const sanitized = sanitizeMemoryText(parsed.text)
    if (!sanitized) continue

    const id = parsed.id || memoryId(absPath, i)
    const anchor = parseMemoryAnchor(parsed.anchor)
    byId.set(id, {
      id,
      scope: scopeOverride ?? (parsed.scope as Memory['scope']) ?? (sourceOverride ? 'workspace_private' : 'workspace_shared'),
      kind: (parsed.kind as Memory['kind']) || 'fact',
      text: sanitized,
      source: typeof parsed.source === 'string' ? parsed.source : relSource,
      evidence: Array.isArray(parsed.evidence) && parsed.evidence.length > 0
        ? parsed.evidence
        : [{ kind: 'file', path: relSource }],
      ...(anchor ? { anchor } : {}),
      confidence: (parsed.confidence as Memory['confidence']) || 'observed',
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : mtime,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : mtime,
      pinned: parsed.pinned === true,
      tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 12) : [],
      reviewState: (parsed.reviewState as Memory['reviewState']) || 'auto',
      status: (parsed.status as Memory['status']) || 'active',
      supersededBy: typeof parsed.supersededBy === 'string' ? parsed.supersededBy : undefined,
    })
  }

  const items = Array.from(byId.values())
    .filter(m => includeInactive || m.status === 'active')

  if (items.length === 0) return null
  return {
    id: `grp_${memoryId(absPath, 0)}`,
    label: 'Project Facts',
    source: relSource,
    loader: 'fluxagent_facts_jsonl',
    items,
  }
}

export function loadAllMemoryGroups(
  workspacePath: string,
  options: { includeInactive?: boolean; privateMemoryRoot?: string; globalMemoryRoot?: string } = {},
): {
  groups: MemoryGroup[]
  warnings: string[]
  loadersAttempted: string[]
} {
  const allowedRoots = [workspacePath, options.privateMemoryRoot, options.globalMemoryRoot]
    .filter((root): root is string => Boolean(root))
    .map(root => {
      try { return fs.realpathSync(path.resolve(root)) } catch { return path.resolve(root) }
    })
  const ctx: LoaderContext = { workspacePath, allowedRoots, warnings: [] }
  const groups: MemoryGroup[] = []
  const loadersAttempted: string[] = []

  loadersAttempted.push('fluxagent_md')
  for (const candidate of FLUXAGENT_RULE_FILES) {
    const group = loadMarkdownRuleFile(
      path.join(workspacePath, candidate),
      'Project Instructions',
      'fluxagent_md',
      ['fluxagent', 'project'],
      ctx,
    )
    if (group) {
      groups.push(group)
      break
    }
  }

  loadersAttempted.push('fluxagent_rules_md')
  const privateMemoryRoot = options.privateMemoryRoot ?? path.join(workspacePath, '.fluxagent', 'memory')
  const fluxagentRules = loadMarkdownRuleFile(
    path.join(privateMemoryRoot, 'rules.md'),
    'Profile Workspace Rules',
    'fluxagent_rules_md',
    ['fluxagent'],
    ctx,
    options.privateMemoryRoot ? 'profile-memory/rules.md' : undefined,
    options.privateMemoryRoot ? 'workspace_private' : 'workspace_shared',
  )
  if (fluxagentRules) groups.push(fluxagentRules)

  loadersAttempted.push('fluxagent_facts_jsonl')
  const fluxagentFacts = loadFluxAgentFactsJsonl(
    path.join(privateMemoryRoot, 'facts.jsonl'),
    ctx,
    options.includeInactive === true,
    options.privateMemoryRoot ? 'profile-memory/facts.jsonl' : undefined,
  )
  if (fluxagentFacts) groups.push(fluxagentFacts)

  if (options.globalMemoryRoot) {
    loadersAttempted.push('profile_global_memory')
    const globalRules = loadMarkdownRuleFile(
      path.join(options.globalMemoryRoot, 'rules.md'),
      'Profile Global Rules',
      'profile_global_rules',
      [],
      ctx,
      'profile-global-memory/rules.md',
      'global',
    )
    if (globalRules) groups.push(globalRules)
    const globalFacts = loadFluxAgentFactsJsonl(
      path.join(options.globalMemoryRoot, 'facts.jsonl'),
      ctx,
      options.includeInactive === true,
      'profile-global-memory/facts.jsonl',
      'global',
    )
    if (globalFacts) groups.push({ ...globalFacts, label: 'Profile Global Facts', loader: 'profile_global_facts' })
  }

  loadersAttempted.push('claude_md')
  for (const candidate of ['CLAUDE.md', 'claude.md', '.claude/CLAUDE.md', '.claude/claude.md']) {
    const group = loadMarkdownRuleFile(
      path.join(workspacePath, candidate),
      `Claude Rules - ${candidate}`,
      'claude_md',
      ['claude'],
      ctx,
    )
    if (group) {
      groups.push(group)
      break
    }
  }

  loadersAttempted.push('agents_md')
  for (const candidate of ['AGENTS.md', 'agents.md']) {
    const group = loadMarkdownRuleFile(
      path.join(workspacePath, candidate),
      `Agents Rules - ${candidate}`,
      'agents_md',
      ['agents'],
      ctx,
    )
    if (group) {
      groups.push(group)
      break
    }
  }

  loadersAttempted.push('cursorrules')
  const cursorLegacy = loadMarkdownRuleFile(
    path.join(workspacePath, '.cursorrules'),
    'Cursor Rules',
    'cursorrules',
    ['cursor'],
    ctx,
  )
  if (cursorLegacy) groups.push(cursorLegacy)

  loadersAttempted.push('cursor_rules_dir')
  groups.push(
    ...loadRuleDirectory(
      path.join(workspacePath, '.cursor', 'rules'),
      'Cursor Rules',
      'cursor_rules_dir',
      ['.md', '.mdc'],
      ctx,
    ),
  )

  loadersAttempted.push('windsurfrules')
  const windsurfLegacy = loadMarkdownRuleFile(
    path.join(workspacePath, '.windsurfrules'),
    'Windsurf Rules',
    'windsurfrules',
    ['windsurf'],
    ctx,
  )
  if (windsurfLegacy) groups.push(windsurfLegacy)

  loadersAttempted.push('windsurf_rules_dir')
  groups.push(
    ...loadRuleDirectory(
      path.join(workspacePath, '.windsurf', 'rules'),
      'Windsurf Rules',
      'windsurf_rules_dir',
      ['.md'],
    ctx,
    ),
  )

  loadersAttempted.push('clinerules')
  const cline = loadMarkdownRuleFile(
    path.join(workspacePath, '.clinerules'),
    'Cline Rules',
    'clinerules',
    ['cline'],
    ctx,
  )
  if (cline) groups.push(cline)

  return { groups, warnings: ctx.warnings, loadersAttempted }
}
