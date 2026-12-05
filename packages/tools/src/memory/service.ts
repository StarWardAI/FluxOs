/**
 * Workspace memory service.
 *
 * Loads project rule files plus `.fluxagent/memory/facts.jsonl`, exposes
 * deterministic query/write/delete/update operations, and renders a compact
 * memory block for prompt injection.
 */

import * as fs from 'fs'
import * as path from 'path'
import type {
  Memory,
  MemoryFreshness,
  MemoryGroup,
  MemoryHistorySource,
  MemoryPolicy,
  MemoryQueryParams,
  MemorySnapshot,
  MemoryWriteRequest,
  MemoryWriteResponse,
  MemoryForgetRequest,
  MemoryForgetResponse,
  MemoryUpdateRequest,
  MemoryUpdateResponse,
} from '@fluxos/contracts/memoryTypes'
import { FLUXAGENT_RULE_FILES, MARKDOWN_INSTRUCTION_MAX_BYTES, loadAllMemoryGroups } from './loaders'
import {
  MemoryWriter,
  getAnchorDigestDiskReadCount,
  resetAnchorDigestMemo,
  resolveMemoryAnchorForWrite,
  verifyMemoryAnchorFreshness,
} from './writer'
import { LongTermMemory } from './longTerm'

export {
  getAnchorDigestDiskReadCount,
  resetAnchorDigestMemo,
  resolveMemoryAnchorForWrite,
  verifyMemoryAnchorFreshness,
}

function approxTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3)
}

const MEMORY_INJECTION_TOKEN_BUDGET = 2000
const VERBATIM_INSTRUCTION_TOKEN_ALLOWANCE = Math.ceil(MARKDOWN_INSTRUCTION_MAX_BYTES / 2.5)

const FINGERPRINT_PATHS = [
  ...FLUXAGENT_RULE_FILES,
  '.fluxagent/memory/rules.md',
  '.fluxagent/memory/facts.jsonl',
  'CLAUDE.md',
  'claude.md',
  '.claude/CLAUDE.md',
  '.claude/claude.md',
  'AGENTS.md',
  'agents.md',
  '.cursorrules',
  '.windsurfrules',
  '.clinerules',
]

const FINGERPRINT_DIRS = [
  '.cursor/rules',
  '.windsurf/rules',
]

interface CacheEntry {
  fingerprint: string
  rawGroups: MemoryGroup[]
  warnings: string[]
  loadersAttempted: string[]
  anchorSignature: string
  snapshot: MemorySnapshot
}

function computeFingerprint(workspacePath: string, privateMemoryRoot?: string, globalMemoryRoot?: string): string {
  const parts: string[] = []
  const sharedFingerprintPaths = FINGERPRINT_PATHS.filter(rel => !rel.startsWith('.fluxagent/memory/'))
  for (const rel of sharedFingerprintPaths) {
    const abs = path.join(workspacePath, rel)
    try {
      const stat = fs.statSync(abs)
      parts.push(`${rel}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`)
    } catch {
      parts.push(`${rel}:absent`)
    }
  }
  const memoryRoot = privateMemoryRoot ?? path.join(workspacePath, '.fluxagent', 'memory')
  for (const [label, root] of [['profile-memory', memoryRoot], ['profile-global-memory', globalMemoryRoot]] as const) {
    if (!root) continue
    for (const name of ['rules.md', 'facts.jsonl']) {
      try {
        const stat = fs.statSync(path.join(root, name))
        parts.push(`${label}/${name}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`)
      } catch {
        parts.push(`${label}/${name}:absent`)
      }
    }
  }
  for (const rel of FINGERPRINT_DIRS) {
    const abs = path.join(workspacePath, rel)
    try {
      const stat = fs.statSync(abs)
      if (!stat.isDirectory()) {
        parts.push(`${rel}:notdir`)
        continue
      }
      const entries = fs.readdirSync(abs, { withFileTypes: true })
        .filter(d => d.isFile())
        .map(d => d.name)
        .sort()
      const dirSig = entries
        .map(name => {
          try {
            const sub = fs.statSync(path.join(abs, name))
            return `${name}:${sub.size}:${sub.mtimeMs}:${sub.ctimeMs}`
          } catch {
            return `${name}:err`
          }
        })
        .join(',')
      parts.push(`${rel}:[${dirSig}]`)
    } catch {
      parts.push(`${rel}:absent`)
    }
  }
  return parts.join('|')
}

function attachGroupAnchorFreshness(workspacePath: string, groups: MemoryGroup[]): {
  groups: MemoryGroup[]
  anchorSignature: string
} {
  const sigParts: string[] = []
  let changedAny = false
  const nextGroups = groups.map(group => {
    let groupChanged = false
    const nextItems = group.items.map(item => {
      if (!item.anchor) return item
      const freshness: MemoryFreshness = verifyMemoryAnchorFreshness(workspacePath, item.anchor)
      sigParts.push(`${item.id}:${freshness}`)
      if (item.freshness === freshness) return item
      groupChanged = true
      changedAny = true
      return { ...item, freshness }
    })
    return groupChanged ? { ...group, items: nextItems } : group
  })
  return {
    groups: changedAny ? nextGroups : groups,
    anchorSignature: sigParts.join('|'),
  }
}

function formatStructuredMemoryItem(item: Memory): string {
  const tags: string[] = []
  if (item.kind !== 'fact' && item.kind !== 'rule') {
    tags.push(item.kind)
  }
  if (item.freshness === 'stale_modified') {
    tags.push('freshness="stale_modified"')
  }
  const anchorPart = item.anchor?.path
    ? `(${item.anchor.path}${item.anchor.line ? `:${item.anchor.line}` : ''}) `
    : ''
  const tagPrefix = tags.length > 0 ? `[${tags.join(', ')}] ` : ''
  return `- ${tagPrefix}${anchorPart}${item.text}`
}

function selectPromptInjectableGroups(
  groups: readonly MemoryGroup[],
  options?: { baselineRules?: number },
): MemoryGroup[] {
  let remainingRules = options?.baselineRules ?? Number.POSITIVE_INFINITY
  const selected: MemoryGroup[] = []
  for (const group of groups) {
    if (group.loader === 'synthesized') continue
    const items: Memory[] = []
    for (const item of group.items) {
      if (item.status !== 'active' || item.freshness === 'stale_deleted') continue
      if (item.kind === 'rule') {
        if (remainingRules <= 0) continue
        remainingRules -= 1
      }
      items.push(item)
    }
    if (items.length > 0) {
      selected.push({ ...group, items })
    }
  }
  return selected
}

function renderInjection(
  groups: MemoryGroup[],
  budgetTokens: number,
  options?: { strictBudget?: boolean },
): {
  text: string
  tokens: number
  includedCount: number
} {
  if (groups.length === 0) return { text: '', tokens: 0, includedCount: 0 }

  // Keep hard rules and explicitly pinned memories ahead of ordinary facts,
  // sort fresh facts ahead of stale_modified facts, and never inject stale_deleted facts.
  const priority = (item: Memory): number => {
    const staleMod = item.freshness === 'stale_modified' ? 1 : 0
    if (item.kind === 'rule') return staleMod
    if (item.pinned) return 2 + staleMod
    return 4 + staleMod
  }
  const orderedGroups = [0, 1, 2, 3, 4, 5].flatMap(level => groups.map(group => ({
    ...group,
    items: group.items.filter(item => item.freshness !== 'stale_deleted' && priority(item) === level),
  })).filter(group => group.items.length > 0))

  if (orderedGroups.length === 0) return { text: '', tokens: 0, includedCount: 0 }

  // Never emit outer `<workspace_memory>` tags here because prompt/context
  // assemblers wrap this block once; omitting outer tags prevents double-wrapping.
  const sections: string[] = []
  let structuredTokensUsed = 0
  let totalTokensUsed = 0
  let truncated = false
  let includedCount = 0

  const structuredItems: string[] = []
  let structuredTruncated = false
  let verbatimTruncated = false

  for (const group of orderedGroups) {
    if (truncated) break
    const isVerbatimRuleGroup = group.items.every(item => item.kind === 'rule' && item.readOnly)
    if (isVerbatimRuleGroup) {
      if (verbatimTruncated) continue
      for (const item of group.items) {
        const sectionText = `<!-- Instruction source: ${group.source} -->\n${item.text}`
        const cost = approxTokens(sectionText)
        const maxRuleAllowance = options?.strictBudget ? budgetTokens : VERBATIM_INSTRUCTION_TOKEN_ALLOWANCE
        if (totalTokensUsed + cost > maxRuleAllowance) {
          verbatimTruncated = true
          if (options?.strictBudget) {
            truncated = true
          }
          break
        }
        sections.push(sectionText)
        totalTokensUsed += cost
        includedCount += 1
      }
      continue
    }

    for (const item of group.items) {
      const itemLine = formatStructuredMemoryItem(item)
      const cost = approxTokens(itemLine)
      const againstTotal = options?.strictBudget ? totalTokensUsed + cost > budgetTokens : structuredTokensUsed + cost > budgetTokens
      if (againstTotal) {
        structuredTruncated = true
        truncated = true
        break
      }
      structuredItems.push(itemLine)
      structuredTokensUsed += cost
      totalTokensUsed += cost
      includedCount += 1
    }
  }

  if (structuredItems.length > 0 || structuredTruncated) {
    const factLines = ['### Workspace Memory', ...structuredItems]
    if (structuredTruncated) {
      factLines.push('- [additional memories omitted for token budget]')
    }
    sections.push(factLines.join('\n'))
  }

  const rendered = sections.join('\n\n').trim()
  return {
    text: rendered,
    tokens: approxTokens(rendered),
    includedCount,
  }
}

function matchesMemoryQuery(item: Memory, rawQuery?: string): boolean {
  const trimmed = (rawQuery ?? '').trim().toLowerCase()
  if (!trimmed) return true
  const evidencePaths = item.evidence
    .filter(ev => ev.kind === 'file' && typeof ev.path === 'string')
    .map(ev => ev.path!)
  const haystack = [
    item.text,
    item.anchor?.path,
    item.anchor?.symbol,
    ...item.tags,
    ...evidencePaths,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  const terms = trimmed.split(/\s+/).filter(Boolean)
  return terms.every(term => haystack.includes(term))
}

export class MemoryService {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly writer: MemoryWriter
  private readonly globalWriter?: MemoryWriter

  readonly longTerm?: LongTermMemory

  constructor(
    private readonly privateMemoryRoot?: string,
    private readonly globalMemoryRoot?: string,
    historySource?: MemoryHistorySource,
    workspaceId?: string,
    private readonly now: () => number = Date.now,
  ) {
    if (historySource && workspaceId && privateMemoryRoot) {
      this.longTerm = new LongTermMemory(globalMemoryRoot ?? privateMemoryRoot, privateMemoryRoot, workspaceId, historySource, now)
    }
    this.writer = new MemoryWriter(privateMemoryRoot)
    if (globalMemoryRoot) this.globalWriter = new MemoryWriter(globalMemoryRoot)
  }

  async getSnapshot(workspacePath: string, options?: { force?: boolean; includeInactive?: boolean }): Promise<MemorySnapshot> {
    const fingerprint = computeFingerprint(workspacePath, this.privateMemoryRoot, this.globalMemoryRoot)
    const cached = this.cache.get(workspacePath)
    const includeInactive = options?.includeInactive === true
    if (!this.longTerm && !includeInactive && !options?.force && cached && cached.fingerprint === fingerprint) {
      const refreshed = attachGroupAnchorFreshness(workspacePath, cached.rawGroups)
      if (refreshed.anchorSignature === cached.anchorSignature) {
        return cached.snapshot
      }
      const { text, tokens } = renderInjection(selectPromptInjectableGroups(refreshed.groups), MEMORY_INJECTION_TOKEN_BUDGET)
      const updatedSnapshot: MemorySnapshot = {
        ...cached.snapshot,
        injectionText: text,
        injectionTokens: tokens,
        groups: refreshed.groups,
        builtAt: this.now(),
      }
      this.cache.set(workspacePath, {
        ...cached,
        rawGroups: refreshed.groups,
        anchorSignature: refreshed.anchorSignature,
        snapshot: updatedSnapshot,
      })
      return updatedSnapshot
    }

    const { groups: loadedGroups, warnings, loadersAttempted } = loadAllMemoryGroups(workspacePath, {
      includeInactive,
      privateMemoryRoot: this.privateMemoryRoot,
      globalMemoryRoot: this.globalMemoryRoot,
    })
    const derived = this.longTerm?.records(includeInactive) ?? []
    if (derived.length) {
      loadedGroups.push({
        id: 'synthesized',
        label: 'Conversation memory',
        source: 'conversation synthesis',
        loader: 'synthesized',
        items: derived,
      })
    }

    const { groups, anchorSignature } = attachGroupAnchorFreshness(workspacePath, loadedGroups)
    const totalCount = groups.reduce((sum, group) => sum + group.items.length, 0)
    const injectableGroups = selectPromptInjectableGroups(groups)
    const { text, tokens } = renderInjection(injectableGroups, MEMORY_INJECTION_TOKEN_BUDGET)

    const snapshot: MemorySnapshot = {
      workspacePath,
      injectionText: text,
      injectionTokens: tokens,
      groups,
      totalCount,
      warnings,
      loadersAttempted,
      builtAt: this.now(),
    }

    if (!includeInactive) {
      this.cache.set(workspacePath, {
        fingerprint,
        rawGroups: groups,
        warnings,
        loadersAttempted,
        anchorSignature,
        snapshot,
      })
    }
    return snapshot
  }

  invalidate(workspacePath: string): void {
    this.cache.delete(workspacePath)
    this.writer.invalidate(workspacePath)
    this.globalWriter?.invalidate(workspacePath)
  }

  async query(params: MemoryQueryParams): Promise<Memory[]> {
    const snapshot = await this.getSnapshot(params.workspacePath, { includeInactive: params.includeStale === true })
    const { scope, kind, query, limit, includeStale } = params
    const cap = Math.min(Math.max(1, limit ?? 50), 200)

    const matched: Memory[] = []
    for (const group of snapshot.groups) {
      for (const item of group.items) {
        if (scope && item.scope !== scope) continue
        if (kind && item.kind !== kind) continue
        if (!includeStale && item.status !== 'active') continue
        if (!matchesMemoryQuery(item, query)) continue
        matched.push(item)
        if (matched.length >= cap) return matched
      }
    }
    return matched
  }

  async getRelevantInjection(
    workspacePath: string,
    _query: string,
    options?: { tokenBudget?: number; minScore?: number; baselineRules?: number; signal?: AbortSignal },
  ): Promise<{ text: string; tokens: number; includedCount: number; totalCount: number }> {
    options?.signal?.throwIfAborted()
    const snapshot = await this.getSnapshot(workspacePath)
    const injectableGroups = selectPromptInjectableGroups(snapshot.groups, {
      baselineRules: options?.baselineRules,
    })
    if (injectableGroups.length === 0) {
      return { text: '', tokens: 0, includedCount: 0, totalCount: snapshot.totalCount }
    }
    const budget = options?.tokenBudget ?? MEMORY_INJECTION_TOKEN_BUDGET
    const rendered = renderInjection(injectableGroups, budget, {
      strictBudget: options?.tokenBudget !== undefined,
    })
    return {
      text: rendered.text,
      tokens: rendered.tokens,
      includedCount: rendered.includedCount,
      totalCount: snapshot.totalCount,
    }
  }

  getPolicy(): MemoryPolicy | undefined { return this.longTerm?.policy() }

  async write(request: MemoryWriteRequest): Promise<MemoryWriteResponse> {
    return this.remember(request)
  }

  async remember(request: MemoryWriteRequest): Promise<MemoryWriteResponse> {
    const writer = request.scope === 'global' ? this.globalWriter : this.writer
    if (!writer) return { success: false, error: 'Global memory storage is not configured' }
    const result = await writer.remember(request)
    if (result.success) {
      this.cache.clear()
    }
    return result
  }

  async pin(workspacePath: string, id: string, pinned = true): Promise<MemoryUpdateResponse> {
    return this.update({ workspacePath, id, pinned })
  }

  async forget(request: MemoryForgetRequest): Promise<MemoryForgetResponse> {
    if (this.longTerm && request.id.startsWith('ltm_')) {
      const success = this.longTerm.update(request.id, { status: 'rejected' })
      this.cache.clear()
      return { success, error: success ? undefined : 'Memory not found' }
    }
    const before = await this.getSnapshot(request.workspacePath, { includeInactive: true })
    const item = before.groups.flatMap(group => group.items).find(entry => entry.id === request.id)
    const readOnly = this.readOnlyError(before.groups, request.id)
    if (readOnly) return { success: false, error: readOnly }
    const writer = await this.writerForMemory(request.workspacePath, request.id)
    const result = await writer.forget(request)
    if (result.success && item) this.longTerm?.suppress(item.evidence)
    if (result.success) {
      this.cache.clear()
    }
    return result
  }

  async update(request: MemoryUpdateRequest): Promise<MemoryUpdateResponse> {
    if (this.longTerm && request.id.startsWith('ltm_')) {
      const { workspacePath: _path, id, ...update } = request
      const success = this.longTerm.update(id, update)
      this.cache.clear()
      return { success, error: success ? undefined : 'Memory not found' }
    }
    const before = await this.getSnapshot(request.workspacePath, { includeInactive: true })
    const readOnly = this.readOnlyError(before.groups, request.id)
    if (readOnly) return { success: false, error: readOnly }
    const writer = await this.writerForMemory(request.workspacePath, request.id)
    if (request.scope !== undefined && (request.scope === 'global') !== (writer === this.globalWriter)) {
      return { success: false, error: 'Moving memory between global and workspace storage requires creating it in the destination and removing the original' }
    }
    const result = await writer.update(request)
    if (result.success) {
      this.cache.clear()
    }
    return result
  }

  /**
   * Rule files (AGENTS.md, CLAUDE.md, .cursorrules, …) are parsed into derived
   * entries that no store owns. Reporting "Memory not found" for them is
   * misleading, so name the file the user actually has to edit.
   */
  private readOnlyError(groups: MemoryGroup[], id: string): string | undefined {
    const item = groups.flatMap(group => group.items).find(entry => entry.id === id)
    if (!item?.readOnly) return undefined
    const source = item.evidence.find(ref => ref.kind === 'file')?.path || item.source
    return `Memory is read-only because it is defined by ${source}`
  }

  private async writerForMemory(workspacePath: string, id: string): Promise<MemoryWriter> {
    if (this.globalWriter) {
      const snapshot = await this.getSnapshot(workspacePath, { includeInactive: true })
      if (snapshot.groups.some(group => group.loader === 'profile_global_facts' && group.items.some(item => item.id === id))) {
        return this.globalWriter
      }
    }
    return this.writer
  }
}
