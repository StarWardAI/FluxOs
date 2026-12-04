import { toolInvocationKey, toolResultExecutionStatus } from '@fluxos/contracts/toolResultData'
import { toolCallSignature } from '../toolExecutionLedger'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, sep } from 'node:path'
import { cleanupOrPreserveWorktree, writeFileAtomicSync } from '@fluxos/platform'
import { redactComputerTurns, redactComputerContextSegments, redactComputerReservoir } from '@fluxos/contracts/computerPrivacy'
import { AGENT_COLORS, normalizeChildName, type ChildAgentSnapshot, type ChildAgentDetail, type ChildTranscriptItem, type ChildCapabilityMode, type ChildWorkspaceIsolation } from '@fluxos/contracts/childAgentTypes'
import type { AgentTurn, AgentConfig, CapabilityProfile, NativeReasoningConfig } from '@fluxos/contracts/agentTypes'
import type { HookEventName } from '@fluxos/contracts/hookTypes'
import type { APIConfig, ContextSegment, ContextReservoirEntry } from '@fluxos/contracts/stateTypes'
import type { HookEngine } from '@fluxos/extensions/hooks/hookEngine'
import type { AgentEventType, AgentEngine } from '../agentEngine'
import type { SubAgentEvidence, SubAgentHandoffReceipt, SubAgentResult } from '@fluxos/contracts/subAgentTypes'
import { compileFactLedger } from '../factLedger'
import { childMessageBatch, enqueueChildMessage, messageReceipt, reconcileChildMessages, type ChildMessageOptions, type StoredChildMessage } from './childAgentMailbox'
import type { ChildAgentMessageReceipt } from '@fluxos/contracts/childAgentTypes'

export const MAX_RESIDENT_IDLE_CHILDREN = 4

export interface ChildWorktreeHandle {
  parentWorkspacePath: string
  repoRoot?: string
  worktreePath: string
  branchName: string
  baseSha: string
  sharedSymlinks?: string[]
}

export interface ChildRuntimeHandle {
  engine: AgentEngine
  workspacePath?: string
  destroy(options?: { evictOnly?: boolean }): Promise<void>
  configure?(launch: ChildLaunch): void
}

export type ChildAgentRuntimeHandle = ChildRuntimeHandle
export interface ChildLaunch {
  agentId: string
  executionId: string
  ownerSessionId: string
  name: string
  roleId: string
  roleLabel: string
  mode: ChildCapabilityMode
  capabilityProfile: CapabilityProfile
  isolation?: ChildWorkspaceIsolation
  worktree?: ChildWorktreeHandle
  objective: string
  instructions: string
  model: string
  reasoning?: NativeReasoningConfig
  parentConfig: AgentConfig
  preserveToolSchemaPrefix?: boolean
  parentWireDisabledTools?: string[]
  parentPromotedTools?: string[]
  forkedTurns?: AgentTurn[]
  limits?: { maxToolRounds: number; maxParallelTools: number; maxOutputTokens?: number; requestTimeoutMs?: number }
  requiredToolCalls?: Record<string, number>
  modelConfig: APIConfig
  beforeModelRequest?: () => void
}
interface ChildRecord {
  schemaVersion: 2
  snapshot: ChildAgentSnapshot
  turns: AgentTurn[]
  segments?: ContextSegment[]
  reservoir?: ContextReservoirEntry[]
  items: ChildTranscriptItem[]
  messages: StoredChildMessage[]
  instructions: string
  directiveInjected?: boolean
}
interface LiveChild {
  runtime: ChildRuntimeHandle
  workspacePath?: string
  unsubscribe: () => void
}

export interface ChildAgentControllerOptions {
  maxResidentIdleChildren?: number
  hookEngine?: HookEngine | null
}

function formatSubagentDirective(launch: ChildLaunch, instructions: string): string {
  const safeName = launch.name.replace(/["<>]/g, '').trim()
  const safeRole = launch.roleId.replace(/["<>]/g, '').trim()
  const body = [
    `You are the named child agent ${launch.name} (role: ${launch.roleLabel || launch.roleId}).`,
    launch.worktree
      ? `You are running in an isolated Git worktree (${launch.worktree.worktreePath}${launch.worktree.branchName ? ` on branch ${launch.worktree.branchName}` : ''}). Your edits will not collide with the parent workspace.`
      : '',
    instructions.trim(),
  ].filter(Boolean).join('\n\n')
  return `<subagent_directive name="${safeName}" role="${safeRole}">\n${body}\n</subagent_directive>\n\n`
}

function normalizeWorkspaceRelativePath(rawPath: string, workspaceRoot?: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || !workspaceRoot || !isAbsolute(trimmed)) return trimmed.replace(/\\/g, '/')
  const rel = relative(workspaceRoot, trimmed)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return trimmed.replace(/\\/g, '/')
  }
  return rel.replace(/\\/g, '/')
}

function escapeReceiptAttr(value: string): string {
  return value.replace(/["<>\r\n]/g, ' ').trim()
}

function formatSubAgentReceiptFooter(
  status: NonNullable<ChildAgentSnapshot['lastOutcome']>,
  receipt: SubAgentHandoffReceipt,
): string {
  const changedAttr = escapeReceiptAttr(receipt.changedFiles.slice(0, 20).join(','))
  const lines = [
    `<subagent_receipt status="${status}" verified="${receipt.verificationStatus}" changed_files="${changedAttr}" count="${receipt.changedFiles.length}" dead_ends="${receipt.deadEndsCount}">`,
  ]
  if (receipt.changedFiles.length > 0) {
    lines.push(`  files: ${receipt.changedFiles.slice(0, 40).join(', ')}`)
  }
  if (receipt.verificationSummary) {
    lines.push(`  verification: ${receipt.verificationSummary.replace(/[\r\n]+/g, ' ').trim()}`)
  }
  if (receipt.worktree) {
    lines.push(`  worktree: branch=${receipt.worktree.branchName} head=${receipt.worktree.headSha} clean=${receipt.worktree.clean}`)
  }
  lines.push('</subagent_receipt>')
  return lines.join('\n')
}

/** Owns reusable child identities and durable transcripts. Each execution still
 * uses the existing SubAgentTaskManager for run ownership, budgets and delivery.
 */
export class ChildAgentController {
  private readonly records = new Map<string, ChildRecord>()
  private readonly live = new Map<string, LiveChild>()
  private readonly lastActiveAt = new Map<string, number>()
  private readonly leases = new Set<string>()
  private readonly maxResidentIdleChildren: number
  private hookEngine: HookEngine | null
  private readonly emittedWorktreePaths = new Set<string>()
  private destroyed = false
  private destroyPromise: Promise<void> | null = null
  private readonly closing = new Map<string, Promise<void>>()
  constructor(
    private readonly storageRoot: string,
    private readonly createRuntime: (launch: ChildLaunch) => ChildRuntimeHandle,
    private readonly changed: (snapshot: ChildAgentSnapshot) => void,
    options: ChildAgentControllerOptions = {},
  ) {
    this.maxResidentIdleChildren = Math.max(1, Math.floor(options.maxResidentIdleChildren ?? MAX_RESIDENT_IDLE_CHILDREN))
    this.hookEngine = options.hookEngine ?? null
    mkdirSync(storageRoot, { recursive: true })
    this.restore()
  }

  setHookEngine(hookEngine: HookEngine | null): void {
    this.hookEngine = hookEngine
  }

  private hasHookFor(event: HookEventName): boolean {
    return Boolean(
      this.hookEngine
      && (this.hookEngine.listConfiguredHooks().some(h => h.event === event)
        || this.hookEngine.getRules().some(r => r.event === event)),
    )
  }

  getResidentChildCount(): number {
    return this.live.size
  }

  isResident(agentId: string): boolean {
    return this.live.has(agentId)
  }

  list(ownerSessionId: string): ChildAgentSnapshot[] {
    return [...this.records.values()].filter(record => record.snapshot.ownerSessionId === ownerSessionId).map(record => structuredClone(record.snapshot))
  }

  get(agentId: string, ownerSessionId: string): ChildAgentSnapshot {
    return structuredClone(this.require(agentId, ownerSessionId).snapshot)
  }

  assertNameAvailable(name: string, ownerSessionId: string, agentId?: string): void {
    const normalized = normalizeChildName(name)
    if (this.list(ownerSessionId).some(agent => agent.agentId !== agentId && agent.name === normalized)) throw new Error('Another child already has this name: ' + normalized)
  }

  read(agentId: string, ownerSessionId: string, cursor = 0, limit = 40): ChildAgentDetail {
    const record = this.require(agentId, ownerSessionId)
    const start = Math.max(0, Math.floor(Number.isFinite(cursor) ? cursor : 0))
    const count = Math.max(1, Math.min(100, Math.floor(limit) || 40))
    const items: ChildTranscriptItem[] = []
    let bytes = 0
    for (const item of record.items.slice(start, start + count)) {
      const size = Buffer.byteLength(JSON.stringify(item))
      if (items.length && bytes + size > 256000) break
      items.push(item); bytes += size
    }
    return { agent: structuredClone(record.snapshot), messages: record.messages.map(messageReceipt), items: structuredClone(items), total: record.items.length,
      nextCursor: start + items.length < record.items.length ? start + items.length : undefined }
  }

  async execute(launch: ChildLaunch, signal: AbortSignal, progress: (event: AgentEventType) => void): Promise<SubAgentResult> {
    if (this.destroyed) throw new Error('Child agent controller is shutting down')
    if (this.closing.has(launch.agentId)) throw new Error('Child session is closing')
    if (this.leases.has(launch.agentId)) throw new Error('Child agent is already starting or running')
    let record = this.records.get(launch.agentId)
    if (record) {
      this.require(launch.agentId, launch.ownerSessionId)
      if (record.snapshot.state !== 'idle') throw new Error('Child agent is not idle: ' + record.snapshot.name)
      if (record.snapshot.mode !== launch.mode || ['read-only', 'workspace-write', 'danger-full-access'].indexOf(launch.capabilityProfile) > ['read-only', 'workspace-write', 'danger-full-access'].indexOf(record.snapshot.effectiveCapabilityProfile)) {
        throw new Error('Child permissions cannot be widened; create a new child with the current authority.')
      }
    } else {
      this.assertNameAvailable(launch.name, launch.ownerSessionId)
      const seededTurns = launch.forkedTurns?.length ? redactComputerTurns(structuredClone(launch.forkedTurns)) : []
      record = { schemaVersion: 2, snapshot: {
        agentId: launch.agentId, ownerSessionId: launch.ownerSessionId, name: normalizeChildName(launch.name),
        roleId: launch.roleId, roleLabel: launch.roleLabel,
        color: AGENT_COLORS[this.list(launch.ownerSessionId).length % AGENT_COLORS.length],
        mode: launch.mode, effectiveCapabilityProfile: launch.capabilityProfile,
        ...(launch.isolation ? { isolation: launch.isolation } : {}),
        ...(launch.worktree ? { worktreePath: launch.worktree.worktreePath, worktreeBranch: launch.worktree.branchName } : {}),
        state: 'idle', createdAt: Date.now(), updatedAt: Date.now(), revision: 0,
        model: launch.model, reasoning: launch.reasoning, pendingRequests: [],
      }, turns: seededTurns, items: [], messages: [], instructions: launch.instructions, directiveInjected: false }
      this.save(record)
      this.records.set(launch.agentId, record)
    }
    let effectiveWorktree = launch.worktree
    if (effectiveWorktree && !this.emittedWorktreePaths.has(effectiveWorktree.worktreePath)) {
      this.emittedWorktreePaths.add(effectiveWorktree.worktreePath)
      if (this.hasHookFor('WorktreeCreate')) {
        try {
          const wtHook = await this.hookEngine!.evaluate({
            event: 'WorktreeCreate',
            timestamp: Date.now(),
            sessionId: launch.ownerSessionId || launch.agentId,
            conversationId: launch.ownerSessionId || undefined,
            subagentId: launch.agentId,
            subagentType: launch.roleId,
            workspacePath: launch.parentConfig.workspacePath,
            worktreePath: effectiveWorktree.worktreePath,
            branchName: effectiveWorktree.branchName,
            metadata: {
              agentName: launch.name,
              baseSha: effectiveWorktree.baseSha,
            },
          }, { signal })
          const overridePath = wtHook.worktreePathOverride ?? wtHook.worktreePath
          if (typeof overridePath === 'string' && overridePath.trim() && existsSync(overridePath.trim())) {
            effectiveWorktree = { ...effectiveWorktree, worktreePath: overridePath.trim() }
          }
        } catch {
          // Non-fatal WorktreeCreate hook
        }
      }
    }
    if (effectiveWorktree !== launch.worktree) {
      launch = { ...launch, worktree: effectiveWorktree }
    }
    if (launch.worktree) {
      record.snapshot.worktreePath = launch.worktree.worktreePath
      record.snapshot.worktreeBranch = launch.worktree.branchName
    }
    const targetWorkspacePath = launch.worktree?.worktreePath || launch.parentConfig.workspacePath
    this.leases.add(launch.agentId)
    this.lastActiveAt.set(launch.agentId, Date.now())
    try {
    let handle = this.live.get(launch.agentId)
    const existingWorkspacePath = handle?.runtime.workspacePath ?? handle?.workspacePath
    if (
      handle
      && (
        existingWorkspacePath !== targetWorkspacePath
        || (targetWorkspacePath ? !existsSync(targetWorkspacePath) : false)
      )
    ) {
      this.live.delete(launch.agentId)
      handle.unsubscribe()
      await handle.runtime.destroy({ evictOnly: true }).catch(() => {})
      handle = undefined
    }
    if (!handle) {
      let runtime: ChildRuntimeHandle
      try { runtime = this.createRuntime({ ...launch, instructions: record.instructions }) }
      catch (error) { this.leases.delete(launch.agentId); record.snapshot.lastOutcome = 'failed'; record.snapshot.error = String(error); this.save(record); throw error }
      if (runtime.workspacePath === undefined && targetWorkspacePath) {
        runtime.workspacePath = targetWorkspacePath
      }
      if (record.turns.length) runtime.engine.restoreFromTurns(record.turns, { emitRunState: false, emitRuntimeEvents: false })
      runtime.engine.setContextSegments(record.segments || [])
      runtime.engine.setContextReservoir(record.reservoir || [])
      handle = {
        runtime,
        workspacePath: runtime.workspacePath ?? targetWorkspacePath,
        unsubscribe: () => {},
      }
      this.live.set(launch.agentId, handle)
    }
    handle.runtime.configure?.(launch)
    const child = handle.runtime.engine
    record.snapshot = { ...record.snapshot, state: 'running', effectiveCapabilityProfile: launch.capabilityProfile, executionId: launch.executionId, model: launch.model, reasoning: launch.reasoning,
      error: undefined, finalText: undefined, receipt: undefined, pendingRequests: [] }
    this.save(record)
    const startedAt = Date.now()
    let modelTurns = 0
    let lastStreamNotice = 0
    const calls = new Map<string, { name: string; signature: string }>()
    const successfulCalls = new Map<string, Set<string>>()
    const requestTimers = new Map<string, ReturnType<typeof setTimeout>>()
    let requestDeadlineError: Error | undefined
    const publish = (event: AgentEventType) => {
      if (event.type === 'model:request') {
        const request = event.request
        const timeoutMs = launch.limits?.requestTimeoutMs
        if (request.status !== 'running') {
          clearTimeout(requestTimers.get(request.id))
          requestTimers.delete(request.id)
        } else if (timeoutMs && timeoutMs > 0 && !requestTimers.has(request.id)) {
          requestTimers.set(request.id, setTimeout(() => {
            requestDeadlineError = new Error('Child model request timed out after ' + timeoutMs + 'ms')
            try { child.abort() } catch (error) { record!.snapshot.error = String(error) }
          }, timeoutMs))
        }
      }
      if (event.type === 'tool:call') calls.set(event.toolCall.id, { name: event.toolCall.name, signature: toolCallSignature(event.toolCall) })
      if (event.type === 'tool:result' && toolResultExecutionStatus(event.toolResult) === 'completed') {
        const call = calls.get(event.toolResult.toolCallId)
        if (call) {
          const signatures = successfulCalls.get(call.name) || new Set<string>()
          signatures.add(call.signature)
          successfulCalls.set(call.name, signatures)
        }
      }
      if (event.type === 'stream:start') record!.snapshot.streamingText = ''
      if (event.type === 'stream:delta') {
        record!.snapshot.streamingText = ((record!.snapshot.streamingText || '') + event.text).slice(-16000)
        if (Date.now() - lastStreamNotice > 150) { record!.snapshot.revision++; lastStreamNotice = Date.now(); this.changed(structuredClone(record!.snapshot)) }
      }
      if (event.type === 'turn:complete') record!.snapshot.streamingText = undefined
      if (event.type === 'turn:start' || event.type === 'turn:complete') {
        if (!event.turn.metadata?.internal) this.item(record!, launch.executionId, { kind: 'message', turn: redactComputerTurns([event.turn])[0]! })
        if (event.type === 'turn:complete' && event.turn.role === 'assistant') modelTurns++
      } else if (event.type === 'tool:call') {
        // Computer payloads are redacted by the same contract used by root history.
        const safe = redactComputerTurns([{ id: event.toolCall.id, role: 'assistant', content: '', timestamp: Date.now(), toolCalls: [event.toolCall] }])[0]!
        this.item(record!, launch.executionId, { kind: 'tool_call', toolCall: safe.toolCalls![0]! })
      } else if (event.type === 'tool:result') {
        const safe = redactComputerTurns([{ id: event.toolResult.toolCallId, role: 'tool_result', content: '', timestamp: Date.now(), toolResults: [event.toolResult] }])[0]!
        this.item(record!, launch.executionId, { kind: 'tool_result', toolResult: safe.toolResults![0]! })
      } else if (event.type === 'run:state') {
        record!.snapshot.lastActivity = event.state.detail || event.state.phase
        this.item(record!, launch.executionId, { kind: 'status', phase: event.state.phase, detail: event.state.detail })
      } else if (event.type === 'ask:user' && event.requestId) {
        record!.snapshot.pendingRequests.push({ id: event.requestId, question: event.question, options: event.options, kind: event.toolName ? 'permission' : 'question' })
      } else if (event.type === 'approval:state' && event.state !== 'requested') {
        record!.snapshot.pendingRequests = record!.snapshot.pendingRequests.filter(request => request.id !== event.requestId)
      }
      if (['turn:start', 'turn:complete', 'tool:call', 'tool:result', 'ask:user', 'approval:state', 'input:state', 'context:compaction_completed'].includes(event.type)) {
        const previousTurns = record!.turns
        const previousMessages = record!.messages
        record!.turns = redactComputerTurns(child.getSession().turns)
        record!.messages = reconcileChildMessages(record!.messages, record!.turns)
        record!.segments = redactComputerContextSegments(child.getContextSegments(), child.getFullConversationTurns())
        record!.reservoir = redactComputerReservoir(child.getContextReservoir())
        try { this.save(record!) }
        catch (error) { record!.turns = previousTurns; record!.messages = previousMessages; throw error }
      }
      progress(event)
    }
    handle.unsubscribe = child.subscribe(publish)
    const abort = () => child.abort()
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      let effectiveObjective = launch.objective
      if (this.hasHookFor('SubagentStart')) {
        try {
          const subStartHook = await this.hookEngine!.evaluate({
            event: 'SubagentStart',
            timestamp: Date.now(),
            sessionId: launch.ownerSessionId || launch.agentId,
            conversationId: launch.ownerSessionId || undefined,
            subagentId: launch.agentId,
            subagentType: launch.roleId,
            workspacePath: targetWorkspacePath,
            prompt: launch.objective,
            metadata: {
              agentName: launch.name,
              mode: launch.mode,
            },
          }, { signal })
          if (subStartHook.decision === 'deny' || subStartHook.decision === 'block' || subStartHook.stopped) {
            const blockReason = subStartHook.reason || 'Blocked by SubagentStart hook'
            record.snapshot.lastOutcome = 'failed'
            record.snapshot.error = blockReason
            return {
              ok: false,
              finalText: '',
              turns: 0,
              elapsedMs: Date.now() - startedAt,
              truncated: true,
              error: blockReason,
              evidence: [],
              receipt: { changedFiles: [], verificationStatus: 'none', deadEndsCount: 0 },
            }
          }
          if (subStartHook.additionalContext?.trim()) {
            effectiveObjective = `<hook_context>\n${subStartHook.additionalContext.trim()}\n</hook_context>\n\n${effectiveObjective}`
          }
        } catch {
          // Non-fatal SubagentStart hook
        }
      }
      const queuedMessages = childMessageBatch(record.messages)
      const needsDirective = record.directiveInjected !== true
      const promptWithDirective = needsDirective
        ? `${formatSubagentDirective(launch, record.instructions)}${effectiveObjective}`
        : effectiveObjective
      record.directiveInjected = true
      const run = child.run(promptWithDirective, { userTurnId: launch.executionId })
      // run() registers ownership synchronously. Each queued message becomes its own
      // identified user turn at the existing steering boundary, with an atomic receipt.
      try {
        for (const message of queuedMessages) child.submitSteeringMessage(message.message!, message.messageId)
      } catch (error) {
        // Do not release execution ownership while a failed observer leaves run() alive.
        try { child.abort() } finally { await run.catch(() => {}) }
        throw error
      }
      let turns = await run
      let subStopContinuations = 0
      let subStopExtraContext: string | undefined
      const MAX_SUBAGENT_STOP_CONTINUATIONS = 1
      while (!signal.aborted && !requestDeadlineError && this.hasHookFor('SubagentStop')) {
        const candidateAssistantText = [...turns].reverse().find(turn => turn.role === 'assistant' && !turn.metadata?.internal)?.content || ''
        const stopHookActive = subStopContinuations > 0
        let subStopOutcome: Awaited<ReturnType<HookEngine['evaluate']>> | undefined
        try {
          subStopOutcome = await this.hookEngine!.evaluate({
            event: 'SubagentStop',
            timestamp: Date.now(),
            sessionId: launch.ownerSessionId || launch.agentId,
            conversationId: launch.ownerSessionId || undefined,
            subagentId: launch.agentId,
            subagentType: launch.roleId,
            workspacePath: targetWorkspacePath,
            stopHookActive,
            lastAssistantMessage: candidateAssistantText,
            reason: candidateAssistantText,
            metadata: {
              agentName: launch.name,
              stop_hook_active: stopHookActive,
              last_assistant_message: candidateAssistantText,
              continuation_count: subStopContinuations,
            },
          }, { signal })
        } catch {
          break
        }
        if (!subStopOutcome) break
        if (
          (subStopOutcome.decision === 'block' || subStopOutcome.decision === 'deny')
          && subStopContinuations < MAX_SUBAGENT_STOP_CONTINUATIONS
          && !signal.aborted
        ) {
          subStopContinuations += 1
          const contPrompt = `[SubagentStop hook blocked completion]: ${subStopOutcome.reason || 'Verification required before finishing.'}${subStopOutcome.additionalContext ? `\n${subStopOutcome.additionalContext}` : ''}`
          const contTurns = await child.run(contPrompt)
          turns = [...turns, ...contTurns]
          continue
        }
        if (subStopOutcome.additionalContext?.trim()) {
          subStopExtraContext = subStopOutcome.additionalContext.trim()
        } else if ((subStopOutcome.decision === 'block' || subStopOutcome.decision === 'deny') && subStopOutcome.reason) {
          subStopExtraContext = `[SubagentStop feedback]: ${subStopOutcome.reason}`
        }
        break
      }
      const sessionLedger = typeof child.getFactLedgerSnapshot === 'function'
        ? child.getFactLedgerSnapshot()
        : undefined
      const runLedger = compileFactLedger(turns, undefined, launch.executionId)
      const ledger = sessionLedger ?? runLedger
      const evidence = collectChildRunEvidence(turns)
      const assistantText = [...turns].reverse().find(turn => turn.role === 'assistant' && !turn.metadata?.internal)?.content || ''
      let text = assistantText
      if (subStopExtraContext) {
        text = [text, `<hook_context>\n${subStopExtraContext}\n</hook_context>`].filter(Boolean).join('\n\n')
      }
      let wt: Awaited<ReturnType<typeof cleanupOrPreserveWorktree>> | null = null
      if (launch.worktree) {
        wt = await cleanupOrPreserveWorktree({
          worktreePath: launch.worktree.worktreePath,
          baseSha: launch.worktree.baseSha,
          branchName: launch.worktree.branchName,
          repoRoot: launch.worktree.repoRoot,
          sharedSymlinks: launch.worktree.sharedSymlinks,
        }).catch(() => null)
        if (wt && !wt.clean) {
          const wtLines = [
            `<worktree_isolation branch="${launch.worktree.branchName}" path="${wt.worktreePath}" base_commit="${wt.baseSha}" head_commit="${wt.headSha}" changed_files="${wt.changedFiles.length}">`,
            ...wt.changedFiles.slice(0, 40).map(f => `  - ${f}`),
            ...(wt.diffStat ? [wt.diffStat] : []),
            '</worktree_isolation>',
          ]
          text = [text, wtLines.join('\n')].filter(Boolean).join('\n\n')
        } else if (wt?.clean) {
          record.snapshot.worktreePath = undefined
          record.snapshot.worktreeBranch = undefined
        }
      }
      const workspaceRoot = launch.worktree?.worktreePath || launch.parentConfig.workspacePath
      const changedSet = new Set<string>()
      for (const candidatePath of [
        ...(ledger.mutatedCodeFilesInRun ?? []),
        ...runLedger.mutatedCodeFilesInRun,
        ...runLedger.files.filter(f => f.operations.some(op => op !== 'read')).map(f => f.path),
        ...(wt && !wt.clean ? wt.changedFiles : []),
      ]) {
        const normalized = normalizeWorkspaceRelativePath(candidatePath, workspaceRoot)
        if (normalized) changedSet.add(normalized)
      }
      const verification = ledger.verification ?? runLedger.verification
      const verificationSummary = verification.status === 'failed' && verification.failureSummary
        ? (verification.lastCommand ? `${verification.lastCommand}: ${verification.failureSummary}` : verification.failureSummary)
        : verification.lastCommand
      const receipt: SubAgentHandoffReceipt = {
        changedFiles: [...changedSet],
        verificationStatus: verification.status,
        ...(verificationSummary ? { verificationSummary } : {}),
        deadEndsCount: ledger.deadEnds?.length ?? runLedger.deadEnds.length,
        ...(launch.worktree && wt
          ? {
              worktree: {
                branchName: launch.worktree.branchName,
                worktreePath: wt.worktreePath,
                baseSha: wt.baseSha,
                headSha: wt.headSha,
                clean: wt.clean,
              },
            }
          : {}),
      }
      const workRuns = child.getWorkExecutionSnapshot().runs
      const outcome = (subStopContinuations > 0 ? workRuns.at(-1) : workRuns.find(run => run.id === launch.executionId))?.status
      const missing = Object.entries(launch.requiredToolCalls || {}).filter(([name, count]) => (successfulCalls.get(name)?.size || 0) < count)
      const acceptanceError = missing.length ? 'Required successful tool calls missing: ' + missing.map(([name, count]) => name + ' (' + (successfulCalls.get(name)?.size || 0) + '/' + count + ')').join(', ') : undefined
      const ok = outcome === 'completed' && Boolean(assistantText) && !acceptanceError && !requestDeadlineError
      const finalOutcome = requestDeadlineError ? 'failed' : ok ? 'completed' : signal.aborted ? 'interrupted' : 'partial'
      if (receipt.changedFiles.length > 0 || (wt !== null && !wt.clean)) {
        const receiptTag = formatSubAgentReceiptFooter(finalOutcome, receipt)
        text = [text, receiptTag].filter(Boolean).join('\n\n')
      }
      record.snapshot.lastOutcome = finalOutcome
      record.snapshot.finalText = text
      record.snapshot.receipt = receipt
      record.snapshot.error = ok ? undefined : requestDeadlineError?.message || acceptanceError || 'Child work did not complete fully'
      return { ok, finalText: text, turns: modelTurns, elapsedMs: Date.now() - startedAt, truncated: !ok, error: record.snapshot.error, evidence, receipt }
    } catch (error) {
      record.snapshot.lastOutcome = requestDeadlineError ? 'failed' : signal.aborted || (error as { aborted?: boolean })?.aborted === true ? 'interrupted' : 'failed'
      record.snapshot.error = requestDeadlineError?.message || (error instanceof Error ? error.message : String(error))
      throw requestDeadlineError || error
    } finally {
      for (const timer of requestTimers.values()) clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      handle.unsubscribe()
      record.turns = redactComputerTurns(child.getSession().turns)
      record.messages = reconcileChildMessages(record.messages, record.turns)
      record.segments = redactComputerContextSegments(child.getContextSegments(), child.getFullConversationTurns())
      record.reservoir = redactComputerReservoir(child.getContextReservoir())
      record.snapshot.streamingText = undefined
      if (!this.closing.has(launch.agentId)) record.snapshot.state = 'idle'
      record.snapshot.pendingRequests = []
      this.lastActiveAt.set(launch.agentId, Date.now())
      this.save(record)
    }
    } finally {
      this.leases.delete(launch.agentId)
      await this.evictOverflowIdleChildren()
    }
  }

  private async evictOverflowIdleChildren(): Promise<void> {
    if (this.destroyed) return
    const idleCandidates: Array<{ agentId: string; lastActive: number; child: LiveChild }> = []
    for (const [agentId, child] of this.live.entries()) {
      if (this.leases.has(agentId) || this.closing.has(agentId)) continue
      const record = this.records.get(agentId)
      if (!record || record.snapshot.state !== 'idle') continue
      if (record.snapshot.pendingRequests.length > 0) continue
      idleCandidates.push({
        agentId,
        lastActive: this.lastActiveAt.get(agentId) ?? record.snapshot.updatedAt ?? 0,
        child,
      })
    }
    if (idleCandidates.length <= this.maxResidentIdleChildren) return
    idleCandidates.sort((a, b) => a.lastActive - b.lastActive)
    const toEvict = idleCandidates.slice(0, idleCandidates.length - this.maxResidentIdleChildren)
    for (const entry of toEvict) {
      if (this.leases.has(entry.agentId) || this.closing.has(entry.agentId)) continue
      this.live.delete(entry.agentId)
      entry.child.unsubscribe()
      await entry.child.runtime.destroy({ evictOnly: true }).catch(() => {})
    }
  }

  message(agentId: string, ownerSessionId: string, message: string, options: ChildMessageOptions = {}): ChildAgentMessageReceipt {
    if (this.destroyed) throw new Error('Child agent controller is shutting down')
    const record = this.require(agentId, ownerSessionId)
    if (record.snapshot.state === 'closed') throw new Error('Child agent is closed')
    if (options.messageId && !record.messages.some(item => item.messageId === options.messageId)
      && record.turns.some(turn => turn.id === options.messageId)) {
      throw new Error('message_id conflicts with an existing transcript turn')
    }
    const queued = enqueueChildMessage(record.messages, message, options)
    if (queued.duplicate) return queued.receipt
    const previous = record.messages
    record.messages = queued.messages
    try { this.save(record) }
    catch (error) { record.messages = previous; throw error }
    if (record.snapshot.state === 'running') this.live.get(agentId)?.runtime.engine.submitSteeringMessage(message, queued.receipt.messageId)
    return messageReceipt(record.messages.find(item => item.messageId === queued.receipt.messageId)!)
  }

  interrupt(agentId: string, ownerSessionId: string): void {
    this.require(agentId, ownerSessionId)
    this.live.get(agentId)?.runtime.engine.abort()
  }
  respond(agentId: string, ownerSessionId: string, requestId: string, response: string): boolean {
    const record = this.require(agentId, ownerSessionId)
    if (!record.snapshot.pendingRequests.some(request => request.id === requestId)) return false
    return this.live.get(agentId)?.runtime.engine.submitAskUserResponse(response, requestId) || false
  }
  close(agentId: string, ownerSessionId: string): Promise<void> {
    const record = this.require(agentId, ownerSessionId)
    const existing = this.closing.get(agentId)
    if (existing) return existing
    if (record.snapshot.state === 'closed') return Promise.resolve()
    // Fence admission synchronously. execute() must never reopen this identity.
    const live = this.live.get(agentId)
    const closing = Promise.resolve().then(async () => {
      try { await live?.runtime.destroy() }
      finally {
        live?.unsubscribe()
        this.live.delete(agentId)
        record.snapshot.state = 'closed'
        record.snapshot.pendingRequests = []
        this.save(record)
      }
    })
    this.closing.set(agentId, closing)
    record.snapshot.state = 'closed'
    this.save(record)
    return closing
  }

  destroy(): Promise<void> {
    if (this.destroyPromise) return this.destroyPromise
    this.destroyed = true
    this.destroyPromise = Promise.resolve().then(async () => {
      const results = await Promise.allSettled([
        ...this.closing.values(),
        ...[...this.live.entries()].filter(([id]) => !this.closing.has(id)).map(async ([, child]) => {
          try { await child.runtime.destroy() } finally { child.unsubscribe() }
        }),
      ])
      this.live.clear()
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Child runtime shutdown failed')
    })
    return this.destroyPromise
  }
  private require(agentId: string, ownerSessionId: string): ChildRecord {
    const record = this.records.get(agentId)
    if (!record || record.snapshot.ownerSessionId !== ownerSessionId) throw new Error('Child agent not found in this conversation')
    return record
  }
  private item(record: ChildRecord, executionId: string, item: Omit<Extract<ChildTranscriptItem, { kind: 'message' }>, 'id' | 'sequence' | 'executionId' | 'timestamp'> | Omit<Extract<ChildTranscriptItem, { kind: 'tool_call' }>, 'id' | 'sequence' | 'executionId' | 'timestamp'> | Omit<Extract<ChildTranscriptItem, { kind: 'tool_result' }>, 'id' | 'sequence' | 'executionId' | 'timestamp'> | { kind: 'status'; phase: string; detail?: string }): void {
    const sequence = record.items.length
    record.items.push({ ...item, id: record.snapshot.agentId + ':' + sequence, sequence, executionId, timestamp: Date.now() } as ChildTranscriptItem)
  }
  private file(agentId: string): string { return join(this.storageRoot, createHash('sha256').update(agentId).digest('hex') + '.json') }
  private save(record: ChildRecord): void {
    record.snapshot.revision++
    record.snapshot.updatedAt = Date.now()
    writeFileAtomicSync(this.file(record.snapshot.agentId), JSON.stringify(record), 0o600)
    this.changed(structuredClone(record.snapshot))
  }
  private restore(): void {
    for (const filename of readdirSync(this.storageRoot)) {
      if (!filename.endsWith('.json')) continue
      const record = JSON.parse(readFileSync(join(this.storageRoot, filename), 'utf8')) as ChildRecord
      if (record.schemaVersion !== 2 || !record.snapshot?.agentId) continue
      record.messages = reconcileChildMessages(record.messages, record.turns)
      if (record.snapshot.state === 'running') {
        record.snapshot.state = 'idle'; record.snapshot.lastOutcome = 'interrupted'
        record.snapshot.error = 'The application stopped before this child turn completed. Inspect history before continuing.'
        record.snapshot.pendingRequests = []
      }
      // Repair a crash between a durable tool result and the next model turn.
      // Never re-execute uncertain writes merely to manufacture a result.
      const results = new Map(record.items.flatMap(item => item.kind === 'tool_result' ? [[toolInvocationKey(item.toolResult.toolCallId, item.toolResult.operationIdentity), item.toolResult] as const] : []))
      const paired = new Set(record.turns.flatMap(turn => turn.toolResults?.map(result => toolInvocationKey(result.toolCallId, result.operationIdentity)) || []))
      record.turns = record.turns.flatMap(turn => {
        const missing = (turn.toolCalls || []).filter(call => !paired.has(toolInvocationKey(call.id, call.operationIdentity))).map(call => results.get(toolInvocationKey(call.id, call.operationIdentity)) || {
          toolCallId: call.id, name: call.name, isError: true, errorKind: 'abort' as const,
          ...(call.operationIdentity ? { operationIdentity: structuredClone(call.operationIdentity) } : {}),
          recovery: { effects: 'unknown' as const, retry: 'after_inspection' as const },
          output: 'Execution was interrupted before its result was durably recorded. Inspect existing effects before retrying.',
        })
        return missing.length ? [turn, { id: turn.id + ':recovered-results', role: 'tool_result' as const, content: '', timestamp: turn.timestamp + 1, toolResults: missing }] : [turn]
      })
      this.records.set(record.snapshot.agentId, record)
    }
  }
}

function collectChildRunEvidence(turns: readonly AgentTurn[]): SubAgentEvidence[] {
  const resultsById = new Map<string, NonNullable<AgentTurn['toolResults']>[number]>()
  for (const turn of turns) {
    if (turn.role !== 'tool_result' || !turn.toolResults) continue
    for (const result of turn.toolResults) {
      resultsById.set(toolInvocationKey(result.toolCallId, result.operationIdentity), result)
    }
  }

  const seen = new Set<string>()
  const collected: SubAgentEvidence[] = []
  for (const turn of turns) {
    if (turn.role !== 'assistant' || !turn.toolCalls?.length) continue
    for (const call of turn.toolCalls) {
      const result = resultsById.get(toolInvocationKey(call.id, call.operationIdentity))
      if (!result || result.isError || toolResultExecutionStatus(result) === 'failed') continue
      const rawPath = typeof call.arguments.path === 'string' ? call.arguments.path.trim() : ''
      if (!rawPath) continue
      if (!['read_file', 'code_navigation', 'edit_file', 'multi_edit', 'write_file', 'replace_file'].includes(call.name)) {
        continue
      }
      const startLine = typeof call.arguments.offset === 'number' && call.arguments.offset >= 1
        ? Math.floor(call.arguments.offset)
        : typeof call.arguments.line === 'number' && call.arguments.line >= 1
          ? Math.floor(call.arguments.line)
          : 1
      const limit = typeof call.arguments.limit === 'number' && call.arguments.limit >= 1
        ? Math.floor(call.arguments.limit)
        : 1
      const endLine = call.name === 'read_file' ? startLine + limit - 1 : startLine
      const dedupeKey = `${rawPath}:${startLine}:${call.name}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      const preview = (result.output || '')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(' ')
        .slice(0, 320)
      collected.push({
        path: rawPath,
        startLine,
        endLine,
        preview,
        reason: `${call.name} inspected during child execution`,
      })
      if (collected.length >= 8) return collected
    }
  }
  return collected
}
