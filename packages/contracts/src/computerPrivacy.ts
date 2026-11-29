import type { AgentTurn, ToolCall, ToolResult } from './agentTypes'
import { toolResultExecutionStatus } from './toolResultData'
import { isBuiltInComputerTool } from './computerToolPresentation'
import type { ContextHandoff, ContextHandoffFacts, ContextReservoirEntry, ContextSegment } from './stateTypes'

export const COMPUTER_RESULT_REDACTED = '[Computer operation details are ephemeral and were not persisted. Observe the current application again before continuing.]'
export const COMPUTER_ERROR_REDACTED = '[Computer operation failed. Details were not persisted; observe the current application again before retrying.]'
export const COMPUTER_DETAIL_REDACTED = '[redacted computer detail]'

function computerResultMessage(result: Pick<ToolResult, 'isError'>): string {
  return result.isError ? COMPUTER_ERROR_REDACTED : COMPUTER_RESULT_REDACTED
}

function isComputerToolName(name: unknown): boolean {
  return isBuiltInComputerTool(typeof name === 'string' ? name.trim() : name)
}

function invocationContainsComputerInput(invocation: ToolCall['modelInvocation']): boolean {
  if (!invocation) return false
  // Rejected target spellings can still contain private input; this normalization never authorizes execution.
  return isComputerToolName(invocation.name)
    || invocation.name === 'call_tool' && isComputerToolName(invocation.arguments?.name)
}

function isComputerToolCall(toolCall: ToolCall): boolean {
  // Privacy classification must work before strict gateway decoding, including rejected envelopes.
  return invocationContainsComputerInput(toolCall) || invocationContainsComputerInput(toolCall.modelInvocation)
}

export function redactComputerToolCall(toolCall: ToolCall): ToolCall {
  if (!isComputerToolCall(toolCall)) return toolCall
  // The original model invocation can contain the same ephemeral input inside a gateway envelope.
  // Omit it together with execution arguments rather than retaining a second copy of that input.
  return {
    id: toolCall.id,
    name: toolCall.name,
    arguments: {},
    ...(toolCall.operationIdentity ? { operationIdentity: { ...toolCall.operationIdentity } } : {}),
  }
}

export function redactComputerToolResult(toolResult: ToolResult): ToolResult {
  if (!isComputerToolName(toolResult.name)) return toolResult
  return {
    toolCallId: toolResult.toolCallId,
    name: toolResult.name,
    output: computerResultMessage(toolResult),
    isError: toolResult.isError,
    errorKind: toolResult.errorKind,
    // Guidance can quote sensitive output; only enum-valued facts cross this privacy boundary.
    ...(toolResult.recovery ? { recovery: { effects: toolResult.recovery.effects, retry: toolResult.recovery.retry } } : {}),
    ...(toolResult.operation ? { operation: {
      id: toolResult.operation.id, state: toolResult.operation.state, replay: toolResult.operation.replay,
      persistence: toolResult.operation.persistence, coordination: toolResult.operation.coordination,
      effects: toolResult.operation.effects, previousStatus: toolResult.operation.previousStatus,
    } } : {}),
    ...(toolResult.interruption ? { interruption: { ...toolResult.interruption } } : {}),
    ...(toolResult.operationIdentity ? { operationIdentity: { ...toolResult.operationIdentity } } : {}),
  }
}

function persistedToolResultContent(results: ToolResult[]): string {
  return results
    .map(result => `${result.name}: [${toolResultExecutionStatus(result)}] ${(result.output || '').slice(0, 500)}`)
    .join('\n\n')
}

export function turnContainsComputerActivity(turn: AgentTurn): boolean {
  return Boolean(
    turn.toolCalls?.some(isComputerToolCall)
    || turn.toolResults?.some(toolResult => isComputerToolName(toolResult.name)),
  )
}

export function redactComputerTurn(turn: AgentTurn): AgentTurn {
  if (!turnContainsComputerActivity(turn)) return turn
  const toolCalls = turn.toolCalls?.map(redactComputerToolCall)
  const toolResults = turn.toolResults?.map(redactComputerToolResult)
  return {
    ...turn,
    content: turn.role === 'tool_result' && toolResults
      ? persistedToolResultContent(toolResults)
      : turn.content,
    toolCalls,
    toolResults,
  }
}

export function redactComputerTurns(turns: AgentTurn[]): AgentTurn[] {
  return turns.map(redactComputerTurn)
}

function computerTurnsForSegment(segment: ContextSegment, turns: AgentTurn[]): AgentTurn[] {
  if (segment.coveredTurnIds?.length) {
    const covered = new Set(segment.coveredTurnIds)
    return turns.filter(turn => covered.has(turn.id) && turnContainsComputerActivity(turn))
  }
  const startIndex = turns.findIndex(turn => turn.id === segment.startMessageId)
  const endIndex = turns.findIndex(turn => turn.id === segment.endMessageId)
  if (startIndex >= 0 && endIndex >= startIndex) {
    return turns.slice(startIndex, endIndex + 1).filter(turnContainsComputerActivity)
  }
  return []
}

function collectSensitiveValue(value: unknown, values: Set<string>, seen: WeakSet<object>): void {
  if (typeof value === 'string') {
    const normalized = value.trim()
    if (normalized.length >= 3) values.add(normalized)
    return
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const normalized = String(value)
    if (normalized.length >= 3) values.add(normalized)
    return
  }
  if (!value || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectSensitiveValue(item, values, seen)
    return
  }
  for (const item of Object.values(value)) collectSensitiveValue(item, values, seen)
}

function collectComputerSensitiveValues(turns: AgentTurn[]): { values: Set<string>; hasOpaqueInput: boolean } {
  const values = new Set<string>()
  const seen = new WeakSet<object>()
  let hasOpaqueInput = false
  for (const turn of turns) {
    for (const toolCall of turn.toolCalls || []) {
      if (!isComputerToolCall(toolCall)) continue
      collectSensitiveValue(toolCall.arguments, values, seen)
      collectSensitiveValue(toolCall.modelInvocation?.arguments, values, seen)
      for (const invocation of [toolCall, toolCall.modelInvocation]) {
        if (invocation?.name !== 'call_tool' || typeof invocation.arguments?.arguments_json !== 'string') continue
        try {
          collectSensitiveValue(JSON.parse(invocation.arguments.arguments_json), values, seen)
        } catch {
          // A summary may quote any fragment of malformed input; whole-string replacement is unsafe.
          hasOpaqueInput = true
        }
      }
    }
    for (const toolResult of turn.toolResults || []) {
      if (!isComputerToolName(toolResult.name)) continue
      collectSensitiveValue(toolResult.output, values, seen)
      try {
        collectSensitiveValue(JSON.parse(toolResult.output), values, seen)
      } catch {}
      collectSensitiveValue(toolResult.attachments, values, seen)
    }
  }
  return { values, hasOpaqueInput }
}

function redactSensitiveText(text: string, values: Set<string>): string {
  let redacted = text
  for (const value of [...values].sort((left, right) => right.length - left.length)) {
    redacted = redacted.split(value).join(COMPUTER_DETAIL_REDACTED)
  }
  return redacted
}

function segmentHasComputerActivity(segment: ContextSegment, computerTurns: AgentTurn[]): boolean {
  const facts = segment.handoff?.facts
  return computerTurns.length > 0 || Boolean(
    facts?.commands.some(command => isComputerToolName(command.tool))
    || facts?.errors.some(error => isComputerToolName(error.tool))
    || segment.summary.includes('computer__')
    || segment.handoff?.modelSummary.includes('computer__'),
  )
}

function redactComputerHandoffFacts(facts: ContextHandoffFacts, sensitiveValues: Set<string>): ContextHandoffFacts {
  return {
    ...facts,
    originalGoal: facts.originalGoal
      ? { ...facts.originalGoal, text: redactSensitiveText(facts.originalGoal.text, sensitiveValues) }
      : undefined,
    userRequirements: facts.userRequirements.map(req => ({
      ...req,
      text: redactSensitiveText(req.text, sensitiveValues),
    })),
    files: facts.files.map(file => ({
      ...file,
      path: redactSensitiveText(file.path, sensitiveValues),
      operations: [...file.operations],
    })),
    commands: facts.commands
      .filter(command => !isComputerToolName(command.tool))
      .map(command => ({
        ...command,
        command: redactSensitiveText(command.command, sensitiveValues),
        result: command.result ? redactSensitiveText(command.result, sensitiveValues) : undefined,
      })),
    decisions: facts.decisions.map(decision => ({
      ...decision,
      question: redactSensitiveText(decision.question, sensitiveValues),
      answer: redactSensitiveText(decision.answer, sensitiveValues),
    })),
    errors: facts.errors
      .filter(error => !isComputerToolName(error.tool))
      .map(error => ({
        ...error,
        summary: redactSensitiveText(error.summary, sensitiveValues),
      })),
    progress: facts.progress.map(progress => ({
      ...progress,
      text: redactSensitiveText(progress.text, sensitiveValues),
    })),
    workspace: {
      ...facts.workspace,
      path: facts.workspace.path ? redactSensitiveText(facts.workspace.path, sensitiveValues) : undefined,
      gitStatus: facts.workspace.gitStatus ? redactSensitiveText(facts.workspace.gitStatus, sensitiveValues) : undefined,
      memory: facts.workspace.memory ? redactSensitiveText(facts.workspace.memory, sensitiveValues) : undefined,
      taskTree: facts.workspace.taskTree ? redactSensitiveText(facts.workspace.taskTree, sensitiveValues) : undefined,
      activeTask: facts.workspace.activeTask
        ? redactSensitiveText(facts.workspace.activeTask, sensitiveValues)
        : undefined,
    },
  }
}

function redactComputerHandoff(handoff: ContextHandoff, sensitiveValues: Set<string>): ContextHandoff {
  return {
    ...handoff,
    modelSummary: redactSensitiveText(handoff.modelSummary, sensitiveValues),
    facts: redactComputerHandoffFacts(handoff.facts, sensitiveValues),
    document: redactSensitiveText(handoff.document, sensitiveValues),
    compactDocument: redactSensitiveText(handoff.compactDocument, sensitiveValues),
  }
}

export function redactComputerSegment(segment: ContextSegment, turns: AgentTurn[]): ContextSegment {
  const computerTurns = computerTurnsForSegment(segment, turns)
  if (!segmentHasComputerActivity(segment, computerTurns)) return segment
  const { values: sensitiveValues, hasOpaqueInput } = collectComputerSensitiveValues(computerTurns)
  if (hasOpaqueInput) return { ...segment, summary: COMPUTER_DETAIL_REDACTED, handoff: undefined }
  return {
    ...segment,
    summary: redactSensitiveText(segment.summary, sensitiveValues),
    handoff: segment.handoff ? redactComputerHandoff(segment.handoff, sensitiveValues) : undefined,
  }
}

export function redactComputerContextSegments(segments: ContextSegment[], turns: AgentTurn[]): ContextSegment[] {
  return segments.map(segment => redactComputerSegment(segment, turns))
}

export function redactComputerReservoir(entries: ContextReservoirEntry[]): ContextReservoirEntry[] {
  return entries.map(entry => ({
    ...entry,
    turns: redactComputerTurns(entry.turns),
  }))
}
