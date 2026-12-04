import type { AgentTool, AgentMode, ToolOutputSource } from './agentTypes'

export * from './execPolicyTypes'

export interface ToolOutputSourceRef extends ToolOutputSource {
  spillPath?: string
  truncated?: boolean
}

declare module './agentTypes' {
  interface ToolOutputSource {
    spillPath?: string
    truncated?: boolean
  }
}

declare module './toolAccess' {
  interface ToolPermissionContext {
    workspaceTrusted?: boolean
    userExecPolicyPath?: string
  }
}

export interface EnhancedToolDef extends AgentTool {
  maxResultSizeChars?: number
  isConcurrencySafeFor?: (input: Record<string, unknown>) => boolean
}

export interface ToolContext {
  workspacePath: string
  mode: AgentMode
  abortSignal?: AbortSignal
}

export type PermissionVerdict = 'allow' | 'deny' | 'ask'

export interface PermissionRule {
  toolPattern: string
  argMatcher?: (args: Record<string, unknown>) => boolean
  verdict: PermissionVerdict
  reason?: string
  source: 'builtin' | 'project' | 'user' | 'session'
}

export interface PermissionCheckResult {
  verdict: PermissionVerdict
  rule?: PermissionRule
  reason?: string
  decisionId?: string
  requiresUnsandboxed?: boolean
  bypassImmune?: boolean
  protectedTarget?: string
}
