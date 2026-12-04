import type { AgentMode } from './agentTypes'

export const HOOK_EVENT_NAMES = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'Stop',
  'Interrupt',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'PreCompact',
  'PostCompact',
  'SubagentStart',
  'SubagentStop',
  'WorktreeCreate',
  'FileChanged',
  'CwdChanged',
] as const

export type HookEventName = typeof HOOK_EVENT_NAMES[number]

const HOOK_EVENT_NAME_SET: ReadonlySet<string> = new Set<string>(HOOK_EVENT_NAMES)

export function isHookEventName(value: unknown): value is HookEventName {
  return typeof value === 'string' && HOOK_EVENT_NAME_SET.has(value)
}

export type HookDecision = 'allow' | 'deny' | 'ask' | 'block'

export type HookSourceScope = 'user' | 'project' | 'plugin' | 'runtime'

export type HookFailurePolicy = 'continue' | 'block'

export interface HookPayload {
  event: HookEventName
  timestamp: number
  sessionId: string
  conversationId?: string
  runId?: string
  turnId?: string
  workspacePath?: string
  cwd?: string
  mode?: AgentMode
  prompt?: string
  lastAssistantMessage?: string
  stopHookActive?: boolean
  toolName?: string
  toolCallId?: string
  toolInput?: Record<string, unknown>
  toolOutput?: string
  toolError?: string
  isError?: boolean
  permissionReason?: string
  subagentId?: string
  subagentType?: string
  worktreePath?: string
  branchName?: string
  filePath?: string
  previousCwd?: string
  nextCwd?: string
  reason?: string
  metadata?: Record<string, unknown>
}

export interface HookSecurityWarning {
  code:
    | 'UNTRUSTED_WORKSPACE_HOOKS_SKIPPED'
    | 'INVALID_HOOK_MATCHER'
    | 'INVALID_HOOK_CONFIG'
    | 'HOOK_SSRF_BLOCKED'
    | 'HOOK_TIMEOUT'
    | 'HOOK_EXECUTION_ERROR'
  message: string
  sourcePath?: string
  event?: HookEventName
}

export interface HookEvaluationResult {
  decision?: HookDecision
  updatedInput?: Record<string, unknown>
  updatedToolOutput?: string
  additionalContext?: string
  reason?: string
  stopped?: boolean
  stopHookActive?: boolean
  worktreePath?: string
  worktreePathOverride?: string
  spilledOutputPaths?: string[]
  warnings?: HookSecurityWarning[]
  executedCount?: number
}

export interface HookCallbackContext {
  signal?: AbortSignal
}

export type HookCallbackFn = (
  payload: HookPayload,
  context?: HookCallbackContext,
) => HookEvaluationResult | void | Promise<HookEvaluationResult | void>

export interface CommandHookHandlerConfig {
  type: 'command'
  command: string
  /** Optional argv array for shell-free spawn(command, args, { shell: false }). */
  args?: string[]
  shell?: string
  cwd?: string
  env?: Record<string, string>
  /** Fast pre-spawn permission-rule filter, e.g. "run_command(git *)" or "write_file(*.ts)". */
  if?: string
  /** Fire at most once per HookEngine session and self-retire. */
  once?: boolean
  /** Run asynchronously in background without blocking the turn. */
  async?: boolean
  /** Trigger asyncRewake notification/callback when async hook exits with code 2. */
  asyncRewake?: boolean
  /** Behavior when hook exits with non-zero/non-2 error or times out (default: 'continue'). */
  onFailure?: HookFailurePolicy
  timeoutMs?: number
  sandboxed?: boolean
}

export interface HttpHookHandlerConfig {
  type: 'http'
  url: string
  headers?: Record<string, string>
  allowedEnvVars?: string[]
  /** Fast pre-dispatch permission-rule filter. */
  if?: string
  /** Fire at most once per HookEngine session and self-retire. */
  once?: boolean
  /** Behavior when HTTP hook fails or times out (default: 'continue'). */
  onFailure?: HookFailurePolicy
  /** Allow loopback targets (127.0.0.1 / ::1 / localhost) for local policy daemons while still blocking cloud metadata SSRF. */
  allowLoopback?: boolean
  timeoutMs?: number
}

export interface FluxScriptHookHandlerConfig {
  type: 'flux_script'
  /** Inline JS code evaluated inside a locked-down node:vm context. */
  code?: string
  /** Script file path resolved relative to plugin root or workspace root. */
  scriptPath?: string
  /** Fast pre-evaluation permission-rule filter. */
  if?: string
  /** Fire at most once per HookEngine session and self-retire. */
  once?: boolean
  /** Timeout in milliseconds (default: 500ms, max: 5,000ms). */
  timeoutMs?: number
  /** Behavior when script throws or times out (default: 'continue'). */
  onFailure?: HookFailurePolicy
}

export interface CallbackHookHandlerConfig {
  type: 'callback'
  id?: string
  callback: HookCallbackFn
  if?: string
  once?: boolean
  onFailure?: HookFailurePolicy
  timeoutMs?: number
}

export type HookHandlerConfig =
  | CommandHookHandlerConfig
  | HttpHookHandlerConfig
  | FluxScriptHookHandlerConfig
  | CallbackHookHandlerConfig

export type SerializableHookHandlerConfig =
  | CommandHookHandlerConfig
  | HttpHookHandlerConfig
  | FluxScriptHookHandlerConfig

export interface HookMatcherRule {
  id?: string
  event: HookEventName
  /** Optional regular expression pattern matched against the event target (e.g. toolName, filePath, subagentType). */
  matcher?: string
  handlers: HookHandlerConfig[]
  source?: HookSourceScope
  sourcePath?: string
  pluginId?: string
  pluginRoot?: string
}

export interface HookSettingsMatcherGroup {
  matcher?: string
  hooks?: SerializableHookHandlerConfig[]
  handlers?: SerializableHookHandlerConfig[]
}

export type HooksSettingsMap = Partial<
  Record<HookEventName, HookSettingsMatcherGroup[]>
>

export interface HooksSettingsDocument {
  hooks?: HooksSettingsMap | HookMatcherRule[]
}

export interface ConfiguredHookSummary {
  id?: string
  event: HookEventName
  matcher?: string
  source: HookSourceScope
  sourcePath?: string
  pluginId?: string
  trusted: boolean
  handlerTypes: Array<HookHandlerConfig['type']>
  handlerCount: number
}

export interface AsyncHookNotification {
  event: HookEventName
  timestamp: number
  additionalContext?: string
  reason?: string
  blocking?: boolean
  rewake?: boolean
  source?: HookSourceScope
  pluginId?: string
}

export interface ProjectExecutionTrustSummary {
  mcpServerNames: string[]
  hookRuleCount: number
  execPolicyAllowRuleCount: number
  execPolicyTotalRuleCount: number
}

export interface ProjectExecutionTrustBundle {
  digest: string | null
  projectMcpDigest: string | null
  hasMcpServers: boolean
  hasHooks: boolean
  hasExecPolicy: boolean
  sources: string[]
  errors: string[]
  summary: ProjectExecutionTrustSummary
}
