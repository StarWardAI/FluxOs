import { isModelRequestRecord } from '@fluxos/contracts/modelUsage'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import type { AgentTurn, ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import { copyToolResultDetails, toolResultCallStatus } from '@fluxos/contracts/toolResultData'
import type { WorkActivity, WorkExecutionSnapshot, WorkRun } from '@fluxos/contracts/workExecutionTypes'
import type { AnyConversationEvent } from '@fluxos/contracts/conversationEvent'
import type { PersistedConversation } from './types'
import { contextCheckpoint, contextCheckpointEventId } from './conversationContextCheckpoint'
import { conversationUserMessage } from './conversationAttachments'
import { CONVERSATION_TURN_METADATA_FIELDS } from './conversationV2Types'
import type {
  AnyAppendConversationEventV2Input,
  ConversationItemV2,
  ConversationRecordV2,
  ConversationV2Provenance,
  ConversationV2RunStatus,
  ConversationV2Source,
  PortablePathRef,
} from './conversationV2Types'
import {
  conversationV2IdFactory,
  stableConversationV2Id,
  conversationToolCallId,
} from './conversationV2Ids'

export interface ConversationRuntimeEventPlan {
  schemaVersion: 1
  sourceConversationId: string
  workspaceId: string
  workspaceDisplayName: string
  sourceWorkspacePath: string
  events: AnyAppendConversationEventV2Input[]
  counts: {
    turns: number
    messageItems: number
    toolCalls: number
    toolResults: number
    runs: number
    approvals: number
    contextCompactions: number
    plans: number
    activities: number
    artifacts: number
    recoveries: number
    canonicalEvents: number
  }
  warnings: string[]
}

export function workspaceIdForPath(workspacePath: string): string {
  return stableConversationV2Id('workspace', resolve(workspacePath).replaceAll('\\', '/').toLowerCase())
}

function pathRef(workspacePath: string, workspaceId: string, candidate: string): PortablePathRef | undefined {
  const root = resolve(workspacePath)
  const normalizedCandidate = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate)
  const child = relative(root, normalizedCandidate).replaceAll('\\', '/')
  if (!child) return { scheme: 'workspace', workspaceId, relativePath: '' }
  if (child === '..' || child.startsWith('../')) {
    return { scheme: 'external', displayPath: basename(normalizedCandidate) || 'external path', portability: 'unavailable' }
  }
  return { scheme: 'workspace', workspaceId, relativePath: child }
}

export function portablePathRefsForToolValue(workspacePath: string, workspaceId: string, value: unknown): PortablePathRef[] {
  const refs: PortablePathRef[] = []
  const visit = (candidate: unknown, key?: string): void => {
    if (typeof candidate === 'string' && key && /(?:^|_)(?:path|file|cwd|directory)$/i.test(key)) {
      const ref = pathRef(workspacePath, workspaceId, candidate)
      if (ref) refs.push(ref)
      return
    }
    if (Array.isArray(candidate)) {
      for (const item of candidate) visit(item, key)
      return
    }
    if (candidate && typeof candidate === 'object') {
      for (const [childKey, child] of Object.entries(candidate)) visit(child, childKey)
    }
  }
  visit(value)
  return refs
}

function messageItem(conversation: PersistedConversation, turn: AgentTurn, attachmentRoot?: string): ConversationItemV2 {
  const ids = conversationV2IdFactory(conversation.id)
  const kind = turn.role === 'assistant' ? 'assistant_message' : 'user_message'
  const turnId = ids.normalize('turn', turn.id)
  const base = {
    schemaVersion: 1 as const,
    id: ids.stable('item', conversation.id, turn.id, 'message'),
    conversationId: conversation.id,
    turnId,
    status: turn.metadata?.interrupted ? 'interrupted' as const : 'completed' as const,
    createdAt: turn.timestamp,
    updatedAt: turn.timestamp,
  }
  return kind === 'assistant_message'
    ? { ...base, kind, payload: { text: turn.content } }
    : { ...base, kind, payload: conversationUserMessage(turn, attachmentRoot) }
}

function toolCallItem(conversation: PersistedConversation, workspaceId: string, turn: AgentTurn, toolCall: ToolCall): ConversationItemV2 {
  const ids = conversationV2IdFactory(conversation.id)
  const turnId = ids.normalize('turn', turn.id)
  return {
    schemaVersion: 1,
    id: ids.stable('item', conversation.id, turn.id, 'tool-call', toolCall.id),
    conversationId: conversation.id,
    turnId,
    kind: 'tool_call',
    status: 'completed',
    createdAt: turn.timestamp,
    updatedAt: turn.timestamp,
    payload: {
      toolCallId: conversationToolCallId(toolCall.id, toolCall.operationIdentity),
      toolName: toolCall.name,
      arguments: structuredClone(toolCall.arguments),
      ...(toolCall.modelInvocation ? { modelInvocation: structuredClone(toolCall.modelInvocation) } : {}),
      ...(toolCall.operationIdentity ? { operationIdentity: structuredClone(toolCall.operationIdentity) } : {}),
      pathRefs: portablePathRefsForToolValue(conversation.workspacePath, workspaceId, toolCall.arguments),
      requiresReview: true,
    },
  }
}

function toolResultItem(conversation: PersistedConversation, workspaceId: string, turn: AgentTurn, result: ToolResult): ConversationItemV2 {
  const ids = conversationV2IdFactory(conversation.id)
  const turnId = ids.normalize('turn', turn.id)
  return {
    schemaVersion: 1,
    id: ids.stable('item', conversation.id, turn.id, 'tool-result', result.toolCallId),
    conversationId: conversation.id,
    turnId,
    kind: 'tool_result',
    status: toolResultCallStatus(result),
    createdAt: turn.timestamp,
    updatedAt: turn.timestamp,
    payload: {
      toolCallId: conversationToolCallId(result.toolCallId, result.operationIdentity),
      toolName: result.name,
      output: result.output,
      isError: result.isError,
      ...copyToolResultDetails(result),
      pathRefs: portablePathRefsForToolValue(conversation.workspacePath, workspaceId, result),
    },
  }
}

function projectRunStatus(run: WorkRun): ConversationV2RunStatus {
  if (run.phase === 'aborting') return 'stopping'
  if (run.status === 'waiting' || run.status === 'paused') return 'waiting'
  return run.status
}

function canonicalRunStatus(event: Extract<AnyConversationEvent, { type: 'run.state_changed' }>): ConversationV2RunStatus {
  const phase = event.payload.state.phase
  if (phase === 'idle') return 'pending'
  if (phase === 'awaiting_approval' || phase === 'awaiting_input' || phase === 'paused') return 'waiting'
  if (phase === 'completed') return 'completed'
  if (phase === 'recoverable_error') return 'failed'
  if (phase === 'aborting') return 'stopping'
  return 'running'
}

function activityItem(
  conversation: PersistedConversation,
  workspaceId: string,
  runId: string,
  activity: WorkActivity,
): ConversationItemV2 {
  const ids = conversationV2IdFactory(conversation.id)
  const base = {
    schemaVersion: 1 as const,
    id: ids.stable('item', conversation.id, runId, 'activity', activity.id),
    conversationId: conversation.id,
    runId,
    status: activity.status === 'completed' ? 'completed' as const
      : activity.status === 'failed' ? 'failed' as const
        : activity.status === 'cancelled' ? 'cancelled' as const
          : activity.status === 'recovered' ? 'interrupted' as const
            : 'running' as const,
    createdAt: activity.startedAt,
    updatedAt: activity.updatedAt,
  }
  if (activity.kind === 'browser') return { ...base, kind: 'browser_activity', payload: { action: activity.title, result: activity.result ?? activity.error } }
  if (activity.kind === 'computer') return { ...base, kind: 'computer_activity', payload: { action: activity.title, result: activity.result ?? activity.error } }
  if (activity.kind === 'subagent') return { ...base, kind: 'subagent', payload: { agentId: ids.normalize('agent', activity.id), task: activity.title, result: activity.result ?? activity.error } }
  if (activity.kind === 'artifact') {
    const sourceArtifactId = typeof activity.metadata?.artifactId === 'string' ? activity.metadata.artifactId : activity.id
    const artifactId = ids.normalize('artifact', sourceArtifactId)
    return {
      ...base,
      kind: 'artifact',
      payload: {
        artifactId,
        name: activity.title,
        path: activity.path ? pathRef(conversation.workspacePath, workspaceId, activity.path) : undefined,
      },
    }
  }
  const command = typeof activity.metadata?.command === 'string' ? activity.metadata.command : undefined
  if (activity.kind === 'tool' && command) {
    return {
      ...base,
      kind: 'command_execution',
      payload: { command, cwd: activity.path ? pathRef(conversation.workspacePath, workspaceId, activity.path) : undefined, output: activity.result ?? activity.error, requiresReview: true },
    }
  }
  return { ...base, kind: 'notification', payload: { level: base.status === 'failed' ? 'error' : base.status === 'completed' ? 'success' : 'info', message: [activity.title, activity.detail, activity.result ?? activity.error].filter(Boolean).join(' · ') } }
}

export interface ConversationV2PlanOptions {
  workspaceId?: string
  attachmentRoot?: string
  source?: ConversationV2Source
  provenance?: ConversationV2Provenance
}

export function planConversationRuntimeEvents(
  profileId: string,
  conversation: PersistedConversation,
  options: ConversationV2PlanOptions = {},
): ConversationRuntimeEventPlan {
  const ids = conversationV2IdFactory(conversation.id)
  const stableId = ids.stable
  const normalizeConversationV2Id = ids.normalize
  const scopedConversationV2Id = ids.scoped
  const workspaceId = options.workspaceId ?? workspaceIdForPath(conversation.workspacePath)
  const source = options.source ?? 'runtime'
  const provenance = options.provenance ?? 'live'
  const record: ConversationRecordV2 = {
    schemaVersion: 2,
    id: conversation.id,
    profileId,
    workspaceId,
    title: conversation.title,
    titleSource: conversation.titleSource ?? 'generated',
    mode: conversation.mode,
    provider: conversation.provider,
    model: conversation.model,
    status: 'idle',
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    lastEventSeq: 0,
    turnCount: 0,
    runCount: 0,
    tags: [],
  }
  const events: AnyAppendConversationEventV2Input[] = [{
    eventId: stableId('projection', conversation.id, 'created'),
    profileId,
    conversationId: conversation.id,
    workspaceId,
    source,
    provenance,
    type: 'conversation.created',
    at: conversation.createdAt,
    payload: { record },
  }]
  let messageItems = 0
  let toolCalls = 0
  let toolResults = 0
  const runIds = new Set<string>()
  const approvalIds = new Set<string>()
  const compactionIds = new Set<string>()
  const planIds = new Set<string>()
  const activityIds = new Set<string>()
  const artifactIds = new Set<string>()
  let recoveries = 0
  let canonicalEvents = 0
  for (const turn of conversation.turns) {
    const role = turn.role === 'tool_result' ? 'system' : turn.role
    const runId = turn.metadata?.workRunId ? normalizeConversationV2Id('run', turn.metadata.workRunId) : undefined
    const turnId = normalizeConversationV2Id('turn', turn.id)
    events.push({
      eventId: stableId('projection', conversation.id, turn.id, 'start'),
      profileId,
      conversationId: conversation.id,
      workspaceId,
      runId,
      turnId,
      source,
      provenance,
      type: 'turn.started',
      at: turn.timestamp,
      payload: { turn: { id: turnId, conversationId: conversation.id, runId, role, status: 'started', createdAt: turn.timestamp } },
    })
    if (turn.content || turn.role !== 'tool_result') {
      const item = messageItem(conversation, turn, options.attachmentRoot)
      item.runId = runId
      events.push({
        eventId: stableId('projection', conversation.id, item.id, 'created'),
        profileId,
        conversationId: conversation.id,
        workspaceId,
        runId,
        turnId,
        itemId: item.id,
        source,
        provenance,
        type: 'item.created',
        at: turn.timestamp,
        payload: { item },
      })
      messageItems += 1
    }
    if (turn.metadata?.thinking?.content) {
      const item: ConversationItemV2 = {
        schemaVersion: 1,
        id: stableId('item', conversation.id, turn.id, 'reasoning'),
        conversationId: conversation.id,
        runId,
        turnId,
        kind: 'reasoning',
        status: turn.metadata.interrupted ? 'interrupted' : 'completed',
        createdAt: turn.metadata.thinking.startedAt ?? turn.timestamp,
        updatedAt: turn.metadata.thinking.startedAt !== undefined && turn.metadata.thinking.durationMs !== undefined
          ? turn.metadata.thinking.startedAt + turn.metadata.thinking.durationMs : turn.timestamp,
        payload: { text: turn.metadata.thinking.content, omitted: false,
          ...(turn.metadata.thinking.startedAt !== undefined ? { startedAt: turn.metadata.thinking.startedAt } : {}),
          ...(turn.metadata.thinking.durationMs !== undefined ? { durationMs: turn.metadata.thinking.durationMs } : {}),
        },
      }
      events.push({ eventId: stableId('projection', conversation.id, item.id, 'created'), profileId, conversationId: conversation.id, workspaceId, runId, turnId, itemId: item.id, source, provenance, type: 'item.created', at: item.createdAt, payload: { item } })
      activityIds.add(item.id)
    }
    for (const toolCall of turn.toolCalls ?? []) {
      const item = toolCallItem(conversation, workspaceId, turn, toolCall)
      item.runId = runId
      events.push({
        eventId: stableId('projection', conversation.id, item.id, 'created'), profileId, conversationId: conversation.id, workspaceId, runId, turnId, itemId: item.id,
        source, provenance, type: 'item.created', at: turn.timestamp, payload: { item },
      })
      let semantic: ConversationItemV2 | null = null
      if (toolCall.name.startsWith('browser__')) semantic = { schemaVersion: 1, id: stableId('item', conversation.id, turn.id, 'browser', toolCall.id), conversationId: conversation.id, runId, turnId, kind: 'browser_activity', status: 'completed', createdAt: turn.timestamp, updatedAt: turn.timestamp, payload: { action: toolCall.name.slice('browser__'.length), url: typeof toolCall.arguments.url === 'string' ? toolCall.arguments.url : undefined } }
      else if (toolCall.name.startsWith('computer__')) semantic = { schemaVersion: 1, id: stableId('item', conversation.id, turn.id, 'computer', toolCall.id), conversationId: conversation.id, runId, turnId, kind: 'computer_activity', status: 'completed', createdAt: turn.timestamp, updatedAt: turn.timestamp, payload: { action: toolCall.name.slice('computer__'.length), application: typeof toolCall.arguments.application === 'string' ? toolCall.arguments.application : typeof toolCall.arguments.app === 'string' ? toolCall.arguments.app : undefined } }
      else {
        const result = turn.toolResults?.find(candidate => candidate.toolCallId === toolCall.id)
        const command = typeof toolCall.arguments.command === 'string'
          ? toolCall.arguments.command
          : typeof toolCall.arguments.cmd === 'string'
            ? toolCall.arguments.cmd
            : result?.data?.kind === 'command' && typeof result.data.command === 'string'
              ? result.data.command
              : undefined
        if (command && (toolCall.name === 'run_command' || toolCall.name === 'write_stdin' || toolCall.name === 'read_terminal' || result?.data?.kind === 'command')) {
          semantic = { schemaVersion: 1, id: stableId('item', conversation.id, turn.id, 'command', toolCall.id), conversationId: conversation.id, runId, turnId, kind: 'command_execution', status: 'completed', createdAt: turn.timestamp, updatedAt: turn.timestamp, payload: { command, cwd: portablePathRefsForToolValue(conversation.workspacePath, workspaceId, { cwd: toolCall.arguments.cwd })[0], requiresReview: true } }
        }
      }
      if (semantic) {
        events.push({ eventId: stableId('projection', conversation.id, semantic.id, 'created'), profileId, conversationId: conversation.id, workspaceId, runId, turnId, itemId: semantic.id, source, provenance, type: 'item.created', at: turn.timestamp, payload: { item: semantic } })
        activityIds.add(semantic.id)
      }
      toolCalls += 1
    }
    for (const result of turn.toolResults ?? []) {
      const item = toolResultItem(conversation, workspaceId, turn, result)
      item.runId = runId
      events.push({
        eventId: stableId('projection', conversation.id, item.id, 'created'), profileId, conversationId: conversation.id, workspaceId, runId, turnId, itemId: item.id,
        source, provenance, type: 'item.created', at: turn.timestamp, payload: { item },
      })
      if (result.changeSummary) {
        const path = pathRef(conversation.workspacePath, workspaceId, result.changeSummary.path)
        if (path) {
          const change: ConversationItemV2 = { schemaVersion: 1, id: stableId('item', conversation.id, turn.id, 'file-change', result.toolCallId), conversationId: conversation.id, runId, turnId, kind: 'file_change', status: toolResultCallStatus(result), createdAt: turn.timestamp, updatedAt: turn.timestamp, payload: { path, change: result.changeSummary.operation === 'write' ? 'created' : result.changeSummary.operation === 'edit' ? 'modified' : 'deleted' } }
          events.push({ eventId: stableId('projection', conversation.id, change.id, 'created'), profileId, conversationId: conversation.id, workspaceId, runId, turnId, itemId: change.id, source, provenance, type: 'item.created', at: turn.timestamp, payload: { item: change } })
          activityIds.add(change.id)
        }
      }
      for (const attachment of result.attachments ?? []) {
        const artifactId = normalizeConversationV2Id('artifact', attachment.id)
        const artifact: ConversationItemV2 = { schemaVersion: 1, id: stableId('item', conversation.id, turn.id, 'artifact', attachment.id), conversationId: conversation.id, runId, turnId, kind: 'artifact', status: 'completed', createdAt: turn.timestamp, updatedAt: turn.timestamp, payload: { artifactId, name: attachment.filename, mime: attachment.mime, path: pathRef(conversation.workspacePath, workspaceId, attachment.path), size: attachment.size } }
        events.push({ eventId: stableId('projection', conversation.id, artifact.id, 'created'), profileId, conversationId: conversation.id, workspaceId, runId, turnId, itemId: artifact.id, source, provenance, type: 'item.created', at: turn.timestamp, payload: { item: artifact } })
        events.push({ eventId: stableId('projection', conversation.id, artifact.id, 'registered'), profileId, conversationId: conversation.id, workspaceId, runId, turnId, itemId: artifact.id, source, provenance, type: 'artifact.registered', at: turn.timestamp, payload: { artifactId, itemId: artifact.id } })
        artifactIds.add(artifactId)
      }
      toolResults += 1
    }
    events.push({
      eventId: stableId('projection', conversation.id, turn.id, 'complete'),
      profileId,
      conversationId: conversation.id,
      workspaceId,
      runId,
      turnId,
      source,
      provenance,
      type: 'turn.completed',
      at: turn.timestamp,
      payload: { completedAt: turn.timestamp, interrupted: turn.metadata?.interrupted,
        ...(turn.metadata ? { metadata: Object.fromEntries(CONVERSATION_TURN_METADATA_FIELDS
          .filter(key => turn.metadata?.[key] !== undefined)
          .map(key => [key, turn.metadata?.[key]])) } : {}),
      },
    })
  }

  for (const request of conversation.modelRequests ?? []) {
    if (!isModelRequestRecord(request)) continue
    events.push({
      eventId: stableId('runtime-request', conversation.id, request.id, request.updatedAt, JSON.stringify(request)),
      profileId, conversationId: conversation.id, workspaceId,
      runId: request.runId ? normalizeConversationV2Id('run', request.runId) : undefined,
      source, provenance, type: 'model.request_updated', at: request.updatedAt,
      payload: { request: { ...structuredClone(request), runId: request.runId ? normalizeConversationV2Id('run', request.runId) : undefined } },
    })
  }

  for (const event of conversation.canonicalEvents ?? []) {
    canonicalEvents += 1
    const runId = event.runId ? normalizeConversationV2Id('run', event.runId) : undefined
    const turnId = event.turnId ? normalizeConversationV2Id('turn', event.turnId) : undefined
    const itemId = event.itemId ? normalizeConversationV2Id('item', event.itemId) : undefined
    const common = {
      profileId,
      conversationId: conversation.id,
      workspaceId,
      runId,
      turnId,
      itemId,
      source,
      provenance,
      at: event.at,
    }
    const projectionEventId = (suffix = event.type) => stableId('projection', conversation.id, 'canonical', event.eventId, suffix)
    if (event.type === 'model.request_updated') {
      events.push({ ...common, eventId: projectionEventId(), type: 'model.request_updated', payload: { request: { ...structuredClone(event.payload.request), runId } } })
    } else if (event.type === 'run.started' && runId) {
      runIds.add(runId)
      events.push({ ...common, eventId: projectionEventId(), type: 'run.started', payload: { run: { id: runId, conversationId: conversation.id, workspaceId, objective: event.payload.objective ?? conversation.title, status: 'running', provider: conversation.provider, model: conversation.model, startedAt: event.at, updatedAt: event.at } } })
    } else if (event.type === 'run.state_changed' && runId) {
      events.push({ ...common, eventId: projectionEventId(), type: 'run.state_changed', payload: { status: canonicalRunStatus(event), updatedAt: event.payload.state.updatedAt, outcome: event.payload.state.detail } })
    } else if (event.type === 'run.completed' && runId) {
      events.push({ ...common, eventId: projectionEventId(), type: 'run.completed', payload: { status: event.payload.outcome, completedAt: event.at, outcome: event.payload.error } })
    } else if (event.type === 'approval.requested') {
      approvalIds.add(event.payload.requestId)
      events.push({ ...common, eventId: projectionEventId(), type: 'approval.requested', payload: { requestId: normalizeConversationV2Id('approval', event.payload.requestId), requestKind: event.payload.kind, question: event.payload.question } })
    } else if (event.type === 'approval.resolved') {
      approvalIds.add(event.payload.requestId)
      events.push({ ...common, eventId: projectionEventId(), type: 'approval.resolved', payload: { requestId: normalizeConversationV2Id('approval', event.payload.requestId), decision: event.payload.decision } })
    } else if (event.type === 'approval.cancelled') {
      approvalIds.add(event.payload.requestId)
      events.push({ ...common, eventId: projectionEventId(), type: 'approval.cancelled', payload: { requestId: normalizeConversationV2Id('approval', event.payload.requestId), reason: event.payload.reason ?? 'Approval cancelled.' } })
    } else if (event.type === 'input.state_changed') {
      const inputId = normalizeConversationV2Id('input', event.payload.inputId)
      if (event.payload.state === 'accepted') events.push({ ...common, eventId: projectionEventId(), type: 'input.queued', payload: { inputId, text: event.payload.text ?? '' } })
      else if (event.payload.state === 'committed') events.push({ ...common, eventId: projectionEventId(), type: 'input.committed', payload: { inputId } })
      else events.push({ ...common, eventId: projectionEventId(), type: 'input.removed', payload: { inputId, reason: event.payload.reason ?? 'Input removed.' } })
    } else if (event.type === 'context.compaction') {
      const state = event.payload.state
      compactionIds.add(state.id)
      const compactionId = normalizeConversationV2Id('compaction', state.id)
      const sourceItemIds = [state.startMessageId, state.endMessageId].filter((value): value is string => Boolean(value))
      if (state.phase === 'started') events.push({ ...common, eventId: projectionEventId(), type: 'context.compaction_started', payload: { compactionId, sourceItemIds } })
      else if (state.phase === 'completed') {
        const segment = conversation.contextSegments?.find(candidate => (!state.startMessageId || candidate.startMessageId === state.startMessageId) && (!state.endMessageId || candidate.endMessageId === state.endMessageId))
        events.push({ ...common, eventId: contextCheckpointEventId(conversation.id, state.id), type: 'context.compaction_committed', payload: { compactionId, itemId: scopedConversationV2Id('compaction', state.id),
          model: segment?.isModelGenerated ? conversation.model : undefined, checkpoint: contextCheckpoint(state, conversation.contextSegments) } })
      } else if (state.phase === 'failed' || state.phase === 'interrupted') events.push({ ...common, eventId: projectionEventId(), type: 'context.compaction_failed', payload: { compactionId, error: state.error ?? state.detail ?? state.phase } })
    } else if (event.type === 'notification.raised') {
      const item: ConversationItemV2 = { schemaVersion: 1, id: stableId('item', conversation.id, 'notification', event.eventId), conversationId: conversation.id, runId, kind: 'notification', status: 'completed', createdAt: event.at, updatedAt: event.at, payload: event.payload }
      events.push({ ...common, eventId: projectionEventId(), itemId: item.id, type: 'item.created', payload: { item } })
      activityIds.add(item.id)
    } else if (event.type === 'runtime.event') {
      const payload = event.payload.payload && typeof event.payload.payload === 'object' && !Array.isArray(event.payload.payload) ? event.payload.payload as Record<string, unknown> : undefined
      if (event.payload.kind === 'subagent:start' && payload) {
        const sourceAgentId = String(payload.agentId)
        const agentId = normalizeConversationV2Id('agent', sourceAgentId)
        const item: ConversationItemV2 = { schemaVersion: 1, id: scopedConversationV2Id('subagent', sourceAgentId), conversationId: conversation.id, runId, kind: 'subagent', status: 'running', createdAt: event.at, updatedAt: event.at, payload: { agentId, task: String(payload.objective ?? payload.label ?? 'Subagent task') } }
        events.push({ ...common, eventId: projectionEventId(), itemId: item.id, type: 'item.created', payload: { item } })
        activityIds.add(item.id)
      } else if (event.payload.kind === 'subagent:end' && payload) {
        const itemId = scopedConversationV2Id('subagent', String(payload.agentId))
        events.push({ ...common, eventId: projectionEventId(), itemId, type: 'item.completed', payload: { status: payload.ok === true ? 'completed' : 'failed', completedAt: event.at } })
        activityIds.add(itemId)
      }
    }
  }

  const workExecution: WorkExecutionSnapshot | undefined = conversation.workExecution
  for (const run of workExecution?.runs ?? []) {
    const runId = normalizeConversationV2Id('run', run.id)
    runIds.add(runId)
    const runStatus = projectRunStatus(run)
    events.push({
      eventId: stableId('projection', conversation.id, 'work-run', run.id, 'started'), profileId, conversationId: conversation.id, workspaceId, runId,
      source, provenance, type: 'run.started', at: run.startedAt,
      payload: { run: { id: runId, conversationId: conversation.id, workspaceId, objective: run.objective, status: runStatus, provider: conversation.provider, model: conversation.model, startedAt: run.startedAt, updatedAt: run.updatedAt, completedAt: run.completedAt, outcome: run.outcome ?? run.error, recoveredFromPersistence: run.recoveredFromPersistence, responseMode: run.responseMode, executionSegments: run.executionSegments } },
    })
    if (runStatus === 'completed' || runStatus === 'partial' || runStatus === 'failed' || runStatus === 'cancelled') {
      events.push({ eventId: stableId('projection', conversation.id, 'work-run', run.id, 'completed'), profileId, conversationId: conversation.id, workspaceId, runId, source, provenance, type: 'run.completed', at: run.completedAt ?? run.updatedAt, payload: { status: runStatus, completedAt: run.completedAt ?? run.updatedAt, outcome: run.outcome ?? run.error } })
    }
    const plan: ConversationItemV2 = {
      schemaVersion: 1,
      id: scopedConversationV2Id('plan', run.id),
      conversationId: conversation.id,
      runId,
      kind: 'plan',
      status: runStatus === 'completed' || runStatus === 'partial' ? 'completed' : runStatus === 'failed' ? 'failed' : runStatus === 'cancelled' ? 'cancelled' : 'running',
      createdAt: run.startedAt,
      updatedAt: run.updatedAt,
      payload: { steps: Object.values(run.steps).map(step => ({ id: normalizeConversationV2Id('step', step.id), title: step.title, status: step.status })) },
    }
    events.push({ eventId: stableId('projection', conversation.id, plan.id, 'created'), profileId, conversationId: conversation.id, workspaceId, runId, itemId: plan.id, source, provenance, type: 'item.created', at: plan.createdAt, payload: { item: plan } })
    planIds.add(plan.id)
    for (const activity of Object.values(run.activities)) {
      const item = activityItem(conversation, workspaceId, runId, activity)
      events.push({ eventId: stableId('projection', conversation.id, item.id, 'created'), profileId, conversationId: conversation.id, workspaceId, runId, itemId: item.id, source, provenance, type: 'item.created', at: item.createdAt, payload: { item } })
      activityIds.add(item.id)
      if (item.kind === 'artifact') {
        artifactIds.add(item.payload.artifactId)
        events.push({ eventId: stableId('projection', conversation.id, item.id, 'registered'), profileId, conversationId: conversation.id, workspaceId, runId, itemId: item.id, source, provenance, type: 'artifact.registered', at: item.updatedAt, payload: { artifactId: item.payload.artifactId, itemId: item.id } })
      }
    }
  }

  const compaction = conversation.contextCompactionState
  if (compaction && !compactionIds.has(compaction.id)) {
    compactionIds.add(compaction.id)
    const compactionId = normalizeConversationV2Id('compaction', compaction.id)
    const sourceItemIds = [compaction.startMessageId, compaction.endMessageId].filter((value): value is string => Boolean(value))
    events.push({ eventId: stableId('projection', conversation.id, 'compaction', compaction.id, 'started'), profileId, conversationId: conversation.id, workspaceId, source, provenance, type: 'context.compaction_started', at: compaction.startedAt, payload: { compactionId, sourceItemIds } })
    if (compaction.phase === 'completed') {
      const segment = conversation.contextSegments?.find(candidate => (!compaction.startMessageId || candidate.startMessageId === compaction.startMessageId) && (!compaction.endMessageId || candidate.endMessageId === compaction.endMessageId))
      events.push({ eventId: contextCheckpointEventId(conversation.id, compaction.id), profileId, conversationId: conversation.id, workspaceId, source, provenance, type: 'context.compaction_committed', at: compaction.updatedAt, payload: { compactionId, itemId: scopedConversationV2Id('compaction', compaction.id),
        model: segment?.isModelGenerated ? conversation.model : undefined, checkpoint: contextCheckpoint(compaction, conversation.contextSegments) } })
    } else if (compaction.phase === 'failed' || compaction.phase === 'interrupted') events.push({ eventId: stableId('projection', conversation.id, 'compaction', compaction.id, 'failed'), profileId, conversationId: conversation.id, workspaceId, source, provenance, type: 'context.compaction_failed', at: compaction.updatedAt, payload: { compactionId, error: compaction.error ?? compaction.detail ?? compaction.phase } })
  }

  for (const approval of conversation.interactionState?.pendingApprovals ?? []) {
    approvalIds.add(approval.requestId)
    const requestId = normalizeConversationV2Id('approval', approval.requestId)
    events.push({ eventId: stableId('projection', conversation.id, 'approval', approval.requestId, 'requested'), profileId, conversationId: conversation.id, workspaceId, source, provenance, type: 'approval.requested', at: conversation.updatedAt, payload: { requestId, requestKind: approval.requestKind, question: approval.question } })
    events.push({ eventId: stableId('projection', conversation.id, 'approval', approval.requestId, 'cancelled'), profileId, conversationId: conversation.id, workspaceId, source, provenance, type: 'approval.cancelled', at: conversation.updatedAt, payload: { requestId, reason: 'Pending approval was cancelled during runtime event projection.' } })
  }

  if (conversation.recovery && (conversation.recovery.interrupted || conversation.recovery.truncatedJournal || conversation.recovery.unresolvedToolCalls > 0)) {
    const reason = conversation.recovery.truncatedJournal ? 'Journal was truncated.' : conversation.recovery.interrupted ? 'Run was interrupted.' : 'Tool calls were unresolved.'
    events.push({ eventId: stableId('projection', conversation.id, 'recovery', 'detected'), profileId, conversationId: conversation.id, workspaceId, source: 'recovery', provenance, type: 'recovery.detected', at: conversation.updatedAt, payload: { reason, throughSeq: conversation.canonicalEvents?.at(-1)?.seq ?? 0 } })
    events.push({ eventId: stableId('projection', conversation.id, 'recovery', 'applied'), profileId, conversationId: conversation.id, workspaceId, source: 'recovery', provenance, type: 'recovery.applied', at: conversation.updatedAt, payload: { reason, throughSeq: conversation.canonicalEvents?.at(-1)?.seq ?? 0 } })
    recoveries = 1
  }
  return {
    schemaVersion: 1,
    sourceConversationId: conversation.id,
    workspaceId,
    workspaceDisplayName: basename(resolve(conversation.workspacePath)) || 'workspace',
    sourceWorkspacePath: resolve(conversation.workspacePath),
    events,
    counts: {
      turns: conversation.turns.length,
      messageItems,
      toolCalls,
      toolResults,
      runs: runIds.size,
      approvals: approvalIds.size,
      contextCompactions: compactionIds.size,
      plans: planIds.size,
      activities: activityIds.size,
      artifacts: artifactIds.size,
      recoveries,
      canonicalEvents,
    },
    warnings: [],
  }
}
