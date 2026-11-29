import type { AgentTurn } from '@fluxos/contracts/agentTypes'
import type { ContextCompactionState, ContextReservoirEntry, ContextSegment } from '@fluxos/contracts/stateTypes'
import { normalizeConversationV2Id, stableConversationV2Id } from './conversationV2Ids'
import type { ConversationContextCheckpointV2, ConversationItemV2 } from './conversationV2Types'

export function contextCheckpointEventId(conversationId: string, compactionId: string): string {
  return stableConversationV2Id('compaction-checkpoint', conversationId, normalizeConversationV2Id('compaction', compactionId))
}

export function contextCheckpoint(
  state: ContextCompactionState,
  segments: readonly ContextSegment[] | undefined,
): ConversationContextCheckpointV2 | undefined {
  if (state.phase !== 'completed' || !state.startMessageId || !state.endMessageId) return undefined
  const raw = segments?.find(segment => segment.isValid
    && segment.startMessageId === state.startMessageId && segment.endMessageId === state.endMessageId)
  if (!raw) return undefined
  const turnId = (id: string) => normalizeConversationV2Id('turn', id)
  const startMessageId = turnId(raw.startMessageId)
  const endMessageId = turnId(raw.endMessageId)
  const segment = {
    ...raw, startMessageId, endMessageId,
    coveredTurnIds: (raw.coveredTurnIds ?? []).map(turnId),
    ...(raw.handoff ? {
      handoff: {
        ...raw.handoff,
        startMessageId,
        endMessageId,
        coveredTurnIds: (raw.handoff.coveredTurnIds ?? []).map(turnId),
        facts: {
          ...raw.handoff.facts,
          ...(raw.handoff.facts.originalGoal
            ? { originalGoal: { ...raw.handoff.facts.originalGoal, turnId: turnId(raw.handoff.facts.originalGoal.turnId) } }
            : {}),
          userRequirements: raw.handoff.facts.userRequirements.map(req => ({ ...req, turnId: turnId(req.turnId) })),
          progress: raw.handoff.facts.progress.map(item => ({ ...item, turnId: turnId(item.turnId) })),
        },
      },
    } : {}),
  }
  return { segment, state: { ...state, id: normalizeConversationV2Id('compaction', state.id), startMessageId, endMessageId } }
}

export function restoreContextCheckpoints(turns: AgentTurn[], items: readonly ConversationItemV2[]) {
  const positions = new Map(turns.map((turn, index) => [turn.id, index]))
  const contextSegments: ContextSegment[] = []
  const contextReservoir: ContextReservoirEntry[] = []
  let contextCompactionState: ContextCompactionState | undefined
  let cursor = 0
  for (const item of items) {
    if (item.kind !== 'context_compaction' || item.status !== 'completed' || !item.payload.checkpoint) continue
    const { segment, state } = item.payload.checkpoint
    const start = positions.get(segment.startMessageId)
    const end = positions.get(segment.endMessageId)
    if (!segment.isValid || start === undefined || end === undefined || end < start) continue
    // Support both contiguous incremental segments (start === cursor) and cumulative segments
    // that re-summarize from the beginning of the conversation (start <= cursor, end >= cursor).
    const effectiveStart = start < cursor ? cursor : start
    if (effectiveStart > end) continue
    // A rewrite can leave checkpoint metadata whose covered turns are gone.
    // Apply only a contiguous prefix and keep any system turns in the active request.
    if (turns.slice(cursor, effectiveStart).some(turn => turn.role !== 'system')) continue
    const covered = turns.slice(effectiveStart, end + 1).filter(turn => turn.role !== 'system')
    if (segment.coveredTurnIds && segment.coveredTurnIds.length > 0) {
      const observedIds = new Set(segment.coveredTurnIds)
      if (covered.some(turn => turn.role !== 'tool_result' && !observedIds.has(turn.id))) continue
    }
    if (start === 0 && contextSegments.length > 0 && start < cursor) {
      contextSegments.length = 0
    }
    contextSegments.push(segment)
    contextReservoir.push({ id: state.id, startMessageId: turns[effectiveStart]?.id ?? segment.startMessageId, endMessageId: segment.endMessageId,
      source: state.source, originalCharCount: segment.originalCharCount, createdAt: segment.createdAt, turns: covered })
    contextCompactionState = state
    cursor = end + 1
  }
  return contextCompactionState ? {
    contextSegments, contextReservoir, contextCompactionState,
    activeTurns: turns.filter((turn, index) => turn.role === 'system' || index >= cursor),
  } : {}
}
