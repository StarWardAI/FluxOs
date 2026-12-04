import type {
  ContinuumDailyRollup,
  ContinuumNextRead,
  ContinuumRecallDepth,
  ContinuumRecallResult,
  ContinuumRecallSection,
  ContinuumReference,
} from '@fluxos/contracts/continuumTypes'
import type { Memory, MemoryContinuitySummary, MemoryHistoryHit } from '@fluxos/contracts/memoryTypes'
import {
  computeRecencyBoost,
  prepareLexicalQuery,
  scoreBm25FDocuments,
  type Bm25DocumentInput,
  type ContinuumStore,
} from './continuum'

const RECALL_RESULT_BUDGET = 30_000
const RECENT_SUMMARIES = 5
const RECENT_SUMMARY_CHARS = 800
const ROLLUP_SECTION_CHARS = 6_000
const DEEP_ROLLUP_CHARS = 12_000
const ENTITY_EVENTS_SHOWN = 5
const SEARCH_DAILY_LIMIT_DAYS = 366

export type { ContinuumRecallDepth }

export interface ContinuumRecallInput {
  depth: ContinuumRecallDepth
  query?: string
  entity?: string
  date?: string
  limit?: number
}

export interface ContinuumRecallDeps {
  store: ContinuumStore
  summaries?: () => MemoryContinuitySummary[]
  searchMessages?: (query: string, limit: number) => Promise<MemoryHistoryHit[]>
  memories?: (query: string, limit: number) => Memory[]
  validateRefs?: (refs: ContinuumReference[]) => boolean[]
  /** Policy-aware evidence readability; gates cross-workspace person events. */
  readRef?: (ref: ContinuumReference) => boolean
  now?: () => number
}

function isoDate(at: number): string {
  return new Date(at).toISOString().slice(0, 10)
}

function nextReadsFrom(refs: ContinuumReference[]): ContinuumNextRead[] {
  return refs.slice(0, 8).map(ref => ({ conversationId: ref.conversationId, messageId: ref.messageId, offset: ref.offset }))
}

/**
 * Read-time evidence filtering. Refs are validated in one batched call per
 * document. Entity events
 * additionally require the evidence to be readable under the current
 * workspace's history policy, which is what keeps cross-workspace person
 * timelines from showing unverifiable entries.
 */
function applyEvidenceFilter(deps: ContinuumRecallDeps) {
  const validate = deps.validateRefs
  const rollup = (value: ContinuumDailyRollup): ContinuumDailyRollup => {
    if (!validate) return value
    const allRefs = value.entries.flatMap(entry => entry.keyDetails.flatMap(detail => detail.refs))
    if (!allRefs.length) return value
    const verdicts = new Map(validate(allRefs).map((ok, index) => [allRefs[index], ok]))
    const entries = value.entries.map(entry => ({
      ...entry,
      keyDetails: entry.keyDetails.filter(detail => !detail.refs.length || detail.refs.some(ref => verdicts.get(ref) === true)),
    }))
    return { ...value, entries }
  }
  const events = (timeline: Array<{ date: string; text: string; refs: ContinuumReference[] }>): Array<{ date: string; text: string; refs: ContinuumReference[] }> => {
    if (!validate && !deps.readRef) return timeline
    const refs = timeline.flatMap(event => event.refs)
    const verdicts = validate ? new Map(validate(refs).map((ok, index) => [refs[index], ok])) : undefined
    return timeline.filter(event => {
      if (!event.refs.length) return true
      if (verdicts && !event.refs.some(ref => verdicts.get(ref) === true)) return false
      if (deps.readRef) return event.refs.some(ref => deps.readRef!(ref))
      return true
    })
  }
  return { rollup, events }
}

function collectRollupRefs(rollup: ContinuumDailyRollup, cap = 24): ContinuumReference[] {
  const refs: ContinuumReference[] = []
  for (const entry of rollup.entries) {
    for (const detail of entry.keyDetails) {
      for (const ref of detail.refs) {
        if (refs.length >= cap) return refs
        refs.push(ref)
      }
    }
  }
  return refs
}

function renderRollup(rollup: ContinuumDailyRollup, charBudget: number): string {
  const lines: string[] = [`# ${rollup.date} (${rollup.entries.length} conversations)`]
  if (rollup.narrative) lines.push(rollup.narrative)
  if (rollup.corrections.length) lines.push(`Corrections: ${rollup.corrections.map(correction => correction.note).join(' / ')}`)
  for (const entry of rollup.entries) {
    lines.push(`## ${entry.title}`)
    if (entry.summary) lines.push(entry.summary)
    for (const detail of entry.keyDetails) lines.push(`- ${detail.text}`)
    lines.push('')
  }
  const text = lines.join('\n')
  return text.length > charBudget ? `${text.slice(0, charBudget)}…` : text
}

function messageSection(hit: MemoryHistoryHit): ContinuumRecallSection {
  return { kind: 'message', title: `${hit.title} · ${new Date(hit.updatedAt).toISOString().slice(0, 16).replace('T', ' ')} (${hit.kind})`,
    text: hit.text.slice(0, 1_600), refs: [{ conversationId: hit.conversationId, messageId: hit.messageId, offset: hit.offset, digest: hit.digest }],
    nextReads: [{ conversationId: hit.conversationId, messageId: hit.messageId, offset: hit.offset }] }
}

/** Deterministic three-depth recall router over the Continuum layers. */
export async function routeRecall(input: ContinuumRecallInput, deps: ContinuumRecallDeps): Promise<ContinuumRecallResult> {
  const now = (deps.now ?? Date.now)()
  const sections: ContinuumRecallSection[] = []
  let used = 0
  let truncated = false
  const push = (section: ContinuumRecallSection): void => {
    if (used + section.text.length > RECALL_RESULT_BUDGET) { truncated = true; return }
    sections.push(section)
    used += section.text.length
  }
  const evidence = applyEvidenceFilter(deps)

  if (input.depth === 'recent') {
    for (const summary of (deps.summaries?.() ?? []).slice(-RECENT_SUMMARIES).reverse()) {
      // Evidence without a digest cannot be verified; keep it out of refs.
      const verified = summary.evidence.flatMap(item => item.conversationId && item.messageId && item.digest
        ? [{ ref: { conversationId: item.conversationId, messageId: item.messageId, offset: item.offset ?? 0, digest: item.digest } as ContinuumReference, next: { conversationId: item.conversationId, messageId: item.messageId, offset: item.offset ?? 0 } }]
        : [])
      push({ kind: 'summary', title: summary.title, text: summary.text.length > RECENT_SUMMARY_CHARS ? `${summary.text.slice(0, RECENT_SUMMARY_CHARS)}…` : summary.text,
        refs: verified.map(item => item.ref),
        nextReads: verified.map(item => item.next) })
    }
    for (const date of [isoDate(now), isoDate(now - 86_400_000)]) {
      const rollup = deps.store.readDaily(date)
      if (rollup) {
        // Text and refs must come from the same validated view.
        const validated = evidence.rollup(rollup)
        push({ kind: 'rollup', title: `Daily rollup ${date}`, text: renderRollup(validated, ROLLUP_SECTION_CHARS), refs: collectRollupRefs(validated) })
      }
    }
    if (!sections.length) push({ kind: 'hint', title: 'No recent memory', text: 'No continuity summaries or daily rollups exist yet; keep conversing and let memory maintenance run.', refs: [] })
    return { depth: input.depth, sections, truncated }
  }

  if (input.depth === 'topic') {
    const query = input.query ?? input.entity ?? ''
    const prepared = prepareLexicalQuery(query)
    for (const dossier of deps.store.searchEntities(query, 3)) {
      const events = evidence.events(dossier.timeline)
      let shown = events.slice(-ENTITY_EVENTS_SHOWN)
      if (prepared.terms.length > 0 && events.length > 0) {
        const eventScores = scoreBm25FDocuments(
          events.map(event => ({
            fields: [{ text: event.text, weight: 1.0 }],
            multiplier: computeRecencyBoost(Date.parse(`${event.date}T00:00:00Z`) || 0, now),
          })),
          prepared,
        )
        const matched = events
          .map((event, index) => ({ event, index, score: eventScores[index] }))
          .filter(item => item.score > 0)
          .sort((a, b) => b.score - a.score || b.index - a.index)
          .slice(0, ENTITY_EVENTS_SHOWN)
          .sort((a, b) => a.index - b.index)
          .map(item => item.event)
        if (matched.length > 0) shown = matched
      }
      const text = [dossier.summary, '', ...shown.map(event => `[${event.date}] ${event.text}`)].join('\n')
      push({ kind: 'entity', title: `${dossier.name} (${dossier.kind})`, text, refs: shown.flatMap(event => event.refs).slice(0, 8), nextReads: nextReadsFrom(shown.flatMap(event => event.refs)) })
    }
    for (const match of searchDailySections(deps, evidence, query, 2, now)) {
      push({ kind: 'rollup', title: `Daily rollup ${match.rollup.date}`, text: match.text, refs: collectRollupRefs(match.rollup) })
    }
    for (const memory of deps.memories?.(query, 6) ?? []) push({ kind: 'memory', title: `Memory · ${memory.kind}`, text: memory.text, refs: [] })
    if (!sections.length) push({ kind: 'hint', title: 'No topic match', text: `Nothing matched "${query}" in entity dossiers, daily rollups or memories. Try recall depth "deep" or search_history.`, refs: [] })
    return { depth: input.depth, sections, truncated }
  }

  // Await the full-text lookup before collecting the other views of this history.
  const query = (input.query ?? '').trim()
  const limit = Math.min(Math.max(1, input.limit ?? 10), 50)
  const messages = query ? await deps.searchMessages?.(query, limit) ?? [] : []
  if (input.date) {
    const rollup = deps.store.readDaily(input.date)
    if (rollup) {
      push({ kind: 'rollup', title: `Daily rollup ${input.date}`, text: renderRollup(evidence.rollup(rollup), DEEP_ROLLUP_CHARS), refs: collectRollupRefs(rollup, 40), nextReads: nextReadsFrom(collectRollupRefs(rollup, 40)) })
    } else {
      push({ kind: 'hint', title: 'No rollup for date', text: `No daily rollup exists for ${input.date}.`, refs: [] })
    }
  }
  if (query) {
    for (const match of searchDailySections(deps, evidence, query, input.date ? 2 : 5, now)) {
      push({ kind: 'rollup', title: `Daily rollup ${match.rollup.date}`, text: match.text, refs: collectRollupRefs(match.rollup), nextReads: nextReadsFrom(collectRollupRefs(match.rollup)) })
    }
    for (const dossier of deps.store.searchEntities(query, 2)) {
      const events = evidence.events(dossier.timeline)
      const text = [dossier.summary, '', ...events.slice(-ENTITY_EVENTS_SHOWN).map(event => `[${event.date}] ${event.text}`)].join('\n')
      push({ kind: 'entity', title: `${dossier.name} (${dossier.kind})`, text, refs: events.slice(-ENTITY_EVENTS_SHOWN).flatMap(event => event.refs).slice(0, 8) })
    }
    for (const hit of messages) push(messageSection(hit))
    if (!sections.length) push({ kind: 'hint', title: 'No deep match', text: `Nothing matched "${query}" across rollups, entities or message history. Try search_history with alternate wording.`, refs: [] })
  }
  return { depth: input.depth, sections, truncated }
}

function searchDailySections(
  deps: ContinuumRecallDeps,
  evidence: ReturnType<typeof applyEvidenceFilter>,
  query: string,
  limit: number,
  now: number,
): Array<{ rollup: ContinuumDailyRollup; text: string }> {
  const prepared = prepareLexicalQuery(query)
  if (prepared.terms.length === 0) return []

  const dates = deps.store.listDailyDates().slice(-SEARCH_DAILY_LIMIT_DAYS)
  if (dates.length === 0) return []

  const rawRollups: ContinuumDailyRollup[] = []
  const entryRefs: Array<{ rollupIdx: number; convId: string }> = []
  const docs: Bm25DocumentInput[] = []

  for (let i = 0; i < dates.length; i += 1) {
    const raw = deps.store.readDaily(dates[i])
    if (!raw || raw.entries.length === 0) continue
    const rollupIdx = rawRollups.length
    rawRollups.push(raw)
    const dayTs = Date.parse(`${raw.date}T00:00:00Z`) || raw.generatedAt || 0
    const recency = computeRecencyBoost(dayTs, now)
    for (const entry of raw.entries) {
      entryRefs.push({ rollupIdx, convId: entry.conversationId })
      docs.push({
        fields: [
          { text: entry.title, weight: 2.5 },
          { text: entry.summary, weight: 1.5 },
          { text: entry.keyDetails.map(detail => detail.text).join(' '), weight: 1.0 },
        ],
        multiplier: recency,
      })
    }
  }

  if (docs.length === 0) return []
  const scores = scoreBm25FDocuments(docs, prepared)

  const byRollup = new Map<number, { maxScore: number; totalScore: number; convScores: Map<string, number> }>()
  for (let i = 0; i < scores.length; i += 1) {
    const score = scores[i]
    if (score <= 0) continue
    const { rollupIdx, convId } = entryRefs[i]
    let group = byRollup.get(rollupIdx)
    if (!group) {
      group = { maxScore: score, totalScore: score, convScores: new Map([[convId, score]]) }
      byRollup.set(rollupIdx, group)
    } else {
      if (score > group.maxScore) group.maxScore = score
      group.totalScore += score
      group.convScores.set(convId, Math.max(group.convScores.get(convId) ?? 0, score))
    }
  }

  if (byRollup.size === 0) return []

  const rankedRollups = [...byRollup.entries()]
    .map(([rollupIdx, info]) => ({
      rollupIdx,
      rankScore: info.maxScore + 0.25 * (info.totalScore - info.maxScore),
      convScores: info.convScores,
    }))
    .sort((a, b) => b.rankScore - a.rankScore || b.rollupIdx - a.rollupIdx)

  const results: Array<{ rollup: ContinuumDailyRollup; text: string; score: number }> = []
  for (const candidate of rankedRollups) {
    if (results.length >= limit) break
    const validated = evidence.rollup(rawRollups[candidate.rollupIdx])
    const matchedEntries = validated.entries.filter(entry => candidate.convScores.has(entry.conversationId))
    if (matchedEntries.length === 0) continue

    // Re-score validated entries if any details were stripped by evidence validation.
    const verifiedDocs: Bm25DocumentInput[] = matchedEntries.map(entry => ({
      fields: [
        { text: entry.title, weight: 2.5 },
        { text: entry.summary, weight: 1.5 },
        { text: entry.keyDetails.map(detail => detail.text).join(' '), weight: 1.0 },
      ],
    }))
    const verifiedScores = scoreBm25FDocuments(verifiedDocs, prepared)
    const surviving = matchedEntries
      .map((entry, idx) => ({ entry, score: verifiedScores[idx] }))
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score)
    if (surviving.length === 0) continue

    const lines = [`# ${validated.date}`]
    for (const item of surviving) {
      lines.push(`## ${item.entry.title}`)
      if (item.entry.summary) lines.push(item.entry.summary)
      for (const detail of item.entry.keyDetails) lines.push(`- ${detail.text}`)
      lines.push('')
    }
    results.push({
      rollup: validated,
      text: lines.join('\n').slice(0, ROLLUP_SECTION_CHARS),
      score: candidate.rankScore,
    })
  }

  return results
    .sort((a, b) => b.score - a.score)
    .map(({ rollup, text }) => ({ rollup, text }))
}
