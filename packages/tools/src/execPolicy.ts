import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  ExecPolicyCommandRule,
  ExecPolicyDecision,
  ExecPolicyDiagnostic,
  ExecPolicyDocument,
  ExecPolicyEvaluationResult,
  ExecPolicyMatchedRule,
  ExecPolicyNetworkRule,
  ExecPolicyPatternToken,
  ExecPolicyScope,
} from '@fluxos/contracts/toolTypes'
import { getActiveProfilePaths } from '@fluxos/platform/profilePaths'
import {
  analyzeShellCommandSecurity,
  parseBashAst,
  parsePowerShellAst,
  type ExtractedShellCommand,
} from './shellSecurity'

export const BANNED_BROAD_ALLOW_PREFIXES = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
  'cmd',
  'cmd.exe',
  'env',
  'sudo',
  'su',
  'doas',
  'pkexec',
  'xargs',
  'find',
  'fd',
  'fdfind',
  'rm',
  'remove-item',
  'ri',
  'del',
  'erase',
  'rmdir',
  'rd',
  'dd',
  'curl',
  'wget',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'python',
  'python2',
  'python3',
  'node',
  'nodejs',
  'bun',
  'tsx',
  'deno',
  'perl',
  'ruby',
  'php',
  'lua',
  'luajit',
  'rscript',
  'osascript',
  'git',
  'docker',
  'podman',
  'kubectl',
  'npm',
  'pnpm',
  'yarn',
  'npx',
  'bunx',
  'pnpx',
  'eval',
  'exec',
  'source',
  'command',
  'builtin',
  'noglob',
  'nocorrect',
  'nohup',
  'timeout',
  'nice',
  'stdbuf',
  'kill',
  'pkill',
  'killall',
])

const ALWAYS_UNSAFE_ALLOW_HEADS = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
  'cmd',
  'cmd.exe',
  'sudo',
  'su',
  'doas',
  'pkexec',
  'eval',
  'exec',
  'source',
  'rm',
  'remove-item',
  'ri',
  'del',
  'erase',
  'rmdir',
  'rd',
  'dd',
  'kill',
  'pkill',
  'killall',
])

const SUBCOMMAND_ARITY_TWO_FAMILIES = new Set([
  'git',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'cargo',
  'go',
  'rustup',
  'uv',
  'pip',
  'pip3',
  'poetry',
  'docker',
  'podman',
  'kubectl',
  'helm',
  'terraform',
  'gh',
  'glab',
  'brew',
  'deno',
  'npx',
  'bunx',
  'pnpx',
])

const SUBCOMMAND_ARITY_THREE_SECOND_TOKENS = new Map<string, ReadonlySet<string>>([
  ['npm', new Set(['run', 'exec'])],
  ['pnpm', new Set(['run', 'exec', 'dlx'])],
  ['yarn', new Set(['run', 'dlx'])],
  ['bun', new Set(['run', 'x'])],
  ['uv', new Set(['run', 'tool'])],
  ['cargo', new Set(['run'])],
  ['docker', new Set(['compose', 'container', 'image', 'volume', 'network'])],
  ['kubectl', new Set(['rollout', 'config'])],
  ['git', new Set(['remote', 'submodule', 'worktree', 'stash'])],
])

export class ExecPolicyValidationError extends Error {
  readonly code = 'EXECPOLICY_VALIDATION_ERROR'

  constructor(
    message: string,
    readonly diagnostics: readonly ExecPolicyDiagnostic[] = [],
  ) {
    super(message)
    this.name = 'ExecPolicyValidationError'
  }
}

function normalizeBinaryToken(token: string): string {
  return token.replace(/^.*[\\/]/, '').toLowerCase()
}

function slotToAlternatives(slot: ExecPolicyPatternToken): string[] {
  return Array.isArray(slot) ? slot : [slot]
}

function isWildcardOnlyToken(token: string): boolean {
  const t = token.trim()
  return !t || /^\*+$/.test(t)
}

function isWildcardSlot(slot: ExecPolicyPatternToken): boolean {
  const alts = slotToAlternatives(slot)
  return alts.length === 0 || alts.some(isWildcardOnlyToken)
}

/**
 * Checks if an `allow` pattern is an overly broad prefix (`["bash"]`, `["python3"]`, `["git"]`, `["git", "*"]`,
 * `["python3", "-c"]`, `["node", "-e"]`, `["sudo", ...]`, etc.).
 */
export function isBannedBroadAllowPattern(pattern: readonly ExecPolicyPatternToken[]): string | null {
  if (!Array.isArray(pattern) || pattern.length === 0) {
    return 'Empty command pattern cannot be used in an allow rule'
  }

  const headAlts = slotToAlternatives(pattern[0]!)
  if (headAlts.length === 0) {
    return 'Command pattern slot 0 cannot be empty'
  }

  for (const rawHead of headAlts) {
    if (rawHead.includes('*')) {
      return `Wildcard command binary "${rawHead}" is prohibited in allow rules`
    }
    const bin = normalizeBinaryToken(rawHead)
    const isBannedBin = BANNED_BROAD_ALLOW_PREFIXES.has(bin) || /^python\d+(?:\.\d+)?$/.test(bin)

    const hasConcreteNonWildcardFollowup = pattern.slice(1).some(slot => !isWildcardSlot(slot))
    if (isBannedBin && !hasConcreteNonWildcardFollowup) {
      return `Broad single-binary allow prefix "${rawHead}" is prohibited; specify an explicit safe subcommand`
    }

    if (
      ['sudo', 'su', 'doas', 'pkexec', 'eval', 'source', 'exec'].includes(bin)
      && pattern.length <= 2
      && (pattern.length === 1 || isWildcardSlot(pattern[1]!))
    ) {
      return `Privilege or eval invoker "${rawHead}" cannot be broadly allowed`
    }

    // Reject shell `-c` / interpreter `-e` / `-c` without an exact concrete payload argument
    if (pattern.length >= 2) {
      const secondAlts = slotToAlternatives(pattern[1]!).map(s => s.toLowerCase())
      const hasConcreteThird = pattern.length >= 3 && !isWildcardSlot(pattern[2]!)
      if (
        ['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe'].includes(bin)
        && secondAlts.some(s => /^-[a-z]*c[a-z]*$/.test(s) || s === '/c' || s === '-command' || s.startsWith('-enc'))
        && !hasConcreteThird
      ) {
        return `Broad shell inline script prefix "${rawHead} ${secondAlts[0]}" is prohibited`
      }

      if (
        (/^python(?:\d+(?:\.\d+)?)?$/.test(bin) || ['node', 'nodejs', 'bun', 'tsx', 'deno', 'perl', 'ruby', 'php', 'lua', 'luajit', 'rscript', 'osascript'].includes(bin))
        && secondAlts.some(s => ['-c', '-e', '-p', '--eval', '--print', 'eval', '-r', '--run'].includes(s))
        && !hasConcreteThird
      ) {
        return `Broad inline interpreter eval prefix "${rawHead} ${secondAlts[0]}" is prohibited`
      }
    }
  }

  return null
}

function matchesSingleTokenPattern(patternToken: string, actual: string): boolean {
  if (patternToken === '*') return true
  if (patternToken.includes('*')) {
    const regexSource = '^' + patternToken
      .split('*')
      .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*') + '$'
    return new RegExp(regexSource).test(actual)
  }
  return patternToken === actual
}

function matchesFirstTokenSlot(
  slot: ExecPolicyPatternToken,
  actualToken0: string,
  decision: ExecPolicyDecision,
): boolean {
  const isWorkspaceRelativeBin = actualToken0.startsWith('./')
    || actualToken0.startsWith('../')
    || actualToken0.startsWith('.\\')
    || actualToken0.startsWith('..\\')

  for (const candidate of slotToAlternatives(slot)) {
    const candidateHasPath = candidate.includes('/') || candidate.includes('\\')
    if (candidateHasPath) {
      if (matchesSingleTokenPattern(candidate, actualToken0)) return true
      continue
    }
    // Prevent `./git` in an untrusted directory from matching an `allow` rule for `"git"`
    if (decision === 'allow' && isWorkspaceRelativeBin) {
      continue
    }
    const actualBase = actualToken0.replace(/^.*[\\/]/, '')
    if (matchesSingleTokenPattern(candidate, actualBase)) return true
  }
  return false
}

export function matchArgvAgainstPattern(
  argv: readonly string[],
  pattern: readonly ExecPolicyPatternToken[],
  decision: ExecPolicyDecision,
): boolean {
  if (pattern.length === 0 || argv.length < pattern.length) return false
  if (!matchesFirstTokenSlot(pattern[0]!, argv[0]!, decision)) return false

  for (let i = 1; i < pattern.length; i += 1) {
    const slot = pattern[i]!
    const actual = argv[i]!
    const alts = slotToAlternatives(slot)
    if (!alts.some(pat => matchesSingleTokenPattern(pat, actual))) {
      return false
    }
  }
  return true
}

function extractRuleEvaluationView(command: string, platform: NodeJS.Platform): {
  astOk: boolean
  astCommands: ExtractedShellCommand[]
  allExtractedArgvs: string[][]
  hasOpaqueOrUnsafeAllowBlocker: boolean
} {
  const trimmed = command.trim()
  if (!trimmed) {
    return {
      astOk: true,
      astCommands: [],
      allExtractedArgvs: [],
      hasOpaqueOrUnsafeAllowBlocker: false,
    }
  }

  const sec = analyzeShellCommandSecurity(trimmed, { platform })
  const rootAst = platform === 'win32'
    ? parsePowerShellAst(trimmed)
    : parseBashAst(trimmed)

  const astCommands = rootAst.kind === 'ok' ? rootAst.commands : rootAst.partialCommands

  const hasAstOpaqueCmd = astCommands.some(c =>
    c.hasDynamicCommandName
    || c.hasDynamicFlagExpansion
    || c.hasDynamicExpansion
    || c.hasUncertainVarExpansion
    || c.hasProcessSubstitution
    || c.hasOutputRedirect
    || c.hasBacktickObfuscation
    || c.hasCallOperator,
  )

  const hasOpaqueOrUnsafeAllowBlocker = rootAst.kind !== 'ok'
    || sec.verdict === 'deny'
    || sec.misparsingSuspected
    || sec.hasDangerousEnv
    || Boolean(sec.touchesProtectedPath)
    || hasAstOpaqueCmd

  return {
    astOk: rootAst.kind === 'ok',
    astCommands,
    allExtractedArgvs: sec.extractedCommands,
    hasOpaqueOrUnsafeAllowBlocker,
  }
}

/**
 * Evaluates whether a single `ExecPolicyCommandRule` matches a command string
 * (used for load-time `match` / `notMatch` unit self-testing!).
 */
export function doesRuleMatchCommandExample(
  rule: ExecPolicyCommandRule,
  commandExample: string,
  platform: NodeJS.Platform = 'linux',
): boolean {
  const view = extractRuleEvaluationView(commandExample, platform)
  if (rule.decision === 'allow') {
    if (view.hasOpaqueOrUnsafeAllowBlocker || view.astCommands.length === 0) {
      return false
    }
    return view.astCommands.every(cmd => matchArgvAgainstPattern(cmd.argv, rule.pattern, 'allow'))
  }

  // For `ask` and `deny`, match if ANY AST command or unwrapped subcommand matches `rule.pattern`
  for (const cmd of view.astCommands) {
    if (matchArgvAgainstPattern(cmd.argv, rule.pattern, rule.decision)) return true
  }
  for (const argv of view.allExtractedArgvs) {
    if (matchArgvAgainstPattern(argv, rule.pattern, rule.decision)) return true
  }
  return false
}

function validateRuleStructure(rule: unknown): rule is ExecPolicyCommandRule {
  if (!rule || typeof rule !== 'object') return false
  const candidate = rule as Record<string, unknown>
  if (candidate.decision !== 'allow' && candidate.decision !== 'ask' && candidate.decision !== 'deny') {
    return false
  }
  if (!Array.isArray(candidate.pattern) || candidate.pattern.length === 0) {
    return false
  }
  for (const slot of candidate.pattern) {
    if (typeof slot === 'string') {
      if (!slot.trim()) return false
    } else if (Array.isArray(slot)) {
      if (slot.length === 0 || !slot.every(s => typeof s === 'string' && s.trim().length > 0)) {
        return false
      }
    } else {
      return false
    }
  }
  if (candidate.match !== undefined && (!Array.isArray(candidate.match) || !candidate.match.every(m => typeof m === 'string'))) {
    return false
  }
  if (candidate.notMatch !== undefined && (!Array.isArray(candidate.notMatch) || !candidate.notMatch.every(m => typeof m === 'string'))) {
    return false
  }
  return true
}

export interface CompiledExecPolicyEntry {
  rule: ExecPolicyCommandRule
  scope: ExecPolicyScope
  ruleIndex: number
}

export interface CompiledNetworkPolicyEntry {
  rule: ExecPolicyNetworkRule
  scope: ExecPolicyScope
}

export interface LoadExecPolicyOptions {
  scope: ExecPolicyScope
  workspaceTrusted?: boolean
  platform?: NodeJS.Platform
}

export interface ValidatedExecPolicyBundle {
  entries: CompiledExecPolicyEntry[]
  networkEntries: CompiledNetworkPolicyEntry[]
  diagnostics: ExecPolicyDiagnostic[]
}

export function validateExecPolicyDocument(
  rawDoc: unknown,
  options: LoadExecPolicyOptions,
): ValidatedExecPolicyBundle {
  const diagnostics: ExecPolicyDiagnostic[] = []
  const entries: CompiledExecPolicyEntry[] = []
  const networkEntries: CompiledNetworkPolicyEntry[] = []
  const { scope, workspaceTrusted = false, platform = 'linux' } = options

  if (!rawDoc || typeof rawDoc !== 'object') {
    diagnostics.push({
      code: 'EXECPOLICY_INVALID_DOCUMENT',
      scope,
      ruleIndex: -1,
      message: 'ExecPolicy document must be a JSON object',
    })
    return { entries, networkEntries, diagnostics }
  }

  const doc = rawDoc as Record<string, unknown>
  if (doc.version !== 1 || !Array.isArray(doc.rules)) {
    diagnostics.push({
      code: 'EXECPOLICY_INVALID_DOCUMENT',
      scope,
      ruleIndex: -1,
      message: 'ExecPolicy document requires version: 1 and a rules array',
    })
    return { entries, networkEntries, diagnostics }
  }

  for (let idx = 0; idx < doc.rules.length; idx += 1) {
    const rawRule = doc.rules[idx]
    const ruleId = rawRule && typeof rawRule === 'object' && typeof (rawRule as Record<string, unknown>).id === 'string'
      ? ((rawRule as Record<string, unknown>).id as string)
      : undefined

    if (!validateRuleStructure(rawRule)) {
      diagnostics.push({
        code: 'EXECPOLICY_INVALID_RULE',
        scope,
        ruleIndex: idx,
        ...(ruleId ? { ruleId } : {}),
        message: `Rule at index ${idx} has invalid pattern or decision schema`,
      })
      continue
    }

    if (rawRule.decision === 'allow') {
      const bannedReason = isBannedBroadAllowPattern(rawRule.pattern)
      if (bannedReason) {
        diagnostics.push({
          code: 'EXECPOLICY_BANNED_BROAD_ALLOW',
          scope,
          ruleIndex: idx,
          ...(rawRule.id ? { ruleId: rawRule.id } : {}),
          message: `Rule at index ${idx} rejected: ${bannedReason}`,
        })
        continue
      }

      if (scope === 'workspace' && !workspaceTrusted) {
        diagnostics.push({
          code: 'EXECPOLICY_UNTRUSTED_WORKSPACE_ALLOW',
          scope,
          ruleIndex: idx,
          ...(rawRule.id ? { ruleId: rawRule.id } : {}),
          message: `Workspace allow rule at index ${idx} ignored because workspaceTrusted is false`,
        })
        continue
      }
    }

    let selfTestFailed = false
    for (const positiveExample of rawRule.match ?? []) {
      if (!doesRuleMatchCommandExample(rawRule, positiveExample, platform)) {
        diagnostics.push({
          code: 'EXECPOLICY_SELF_TEST_FAILED',
          scope,
          ruleIndex: idx,
          ...(rawRule.id ? { ruleId: rawRule.id } : {}),
          failedExample: positiveExample,
          message: `Rule at index ${idx} failed positive match self-test for command: ${positiveExample}`,
        })
        selfTestFailed = true
        break
      }
    }
    if (selfTestFailed) continue

    for (const negativeExample of rawRule.notMatch ?? []) {
      if (doesRuleMatchCommandExample(rawRule, negativeExample, platform)) {
        diagnostics.push({
          code: 'EXECPOLICY_SELF_TEST_FAILED',
          scope,
          ruleIndex: idx,
          ...(rawRule.id ? { ruleId: rawRule.id } : {}),
          failedExample: negativeExample,
          message: `Rule at index ${idx} failed negative notMatch self-test (unexpectedly matched): ${negativeExample}`,
        })
        selfTestFailed = true
        break
      }
    }
    if (selfTestFailed) continue

    entries.push({ rule: rawRule, scope, ruleIndex: idx })
  }

  if (Array.isArray(doc.networkRules)) {
    for (const rawNet of doc.networkRules) {
      if (!rawNet || typeof rawNet !== 'object') continue
      const nr = rawNet as Record<string, unknown>
      if (typeof nr.host !== 'string' || !nr.host.trim()) continue
      if (nr.decision !== 'allow' && nr.decision !== 'deny') continue
      if (scope === 'workspace' && nr.decision === 'allow' && !workspaceTrusted) continue
      networkEntries.push({
        rule: {
          host: nr.host.trim().toLowerCase(),
          decision: nr.decision,
          ...(typeof nr.justification === 'string' ? { justification: nr.justification } : {}),
        },
        scope,
      })
    }
  }

  return { entries, networkEntries, diagnostics }
}

export class ExecPolicyEngine {
  private userEntries: CompiledExecPolicyEntry[] = []
  private workspaceEntries: CompiledExecPolicyEntry[] = []
  private userNetworkEntries: CompiledNetworkPolicyEntry[] = []
  private workspaceNetworkEntries: CompiledNetworkPolicyEntry[] = []
  private diagnostics: ExecPolicyDiagnostic[] = []

  loadDocument(doc: unknown, options: LoadExecPolicyOptions): ExecPolicyDiagnostic[] {
    const bundle = validateExecPolicyDocument(doc, options)
    if (options.scope === 'user') {
      this.userEntries = bundle.entries
      this.userNetworkEntries = bundle.networkEntries
    } else {
      this.workspaceEntries = bundle.entries
      this.workspaceNetworkEntries = bundle.networkEntries
    }
    this.diagnostics = [
      ...this.diagnostics.filter(d => d.scope !== options.scope),
      ...bundle.diagnostics,
    ]
    return bundle.diagnostics
  }

  loadFromFile(filePath: string, options: LoadExecPolicyOptions): ExecPolicyDiagnostic[] {
    if (!existsSync(filePath)) {
      if (options.scope === 'user') {
        this.userEntries = []
        this.userNetworkEntries = []
      } else {
        this.workspaceEntries = []
        this.workspaceNetworkEntries = []
      }
      this.diagnostics = this.diagnostics.filter(d => d.scope !== options.scope)
      return []
    }

    try {
      const rawText = readFileSync(filePath, 'utf-8')
      const parsed = JSON.parse(rawText) as unknown
      return this.loadDocument(parsed, options)
    } catch (error) {
      const diag: ExecPolicyDiagnostic = {
        code: 'EXECPOLICY_INVALID_DOCUMENT',
        scope: options.scope,
        ruleIndex: -1,
        message: `Failed to parse ExecPolicy file "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
      }
      if (options.scope === 'user') {
        this.userEntries = []
        this.userNetworkEntries = []
      } else {
        this.workspaceEntries = []
        this.workspaceNetworkEntries = []
      }
      this.diagnostics = [
        ...this.diagnostics.filter(d => d.scope !== options.scope),
        diag,
      ]
      return [diag]
    }
  }

  addUserRule(rule: ExecPolicyCommandRule, platform: NodeJS.Platform = process.platform): void {
    const nextIdx = this.userEntries.length
    const bundle = validateExecPolicyDocument(
      { version: 1, rules: [rule] },
      { scope: 'user', workspaceTrusted: true, platform },
    )
    if (bundle.diagnostics.length > 0) {
      throw new ExecPolicyValidationError(bundle.diagnostics[0]!.message, bundle.diagnostics)
    }
    this.userEntries.push({
      rule,
      scope: 'user',
      ruleIndex: nextIdx,
    })
  }

  getDiagnostics(): readonly ExecPolicyDiagnostic[] {
    return this.diagnostics
  }

  getActiveRules(options: { workspaceTrusted?: boolean } = {}): ExecPolicyMatchedRule[] {
    const trusted = options.workspaceTrusted === true
    const ws = trusted
      ? this.workspaceEntries
      : this.workspaceEntries.filter(e => e.rule.decision !== 'allow')
    return [...this.userEntries, ...ws]
  }

  evaluate(
    command: string,
    options: { workspaceTrusted?: boolean; platform?: NodeJS.Platform } = {},
  ): ExecPolicyEvaluationResult {
    const activeEntries = this.getActiveRules({ workspaceTrusted: options.workspaceTrusted })
    if (activeEntries.length === 0) {
      return { decision: null, matchedRules: [] }
    }

    const platform = options.platform ?? process.platform
    const view = extractRuleEvaluationView(command, platform)
    if (view.astCommands.length === 0 && view.allExtractedArgvs.length === 0) {
      return { decision: null, matchedRules: [] }
    }

    const denyEntries = activeEntries.filter(e => e.rule.decision === 'deny')
    const askEntries = activeEntries.filter(e => e.rule.decision === 'ask')
    const allowEntries = activeEntries.filter(e => e.rule.decision === 'allow')

    // 1. Monotonic DENY check across all AST & unwrapped child commands
    const matchedDeny: ExecPolicyMatchedRule[] = []
    for (const entry of denyEntries) {
      const hitAst = view.astCommands.some(c => matchArgvAgainstPattern(c.argv, entry.rule.pattern, 'deny'))
      const hitUnwrapped = view.allExtractedArgvs.some(argv => matchArgvAgainstPattern(argv, entry.rule.pattern, 'deny'))
      if (hitAst || hitUnwrapped) {
        matchedDeny.push(entry)
      }
    }
    if (matchedDeny.length > 0) {
      const primary = matchedDeny[0]!
      return {
        decision: 'deny',
        matchedRules: matchedDeny,
        reason: primary.rule.justification || `Blocked by ${primary.scope} ExecPolicy deny rule`,
      }
    }

    // 2. Monotonic ASK check across all AST & unwrapped child commands
    const matchedAsk: ExecPolicyMatchedRule[] = []
    for (const entry of askEntries) {
      const hitAst = view.astCommands.some(c => matchArgvAgainstPattern(c.argv, entry.rule.pattern, 'ask'))
      const hitUnwrapped = view.allExtractedArgvs.some(argv => matchArgvAgainstPattern(argv, entry.rule.pattern, 'ask'))
      if (hitAst || hitUnwrapped) {
        matchedAsk.push(entry)
      }
    }
    if (matchedAsk.length > 0) {
      const primary = matchedAsk[0]!
      return {
        decision: 'ask',
        matchedRules: matchedAsk,
        reason: primary.rule.justification || `Confirmation required by ${primary.scope} ExecPolicy ask rule`,
      }
    }

    // 3. Strict Compound-Command ALLOW: ONLY applies if there are NO opaque/protected blockers
    //    AND EVERY command segment in the AST matches at least one `allow` rule!
    if (allowEntries.length > 0 && !view.hasOpaqueOrUnsafeAllowBlocker && view.astCommands.length > 0) {
      const matchedAllowSet = new Map<CompiledExecPolicyEntry, ExecPolicyMatchedRule>()
      const everySegmentAllowed = view.astCommands.every(cmd => {
        const hit = allowEntries.find(entry => matchArgvAgainstPattern(cmd.argv, entry.rule.pattern, 'allow'))
        if (!hit) return false
        matchedAllowSet.set(hit, hit)
        return true
      })

      if (everySegmentAllowed) {
        const matchedAllow = [...matchedAllowSet.values()]
        const primary = matchedAllow[0]!
        return {
          decision: 'allow',
          matchedRules: matchedAllow,
          reason: primary.rule.justification || `Allowed by ${primary.scope} ExecPolicy rule`,
        }
      }
    }

    return { decision: null, matchedRules: [] }
  }

  evaluateNetworkHost(
    host: string,
    options: { workspaceTrusted?: boolean } = {},
  ): { decision: 'allow' | 'deny' | null; justification?: string } {
    const normalizedHost = host.trim().toLowerCase()
    if (!normalizedHost) return { decision: null }

    const wsEntries = options.workspaceTrusted === true
      ? this.workspaceNetworkEntries
      : this.workspaceNetworkEntries.filter(e => e.rule.decision === 'deny')
    const allEntries = [...this.userNetworkEntries, ...wsEntries]

    const matchesHostPattern = (pattern: string, target: string): boolean => {
      if (pattern.startsWith('*.')) {
        const suffix = pattern.slice(1) // `.example.com`
        return target.endsWith(suffix) && target.length > suffix.length
      }
      return target === pattern
    }

    for (const entry of allEntries) {
      if (entry.rule.decision === 'deny' && matchesHostPattern(entry.rule.host, normalizedHost)) {
        return { decision: 'deny', justification: entry.rule.justification }
      }
    }
    for (const entry of allEntries) {
      if (entry.rule.decision === 'allow' && matchesHostPattern(entry.rule.host, normalizedHost)) {
        return { decision: 'allow', justification: entry.rule.justification }
      }
    }
    return { decision: null }
  }
}

/**
 * Derives a narrow, subcommand-arity-aware `allow` prefix for `"allow-always"` / `"allow-prefix"` UI & CLI flows.
 * Returns `null` for compound commands, dynamic/opaque expansions, inline code eval, or unsafe/broad binaries.
 */
export function deriveSafeCommandPrefix(
  command: string,
  options: { platform?: NodeJS.Platform } = {},
): string[] | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  const platform = options.platform ?? process.platform
  const view = extractRuleEvaluationView(trimmed, platform)

  if (!view.astOk || view.hasOpaqueOrUnsafeAllowBlocker || view.astCommands.length !== 1) {
    return null
  }

  const cmdObj = view.astCommands[0]!
  if (cmdObj.envAssignments.length > 0) return null
  const argv = cmdObj.argv
  if (argv.length === 0) return null

  const rawHead = argv[0]!
  if (
    rawHead.startsWith('./')
    || rawHead.startsWith('../')
    || rawHead.startsWith('.\\')
    || rawHead.startsWith('..\\')
  ) {
    return null
  }

  const bin = normalizeBinaryToken(rawHead)
  if (!bin || ALWAYS_UNSAFE_ALLOW_HEADS.has(bin)) {
    return null
  }

  // Python `-m <module>` is safe at arity 3 (`['python3', '-m', 'pytest']`); `-c` is rejected
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(bin)) {
    if (argv.length >= 3 && argv[1] === '-m' && !argv[2]!.startsWith('-')) {
      return [bin, '-m', argv[2]!]
    }
    return null
  }

  // Node/Bun/Deno/Perl/Ruby/PHP/Lua/Rscript/osascript inline eval rejected; `deno <subcmd>` handled below
  if (['node', 'nodejs', 'perl', 'ruby', 'php', 'lua', 'luajit', 'rscript', 'osascript'].includes(bin)) {
    return null
  }

  if (SUBCOMMAND_ARITY_TWO_FAMILIES.has(bin)) {
    if (argv.length < 2) return null
    const sub = argv[1]!
    if (!sub || sub.startsWith('-')) return null
    if (bin === 'deno' && sub.toLowerCase() === 'eval') return null
    if ((bin === 'bun' || bin === 'tsx') && ['-e', '-p', '--eval', '--print'].includes(sub)) return null

    const threeTokenSubs = SUBCOMMAND_ARITY_THREE_SECOND_TOKENS.get(bin)
    if (threeTokenSubs?.has(sub.toLowerCase())) {
      if (argv.length < 3 || !argv[2] || argv[2].startsWith('-')) return null
      const candidate3 = [bin, sub, argv[2]]
      return isBannedBroadAllowPattern(candidate3) ? null : candidate3
    }

    const candidate2 = [bin, sub]
    return isBannedBroadAllowPattern(candidate2) ? null : candidate2
  }

  if (BANNED_BROAD_ALLOW_PREFIXES.has(bin)) {
    if (argv.length < 2 || argv[1]!.startsWith('-')) return null
    const candidate = [bin, argv[1]!]
    return isBannedBroadAllowPattern(candidate) ? null : candidate
  }

  const candidate1 = [bin]
  return isBannedBroadAllowPattern(candidate1) ? null : candidate1
}

export function defaultUserExecPolicyPath(configRoot = getActiveProfilePaths().configRoot): string {
  return join(configRoot, 'rules', 'execpolicy.json')
}

export function defaultWorkspaceExecPolicyPath(workspaceRoot: string): string {
  return join(workspaceRoot, '.fluxagent', 'rules', 'execpolicy.json')
}

function canonicalRuleSignature(rule: ExecPolicyCommandRule): string {
  return JSON.stringify({
    decision: rule.decision,
    pattern: rule.pattern,
  })
}

export function saveUserExecPolicyRule(
  rulesPath: string,
  rule: ExecPolicyCommandRule,
  options: { platform?: NodeJS.Platform } = {},
): ExecPolicyDocument {
  const check = validateExecPolicyDocument(
    { version: 1, rules: [rule] },
    { scope: 'user', workspaceTrusted: true, platform: options.platform ?? process.platform },
  )
  if (check.diagnostics.length > 0) {
    throw new ExecPolicyValidationError(check.diagnostics[0]!.message, check.diagnostics)
  }

  let existingRules: ExecPolicyCommandRule[] = []
  let existingNetworkRules: ExecPolicyNetworkRule[] | undefined

  if (existsSync(rulesPath)) {
    const raw = JSON.parse(readFileSync(rulesPath, 'utf-8')) as Partial<ExecPolicyDocument>
    if (raw && typeof raw === 'object') {
      if (Array.isArray(raw.rules)) {
        existingRules = [...raw.rules]
      }
      if (Array.isArray(raw.networkRules)) {
        existingNetworkRules = [...raw.networkRules]
      }
    }
  }

  const sig = canonicalRuleSignature(rule)
  const existingIdx = existingRules.findIndex(r => canonicalRuleSignature(r) === sig)
  if (existingIdx >= 0) {
    existingRules[existingIdx] = rule
  } else {
    existingRules.push(rule)
  }

  const nextDoc: ExecPolicyDocument = {
    version: 1,
    rules: existingRules,
    ...(existingNetworkRules ? { networkRules: existingNetworkRules } : {}),
  }

  const dir = dirname(rulesPath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${rulesPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(nextDoc, null, 2)}\n`, 'utf-8')
  renameSync(tmpPath, rulesPath)

  return nextDoc
}

export interface CachedExecPolicySnapshot {
  mtimeMs: number | null
  exists: boolean
}

export function statExecPolicyFileSnapshot(filePath: string): CachedExecPolicySnapshot {
  try {
    if (!existsSync(filePath)) return { exists: false, mtimeMs: null }
    const st = statSync(filePath)
    return { exists: true, mtimeMs: st.mtimeMs }
  } catch {
    return { exists: false, mtimeMs: null }
  }
}
