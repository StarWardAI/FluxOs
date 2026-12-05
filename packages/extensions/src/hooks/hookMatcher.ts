import type {
  HookDecision,
  HookEvaluationResult,
  HookEventName,
  HookHandlerConfig,
  HookMatcherRule,
  HookPayload,
  HookSecurityWarning,
} from '@fluxos/contracts/hookTypes'
import type { HookOutputSpiller } from './hookOutputSpiller'

export const DEFAULT_HOOK_TIMEOUT_MS = 15_000
export const MAX_HOOK_TIMEOUT_MS = 10 * 60_000
export const TEARDOWN_DEFAULT_HOOK_TIMEOUT_MS = 1_500
export const TEARDOWN_MIN_HOOK_TIMEOUT_MS = 100
export const TEARDOWN_MAX_HOOK_TIMEOUT_MS = 3_000
export const MAX_MATCHER_PATTERN_LENGTH = 512

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function globToRegExpSource(pattern: string): string {
  let regex = '^'
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regex += '(?:.*/)?'
          i += 3
          continue
        }
        regex += '.*'
        i += 2
        continue
      }
      regex += '[^/]*'
      i += 1
      continue
    }
    if (ch === '?') {
      regex += '[^/]'
      i += 1
      continue
    }
    if (ch === '{') {
      const closeIdx = pattern.indexOf('}', i + 1)
      if (closeIdx > i + 1) {
        const alternatives = pattern
          .slice(i + 1, closeIdx)
          .split(',')
          .map(part => part.replace(/[|\\{}()[\]^$+?.]/g, '\\$&'))
        regex += `(?:${alternatives.join('|')})`
        i = closeIdx + 1
        continue
      }
    }
    if ('|\\{}()[\]^$+?.'.includes(ch)) {
      regex += `\\${ch}`
    } else {
      regex += ch
    }
    i += 1
  }
  regex += '$'
  return regex
}

export function globMatch(value: string, pattern: string): boolean {
  if (typeof value !== 'string' || typeof pattern !== 'string') return false
  if (pattern.length > MAX_MATCHER_PATTERN_LENGTH) return false
  if (pattern === '*') return true
  const normalizedValue = value.replaceAll('\\', '/')
  const normalizedPattern = pattern.replaceAll('\\', '/')
  try {
    const re = new RegExp(globToRegExpSource(normalizedPattern))
    if (re.test(normalizedValue)) return true
    if (!normalizedPattern.includes('/')) {
      const slashIdx = normalizedValue.lastIndexOf('/')
      const base = slashIdx >= 0 ? normalizedValue.slice(slashIdx + 1) : normalizedValue
      return re.test(base)
    }
    return false
  } catch {
    return false
  }
}

export function normalizeHookResultObject(raw: unknown): HookEvaluationResult {
  if (raw === null || raw === undefined) return {}
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? { additionalContext: trimmed } : {}
  }
  if (!isPlainObject(raw)) return {}

  const nested = isPlainObject(raw.hookSpecificOutput) ? raw.hookSpecificOutput : undefined
  const result: HookEvaluationResult = {}

  const rawDecision = raw.decision ?? raw.permissionDecision ?? nested?.permissionDecision
  if (
    rawDecision === 'allow'
    || rawDecision === 'deny'
    || rawDecision === 'ask'
    || rawDecision === 'block'
  ) {
    result.decision = rawDecision as HookDecision
  }

  const candidateUpdatedInput = isPlainObject(raw.updatedInput)
    ? raw.updatedInput
    : isPlainObject(nested?.updatedInput)
      ? nested.updatedInput
      : undefined
  if (candidateUpdatedInput) {
    result.updatedInput = { ...candidateUpdatedInput }
  }

  const candidateUpdatedOutput = typeof raw.updatedToolOutput === 'string'
    ? raw.updatedToolOutput
    : typeof raw.updatedMCPToolOutput === 'string'
      ? raw.updatedMCPToolOutput
      : typeof nested?.updatedToolOutput === 'string'
        ? nested.updatedToolOutput
        : typeof nested?.updatedMCPToolOutput === 'string'
          ? nested.updatedMCPToolOutput
          : undefined
  if (candidateUpdatedOutput !== undefined) {
    result.updatedToolOutput = candidateUpdatedOutput
  }

  const candidateContext = typeof raw.additionalContext === 'string' && raw.additionalContext.trim()
    ? raw.additionalContext.trim()
    : typeof nested?.additionalContext === 'string' && nested.additionalContext.trim()
      ? nested.additionalContext.trim()
      : undefined
  if (candidateContext) {
    result.additionalContext = candidateContext
  }

  const candidateReason = typeof raw.reason === 'string' && raw.reason.trim()
    ? raw.reason.trim()
    : typeof raw.permissionDecisionReason === 'string' && raw.permissionDecisionReason.trim()
      ? raw.permissionDecisionReason.trim()
      : typeof nested?.permissionDecisionReason === 'string' && nested.permissionDecisionReason.trim()
        ? nested.permissionDecisionReason.trim()
        : undefined
  if (candidateReason) {
    result.reason = candidateReason
  }

  if (typeof raw.stopped === 'boolean') {
    result.stopped = raw.stopped
  } else if (raw.continue === false) {
    result.stopped = true
  }

  if (typeof raw.stopHookActive === 'boolean') {
    result.stopHookActive = raw.stopHookActive
  }

  const candidateWorktreePath = typeof raw.worktreePath === 'string' && raw.worktreePath.trim()
    ? raw.worktreePath.trim()
    : typeof raw.worktreePathOverride === 'string' && raw.worktreePathOverride.trim()
      ? raw.worktreePathOverride.trim()
      : typeof nested?.worktreePath === 'string' && nested.worktreePath.trim()
        ? nested.worktreePath.trim()
        : undefined
  if (candidateWorktreePath) {
    result.worktreePath = candidateWorktreePath
    result.worktreePathOverride = candidateWorktreePath
  }

  return result
}

export function isTeardownHookEvent(event: HookEventName): boolean {
  return event === 'SessionEnd' || event === 'Interrupt'
}

export function defaultBlockingDecisionForEvent(event: HookEventName): HookDecision {
  return event === 'PreToolUse' || event === 'PermissionRequest' ? 'deny' : 'block'
}

export function normalizeHookTimeoutMs(
  value: number | undefined,
  event?: HookEventName,
  fallback = DEFAULT_HOOK_TIMEOUT_MS,
): number {
  if (event && isTeardownHookEvent(event)) {
    const teardownFallback = Math.min(TEARDOWN_MAX_HOOK_TIMEOUT_MS, Math.max(TEARDOWN_MIN_HOOK_TIMEOUT_MS, TEARDOWN_DEFAULT_HOOK_TIMEOUT_MS))
    if (typeof value !== 'number' || !Number.isFinite(value)) return teardownFallback
    return Math.max(TEARDOWN_MIN_HOOK_TIMEOUT_MS, Math.min(TEARDOWN_MAX_HOOK_TIMEOUT_MS, Math.floor(value)))
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(50, Math.min(MAX_HOOK_TIMEOUT_MS, Math.floor(value)))
}

export function parseStructuredHookOutput(rawText: string): HookEvaluationResult {
  const trimmed = rawText.trim()
  if (!trimmed) return {}
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (isPlainObject(parsed)) {
        return normalizeHookResultObject(parsed)
      }
    } catch {
      // Fall back to treating non-JSON stdout as additional context
    }
  }
  return { additionalContext: trimmed }
}

export function extractEventMatchTarget(payload: HookPayload): string {
  switch (payload.event) {
    case 'PreToolUse':
    case 'PermissionRequest':
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return payload.toolName ?? ''
    case 'FileChanged':
      return payload.filePath ?? ''
    case 'SubagentStart':
    case 'SubagentStop':
      return payload.subagentType ?? payload.subagentId ?? ''
    case 'WorktreeCreate':
      return payload.worktreePath ?? payload.branchName ?? ''
    case 'CwdChanged':
      return payload.nextCwd ?? payload.cwd ?? ''
    default:
      return payload.toolName ?? payload.filePath ?? payload.subagentType ?? payload.reason ?? ''
  }
}

export function extractApplyPatchPaths(patchText: string): string[] {
  const paths: string[] = []
  for (const line of patchText.split(/\r?\n/)) {
    const fluxMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/.exec(line)
    if (fluxMatch?.[1]?.trim()) {
      paths.push(fluxMatch[1].trim())
      continue
    }
    const moveMatch = /^\*\*\*\s+Move\s+to:\s+(.+)$/.exec(line)
    if (moveMatch?.[1]?.trim()) {
      paths.push(moveMatch[1].trim())
      continue
    }
    const gitPlusMatch = /^\+\+\+\s+(?:b\/)?(.+)$/.exec(line)
    if (gitPlusMatch?.[1]?.trim() && gitPlusMatch[1].trim() !== '/dev/null') {
      paths.push(gitPlusMatch[1].trim())
    }
  }
  return paths
}

function collectHookIfCandidates(payload: HookPayload): string[] {
  const candidates: string[] = []
  const pushString = (val: unknown) => {
    if (typeof val === 'string' && val.length > 0) {
      candidates.push(val)
    }
  }
  const input = payload.toolInput
  if (isPlainObject(input)) {
    pushString(input.command)
    pushString(input.cmd)
    if (typeof input.command === 'string' && Array.isArray(input.args)) {
      const strArgs = input.args.filter((a): a is string => typeof a === 'string')
      if (strArgs.length > 0) {
        candidates.push(`${input.command} ${strArgs.join(' ')}`)
      }
    }
    for (const pathKey of ['path', 'file_path', 'filePath', 'target_file', 'destination']) {
      const rawPath = input[pathKey]
      if (typeof rawPath === 'string' && rawPath) {
        candidates.push(rawPath)
        if (payload.workspacePath) {
          const normWs = payload.workspacePath.replaceAll('\\', '/').replace(/\/+$/, '')
          const normPath = rawPath.replaceAll('\\', '/')
          if (normPath.startsWith(`${normWs}/`)) {
            candidates.push(normPath.slice(normWs.length + 1))
          }
        }
      }
    }
    if (typeof input.patch === 'string') {
      for (const patchPath of extractApplyPatchPaths(input.patch)) {
        candidates.push(patchPath)
      }
    }
    pushString(input.url)
    pushString(input.uri)
    pushString(input.query)
    pushString(input.pattern)
  }
  pushString(payload.filePath)
  pushString(payload.worktreePath)
  pushString(payload.nextCwd)
  pushString(payload.prompt)
  return candidates
}

function matchSingleArgGlob(subject: string, argPattern: string): boolean {
  const trimmedPattern = argPattern.trim()
  if (!trimmedPattern || trimmedPattern === '*') return true
  if (globMatch(subject, trimmedPattern)) return true
  // Command prefix rule ergonomics: `git *` matches `git status`, `git push --force`, and bare `git`
  if (trimmedPattern.endsWith(' *')) {
    const prefix = trimmedPattern.slice(0, -2)
    if (subject === prefix || subject.startsWith(`${prefix} `)) {
      return true
    }
  }
  // Multi-segment command glob where `/` appears in flags or paths (e.g. `git push *` on `git push origin/main`):
  // `globMatch` treats single `*` as `[^/]*` for file paths, so for space-containing command patterns also test `*` -> `.*`.
  if (trimmedPattern.includes(' ')) {
    const escaped = trimmedPattern
      .replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
      .replaceAll('*', '.*')
      .replaceAll('?', '.')
    try {
      if (new RegExp(`^${escaped}$`).test(subject)) {
        return true
      }
    } catch {
      // Ignore malformed pattern
    }
  }
  return false
}

/**
 * Fast pre-spawn permission-rule filter (e.g. `"run_command(git *)"`, `"write_file(*.ts)"`,
 * `"edit_file(*.tsx)"`, `"!write_file(*.md)"`). Evaluates in <0.02ms without process spawn.
 */
export function matchesHookIfCondition(condition: string | undefined, payload: HookPayload): boolean {
  if (condition === undefined) return true
  const trimmed = condition.trim()
  if (!trimmed || trimmed === '*') return true
  if (trimmed.length > MAX_MATCHER_PATTERN_LENGTH) return false

  if (trimmed.startsWith('!')) {
    const inner = trimmed.slice(1).trim()
    if (!inner) return false
    return !matchesHookIfCondition(inner, payload)
  }

  const ruleMatch = /^([A-Za-z0-9_.*:-]+)\(([\s\S]*)\)$/.exec(trimmed)
  if (ruleMatch) {
    const toolPattern = ruleMatch[1]!.trim()
    const argPattern = ruleMatch[2]!.trim()
    const toolTarget = payload.toolName ?? extractEventMatchTarget(payload)
    if (!globMatch(toolTarget, toolPattern)) {
      return false
    }
    if (!argPattern || argPattern === '*') {
      return true
    }
    const candidates = collectHookIfCandidates(payload)
    if (candidates.length === 0) return false
    return candidates.some(candidate => matchSingleArgGlob(candidate, argPattern))
  }

  const target = extractEventMatchTarget(payload)
  return globMatch(target, trimmed)
}

export function substituteHookTemplateVars(
  raw: string,
  vars: { workspaceDir?: string; pluginRoot?: string },
): string {
  const ws = vars.workspaceDir ?? ''
  const plg = vars.pluginRoot ?? ''
  return raw
    .replaceAll('${FLUX_WORKSPACE_DIR}', ws)
    .replaceAll('${FLUXAGENT_PROJECT_DIR}', ws)
    .replaceAll('${FLUX_PLUGIN_ROOT}', plg)
}

export function decisionRank(decision: HookDecision | undefined): number {
  switch (decision) {
    case 'deny':
    case 'block':
      return 3
    case 'ask':
      return 2
    case 'allow':
      return 1
    default:
      return 0
  }
}

export function matchesHookRule(
  rule: HookMatcherRule,
  payload: HookPayload,
  onWarning: (warning: HookSecurityWarning) => void,
): boolean {
  if (rule.event !== payload.event) return false
  const pattern = rule.matcher?.trim()
  if (!pattern || pattern === '*') return true
  if (pattern.length > MAX_MATCHER_PATTERN_LENGTH) {
    onWarning({
      code: 'INVALID_HOOK_MATCHER',
      message: `Hook matcher exceeds ${MAX_MATCHER_PATTERN_LENGTH} chars for event "${rule.event}"`,
      event: rule.event,
    })
    return false
  }
  try {
    const regex = new RegExp(pattern)
    return regex.test(extractEventMatchTarget(payload))
  } catch (error) {
    onWarning({
      code: 'INVALID_HOOK_MATCHER',
      message: `Invalid hook regex matcher "${pattern}": ${error instanceof Error ? error.message : String(error)}`,
      event: rule.event,
    })
    return false
  }
}

export function computeOnceHandlerKey(rule: HookMatcherRule, handler: HookHandlerConfig, indexInRule: number): string {
  const base = `${rule.source ?? 'runtime'}:${rule.sourcePath ?? ''}:${rule.pluginId ?? ''}:${rule.event}:${rule.matcher ?? '*'}:${indexInRule}:${handler.type}`
  if (handler.type === 'command') {
    return `${base}:${handler.command}:${(handler.args ?? []).join('\0')}:${handler.if ?? ''}`
  }
  if (handler.type === 'http') {
    return `${base}:${handler.url}:${handler.if ?? ''}`
  }
  if (handler.type === 'callback') {
    return `${base}:${handler.id ?? ''}:${handler.if ?? ''}`
  }
  return base
}

export function cloneHookPayload(payload: HookPayload): HookPayload {
  try {
    return structuredClone(payload)
  } catch {
    return {
      ...payload,
      ...(payload.toolInput ? { toolInput: { ...payload.toolInput } } : {}),
      ...(payload.metadata ? { metadata: { ...payload.metadata } } : {}),
    }
  }
}

export function mergeHookEvaluationSteps(
  settledSteps: ReadonlyArray<{ result: HookEvaluationResult; warnings: HookSecurityWarning[] }>,
  sessionId: string | undefined,
  outputSpiller: HookOutputSpiller,
  callWarnings: HookSecurityWarning[],
): HookEvaluationResult {
  let effectiveDecision: HookDecision | undefined
  let effectiveReason: string | undefined
  let latestUpdatedInput: Record<string, unknown> | undefined
  let latestUpdatedToolOutput: string | undefined
  let latestWorktreePath: string | undefined
  let stopHookActive: boolean | undefined
  const contextFragments: string[] = []
  const spilledOutputPaths: string[] = []
  let stopped = false
  const executedCount = settledSteps.length

  for (const { result: stepResult, warnings: stepWarnings } of settledSteps) {
    if (stepWarnings.length > 0) {
      callWarnings.push(...stepWarnings)
    }

    if (isPlainObject(stepResult.updatedInput)) {
      latestUpdatedInput = { ...stepResult.updatedInput }
    }

    if (typeof stepResult.updatedToolOutput === 'string') {
      latestUpdatedToolOutput = stepResult.updatedToolOutput
    }

    const candidateWtPath = stepResult.worktreePath ?? stepResult.worktreePathOverride
    if (typeof candidateWtPath === 'string' && candidateWtPath.trim()) {
      latestWorktreePath = candidateWtPath.trim()
    }

    if (typeof stepResult.stopHookActive === 'boolean') {
      stopHookActive = stepResult.stopHookActive
    }

    if (stepResult.additionalContext?.trim()) {
      const spilled = outputSpiller.spillIfNeeded(stepResult.additionalContext.trim(), sessionId)
      contextFragments.push(spilled.text)
      if (spilled.spilled && spilled.spillPath) {
        spilledOutputPaths.push(spilled.spillPath)
      }
    }

    if (decisionRank(stepResult.decision) > decisionRank(effectiveDecision)) {
      effectiveDecision = stepResult.decision
      if (stepResult.reason) {
        effectiveReason = stepResult.reason
      }
    } else if (
      stepResult.decision !== undefined
      && decisionRank(stepResult.decision) === decisionRank(effectiveDecision)
      && !effectiveReason
      && stepResult.reason
    ) {
      effectiveReason = stepResult.reason
    } else if (!effectiveDecision && !effectiveReason && stepResult.reason) {
      effectiveReason = stepResult.reason
    }

    if (stepResult.stopped) {
      stopped = true
    }
  }

  const anyBlocked = effectiveDecision === 'deny' || effectiveDecision === 'block' || stopped
  const finalUpdatedInput = anyBlocked ? undefined : latestUpdatedInput

  return {
    ...(effectiveDecision ? { decision: effectiveDecision } : {}),
    ...(finalUpdatedInput ? { updatedInput: finalUpdatedInput } : {}),
    ...(latestUpdatedToolOutput !== undefined ? { updatedToolOutput: latestUpdatedToolOutput } : {}),
    ...(contextFragments.length > 0 ? { additionalContext: contextFragments.join('\n') } : {}),
    ...(effectiveReason ? { reason: effectiveReason } : {}),
    ...(stopped ? { stopped: true } : {}),
    ...(stopHookActive !== undefined ? { stopHookActive } : {}),
    ...(latestWorktreePath ? { worktreePath: latestWorktreePath, worktreePathOverride: latestWorktreePath } : {}),
    ...(spilledOutputPaths.length > 0 ? { spilledOutputPaths } : {}),
    executedCount,
    ...(callWarnings.length > 0 ? { warnings: callWarnings } : {}),
  }
}
