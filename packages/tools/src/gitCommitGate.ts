import { spawnSync } from 'node:child_process'
import { basename, resolve } from 'node:path'
import { analyzeShellCommandSecurity, parseGitCliInvocation } from './shellSecurity'
import { isSafeEnvTemplateFileName, isSensitiveEnvFileName } from './workspacePathPolicy'

export const GIT_COMMIT_GATE_TIMEOUT_MS = 1_500
export const GIT_COMMIT_GATE_MAX_DIFF_BYTES = 512 * 1024

export interface StagedSecretFinding {
  file: string
  kind: 'secret-filename' | 'private-key' | 'api-token'
  ruleId: string
  summary: string
  remediation: string
}

export interface GitCommitGateResult {
  invokesGitCommit: boolean
  blocked: boolean
  reason?: string
  stagedFindings: StagedSecretFinding[]
}

export interface GitCommitCommandDetection {
  invokesGitCommit: boolean
  hasExplicitSecretOverride: boolean
  includeUnstagedTracked: boolean
  effectiveCwd: string
}

const PRIVATE_KEY_BASENAME_RE = /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|.*\.(?:pem|p12|pfx|key|keystore|jks))$/i
const CREDENTIAL_FILE_BASENAME_RE =
  /^(?:credentials\.json|service-account[^/\\]*\.json|.*-firebase-adminsdk-[^/\\]*\.json|connections\.secrets\.json|\.netrc|\.pypirc)$/i

const SECRET_DIFF_LINE_PATTERNS: ReadonlyArray<{
  ruleId: string
  kind: 'private-key' | 'api-token'
  label: string
  regex: RegExp
  ignoreMatch?: (matched: string) => boolean
}> = [
  {
    ruleId: 'secret-content:private-key-header',
    kind: 'private-key',
    label: 'PEM/OpenSSH private key block header',
    regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  },
  {
    ruleId: 'secret-content:aws-access-key',
    kind: 'api-token',
    label: 'AWS Access Key ID (AKIA/ASIA)',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    ignoreMatch: matched => matched === 'AKIAIOSFODNN7EXAMPLE',
  },
  {
    ruleId: 'secret-content:anthropic-key',
    kind: 'api-token',
    label: 'Anthropic API key (sk-ant-...)',
    regex: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/,
  },
  {
    ruleId: 'secret-content:github-token',
    kind: 'api-token',
    label: 'GitHub personal access token (ghp_/github_pat_)',
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    ruleId: 'secret-content:openai-key',
    kind: 'api-token',
    label: 'OpenAI API key (sk-...)',
    regex: /\b(?:sk-(?:proj-|svcacct-|live-)[A-Za-z0-9_-]{16,}|OPENAI_API_KEY\s*=\s*['"]?sk-[A-Za-z0-9_-]{12,})\b/,
  },
  {
    ruleId: 'secret-content:npm-auth-token',
    kind: 'api-token',
    label: 'Hardcoded npm _authToken',
    regex: /_authToken\s*=\s*(?!\$\{)[A-Za-z0-9._-]{10,}/,
  },
  {
    ruleId: 'secret-content:slack-token',
    kind: 'api-token',
    label: 'Slack API token (xox...)',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  },
]

function hasAllFlagInCommitArgs(subArgs: readonly string[]): boolean {
  for (const arg of subArgs) {
    if (arg === '--') break
    if (arg === '-a' || arg === '--all') return true
    if (arg.startsWith('-') && !arg.startsWith('--') && /^-[A-Za-z]*a[A-Za-z]*$/.test(arg)) {
      // Exclude `-m` argument values by checking only valid git commit flag clusters
      return true
    }
  }
  return false
}

const INLINE_ALLOW_SECRET_COMMIT_RE = /(?:^|[;&|(\s])FLUX_ALLOW_SECRET_COMMIT=(?:1|true)(?=\s)/i

function isTruthyEnvOverride(value: string | undefined): boolean {
  if (!value) return false
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true'
}

/**
 * Uses the dual-view shell AST to detect real `git commit` invocations while ignoring
 * `git commit` substrings inside `echo "git commit"` or `rg "git commit"`.
 */
export function detectGitCommitInvocation(
  command: string,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): GitCommitCommandDetection {
  const analysis = analyzeShellCommandSecurity(command, { platform })
  for (const argv of analysis.extractedCommands) {
    if (argv.length === 0) continue
    const head = argv[0]!.replace(/^.*[\\/]/, '').toLowerCase()
    if (head !== 'git' && head !== 'git.exe') continue

    const gitParsed = parseGitCliInvocation(argv.slice(1))
    if (gitParsed.subcommand !== 'commit') continue

    const hasExplicitSecretOverride = isTruthyEnvOverride(env.FLUX_ALLOW_SECRET_COMMIT)
      || INLINE_ALLOW_SECRET_COMMIT_RE.test(command)
    const includeUnstagedTracked = hasAllFlagInCommitArgs(gitParsed.subArgs)

    let effectiveCwd = cwd
    for (const chdir of gitParsed.chdirTargets) {
      effectiveCwd = resolve(effectiveCwd, chdir)
    }

    return {
      invokesGitCommit: true,
      hasExplicitSecretOverride,
      includeUnstagedTracked,
      effectiveCwd,
    }
  }

  return {
    invokesGitCommit: false,
    hasExplicitSecretOverride: false,
    includeUnstagedTracked: false,
    effectiveCwd: cwd,
  }
}

function classifySecretFilename(filePath: string): { ruleId: string; summary: string } | null {
  const base = basename(filePath)
  if (isSafeEnvTemplateFileName(base)) {
    return null
  }
  if (isSensitiveEnvFileName(base)) {
    return {
      ruleId: 'secret-file:dotenv',
      summary: `Staged environment file "${filePath}" may contain live credentials`,
    }
  }
  if (PRIVATE_KEY_BASENAME_RE.test(base)) {
    return {
      ruleId: 'secret-file:private-key',
      summary: `Staged private key / certificate bundle "${filePath}"`,
    }
  }
  if (CREDENTIAL_FILE_BASENAME_RE.test(base)) {
    return {
      ruleId: 'secret-file:credentials',
      summary: `Staged service or auth credential file "${filePath}"`,
    }
  }
  return null
}

function runBoundedGitDiff(
  cwd: string,
  gitArgs: readonly string[],
  timeoutMs: number,
  maxBytes: number,
): Buffer | null {
  try {
    const res = spawnSync('git', ['--no-optional-locks', ...gitArgs], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: maxBytes,
      windowsHide: true,
    })
    if (res.error && (res.error as NodeJS.ErrnoException).code !== 'ENOBUFS') {
      return null
    }
    if (typeof res.status === 'number' && res.status !== 0 && (!res.stdout || res.stdout.length === 0)) {
      return null
    }
    if (!Buffer.isBuffer(res.stdout)) return null
    return res.stdout.length > maxBytes ? res.stdout.subarray(0, maxBytes) : res.stdout
  } catch {
    return null
  }
}

function parseNullDelimitedPaths(buf: Buffer | null): string[] {
  if (!buf || buf.length === 0) return []
  return buf
    .toString('utf8')
    .split('\0')
    .map(s => s.trim())
    .filter(Boolean)
}

function scanUnifiedDiffForSecrets(diffBuf: Buffer | null, findingsOut: Map<string, StagedSecretFinding>): void {
  if (!diffBuf || diffBuf.length === 0) return
  const diffText = diffBuf.toString('utf8')
  const lines = diffText.split('\n')
  let currentFile = '(staged)'

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice('+++ b/'.length).trim() || currentFile
      continue
    }
    if (line.startsWith('+++ ') || !line.startsWith('+')) {
      continue
    }

    const addedContent = line.slice(1)
    for (const detector of SECRET_DIFF_LINE_PATTERNS) {
      const m = detector.regex.exec(addedContent)
      if (!m) continue
      if (detector.ignoreMatch?.(m[0])) continue

      const dedupKey = `${currentFile}::${detector.ruleId}`
      if (!findingsOut.has(dedupKey)) {
        findingsOut.set(dedupKey, {
          file: currentFile,
          kind: detector.kind,
          ruleId: detector.ruleId,
          summary: `Staged diff in "${currentFile}" adds ${detector.label}`,
          remediation: `git reset HEAD -- ${quoteShellPathIfNeeded(currentFile)}`,
        })
      }
    }
  }
}

function quoteShellPathIfNeeded(filePath: string): string {
  if (/^[A-Za-z0-9_./-]+$/.test(filePath)) return filePath
  return `'${filePath.replace(/'/g, `'\\''`)}'`
}

/**
 * Inspects staged index files (`git diff --cached --name-only -z` and `git diff --cached -U0`)
 * before executing a `git commit` command.
 */
export function inspectGitCommitCommand(
  command: string,
  cwd: string,
  options: {
    platform?: NodeJS.Platform
    timeoutMs?: number
    maxDiffBytes?: number
    env?: NodeJS.ProcessEnv
  } = {},
): GitCommitGateResult {
  const detection = detectGitCommitInvocation(command, cwd, options.platform, options.env)
  if (!detection.invokesGitCommit) {
    return {
      invokesGitCommit: false,
      blocked: false,
      stagedFindings: [],
    }
  }

  if (detection.hasExplicitSecretOverride) {
    return {
      invokesGitCommit: true,
      blocked: false,
      stagedFindings: [],
    }
  }

  const timeoutMs = options.timeoutMs ?? GIT_COMMIT_GATE_TIMEOUT_MS
  const maxBytes = options.maxDiffBytes ?? GIT_COMMIT_GATE_MAX_DIFF_BYTES
  const targetCwd = detection.effectiveCwd
  const findingsMap = new Map<string, StagedSecretFinding>()

  const stagedNamesBuf = runBoundedGitDiff(
    targetCwd,
    ['diff', '--cached', '--diff-filter=ACMR', '--name-only', '-z'],
    timeoutMs,
    maxBytes,
  )
  const stagedFiles = new Set<string>(parseNullDelimitedPaths(stagedNamesBuf))

  if (detection.includeUnstagedTracked) {
    const trackedNamesBuf = runBoundedGitDiff(
      targetCwd,
      ['diff', '--diff-filter=ACMR', '--name-only', '-z'],
      timeoutMs,
      maxBytes,
    )
    for (const f of parseNullDelimitedPaths(trackedNamesBuf)) {
      stagedFiles.add(f)
    }
  }

  for (const file of stagedFiles) {
    const fileHit = classifySecretFilename(file)
    if (fileHit) {
      const dedupKey = `${file}::${fileHit.ruleId}`
      findingsMap.set(dedupKey, {
        file,
        kind: 'secret-filename',
        ruleId: fileHit.ruleId,
        summary: fileHit.summary,
        remediation: `git reset HEAD -- ${quoteShellPathIfNeeded(file)}`,
      })
    }
  }

  const stagedDiffBuf = runBoundedGitDiff(
    targetCwd,
    ['diff', '--cached', '--diff-filter=ACMR', '-U0', '--no-color', '--no-ext-diff'],
    timeoutMs,
    maxBytes,
  )
  scanUnifiedDiffForSecrets(stagedDiffBuf, findingsMap)

  if (detection.includeUnstagedTracked) {
    const trackedDiffBuf = runBoundedGitDiff(
      targetCwd,
      ['diff', '--diff-filter=ACMR', '-U0', '--no-color', '--no-ext-diff'],
      timeoutMs,
      maxBytes,
    )
    scanUnifiedDiffForSecrets(trackedDiffBuf, findingsMap)
  }

  const stagedFindings = [...findingsMap.values()]
  if (stagedFindings.length === 0) {
    return {
      invokesGitCommit: true,
      blocked: false,
      stagedFindings: [],
    }
  }

  const uniqueFiles = [...new Set(stagedFindings.map(f => f.file))]
  const resetArgs = uniqueFiles.map(quoteShellPathIfNeeded).join(' ')
  const summaryLines = stagedFindings.slice(0, 5).map(f => f.summary).join('; ')

  return {
    invokesGitCommit: true,
    blocked: true,
    reason: `Credential firewall blocked git commit: ${summaryLines}. Unstage sensitive files before committing: git reset HEAD -- ${resetArgs}`,
    stagedFindings,
  }
}
