export type ExecPolicyDecision = 'allow' | 'ask' | 'deny'

export type ExecPolicyPatternToken = string | string[]

export interface ExecPolicyCommandRule {
  id?: string
  /** Command argv prefix tokens; each slot is an exact token, '*' glob, or string[] alternatives (e.g. ["git", ["status", "diff", "log"]]). */
  pattern: ExecPolicyPatternToken[]
  decision: ExecPolicyDecision
  justification?: string
  /** Optional positive command examples validated at load time! */
  match?: string[]
  /** Optional negative command examples validated at load time! */
  notMatch?: string[]
}

export interface ExecPolicyNetworkRule {
  host: string
  decision: 'allow' | 'deny'
  justification?: string
}

export interface ExecPolicyDocument {
  version: 1
  rules: ExecPolicyCommandRule[]
  networkRules?: ExecPolicyNetworkRule[]
}

export type ExecPolicyScope = 'user' | 'workspace'

export type ExecPolicyDiagnosticCode =
  | 'EXECPOLICY_INVALID_DOCUMENT'
  | 'EXECPOLICY_INVALID_RULE'
  | 'EXECPOLICY_BANNED_BROAD_ALLOW'
  | 'EXECPOLICY_UNTRUSTED_WORKSPACE_ALLOW'
  | 'EXECPOLICY_SELF_TEST_FAILED'

export interface ExecPolicyDiagnostic {
  code: ExecPolicyDiagnosticCode
  scope: ExecPolicyScope
  ruleIndex: number
  ruleId?: string
  message: string
  failedExample?: string
}

export interface ExecPolicyMatchedRule {
  rule: ExecPolicyCommandRule
  scope: ExecPolicyScope
  ruleIndex: number
}

export interface ExecPolicyEvaluationResult {
  decision: ExecPolicyDecision | null
  matchedRules: ExecPolicyMatchedRule[]
  reason?: string
}
