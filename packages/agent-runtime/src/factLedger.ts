import { toolInvocationKey, toolResultExecutionStatus } from '@fluxos/contracts/toolResultData'
import type { AgentMode, AgentTurn, ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import type { ContextHandoff } from '@fluxos/contracts/stateTypes'

// ============================================================================
// Flux FactLedger — Receipt-Driven Execution Fact & Verification Freshness Engine
// ----------------------------------------------------------------------------
// Pure, zero-LLM, <0.5ms deterministic reducer over canonical turns & receipts.
// Preserves user constraints across compactions, invalidates stale test checks
// whenever files are subsequently mutated, tracks dead-end attempts, and powers
// bounded delivery/anti-anxiety gates without polluting warm prompt caches.
// ============================================================================

export type VerificationFreshnessStatus = 'none' | 'verified' | 'stale_after_edit' | 'failed'

export interface PinnedTaskCharter {
  rootGoal: string
  activeObjective: string
  constraints: string[]
  pinnedPaths: string[]
}

export interface FileMutationLedgerEntry {
  path: string
  operations: Array<'read' | 'write' | 'edit' | 'delete'>
  lastReadVersion?: string
  lastWriteVersion?: string
  lastMutationSeq: number
  mutatedInCurrentRun: boolean
}

export interface VerificationLedgerState {
  status: VerificationFreshnessStatus
  lastCommand?: string
  lastFramework?: string
  passedCount?: number
  failedCount?: number
  lastVerifiedSeq: number
  hadAnyVerificationInSession: boolean
  dirtyFilesSinceVerify: string[]
  failureSummary?: string
}

export interface DeadEndRecord {
  tool: string
  target: string
  reason: string
}

export interface FactLedgerSnapshot {
  charter: PinnedTaskCharter
  files: FileMutationLedgerEntry[]
  mutatedCodeFilesInRun: string[]
  verification: VerificationLedgerState
  deadEnds: DeadEndRecord[]
}

export interface RunGateLatch {
  verificationGateFired: boolean
  contextAnxietyGateFired: boolean
}

export type DeliveryGateDecision =
  | { action: 'allow' }
  | {
      action: 'continue_once'
      reason: 'context_anxiety_refuted' | 'stale_or_missing_verification'
      runtimeReminder: string
    }

const CONSTRAINT_CLAUSE_RE = /(?:必须|禁止|不要|不得|严禁|不能|不保留|不添加|不修改|不允许|切勿|务必|仅限|只允许|\bmust(?:\s+not)?\b|\bshall\s+not\b|(?:^|[,:;]\s*|\b(?:you|please)\s+)never\b|\bdo\s+not\b|\bdon't\b|\bforbidden\b|\bprohibited\b|\bonly\s+(?:modify|edit|change|touch|allow|use)\b|\bstrictly\s+(?:prohibit\w*|forbid\w*|avoid|preserve|keep|enforce|limit\w*)\b)/i
const PATH_TOKEN_RE = /(?:^|[\s"'`([<])((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8}|[A-Za-z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|json|yaml|yml|toml|sql|sh))(?:$|[\s"'`)\]>.,;:!?])/g
const DOC_ONLY_EXT_RE = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i
const CODE_OR_CONFIG_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|vue|svelte|json|toml|ya?ml|sh|sql)$/i
const VERIFICATION_COMMAND_RE = /\b(?:vitest|jest|mocha|ava|pytest|py\.test|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet)|tsc\b|oxlint\b|eslint\b|ruff\s+check|mypy\b|pyright\b|npm\s+(?:test|run\s+(?:test\S*|type-?check\S*|verify\S*|build\S*|lint\S*|check\S*))|pnpm\s+(?:test|run\s+)?(?:test\S*|type-?check\S*|verify\S*|build\S*|lint\S*)|yarn\s+(?:test|type-?check\S*|build\S*|lint\S*)|bun\s+test|node\s+--test|dotnet\s+(?:test|build)|mvn\s+test|gradle\s+test|make\s+(?:test|check)|ctest|bazel\s+test|mix\s+test|zig\s+(?:build\s+)?test|rspec|phpunit|uv\s+run|poetry\s+run)\b/i

const CONTEXT_ANXIETY_RE = /(?:上下文(?:窗口|空间|容量|长度|预算)?(?:即将|快要|已经|接近|快)?(?:耗尽|不足|满|上限|受限)|由于(?:上下文|篇幅|Token)(?:限制|不足|原因).*(?:先到这里|暂停|分步|新开会话|下一轮)|建议(?:开启|打开)?新(?:的)?(?:对话|会话)继续|context\s+(?:window|limit|budget)\s+is\s+(?:running\s+low|nearly\s+full|almost\s+full|approaching|exhausted)|due\s+to\s+(?:context|token)\s+(?:limits?|constraints?),?\s+(?:I\s+will|let's)\s+(?:stop|pause|wrap\s+up))/i

const UNVERIFIED_COMPLETION_CLAIM_RE = /(?<!未|没有|并未)(?:所有测试(?:均)?(?:已)?通过|测试(?:全部|均已)?通过|单测(?:全部|均已)?通过|验证通过)|(?<!not\s+)\b(?:all\s+tests?\s+(?:have\s+)?pass(?:ed|ing)?|tests?\s+are\s+(?:all\s+)?passing|verified\s+and\s+passing)\b/i

export const VERIFICATION_DISCLOSURE_RE = /(?:not\s+verified|unverified|could\s+not\s+(?:run|execute)\s+(?:tests?|verification|typecheck|checks?)|cannot\s+(?:run|execute)\s+(?:tests?|verification|typecheck|checks?)|unable\s+to\s+(?:run|execute|verify)|no\s+test\s+(?:runner|suite)|without\s+running\s+tests|未运行测试|未执行测试|尚未验证|未经验证|未验证|无法(?:运行|执行)(?:测试|验证)|未能(?:运行|执行)(?:测试|验证))/i

function extractConstraints(texts: readonly string[], maxItems = 12): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of texts) {
    const clauses = raw
      .split(/[\n。；;！!?？]+/)
      .map(part => part.trim())
      .filter(part => part.length >= 4 && part.length <= 220)
    for (const clause of clauses) {
      if (!CONSTRAINT_CLAUSE_RE.test(clause)) continue
      const key = clause.toLowerCase().replace(/\s+/g, ' ')
      if (seen.has(key)) continue
      seen.add(key)
      out.push(clause)
    }
  }
  return out.slice(-maxItems)
}

function extractPinnedPaths(texts: readonly string[], maxPaths = 16): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of texts) {
    PATH_TOKEN_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = PATH_TOKEN_RE.exec(raw)) !== null) {
      const candidate = match[1]?.trim()
      if (!candidate || candidate.startsWith('http') || candidate.includes('..')) continue
      if (seen.has(candidate)) continue
      seen.add(candidate)
      out.push(candidate)
      if (out.length >= maxPaths) return out
    }
  }
  return out
}

function toolTargetPath(call: ToolCall): string | null {
  for (const key of ['path', 'file_path', 'filePath', 'target_path', 'targetPath']) {
    const val = call.arguments[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return null
}

function classifyFileOp(toolName: string): 'read' | 'write' | 'edit' | 'delete' | null {
  switch (toolName) {
    case 'read_file':
      return 'read'
    case 'write_file':
    case 'replace_file':
      return 'write'
    case 'edit_file':
    case 'multi_edit':
    case 'apply_patch':
      return 'edit'
    case 'delete_file':
      return 'delete'
    default:
      return null
  }
}

export function isCodeOrConfigPath(path: string): boolean {
  const trimmed = path.trim()
  if (!trimmed || DOC_ONLY_EXT_RE.test(trimmed)) return false
  return CODE_OR_CONFIG_EXT_RE.test(trimmed)
}

function isSyntheticUserTurn(turn: AgentTurn): boolean {
  if (turn.metadata?.internal) return true
  if ((turn.metadata as Record<string, unknown> | undefined)?.isSyntheticContext === true) return true
  if (turn.id.startsWith('model-surface-snapshot:')) return true
  const trimmed = turn.content.trim()
  return trimmed.startsWith('<system-reminder>') || trimmed.startsWith('<model_context ')
}

export function compileFactLedger(
  turns: readonly AgentTurn[],
  previousHandoff?: ContextHandoff | null,
  currentRunId?: string | null,
): FactLedgerSnapshot {
  const userTurns = turns.filter(turn => turn.role === 'user' && !isSyntheticUserTurn(turn) && turn.content.trim())
  const requirementTexts = [
    ...(previousHandoff?.facts.userRequirements.map(req => req.text) ?? []),
    ...userTurns.map(turn => turn.content.trim()),
  ]
  const rootGoal = (
    previousHandoff?.facts.originalGoal?.text
    || userTurns[0]?.content.trim()
    || ''
  ).slice(0, 600)
  const activeObjective = (
    userTurns.at(-1)?.content.trim()
    || previousHandoff?.facts.userRequirements.at(-1)?.text
    || rootGoal
  ).slice(0, 600)

  const charter: PinnedTaskCharter = {
    rootGoal,
    activeObjective,
    constraints: extractConstraints(requirementTexts),
    pinnedPaths: extractPinnedPaths(requirementTexts),
  }

  const fileMap = new Map<string, FileMutationLedgerEntry>()
  const upsertFile = (
    path: string,
    op: 'read' | 'write' | 'edit' | 'delete',
    seq: number,
    inRun: boolean,
    versions?: { readVersion?: string; writeVersion?: string },
  ) => {
    const clean = path.trim()
    if (!clean) return
    const existing = fileMap.get(clean)
    const operations = existing?.operations.includes(op)
      ? existing.operations
      : [...(existing?.operations ?? []), op]
    const isMutation = op !== 'read'
    fileMap.set(clean, {
      path: clean,
      operations,
      lastReadVersion: versions?.readVersion ?? existing?.lastReadVersion,
      lastWriteVersion: versions?.writeVersion ?? existing?.lastWriteVersion,
      lastMutationSeq: isMutation ? seq : (existing?.lastMutationSeq ?? 0),
      mutatedInCurrentRun: Boolean(existing?.mutatedInCurrentRun || (isMutation && inRun)),
    })
  }

  // Seed from previous compacted handoff facts
  let seq = 0
  for (const file of previousHandoff?.facts.files ?? []) {
    if (file.lastStatus === 'error') continue
    seq += 1
    for (const op of file.operations) {
      upsertFile(file.path, op, seq, false)
    }
  }

  let verification: VerificationLedgerState = {
    status: 'none',
    lastVerifiedSeq: 0,
    hadAnyVerificationInSession: false,
    dirtyFilesSinceVerify: [],
  }
  const priorVerifyCmd = previousHandoff?.facts.commands.filter(cmd => cmd.verification || VERIFICATION_COMMAND_RE.test(cmd.command)).at(-1)
  if (priorVerifyCmd) {
    seq += 1
    verification.hadAnyVerificationInSession = true
    verification.lastCommand = priorVerifyCmd.command.slice(0, 200)
    if (priorVerifyCmd.verification?.status === 'passed' || (!priorVerifyCmd.verification && priorVerifyCmd.status === 'success')) {
      verification.status = 'verified'
      verification.lastVerifiedSeq = seq
      verification.lastFramework = priorVerifyCmd.verification?.runner
    } else if (priorVerifyCmd.status === 'error' || priorVerifyCmd.verification?.status === 'failed') {
      verification.status = 'failed'
      verification.failureSummary = priorVerifyCmd.result?.slice(0, 240)
    }
  }

  const callByKey = new Map<string, { call: ToolCall; inRun: boolean }>()
  let activeCallTurnInRun = false
  for (const turn of turns) {
    if (turn.role === 'user' && !isSyntheticUserTurn(turn)) {
      activeCallTurnInRun = Boolean(currentRunId && turn.metadata?.workRunId === currentRunId)
    }
    const inRun = turn.metadata?.workRunId
      ? Boolean(currentRunId && turn.metadata.workRunId === currentRunId)
      : activeCallTurnInRun
    for (const call of turn.toolCalls ?? []) {
      callByKey.set(toolInvocationKey(call.id, call.operationIdentity), { call, inRun })
    }
  }

  // Track active run ownership across assistant->tool_result pairs
  let activeTurnInCurrentRun = false
  const deadEndMap = new Map<string, DeadEndRecord>()

  for (const turn of turns) {
    if (turn.role === 'user' && !isSyntheticUserTurn(turn)) {
      activeTurnInCurrentRun = Boolean(currentRunId && turn.metadata?.workRunId === currentRunId)
    }
    for (const result of turn.toolResults ?? []) {
      seq += 1
      const key = toolInvocationKey(result.toolCallId, result.operationIdentity)
      const matchedCall = callByKey.get(key)
      const inRun = matchedCall?.inRun ?? activeTurnInCurrentRun
      const execStatus = toolResultExecutionStatus(result)

      if (execStatus === 'failed') {
        if (result.errorKind !== 'abort' && result.errorKind !== 'timeout') {
          const target = (matchedCall && toolTargetPath(matchedCall.call))
            || (typeof matchedCall?.call.arguments.command === 'string' ? matchedCall.call.arguments.command.slice(0, 100) : '')
            || result.name
          const dedupeKey = `${result.name}:${target}`
          deadEndMap.set(dedupeKey, {
            tool: result.name,
            target,
            reason: result.output.replace(/\s+/g, ' ').trim().slice(0, 180),
          })
        }
      }

      if (execStatus === 'completed') {
        // 1. Read receipts
        if (result.retrieval?.operation === 'read_file' && result.retrieval.resources[0]) {
          const res = result.retrieval.resources[0]
          upsertFile(res.path, 'read', seq, inRun, { readVersion: res.sourceVersion })
        } else if (matchedCall && classifyFileOp(result.name) === 'read') {
          const p = toolTargetPath(matchedCall.call)
          if (p) upsertFile(p, 'read', seq, inRun)
        }

        // 2. Single-file write/edit/delete receipts
        if (result.changeSummary?.path) {
          const op = classifyFileOp(result.name) ?? 'edit'
          upsertFile(result.changeSummary.path, op, seq, inRun, { writeVersion: result.changeSummary.afterVersion })
        } else if (matchedCall) {
          const op = classifyFileOp(result.name)
          const p = toolTargetPath(matchedCall.call)
          if (op && op !== 'read' && p) {
            upsertFile(p, op, seq, inRun)
          }
        }

        // 3. Multi-file PatchReceipt committed items
        if (result.data?.kind === 'patch') {
          for (const item of result.data.committed) {
            const op = item.action === 'delete' ? 'delete' : (item.beforeVersion ? 'edit' : 'write')
            upsertFile(item.displayPath || item.path, op, seq, inRun, { writeVersion: item.afterVersion })
          }
        }
      }

      // 4. Command & TestVerification receipts
      const cmdText = (result.data?.kind === 'command' && result.data.command)
        ? result.data.command
        : typeof matchedCall?.call.arguments.command === 'string'
          ? matchedCall.call.arguments.command
          : ''
      const structuredVerify = result.data?.kind === 'command' ? result.data.verification : undefined
      if (structuredVerify || (cmdText && VERIFICATION_COMMAND_RE.test(cmdText))) {
        verification.hadAnyVerificationInSession = true
        if (cmdText) verification.lastCommand = cmdText.slice(0, 200)
        if (structuredVerify) {
          verification.lastFramework = structuredVerify.runner
          verification.passedCount = structuredVerify.counts?.passed
          verification.failedCount = structuredVerify.counts?.failed
          if (structuredVerify.status === 'passed') {
            verification.status = 'verified'
            verification.lastVerifiedSeq = seq
            verification.failureSummary = undefined
          } else if (structuredVerify.status === 'failed') {
            verification.status = 'failed'
            const firstFailMsg = structuredVerify.failures?.[0]?.message
            verification.failureSummary = firstFailMsg?.slice(0, 240) || result.output.slice(0, 240)
          }
        } else if (execStatus === 'completed' && !result.isError) {
          verification.status = 'verified'
          verification.lastVerifiedSeq = seq
          verification.failureSummary = undefined
        } else if (execStatus === 'failed' || result.isError) {
          verification.status = 'failed'
          verification.failureSummary = result.output.replace(/\s+/g, ' ').trim().slice(0, 240)
        }
      }
    }
  }

  const files = [...fileMap.values()]
  const dirtyFilesSinceVerify = files
    .filter(f => f.lastMutationSeq > verification.lastVerifiedSeq && isCodeOrConfigPath(f.path))
    .map(f => f.path)

  if (verification.status === 'verified' && dirtyFilesSinceVerify.length > 0) {
    verification.status = 'stale_after_edit'
  }
  verification.dirtyFilesSinceVerify = dirtyFilesSinceVerify

  const mutatedCodeFilesInRun = files
    .filter(f => f.mutatedInCurrentRun && isCodeOrConfigPath(f.path))
    .map(f => f.path)

  return {
    charter,
    files: files.slice(-48),
    mutatedCodeFilesInRun,
    verification,
    deadEnds: [...deadEndMap.values()].slice(-8),
  }
}

/**
 * Renders a byte-stable `<flux_fact_ledger>` snapshot for `ModelSurface`.
 * Returns empty string on pure Q&A / read-only turns with no constraints or
 * mutations so conversational sessions incur zero extra tokens.
 */
export function renderFactLedgerSnapshot(
  ledger: FactLedgerSnapshot,
  options: { hasCompactedHistory?: boolean } = {},
): string {
  const hasVerificationSignal = ledger.verification.status === 'stale_after_edit' || ledger.verification.status === 'failed'
  const hasPostCompactionConstraints = Boolean(options.hasCompactedHistory && ledger.charter.constraints.length > 0)
  const hasPostCompactionDeadEnds = Boolean(options.hasCompactedHistory && ledger.deadEnds.length > 0)

  if (!hasVerificationSignal && !hasPostCompactionConstraints && !hasPostCompactionDeadEnds) {
    return ''
  }

  const lines: string[] = ['<flux_fact_ledger>']
  if (hasPostCompactionConstraints) {
    lines.push('<pinned_constraints>')
    for (const c of ledger.charter.constraints.slice(-8)) {
      lines.push(`- ${c}`)
    }
    lines.push('</pinned_constraints>')
  }

  if (hasVerificationSignal) {
    const v = ledger.verification
    lines.push(`<verification_state status="${v.status}">`)
    if (v.status === 'stale_after_edit') {
      lines.push(`Prior verification (${v.lastCommand || 'check'}) is STALE because files were modified afterward: ${v.dirtyFilesSinceVerify.slice(-8).join(', ')}. Re-verify before claiming tests pass.`)
    } else if (v.status === 'failed') {
      lines.push(`Last verification FAILED (${v.lastCommand || 'check'}): ${v.failureSummary || 'inspect failure output'}.`)
    }
    lines.push('</verification_state>')
  }

  if (hasPostCompactionDeadEnds) {
    lines.push('<prior_failed_attempts>')
    for (const d of ledger.deadEnds.slice(-5)) {
      lines.push(`- ${d.tool} (${d.target}): ${d.reason}`)
    }
    lines.push('</prior_failed_attempts>')
  }

  lines.push('</flux_fact_ledger>')
  return lines.join('\n')
}

export function evaluateDeliveryGate(options: {
  mode?: AgentMode
  assistantText: string
  userText: string
  ledger: FactLedgerSnapshot
  measuredTokens: number
  effectiveWindow: number
  latch: RunGateLatch
}): DeliveryGateDecision {
  const { mode, assistantText, ledger, measuredTokens, effectiveWindow, latch } = options
  if (mode === 'plan') return { action: 'allow' }
  const text = assistantText.trim()
  if (!text) return { action: 'allow' }

  // Gate 1: Refute premature "context window is almost full" bailouts ONLY when code was mutated
  // in this run and measured telemetry proves < 50% occupancy (never in read-only Q&A).
  if (
    !latch.contextAnxietyGateFired
    && effectiveWindow > 0
    && measuredTokens > 0
    && ledger.mutatedCodeFilesInRun.length > 0
    && CONTEXT_ANXIETY_RE.test(text)
  ) {
    const ratio = measuredTokens / effectiveWindow
    if (ratio > 0 && ratio < 0.50) {
      latch.contextAnxietyGateFired = true
      const pct = (ratio * 100).toFixed(1)
      return {
        action: 'continue_once',
        reason: 'context_anxiety_refuted',
        runtimeReminder: `Measured context occupancy is only ${pct}% (${measuredTokens} / ${effectiveWindow} tokens), well below the auto-compaction threshold. Do not wrap up early due to perceived context limits — continue executing the remaining work directly.`,
      }
    }
  }

  // Gate 2: Anti-hallucination gate ONLY when the assistant explicitly claims tests passed
  // while verification failed, was never run, or became stale after subsequent edits.
  const v = ledger.verification
  const hasFalsePassClaim = UNVERIFIED_COMPLETION_CLAIM_RE.test(text)
  const hasRelevantMutationOrFailure =
    ledger.mutatedCodeFilesInRun.length > 0
    || v.status === 'failed'
    || v.status === 'stale_after_edit'
  if (!latch.verificationGateFired && hasRelevantMutationOrFailure && v.status !== 'verified' && hasFalsePassClaim) {
    latch.verificationGateFired = true
    const dirtyList = (v.dirtyFilesSinceVerify.length > 0 ? v.dirtyFilesSinceVerify : ledger.mutatedCodeFilesInRun)
      .slice(-8)
      .join(', ')
    const rerunHint = v.lastCommand ? ` (${v.lastCommand})` : ''
    const statusDetail = v.status === 'failed'
      ? `the last verification command failed (${v.lastCommand || 'test/check'})`
      : v.status === 'stale_after_edit'
        ? `earlier verification${rerunHint} became stale after subsequent edits to ${dirtyList}`
        : `files (${dirtyList}) were modified without running a verification command`

    return {
      action: 'continue_once',
      reason: 'stale_or_missing_verification',
      runtimeReminder: `FactLedger verification check: your response claimed tests passed, but ${statusDetail}. Run the relevant verification command to confirm with execution evidence, or state the actual verification status accurately.`,
    }
  }

  return { action: 'allow' }
}
