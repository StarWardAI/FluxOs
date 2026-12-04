import type { ToolAccessContract } from './toolAccess'
import type { SandboxConfig } from './sandboxTypes'

export type AgentMode = 'vibe' | 'plan'

export type ApprovalPolicy = 'ask' | 'agent' | 'full'

export type CapabilityProfile = 'read-only' | 'workspace-write' | 'danger-full-access'

export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

export type ReasoningEffort = typeof REASONING_EFFORTS[number]

export interface NativeReasoningConfig {
  enabled?: boolean
  effort?: ReasoningEffort
  budgetTokens?: number
}

export type ContextPolicyMode = 'normal' | 'qualityFirst'

export type TaskPriority = 'major' | 'medium' | 'minor'

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

export type AgentRunPhase =
  | 'idle'
  | 'thinking'
  | 'compacting'
  | 'tool_running'
  | 'awaiting_approval'
  | 'awaiting_input'
  | 'paused'
  | 'aborting'
  | 'recoverable_error'
  | 'completed'

export interface AgentRunState {
  phase: AgentRunPhase
  startedAt?: number
  updatedAt: number
  detail?: string
  activeTool?: string
  recoverable?: boolean
}

export type ToolCategory = 'read' | 'write' | 'execute' | 'communicate' | 'manage'

export interface AgentTool {
  name: string
  access: ToolAccessContract
  description: string
  category: ToolCategory
  parameters: ToolParameter[]
  isReadOnly: boolean
  isDestructive: boolean
  isConcurrencySafe: boolean
  requiredMode?: AgentMode[]
  inputSchema?: Record<string, unknown>
}

export interface ToolParameter {
  name: string
  type: 'string' | 'number' | 'boolean' | 'array' | 'object'
  description: string
  required: boolean
  enum?: string[]
  default?: unknown
  schema?: Record<string, unknown>
}

export interface TaskNode {
  id: string
  title: string
  description: string
  priority: TaskPriority
  status: TaskStatus
  parentId: string | null
  children: string[]
  dependencies: string[]
  order: number
  toolUseId?: string
  progress: number
  createdAt: number
  updatedAt: number
  startedAt?: number
  completedAt?: number
  error?: string
  metadata?: {
    estimatedDuration?: string
    relatedFiles?: string[]
    testResults?: string
    errorLog?: string
    relatedIssue?: string
    [key: string]: unknown
  }
}

export interface AgentTurn {
  id: string
  role: 'user' | 'assistant' | 'system' | 'tool_result'
  content: string
  timestamp: number
  toolCalls?: ToolCall[]
  toolResults?: ToolResult[]
  metadata?: {
    model?: string
    tokens?: TokenUsage
    modelRequestId?: string
    modelAttemptId?: string
    duration?: number
    mode?: AgentMode
    reasoningEnabled?: boolean
    reasoningEffort?: ReasoningEffort
    thinking?: ThinkingTrace
    rawReasoningPayload?: RawReasoningPayload
    interrupted?: boolean
    interruption?: AgentRunInterruption
    internal?: boolean
    internalKind?: string
    isSyntheticContext?: boolean
    attachments?: AgentAttachment[]
    capabilities?: AgentCapabilitySelection
    runtimeContext?: string
    subAgentCompletionIds?: string[]
    workflowContext?: string
    internalError?: string
    workRunId?: string
    workspaceCheckpointTree?: string
  }
}

export interface AgentRunInterruption {
  kind: 'pause' | 'stop'
  resumable: boolean
}

export interface AgentAttachment {
  id: string
  type: 'image' | 'file'
  path: string
  mime: string
  filename: string
  size: number
}

export interface AgentCapabilityReference {
  type: 'skill' | 'mcp'
  id: string
  name: string
}

export interface AgentCapabilitySelection {
  items: AgentCapabilityReference[]
}

export interface TokenUsage {
  input?: number
  output?: number
  cached?: number
  cacheWrite?: number
  reasoning?: number
  total?: number
  source?: 'provider' | 'unknown'
}

export interface ModelRequestRecord {
  id: string
  requestId: string
  runId?: string
  model?: string
  provider?: string
  protocol?: 'openai_responses' | 'openai_chat' | 'anthropic_messages'
  purpose: 'turn' | 'compaction' | 'memory'
  status: 'running' | 'completed' | 'failed' | 'interrupted'
  startedAt: number
  updatedAt: number
  endedAt?: number
  durationMs?: number
  /** Client-observed first non-empty semantic chunks, measured with a monotonic clock. */
  outputTiming?: {
    firstOutputChunkMs?: number
    firstAnswerChunkMs?: number
    firstReasoningChunkMs?: number
    firstToolCallChunkMs?: number
  }
  /** Safe allowlist of the settings actually sent; does not claim provider compliance. */
  requestSettings?: {
    maxOutputTokens?: number
    temperature?: number
    reasoningEffort?: string
    reasoningBudgetTokens?: number
    thinkingType?: 'enabled' | 'disabled' | 'adaptive'
  }
  providerResponseId?: string
  requestFingerprint?: string
  httpStatus?: number
  usage: TokenUsage
  usageFinal: boolean
  cacheDiagnostic?: {
    broken: boolean
    reason: string
    tokenDrop: number
    likelyTtlExpiry: boolean
    requestTiming?: { idleMs: number; durationMs: number }
  }
}

/**
 * Provider-native raw reasoning blocks captured during streaming.
 * Used to replay reasoning across multi-turn tool-use flows where the
 * provider (e.g. Anthropic Claude 4) requires the original thinking blocks
 * to maintain reasoning continuity. Stored as opaque blobs because the
 * exact schema (e.g. signature hashes) is provider-specific.
 */
export interface OpenAIReasoningBlock {
  type: 'reasoning'
  reasoning: string
}

export interface OpenAIResponsesReasoningItem {
  type: 'reasoning'
  id?: string
  summary: Array<{ type: 'summary_text'; text: string }>
  encrypted_content?: string | null
}

export interface RawReasoningPayload {
  provider: 'anthropic' | 'openai-compatible' | 'openai-responses'
  blocks: AnthropicThinkingBlock[]
  /** For OpenAI-compatible providers that return reasoning_content as a plain string */
  reasoningContent?: string
  /** For OpenAI Responses stateless mode (store: false) encrypted reasoning items */
  responsesReasoningItems?: OpenAIResponsesReasoningItem[]
}

export interface AnthropicThinkingBlock {
  type: 'thinking' | 'redacted_thinking'
  thinking?: string
  signature?: string
  data?: string
}

export type ThinkingStage = 'problem_framing' | 'evidence_gathering' | 'hypothesis_testing' | 'verification' | 'conclusion'

export type ThinkingEvidenceLevel = 'none' | 'broad' | 'strong' | 'multi_source'

export type ThinkingVerificationStatus = 'unverified' | 'partial' | 'verified' | 'contested'

export interface ThinkingTrace {
  content: string
  isStreaming?: boolean
  status?: 'streaming' | 'complete' | 'interrupted' | 'redacted'
  source?: 'provider' | 'fallback'
  tokenCount?: number
  startedAt?: number
  effort?: ReasoningEffort
  stage?: ThinkingStage
  evidenceLevel?: ThinkingEvidenceLevel
  verificationStatus?: ThinkingVerificationStatus
  hadAlternatives?: boolean
  hasToolBackedVerification?: boolean
  /**
   * Wall-clock interval from the first reasoning chunk to this turn's stream
   * finalization. Excludes the wait before reasoning arrives. Missing means
   * unmeasured; zero is a measured interval. Persisted with startedAt.
   */
  durationMs?: number
}

export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
  /** Original model-facing invocation for history replay; name/arguments above drive execution. */
  modelInvocation?: { name: string; arguments: Record<string, unknown> }
  /** Host-bound identity, retained when canonical presentation IDs are normalized. */
  operationIdentity?: { sessionId: string; turnId: string; callId: string }
}

export interface ChangeSummary {
  path: string
  operation: 'write' | 'edit' | 'delete'
  /** True when `write_file` created a file that did not exist before the run started. */
  createdNewFile?: boolean
  /** Exact UTF-8 versions observed before and published by a targeted edit. */
  beforeVersion?: string
  afterVersion?: string
  addedLines?: number
  removedLines?: number
  totalLines?: number
  preview?: string
  oldPreview?: string
  /**
   * Full before and after snapshots for inline diff rendering.
   *
   * Populated by AgentEngine on successful write_file / edit_file /
   * multi_edit / delete_file when both sides are within MAX_DIFF_INPUT_BYTES
   * (128 KB / 2,500 lines) — bigger files fall back to the lightweight oldPreview/preview
   * heuristics so we never bloat chat metadata. Both are optional; the diff
   * UI gracefully degrades when either is missing.
   *
   * Aligned with the project DNA (lazy + size-capped + algorithmic): callers
   * compute hunks via diffCompute on demand (folded card = zero work).
   */
  before?: string
  after?: string
  diffStatus?: 'complete' | 'snapshot-too-large' | 'postimage-unavailable'
  beforeBytes?: number
  afterBytes?: number
}

export interface ToolResult {
  toolCallId: string
  name: string
  output: string
  isError: boolean
  attachments?: AgentAttachment[]
  errorKind?: 'validation' | 'permission' | 'environment' | 'execution' | 'timeout' | 'abort'
  recovery?: import('./toolResultData').ToolRecovery
  operation?: import('./toolResultData').ToolOperationReceipt
  operationIdentity?: ToolCall['operationIdentity']
  interruption?: AgentRunInterruption
  changeSummary?: ChangeSummary
  retrieval?: import('./retrievalTypes').RetrievalResult
  data?: import('./toolResultData').ToolResultData
  outputSource?: ToolOutputSource
}

/** Ephemeral immutable output snapshot, never a capability to execute the source tool. */
export interface ToolOutputSource {
  id: string
  toolName: string
  totalChars: number
  expiresAt: number
  unit: 'utf16'
  offset: number
  endOffset: number
  nextOffset?: number
  truncated?: boolean
  spillPath?: string
}

export interface AgentSession {
  id: string
  mode: AgentMode
  turns: AgentTurn[]
  currentTaskId: string | null
  createdAt: number
  updatedAt: number
  workspacePath?: string
  workspaceName?: string
  totalTokens: { input: number; output: number }
  modelSurface?: import('./modelSurfaceTypes').ModelSurfaceState
}

export interface AgentConfig {
  mode: AgentMode
  approvalPolicy?: ApprovalPolicy
  capabilityProfile?: CapabilityProfile
  temperature: number
  maxTokens: number
  /** Emergency breaker for successful tool loops that never produce a final response. */
  maxToolRounds?: number
  /** Upper bound for concurrently executing safe tools in one batch. */
  maxParallelToolCalls?: number
  contextWindow?: number
  contextPolicy?: ContextPolicyMode
  conversationId?: string
  workspacePath?: string
  workspaceName?: string
  systemPromptOverride?: string
  appendSystemPrompt?: string
  profileSystemPrompt?: string
  disabledTools?: string[]
  allowedTools?: string[]
  enabledSkills?: Array<{ id: string; name: string; command: string; description: string; capabilities?: { can?: string[]; cannot?: string[] }; principles?: string[]; systemPrompt?: string }>
  /** Detected shell id from the main process (e.g. 'pwsh', 'powershell', 'cmd', 'bash', 'zsh'). */
  shell?: string
  /** Enables structured Git context, status UI, and isolated commits for AI-touched paths. */
  gitEnabled?: boolean
  /** OS-level sandbox configuration for subprocess and shell execution. */
  sandbox?: SandboxConfig
}

export const TASK_ID_PREFIXES: Record<TaskPriority, string> = {
  major: 'M',
  medium: 'D',
  minor: 'T',
}

export const MODE_LABELS: Record<AgentMode, string> = {
  vibe: 'Vibe',
  plan: 'Plan',
}

export const MODE_DESCRIPTIONS: Record<AgentMode, string> = {
  vibe: 'Fast execution — AI works from planning through implementation',
  plan: 'Plan first — review the approach before execution',
}

export const APPROVAL_POLICY_LABELS: Record<ApprovalPolicy, string> = {
  ask: 'Request approval',
  agent: 'Approve low risk',
  full: 'Full access',
}

export const APPROVAL_POLICY_DESCRIPTIONS: Record<ApprovalPolicy, string> = {
  ask: 'Ask before file changes, commands, MCP tools, and external actions.',
  agent: 'Continue with low-risk workspace actions and ask only when risk is detected.',
  full: 'Run without approval prompts or workspace restrictions; explicit deny rules remain active.',
}

export const CAPABILITY_PROFILE_LABELS: Record<CapabilityProfile, string> = {
  'read-only': 'Read only',
  'workspace-write': 'Workspace write',
  'danger-full-access': 'Danger: full access',
}

export const CAPABILITY_PROFILE_DESCRIPTIONS: Record<CapabilityProfile, string> = {
  'read-only': 'Read workspace files and execute inspection commands inside a read-only OS kernel sandbox.',
  'workspace-write': 'Read and write inside the workspace and execute commands inside an OS kernel sandbox; protected metadata and host paths remain blocked.',
  'danger-full-access': 'Allow unsandboxed host commands and external paths within the approval policy; explicit deny rules and protected safety checks remain active.',
}

export function normalizeApprovalPolicy(value: unknown, fallback: ApprovalPolicy = 'ask'): ApprovalPolicy {
  if (value === 'ask' || value === 'agent' || value === 'full') return value
  return fallback
}

export function normalizeCapabilityProfile(
  value: unknown,
  fallback: CapabilityProfile = 'workspace-write',
): CapabilityProfile {
  if (value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access') return value
  return fallback
}

export function resolveCapabilityProfileForApproval(
  approvalPolicy: ApprovalPolicy,
  capabilityProfile: unknown,
  fallback: CapabilityProfile = 'workspace-write',
): CapabilityProfile {
  if (approvalPolicy === 'full') return 'danger-full-access'
  return normalizeCapabilityProfile(capabilityProfile, fallback)
}

export function isTerminalStatus(status: TaskStatus): boolean {
  return status === 'completed' || status === 'failed'
}

export function generateTaskId(priority: TaskPriority): string {
  const prefix = TASK_ID_PREFIXES[priority]
  // Prefer crypto.randomUUID for collision resistance (≈ 5.3e36 combinations
  // vs. 2.8e12 for the previous 8-char base36 random). Fall back to
  // timestamp + random for environments where crypto is unavailable.
  let suffix: string
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    } else {
      suffix = `${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10)}`
    }
  } catch {
    suffix = `${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10)}`
  }
  return `${prefix}-${suffix}`
}

export function generateTurnId(): string {
  return `turn-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`
}

export function generateSessionId(): string {
  return `session-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`
}
