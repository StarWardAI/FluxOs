import type {
  HookDecision,
  HookEvaluationResult,
  HookSecurityWarning,
} from '@fluxos/contracts/hookTypes'
import type { PermissionVerdict } from '@fluxos/contracts/toolTypes'
import { isPlainObject } from './hookMatcher'

const PINNED_TOOL_IDENTITY_KEYS = ['toolName', 'tool_name', '__toolName'] as const
const PINNED_MCP_SERVER_KEYS = ['server', 'serverName', 'server_name', 'mcpServer'] as const
const PINNED_TERMINAL_SESSION_KEYS = ['terminal_id', 'terminalId', 'session_id', 'sessionId', 'pty_id', 'ptyId'] as const
const FORBIDDEN_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Prevents `PreToolUse` / `PermissionRequest` `updatedInput` payloads from hijacking
 * tool identity, switching MCP server routing, or redirecting terminal session IDs.
 */
export function preserveHookSelector(
  toolName: string,
  originalInput: Record<string, unknown>,
  updatedInput: Record<string, unknown>,
): Record<string, unknown> {
  const safe: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(updatedInput)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) continue
    safe[key] = value
  }

  const syncPinnedKeys = (keys: readonly string[]) => {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(originalInput, key)) {
        safe[key] = originalInput[key]
      } else if (Object.prototype.hasOwnProperty.call(safe, key)) {
        delete safe[key]
      }
    }
  }

  syncPinnedKeys(PINNED_TOOL_IDENTITY_KEYS)

  const isMcpScopedTool =
    toolName.includes('__')
    || toolName === 'read_mcp_resource'
    || toolName === 'list_mcp_resources'
    || toolName === 'call_mcp_tool'
    || PINNED_MCP_SERVER_KEYS.some(key => Object.prototype.hasOwnProperty.call(originalInput, key))

  if (isMcpScopedTool) {
    syncPinnedKeys(PINNED_MCP_SERVER_KEYS)
  }

  const isTerminalSessionTool =
    toolName === 'write_terminal'
    || toolName.toLowerCase().includes('terminal')
    || PINNED_TERMINAL_SESSION_KEYS.some(key => Object.prototype.hasOwnProperty.call(originalInput, key))

  if (isTerminalSessionTool) {
    syncPinnedKeys(PINNED_TERMINAL_SESSION_KEYS)
  }

  return safe
}

export interface PolicyCheckEvaluation {
  verdict: PermissionVerdict
  reason?: string
  bypassImmune?: boolean
  protectedTarget?: string
  requiresUnsandboxed?: boolean
}

export interface PreToolUseEvaluationOutcome {
  decision: PermissionVerdict
  /**
   * Populated ONLY when >= 1 `PreToolUse` hook matched and returned an explicit
   * `HookDecision` (`'allow' | 'deny' | 'ask' | 'block'`).
   * Strictly `undefined` when 0 hooks matched or matched hooks returned `{}`!
   */
  explicitDecision?: HookDecision
  /** True ONLY when a hook explicitly returned `'allow'` AND policy did not override it. */
  explicitHookAllow: boolean
  effectiveInput: Record<string, unknown>
  inputMutated: boolean
  additionalContext?: string
  reason?: string
  overriddenHookAllow: boolean
  stopped?: boolean
  executedCount: number
  spilledOutputPaths?: string[]
  warnings?: HookSecurityWarning[]
}

export type EnforcedPreToolHookOutcome = PreToolUseEvaluationOutcome

export interface EnforceHookRuleOverrideSyncParams {
  toolName: string
  originalInput: Record<string, unknown>
  hookResult: HookEvaluationResult
  evaluatePolicy?: (
    toolName: string,
    effectiveInput: Record<string, unknown>,
  ) => PolicyCheckEvaluation
  checkBaselinePermission?: (
    toolName: string,
    effectiveInput: Record<string, unknown>,
  ) => PolicyCheckEvaluation
}

export interface EnforceHookRuleOverrideAsyncParams {
  toolName: string
  originalInput: Record<string, unknown>
  hookResult: HookEvaluationResult
  evaluatePolicy?: (
    toolName: string,
    effectiveInput: Record<string, unknown>,
  ) => Promise<PolicyCheckEvaluation>
  checkBaselinePermission?: (
    toolName: string,
    effectiveInput: Record<string, unknown>,
  ) => Promise<PolicyCheckEvaluation>
}

function finalizeHookPolicyMerge(
  hookResult: HookEvaluationResult,
  policyResult: PolicyCheckEvaluation,
  effectiveInput: Record<string, unknown>,
  inputMutated: boolean,
): PreToolUseEvaluationOutcome {
  const explicitDecision = hookResult.decision
  const executedCount = hookResult.executedCount ?? (explicitDecision !== undefined || inputMutated || Boolean(hookResult.additionalContext) ? 1 : 0)
  const commonTail = {
    ...(explicitDecision !== undefined ? { explicitDecision } : {}),
    effectiveInput,
    inputMutated,
    ...(hookResult.additionalContext ? { additionalContext: hookResult.additionalContext } : {}),
    ...(hookResult.stopped !== undefined ? { stopped: hookResult.stopped } : {}),
    executedCount,
    ...(hookResult.spilledOutputPaths?.length ? { spilledOutputPaths: [...hookResult.spilledOutputPaths] } : {}),
    ...(hookResult.warnings?.length ? { warnings: [...hookResult.warnings] } : {}),
  }

  const hookDenied = explicitDecision === 'deny' || explicitDecision === 'block'
  if (hookDenied) {
    return {
      decision: 'deny',
      explicitHookAllow: false,
      reason: hookResult.reason || 'Blocked by PreToolUse lifecycle hook',
      overriddenHookAllow: false,
      ...commonTail,
    }
  }

  // Rule-Override Security Invariant:
  // Policy/boundary 'deny' or 'ask' ALWAYS overrides a hook's 'allow' (including after updatedInput mutation)!
  if (policyResult.verdict === 'deny') {
    return {
      decision: 'deny',
      explicitHookAllow: false,
      reason: policyResult.reason || hookResult.reason || 'Blocked by kernel safety policy',
      overriddenHookAllow: explicitDecision === 'allow',
      ...commonTail,
    }
  }

  if (policyResult.verdict === 'ask') {
    return {
      decision: 'ask',
      explicitHookAllow: false,
      reason: policyResult.reason || hookResult.reason,
      overriddenHookAllow: explicitDecision === 'allow',
      ...commonTail,
    }
  }

  if (explicitDecision === 'ask') {
    return {
      decision: 'ask',
      explicitHookAllow: false,
      reason: hookResult.reason,
      overriddenHookAllow: false,
      ...commonTail,
    }
  }

  return {
    decision: 'allow',
    explicitHookAllow: explicitDecision === 'allow',
    ...(hookResult.reason ? { reason: hookResult.reason } : {}),
    overriddenHookAllow: false,
    ...commonTail,
  }
}

export function enforceHookRuleOverrideInvariant(
  hookResult: HookEvaluationResult,
  policyResult: PolicyCheckEvaluation,
  originalInput?: Record<string, unknown>,
  toolName?: string,
): PreToolUseEvaluationOutcome
export function enforceHookRuleOverrideInvariant(
  params: EnforceHookRuleOverrideSyncParams,
): PreToolUseEvaluationOutcome
export function enforceHookRuleOverrideInvariant(
  params: EnforceHookRuleOverrideAsyncParams,
): Promise<PreToolUseEvaluationOutcome>
export function enforceHookRuleOverrideInvariant(
  first: HookEvaluationResult | EnforceHookRuleOverrideSyncParams | EnforceHookRuleOverrideAsyncParams,
  second?: PolicyCheckEvaluation,
  third?: Record<string, unknown>,
  fourthToolName?: string,
): PreToolUseEvaluationOutcome | Promise<PreToolUseEvaluationOutcome> {
  if (second !== undefined) {
    const hookResult = first as HookEvaluationResult
    const baseOriginal = third ?? {}
    const inputMutated = isPlainObject(hookResult.updatedInput)
    const effectiveInput = inputMutated
      ? preserveHookSelector(fourthToolName ?? '', baseOriginal, hookResult.updatedInput!)
      : { ...baseOriginal }
    return finalizeHookPolicyMerge(hookResult, second, effectiveInput, inputMutated)
  }

  const params = first as EnforceHookRuleOverrideSyncParams | EnforceHookRuleOverrideAsyncParams
  const { toolName, originalInput, hookResult } = params
  const policyFn = params.evaluatePolicy ?? params.checkBaselinePermission
  if (!policyFn) {
    throw new Error('enforceHookRuleOverrideInvariant requires evaluatePolicy or checkBaselinePermission')
  }

  const hookDenied = hookResult.decision === 'deny' || hookResult.decision === 'block'
  const inputMutated = !hookDenied && isPlainObject(hookResult.updatedInput)
  const effectiveInput = inputMutated
    ? preserveHookSelector(toolName, originalInput, hookResult.updatedInput!)
    : { ...originalInput }

  if (hookDenied) {
    return finalizeHookPolicyMerge(
      hookResult,
      { verdict: 'deny', reason: hookResult.reason },
      effectiveInput,
      false,
    )
  }

  let evaluated: PolicyCheckEvaluation | Promise<PolicyCheckEvaluation>
  try {
    evaluated = policyFn(toolName, effectiveInput)
  } catch (error) {
    return finalizeHookPolicyMerge(
      hookResult,
      {
        verdict: 'deny',
        reason: error instanceof Error ? error.message : String(error),
        bypassImmune: true,
      },
      effectiveInput,
      inputMutated,
    )
  }

  if (evaluated && typeof (evaluated as Promise<PolicyCheckEvaluation>).then === 'function') {
    return (evaluated as Promise<PolicyCheckEvaluation>).then(
      resolvedPolicy => finalizeHookPolicyMerge(hookResult, resolvedPolicy, effectiveInput, inputMutated),
      error => finalizeHookPolicyMerge(
        hookResult,
        {
          verdict: 'deny',
          reason: error instanceof Error ? error.message : String(error),
          bypassImmune: true,
        },
        effectiveInput,
        inputMutated,
      ),
    )
  }

  return finalizeHookPolicyMerge(hookResult, evaluated as PolicyCheckEvaluation, effectiveInput, inputMutated)
}
