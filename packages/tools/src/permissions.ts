import type { ApprovalPolicy, CapabilityProfile } from '@fluxos/contracts/agentTypes'
import { browserPermissionGrantGroup, browserToolNeedsApproval } from '@fluxos/contracts/browserToolPresentation'
import { canExecuteUnsandboxed, DEFAULT_SANDBOX_CONFIG, normalizeSandboxConfig } from '@fluxos/contracts/sandboxTypes'
import type { ToolPermissionContext } from '@fluxos/contracts/toolAccess'
import { computerPermissionGrantGroup, computerToolApprovalLevel } from '@fluxos/contracts/computerToolPresentation'
import type {
  ExecPolicyCommandRule,
  ExecPolicyDiagnostic,
  ExecPolicyPatternToken,
  ExecPolicyScope,
  PermissionCheckResult,
  PermissionRule,
} from '@fluxos/contracts/toolTypes'
import { hasDangerousExecEnvOverride } from '@fluxos/platform/envScrubber'
import { createHash } from 'node:crypto'
import {
  defaultUserExecPolicyPath,
  defaultWorkspaceExecPolicyPath,
  deriveSafeCommandPrefix,
  ExecPolicyEngine,
  saveUserExecPolicyRule,
  statExecPolicyFileSnapshot,
  type CachedExecPolicySnapshot,
} from './execPolicy'
import { analyzeShellCommandSecurity } from './shellSecurity'

export * from './execPolicy'
export * from './gitCommitGate'

const SESSION_GRANT_GROUPS = new Map<string, string>([
  ['write_file', 'file-write'],
  ['replace_file', 'file-write'],
  ['edit_file', 'file-write'],
  ['multi_edit', 'file-write'],
  ['apply_patch', 'file-write'],
])

export const PROTECTED_FILE_TOOL_PATH_RE =
  /(?:^|[\\/])(?:\.git|\.hg|\.svn|\.claude|\.codex|\.agents|\.husky|\.githooks|\.direnv|\.vscode|\.idea|\.ssh|\.gnupg|\.aws)(?:$|[\\/])|(?:^|[\\/])\.fluxagent[\\/](?:settings(?:\.local)?\.json|hooks\.json|hooks|rules|agents|skills|plugins)(?:$|[\\/])|(?:^|[\\/])(?:\.gitconfig|\.gitmodules|\.bashrc|\.bash_profile|\.bash_login|\.bash_aliases|\.zshrc|\.zprofile|\.zshenv|\.zlogin|\.zlogout|\.profile|\.envrc|\.npmrc|\.yarnrc\.yml|\.mcp\.json|connections\.secrets\.json)$/i

const SENSITIVE_READ_TOOL_PATH_RE =
  /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.kube)(?:$|[\\/])|(?:^|[\\/])(?:connections\.secrets\.json|id_rsa|id_ed25519|\.netrc)$/i

function extractTargetPathFromArgs(args: Record<string, unknown>): string {
  for (const key of ['path', 'file_path', 'filePath', 'target_file', 'destination']) {
    if (typeof args[key] === 'string' && (args[key] as string).trim()) {
      return (args[key] as string).trim()
    }
  }
  return ''
}

interface WatchedPolicyFileCache {
  path: string
  snapshot: CachedExecPolicySnapshot
  workspaceTrusted?: boolean
}

export interface PermissionPipelineOptions {
  workspaceTrusted?: boolean
  userExecPolicyPath?: string
  execPolicyEngine?: ExecPolicyEngine
}

// ─── Permission Pipeline ────────────────────────────────────────────────────

export class PermissionPipeline {
  private rules: PermissionRule[] = []
  private sessionGrants = new Map<string, number>()
  private runGrants = new Map<string, number>()
  private decisionSequence = 0
  private execPolicyEngine: ExecPolicyEngine
  private hasInMemoryUserExecPolicy = false
  private hasInMemoryWorkspaceExecPolicy = false
  private workspaceTrusted: boolean
  private userExecPolicyPath?: string
  private watchedUserFile?: WatchedPolicyFileCache
  private watchedWorkspaceFile?: WatchedPolicyFileCache

  constructor(
    private approvalPolicy: ApprovalPolicy = 'agent',
    options: PermissionPipelineOptions = {},
  ) {
    this.workspaceTrusted = options.workspaceTrusted === true
    this.userExecPolicyPath = options.userExecPolicyPath
    this.execPolicyEngine = options.execPolicyEngine ?? new ExecPolicyEngine()
    if (options.execPolicyEngine) {
      this.hasInMemoryUserExecPolicy = true
      this.hasInMemoryWorkspaceExecPolicy = true
    }
  }

  setApprovalPolicy(policy: ApprovalPolicy): void {
    this.approvalPolicy = policy
  }

  getApprovalPolicy(): ApprovalPolicy {
    return this.approvalPolicy
  }

  setWorkspaceTrusted(trusted: boolean): void {
    this.workspaceTrusted = trusted
  }

  isWorkspaceTrusted(): boolean {
    return this.workspaceTrusted
  }

  setUserExecPolicyPath(filePath: string | undefined): void {
    this.userExecPolicyPath = filePath
    this.watchedUserFile = undefined
    this.hasInMemoryUserExecPolicy = false
  }

  getExecPolicyEngine(): ExecPolicyEngine {
    return this.execPolicyEngine
  }

  setExecPolicyEngine(engine: ExecPolicyEngine): void {
    this.execPolicyEngine = engine
    this.hasInMemoryUserExecPolicy = true
    this.hasInMemoryWorkspaceExecPolicy = true
  }

  loadExecPolicyDocument(
    doc: unknown,
    options: { scope: ExecPolicyScope; workspaceTrusted?: boolean; platform?: NodeJS.Platform },
  ): ExecPolicyDiagnostic[] {
    if (options.scope === 'user') {
      this.hasInMemoryUserExecPolicy = true
    } else {
      this.hasInMemoryWorkspaceExecPolicy = true
      if (options.workspaceTrusted !== undefined) {
        this.workspaceTrusted = options.workspaceTrusted
      }
    }
    return this.execPolicyEngine.loadDocument(doc, {
      scope: options.scope,
      workspaceTrusted: options.workspaceTrusted ?? this.workspaceTrusted,
      platform: options.platform,
    })
  }

  grantCommandPrefix(
    pattern: ExecPolicyPatternToken[],
    options: { justification?: string; persist?: boolean; rulesPath?: string } = {},
  ): ExecPolicyCommandRule {
    const rule: ExecPolicyCommandRule = {
      pattern,
      decision: 'allow',
      ...(options.justification ? { justification: options.justification } : {}),
    }
    if (options.persist !== false) {
      const targetPath = options.rulesPath ?? this.userExecPolicyPath ?? defaultUserExecPolicyPath()
      saveUserExecPolicyRule(targetPath, rule)
      this.userExecPolicyPath = targetPath
      this.hasInMemoryUserExecPolicy = false
      this.watchedUserFile = undefined
      this.execPolicyEngine.loadFromFile(targetPath, { scope: 'user', workspaceTrusted: true })
    } else {
      this.hasInMemoryUserExecPolicy = true
      this.execPolicyEngine.addUserRule(rule)
    }
    return rule
  }

  grantCommandAlways(
    command: string,
    options: { justification?: string; persist?: boolean; rulesPath?: string } = {},
  ): ExecPolicyCommandRule | null {
    const safePrefix = deriveSafeCommandPrefix(command)
    if (!safePrefix) return null
    return this.grantCommandPrefix(safePrefix, options)
  }

  private syncDiskExecPolicy(context: ToolPermissionContext, effectiveTrusted: boolean): void {
    const userPath = context.userExecPolicyPath ?? this.userExecPolicyPath ?? defaultUserExecPolicyPath()
    if (!this.hasInMemoryUserExecPolicy && userPath) {
      const snap = statExecPolicyFileSnapshot(userPath)
      const unchanged = this.watchedUserFile
        && this.watchedUserFile.path === userPath
        && this.watchedUserFile.snapshot.exists === snap.exists
        && this.watchedUserFile.snapshot.mtimeMs === snap.mtimeMs
      if (!unchanged) {
        if (snap.exists || this.watchedUserFile?.snapshot.exists) {
          this.execPolicyEngine.loadFromFile(userPath, { scope: 'user', workspaceTrusted: true })
        }
        this.watchedUserFile = { path: userPath, snapshot: snap }
      }
    }

    if (!this.hasInMemoryWorkspaceExecPolicy && context.workspacePath) {
      const wsPath = defaultWorkspaceExecPolicyPath(context.workspacePath)
      const snap = statExecPolicyFileSnapshot(wsPath)
      const unchanged = this.watchedWorkspaceFile
        && this.watchedWorkspaceFile.path === wsPath
        && this.watchedWorkspaceFile.snapshot.exists === snap.exists
        && this.watchedWorkspaceFile.snapshot.mtimeMs === snap.mtimeMs
        && this.watchedWorkspaceFile.workspaceTrusted === effectiveTrusted
      if (!unchanged) {
        if (snap.exists || this.watchedWorkspaceFile?.snapshot.exists) {
          this.execPolicyEngine.loadFromFile(wsPath, {
            scope: 'workspace',
            workspaceTrusted: effectiveTrusted,
          })
        }
        this.watchedWorkspaceFile = {
          path: wsPath,
          snapshot: snap,
          workspaceTrusted: effectiveTrusted,
        }
      }
    }
  }

  getExplicitDeny(toolName: string, args: Record<string, unknown>): PermissionCheckResult | undefined {
    const rule = this.rules.find(candidate => candidate.verdict === 'deny' && this.matchesRule(candidate, toolName, args))
    return rule ? { verdict: 'deny', rule, reason: rule.reason, bypassImmune: true } : undefined
  }

  check(toolName: string, args: Record<string, unknown>, context: ToolPermissionContext = {}): PermissionCheckResult {
    const decide = (result: PermissionCheckResult): PermissionCheckResult => ({
      ...result,
      decisionId: `policy_${Date.now().toString(36)}_${(++this.decisionSequence).toString(36)}`,
    })

    // 1. Explicit deny rules always win (immune to grants and `full` mode)
    const explicitDeny = this.getExplicitDeny(toolName, args)
    if (explicitDeny) return decide(explicitDeny)

    const sandboxConfig = normalizeSandboxConfig(context.sandbox ?? DEFAULT_SANDBOX_CONFIG)
    const capabilityProfile: CapabilityProfile = context.capabilityProfile
      ?? (this.approvalPolicy === 'full' ? 'danger-full-access' : 'workspace-write')
    const isCommandTool = toolName === 'run_command'
      || toolName === 'start_background_command'
      || toolName === 'write_terminal'

    const cmdText = isCommandTool ? this.commandText(args) : ''
    const effectiveWorkspaceTrusted = context.workspaceTrusted ?? this.workspaceTrusted

    // 2. Shell/Terminal command AST & dual-view de-obfuscated analysis (runs BEFORE grants!)
    const commandAnalysis = isCommandTool
      ? analyzeShellCommandSecurity(cmdText, { excludedCommands: sandboxConfig.excludedCommands })
      : null

    if (commandAnalysis?.verdict === 'deny') {
      return decide({
        verdict: 'deny',
        reason: commandAnalysis.reason || 'Blocked by kernel command safety policy',
        bypassImmune: true,
      })
    }

    // 2b. Declarative ExecPolicy evaluation (`deny` overrides grants and `full` mode!)
    let execPolicyEval: ReturnType<ExecPolicyEngine['evaluate']> | null = null
    if (isCommandTool && cmdText) {
      this.syncDiskExecPolicy(context, effectiveWorkspaceTrusted)
      execPolicyEval = this.execPolicyEngine.evaluate(cmdText, {
        workspaceTrusted: effectiveWorkspaceTrusted,
      })
      if (execPolicyEval.decision === 'deny') {
        return decide({
          verdict: 'deny',
          reason: execPolicyEval.reason || 'Blocked by declarative ExecPolicy rule',
          bypassImmune: true,
        })
      }
    }

    // 3. Computer Use safety contract (runs BEFORE grants!)
    const computerApprovalLevel = context.trustedHostTool ? computerToolApprovalLevel(toolCallName(toolName), args) : null
    if (computerApprovalLevel === 'deny') {
      return decide({ verdict: 'deny', reason: 'Computer action is blocked by the built-in safety policy', bypassImmune: true })
    }
    if (computerApprovalLevel === 'always') {
      return decide({ verdict: 'ask', reason: 'High-impact computer actions require confirmation every time', bypassImmune: true })
    }
    if (computerApprovalLevel === 'none') {
      return decide({ verdict: 'allow' })
    }
    if (computerApprovalLevel === 'policy') {
      return decide({ verdict: 'ask', reason: 'Computer actions require a fresh one-time approval before changing an application', bypassImmune: true })
    }

    // 4. Trusted host read-only tools (browser observations, VPS read_file / list_directory)
    if (context.trustedHostTool && browserToolNeedsApproval(toolName) === false) {
      return decide({ verdict: 'allow' })
    }
    if (context.trustedHostTool && context.isReadOnly === true) {
      return decide({ verdict: 'allow' })
    }

    // 5. Protected path & credential safety checks (bypass-immune to blanket group:file-write grants!)
    const targetPath = extractTargetPathFromArgs(args)
    if (targetPath) {
      const isReadTool = toolName === 'read_file' || toolName === 'read_file_range' || toolName === 'read_file_bytes'
      if (isReadTool && SENSITIVE_READ_TOOL_PATH_RE.test(targetPath)) {
        return decide({
          verdict: 'deny',
          reason: `Sensitive credential path "${targetPath}" is protected by kernel safety policy`,
          bypassImmune: true,
          protectedTarget: targetPath,
        })
      }

      const isWriteOrDeleteTool = SESSION_GRANT_GROUPS.has(toolName) || toolName === 'delete_file'
      if (isWriteOrDeleteTool && PROTECTED_FILE_TOOL_PATH_RE.test(targetPath)) {
        if (!this.hasExactGrant(toolName, args, context)) {
          return decide({
            verdict: 'ask',
            reason: `Protected configuration or VCS path "${targetPath}" requires explicit confirmation`,
            bypassImmune: true,
            protectedTarget: targetPath,
          })
        }
      }
    }

    // 6. Command-specific security & sandbox escalation gates (evaluated BEFORE generic grants & ExecPolicy allow!)
    if (isCommandTool && commandAnalysis) {
      const wantsUnsandboxed = args.unsandboxed === true
        || Boolean(commandAnalysis.matchedExcludedCommand)
      if (wantsUnsandboxed && !canExecuteUnsandboxed(sandboxConfig)) {
        return decide({
          verdict: 'deny',
          reason: sandboxConfig.filesystem.denyRead.length > 0
            ? 'Unsandboxed execution is prohibited while sandbox.filesystem.denyRead rules are active'
            : 'Unsandboxed command execution is disabled by sandbox policy',
          bypassImmune: true,
        })
      }

      if (this.approvalPolicy !== 'full' && (toolName === 'run_command' || toolName === 'start_background_command') && hasDangerousExecEnvOverride(args.env)) {
        if (!this.hasExactGrant(toolName, args, context)) {
          return decide({
            verdict: 'ask',
            reason: 'Environment override alters interpreter, dynamic loader, shell, or Git execution hooks',
            bypassImmune: true,
          })
        }
      }

      if (wantsUnsandboxed && this.approvalPolicy !== 'full') {
        if (!this.hasExactGrant(toolName, args, context)) {
          const detail = commandAnalysis.matchedExcludedCommand
            ? `Command "${commandAnalysis.matchedExcludedCommand}" is excluded from OS sandboxing and requires host execution approval`
            : 'Command requested unsandboxed host execution'
          return decide({
            verdict: 'ask',
            reason: detail,
            requiresUnsandboxed: true,
            bypassImmune: true,
          })
        }
      }

      if (commandAnalysis.touchesProtectedPath && this.approvalPolicy !== 'full') {
        if (!this.hasExactGrant(toolName, args, context)) {
          return decide({
            verdict: 'ask',
            reason: commandAnalysis.reason || 'Command mutates a protected configuration or VCS path',
            bypassImmune: true,
            protectedTarget: commandAnalysis.touchesProtectedPath,
          })
        }
      }

      // Declarative ExecPolicy `ask` / `allow` (NEVER overrides protected paths, unsandboxed escalation, or dangerous env!)
      if (execPolicyEval?.decision === 'ask' && this.approvalPolicy !== 'full') {
        if (!this.hasExactGrant(toolName, args, context)) {
          return decide({
            verdict: 'ask',
            reason: execPolicyEval.reason || 'Confirmation required by declarative ExecPolicy rule',
            ...(wantsUnsandboxed ? { requiresUnsandboxed: true } : {}),
          })
        }
      }

      if (
        execPolicyEval?.decision === 'allow'
        && !commandAnalysis.misparsingSuspected
        && !commandAnalysis.hasDangerousEnv
        && !commandAnalysis.touchesProtectedPath
      ) {
        return decide({
          verdict: 'allow',
          reason: execPolicyEval.reason || 'Allowed by declarative ExecPolicy rule',
        })
      }

      if (commandAnalysis.verdict === 'ask' && this.approvalPolicy !== 'full') {
        const patternGranted = Boolean(
          commandAnalysis.patternKey
          && !commandAnalysis.misparsingSuspected
          && this.sessionGrants.has(`run_command:pattern:${commandAnalysis.patternKey}`),
        )
        if (!patternGranted && !this.hasExactGrant(toolName, args, context)) {
          return decide({
            verdict: 'ask',
            reason: commandAnalysis.reason || 'High-risk shell command requires confirmation',
            ...(wantsUnsandboxed ? { requiresUnsandboxed: true } : {}),
          })
        }
      }
    }

    // 7. Scoped Session & Run Grants (exact fingerprint or safe group)
    if (this.hasSessionGrant(toolName, args, context)) {
      return decide({ verdict: 'allow', reason: 'Previously approved this session' })
    }

    if (this.hasRunGrant(toolName, args, context)) {
      return decide({ verdict: 'allow', reason: 'Previously approved for this run' })
    }

    // 8. MCP & Structured Git Guardrails
    if (toolName.includes('__') && this.approvalPolicy !== 'full') {
      return decide({ verdict: 'ask', reason: 'MCP tools require explicit approval before sharing data or taking action' })
    }

    if (toolName === 'git_push' && this.approvalPolicy !== 'full') {
      return decide({ verdict: 'ask', reason: 'External action: pushes local commits to a remote repository' })
    }

    if (toolName === 'git_commit' && !Array.isArray(args.paths) && this.approvalPolicy !== 'full') {
      return decide({ verdict: 'ask', reason: 'Repository state change: committing the current index may include user-staged files' })
    }

    if ((toolName === 'git_restore' || toolName === 'git_revert') && this.approvalPolicy !== 'full') {
      return decide({ verdict: 'ask', reason: 'Repository recovery operation: confirm the selected Git revision and paths' })
    }

    if (toolName === 'delete_file' && args.recursive === true && this.approvalPolicy !== 'full') {
      return decide({ verdict: 'ask', reason: 'Recursive directory deletion requires confirmation' })
    }

    // 9. Custom Rules
    for (const rule of this.rules) {
      if (this.matchesRule(rule, toolName, args)) {
        if (this.approvalPolicy === 'full' && rule.verdict === 'ask') continue
        return decide({ verdict: rule.verdict, rule, reason: rule.reason })
      }
    }

    // 10. Mode-Based Decision (Sandbox-Aware!)
    if (this.approvalPolicy === 'ask' && this.requiresApproval(toolName)) {
      return decide({ verdict: 'ask', reason: 'Request approval mode: confirm file changes, commands, and external actions' })
    }

    if (this.approvalPolicy === 'agent' && isCommandTool) {
      const sandboxActive = sandboxConfig.enabled
        && capabilityProfile !== 'danger-full-access'
        && (context.sandboxAvailable ?? true)
      if (!sandboxActive && !commandAnalysis?.isReadOnly) {
        return decide({
          verdict: 'ask',
          reason: 'Unsandboxed host command execution requires confirmation in Approve low risk mode',
          requiresUnsandboxed: true,
        })
      }
      if (sandboxActive && !sandboxConfig.autoAllowSandboxedCommands && !commandAnalysis?.isReadOnly) {
        return decide({
          verdict: 'ask',
          reason: 'Sandboxed command auto-approval is disabled in settings',
        })
      }
    }

    if (this.approvalPolicy === 'agent' && toolName === 'create_terminal') {
      const sandboxActive = sandboxConfig.enabled
        && capabilityProfile !== 'danger-full-access'
        && (context.sandboxAvailable ?? true)
      if (!sandboxActive) {
        return decide({
          verdict: 'ask',
          reason: 'Creating an unsandboxed host terminal requires confirmation',
          requiresUnsandboxed: true,
        })
      }
    }

    return decide({ verdict: 'allow' })
  }

  grantSession(toolName: string, args: Record<string, unknown>, context: ToolPermissionContext = {}): void {
    const computerApprovalLevel = context.trustedHostTool ? computerToolApprovalLevel(toolName, args) : null
    const targetPath = extractTargetPathFromArgs(args)
    const isProtectedTarget = Boolean(targetPath && PROTECTED_FILE_TOOL_PATH_RE.test(targetPath))
    const group = isProtectedTarget ? undefined : permissionGrantGroup(toolName, args, context)
    if (computerApprovalLevel !== null && (computerApprovalLevel !== 'policy' || !group)) return
    if (group) {
      this.sessionGrants.set(`group:${group}`, Date.now())
      return
    }
    this.sessionGrants.set(this.grantKey(toolName, args, context), Date.now())
  }

  grantRun(toolName: string, args: Record<string, unknown>, context: ToolPermissionContext = {}): void {
    const computerApprovalLevel = context.trustedHostTool ? computerToolApprovalLevel(toolName, args) : null
    const targetPath = extractTargetPathFromArgs(args)
    const isProtectedTarget = Boolean(targetPath && PROTECTED_FILE_TOOL_PATH_RE.test(targetPath))
    const group = isProtectedTarget ? undefined : permissionGrantGroup(toolName, args, context)
    if (computerApprovalLevel !== null && (computerApprovalLevel !== 'policy' || !group)) return
    if (group) {
      this.runGrants.set(`group:${group}`, Date.now())
      return
    }
    this.runGrants.set(this.grantKey(toolName, args, context), Date.now())
  }

  grantCommandPattern(pattern: string): void {
    this.sessionGrants.set(`run_command:pattern:${pattern}`, Date.now())
  }

  loadRules(rules: PermissionRule[]): void {
    this.rules.push(...rules)
    this.rules.sort((a, b) => this.sourcePriority(a.source) - this.sourcePriority(b.source))
  }

  clearSessionGrants(): void {
    this.sessionGrants.clear()
  }

  clearRunGrants(): void {
    this.runGrants.clear()
  }

  private requiresApproval(toolName: string): boolean {
    if (toolName.includes('__')) return true
    return [
      'write_file',
      'replace_file',
      'edit_file',
      'multi_edit',
      'apply_patch',
      'delete_file',
      'remember',
      'forget',
      'run_command',
      'start_background_command',
      'create_terminal',
      'write_terminal',
      'kill_terminal',
      'cancel_agent',
      'detach_agent',
      'git_restore',
      'git_revert',
      'git_stage',
      'git_commit',
      'git_create_branch',
      'git_switch_branch',
      'git_stash',
      'git_push',
    ].includes(toolName)
  }

  private hasExactGrant(toolName: string, args: Record<string, unknown>, context: ToolPermissionContext): boolean {
    const key = this.grantKey(toolName, args, context)
    return this.sessionGrants.has(key) || this.runGrants.has(key)
  }

  private hasSessionGrant(toolName: string, args: Record<string, unknown>, context: ToolPermissionContext): boolean {
    const computerApprovalLevel = context.trustedHostTool ? computerToolApprovalLevel(toolName, args) : null
    const group = permissionGrantGroup(toolName, args, context)
    if (computerApprovalLevel !== null) {
      return computerApprovalLevel === 'policy' && Boolean(group && this.sessionGrants.has(`group:${group}`))
    }
    if (group && this.sessionGrants.has(`group:${group}`)) return true
    return this.sessionGrants.has(this.grantKey(toolName, args, context))
  }

  private hasRunGrant(toolName: string, args: Record<string, unknown>, context: ToolPermissionContext): boolean {
    const computerApprovalLevel = context.trustedHostTool ? computerToolApprovalLevel(toolName, args) : null
    const group = permissionGrantGroup(toolName, args, context)
    if (computerApprovalLevel !== null) {
      return computerApprovalLevel === 'policy' && Boolean(group && this.runGrants.has(`group:${group}`))
    }
    if (group && this.runGrants.has(`group:${group}`)) return true
    return this.runGrants.has(this.grantKey(toolName, args, context))
  }

  private grantKey(toolName: string, args: Record<string, unknown>, context: ToolPermissionContext): string {
    const source = toolName.includes('__') ? context.trustedHostTool ? 'host:' : 'external:' : ''
    return `${source}${toolName}:${this.computeFingerprint(toolName, args)}`
  }

  private computeFingerprint(toolName: string, args: Record<string, unknown>): string {
    if (toolName === 'run_command' || toolName === 'start_background_command') {
      return createHash('sha256').update(stableSerialize({
        command: (args.command as string || '').trim(),
        cwd: typeof args.cwd === 'string' ? args.cwd.trim() : '',
        env: args.env ?? null,
        unsandboxed: args.unsandboxed === true,
      })).digest('hex')
    }
    if (toolName === 'delete_file') {
      return createHash('sha256').update(stableSerialize({
        path: args.path as string || '',
        recursive: args.recursive === true,
      })).digest('hex')
    }
    return createHash('sha256').update(stableSerialize(args)).digest('hex')
  }

  private commandText(args: Record<string, unknown>): string {
    const value = typeof args.command === 'string'
      ? args.command
      : typeof args.data === 'string'
        ? args.data
        : ''
    return value.trim()
  }

  private matchesRule(rule: PermissionRule, toolName: string, args: Record<string, unknown>): boolean {
    if (rule.toolPattern.includes('*')) {
      const regex = new RegExp('^' + rule.toolPattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
      if (!regex.test(toolName)) return false
    } else if (rule.toolPattern !== toolName) {
      return false
    }

    if (rule.argMatcher && !rule.argMatcher(args)) return false
    return true
  }

  private sourcePriority(source: PermissionRule['source']): number {
    switch (source) {
      case 'builtin': return 0
      case 'project': return 1
      case 'user': return 2
      case 'session': return 3
    }
  }
}

function toolCallName(name: string): string {
  return name
}

function permissionGrantGroup(toolName: string, args: Record<string, unknown>, context: ToolPermissionContext): string | undefined {
  return (context.trustedHostTool ? computerPermissionGrantGroup(toolName, args) || browserPermissionGrantGroup(toolName) : undefined)
    || SESSION_GRANT_GROUPS.get(toolName)
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableSerialize(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? String(value)
}

export function createDefaultPipeline(
  policy?: ApprovalPolicy,
  options?: PermissionPipelineOptions,
): PermissionPipeline {
  return new PermissionPipeline(policy, options)
}
