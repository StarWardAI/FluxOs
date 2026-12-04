import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import type {
  PlatformSandboxBackendId,
  PlatformSandboxViolation,
  PlatformSandboxViolationKind,
} from './types'

const IGNORED_MACOS_PROCESSES = new Set([
  'mDNSResponder',
  'diagnosticd',
  'analyticsd',
  'symptomsd',
  'trustd',
  'cfprefsd',
])

function classifySeatbeltOperation(operation: string): PlatformSandboxViolationKind {
  const op = operation.toLowerCase()
  if (op.startsWith('file-read')) return 'filesystem-read'
  if (op.startsWith('file-write') || op === 'system-fcntl') return 'filesystem-write'
  if (op.startsWith('network')) return 'network'
  if (op.startsWith('mach-') || op.startsWith('ipc-')) return 'ipc'
  if (op.startsWith('process-')) return 'process'
  return 'syscall'
}

export function parseMacosUnifiedLogSeatbeltEntries(
  rawJsonOrCompact: string,
  sessionTag: string,
  commandLabel?: string,
): PlatformSandboxViolation[] {
  if (!rawJsonOrCompact.trim()) return []
  const violations: PlatformSandboxViolation[] = []
  const seen = new Set<string>()

  // Parse lines or JSON array items containing Sandbox: <proc>(<pid>) deny(<errno>) <operation> <target>
  const sandboxLineRegex = /Sandbox:\s*([A-Za-z0-9_.-]+)\(\d+\)\s+deny(?:\([^)]*\))?\s+([A-Za-z0-9_.*-]+)(?:\s+([^\n\r"]+))?/g
  let match: RegExpExecArray | null
  while ((match = sandboxLineRegex.exec(rawJsonOrCompact)) !== null) {
    const procName = match[1] || ''
    if (IGNORED_MACOS_PROCESSES.has(procName)) continue
    const operation = match[2] || 'unknown'
    let target = (match[3] || '').trim()
    // Strip embedded sessionTag suffix if present in message
    target = target.replace(new RegExp(`\\s*\\(?${sessionTag}\\)?.*$`), '').trim()
    const dedupeKey = `${operation}::${target}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    violations.push({
      timestamp: Date.now(),
      backend: 'macos-seatbelt',
      kind: classifySeatbeltOperation(operation),
      operation,
      ...(target ? { target } : {}),
      ...(commandLabel ? { command: commandLabel } : {}),
      raw: match[0].slice(0, 300),
    })
  }
  return violations
}

export const DEFAULT_SEATBELT_LOG_TIMEOUT_MS = 350

const KERNEL_DENIAL_HINTS: readonly string[] = [
  'operation not permitted',
  'permission denied',
  'read-only file system',
  'sandbox',
  'eperm',
  'eacces',
  'erofs',
  'network is unreachable',
  "can't create",
  'cannot create',
  'unable to access',
] as const

export interface SeatbeltLogQueryGateInput {
  exitCode: number | null
  exitSignal?: string | null
  stderr?: string
  stdout?: string
  proxyViolations?: readonly PlatformSandboxViolation[]
}

export function shouldQueryMacosSeatbeltLog(input: SeatbeltLogQueryGateInput): boolean
export function shouldQueryMacosSeatbeltLog(
  exitCode: number | null,
  exitSignal?: string | null,
  stderr?: string,
  stdout?: string,
  proxyViolations?: readonly PlatformSandboxViolation[],
): boolean
export function shouldQueryMacosSeatbeltLog(
  exitCodeOrInput: number | null | SeatbeltLogQueryGateInput,
  exitSignal?: string | null,
  stderr?: string,
  stdout?: string,
  proxyViolations?: readonly PlatformSandboxViolation[],
): boolean {
  const input: SeatbeltLogQueryGateInput = typeof exitCodeOrInput === 'object' && exitCodeOrInput !== null
    ? exitCodeOrInput
    : {
        exitCode: exitCodeOrInput,
        exitSignal,
        stderr,
        stdout,
        proxyViolations,
      }

  if (input.exitCode === 0 && !input.exitSignal) return false
  if ((input.proxyViolations?.length ?? 0) > 0) return false

  if (
    input.exitSignal === 'SIGSYS'
    || input.exitSignal === 'SIGABRT'
    || input.exitSignal === 'SIGKILL'
    || input.exitCode === 159
    || input.exitCode === 134
    || input.exitCode === 137
  ) {
    return true
  }

  const combinedLower = `${input.stderr || ''}\n${input.stdout || ''}`.toLowerCase()
  if (!combinedLower.trim()) return false
  return KERNEL_DENIAL_HINTS.some(hint => combinedLower.includes(hint))
}

export async function queryMacosSeatbeltViolations(
  sessionTag: string,
  commandLabel?: string,
  timeoutMs = DEFAULT_SEATBELT_LOG_TIMEOUT_MS,
): Promise<PlatformSandboxViolation[]> {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/log')) return []
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(sessionTag)) return []

  return new Promise(resolveViolations => {
    execFile(
      '/usr/bin/log',
      [
        'show',
        '--style', 'compact',
        '--last', '5s',
        '--predicate', `eventMessage CONTAINS "${sessionTag}"`,
      ],
      { timeout: timeoutMs, maxBuffer: 512 * 1024 },
      (error, stdout) => {
        if (error && !stdout) {
          resolveViolations([])
          return
        }
        resolveViolations(parseMacosUnifiedLogSeatbeltEntries(stdout || '', sessionTag, commandLabel))
      },
    )
  })
}

const READ_SYSCALL_VERBS = new Set([
  'scandir',
  'opendir',
  'readdir',
  'read',
  'readlink',
  'stat',
  'lstat',
  'access',
])

function matchesAnyPathBoundary(target: string, boundaries?: readonly string[]): boolean {
  if (!target || !boundaries?.length) return false
  const cleanTarget = target.trim().replace(/['"`]+$/g, '').replace(/^['"`]+/g, '')
  for (const boundary of boundaries) {
    if (!boundary || /[*?[\]{}]/.test(boundary)) continue
    if (
      cleanTarget === boundary
      || cleanTarget.startsWith(`${boundary}/`)
      || cleanTarget.startsWith(`${boundary}\\`)
      || boundary.endsWith(`/${cleanTarget.replace(/^\.\//, '')}`)
      || boundary.endsWith(`\\${cleanTarget.replace(/^\.\\/, '')}`)
    ) {
      return true
    }
  }
  return false
}

export function detectStderrSandboxViolations(options: {
  backend: PlatformSandboxBackendId
  stdout?: string
  stderr?: string
  commandLabel?: string
  deniedWritePaths?: readonly string[]
  deniedReadPaths?: readonly string[]
}): PlatformSandboxViolation[] {
  const combined = `${options.stderr || ''}\n${options.stdout || ''}`
  if (!combined.trim()) return []

  const violations: PlatformSandboxViolation[] = []
  const seen = new Set<string>()
  const pushViolation = (
    kind: PlatformSandboxViolationKind,
    operation: string,
    target: string | undefined,
    raw: string,
  ) => {
    const cleanTarget = target?.trim().replace(/^['"`]+|['"`]+$/g, '') || undefined
    const key = `${kind}::${operation}::${cleanTarget ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    violations.push({
      timestamp: Date.now(),
      backend: options.backend,
      kind,
      operation,
      ...(cleanTarget ? { target: cleanTarget } : {}),
      ...(options.commandLabel ? { command: options.commandLabel } : {}),
      raw: raw.trim().slice(0, 240),
    })
  }

  const resolveFsKind = (
    target: string | undefined,
    defaultKind: 'filesystem-write' | 'filesystem-read',
  ): 'filesystem-write' | 'filesystem-read' => {
    if (!target) return defaultKind
    const hitRead = matchesAnyPathBoundary(target, options.deniedReadPaths)
    const hitWrite = matchesAnyPathBoundary(target, options.deniedWritePaths)
    if (hitRead && !hitWrite) return 'filesystem-read'
    if (hitWrite && !hitRead) return 'filesystem-write'
    return defaultKind
  }

  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    // 1. FluxOs Sandbox Network Proxy explicit block line
    const proxyMatch = /Connection blocked by FluxOs OS sandbox network policy:\s*([^\r\n]+)/i.exec(line)
    if (proxyMatch) {
      const domainMatch = /Domain\s+"([^"]+)"/i.exec(proxyMatch[1] || '')
      pushViolation('network', 'proxy-connect', domainMatch?.[1] || proxyMatch[1]?.trim(), line)
      continue
    }

    // 2. Node.js / Python / Rust structured errno line (e.g. `EPERM: operation not permitted, open '/path'`)
    const errnoMatch = /\b(EPERM|EROFS|EACCES):\s*[^,]+,\s*([a-z0-9_]+)\s+['"]([^'"]+)['"]/i.exec(line)
    if (errnoMatch) {
      const code = (errnoMatch[1] || '').toUpperCase()
      const verb = (errnoMatch[2] || 'io').toLowerCase()
      const target = errnoMatch[3]
      const defaultKind: 'filesystem-write' | 'filesystem-read' = code === 'EROFS'
        ? 'filesystem-write'
        : (READ_SYSCALL_VERBS.has(verb) ? 'filesystem-read' : 'filesystem-write')
      const kind = code === 'EROFS' ? 'filesystem-write' : resolveFsKind(target, defaultKind)
      pushViolation(kind, `fs-${verb}-denied`, target, line)
      continue
    }

    // 3. PowerShell / .NET ACL denial (`Access to the path 'C:\...' is denied`)
    const dotnetAclMatch = /Access to the path\s+['"]([^'"]+)['"]\s+is denied/i.exec(line)
    if (dotnetAclMatch) {
      const target = dotnetAclMatch[1]
      pushViolation(resolveFsKind(target, 'filesystem-write'), 'acl-write-denied', target, line)
      continue
    }

    // 4. Coreutils `cannot create directory / touch / remove` (`mkdir: cannot create directory '.fluxagent': Read-only file system`)
    const cannotVerbMatch = /\bcannot\s+(create directory|create|touch|remove|unlink|move|open)\s+['"`]?([^'"`:\r\n]+)['"`]?:\s*(?:Read-only file system|Operation not permitted|Permission denied|Access is denied)/i.exec(line)
    if (cannotVerbMatch) {
      const verb = (cannotVerbMatch[1] || '').toLowerCase()
      const target = cannotVerbMatch[2]
      const defaultKind = verb === 'open' ? 'filesystem-read' : 'filesystem-write'
      pushViolation(resolveFsKind(target, defaultKind), 'fs-write-denied', target, line)
      continue
    }

    // 5. Zsh reversed format (`zsh:1: operation not permitted: .git/hooks/pre-commit`)
    const zshWriteMatch = /(?:read-only file system|operation not permitted):\s*([^\r\n]+)/i.exec(line)
    if (zshWriteMatch && !/^(?:read-only file system|operation not permitted)/i.test(zshWriteMatch[1] || '')) {
      const target = zshWriteMatch[1]?.trim()
      const kind = /read-only file system/i.test(line)
        ? 'filesystem-write'
        : resolveFsKind(target, 'filesystem-write')
      pushViolation(kind, kind === 'filesystem-read' ? 'fs-read-denied' : 'fs-write-denied', target, line)
      continue
    }
    const zshPermMatch = /permission denied:\s*([^\r\n]+)/i.exec(line)
    if (zshPermMatch) {
      const target = zshPermMatch[1]?.trim()
      const kind = resolveFsKind(target, 'filesystem-read')
      pushViolation(kind, kind === 'filesystem-write' ? 'fs-write-denied' : 'fs-permission-denied', target, line)
      continue
    }

    // 6. Standard POSIX `<tool>: <path>: Operation not permitted / Read-only file system / Access is denied`
    const posixWriteMatch = /(?:^|:\s+|\s)([A-Za-z]:[\\/][^\r\n:']+|[^\s:'"]+):\s*(Read-only file system|Operation not permitted|Access is denied)\b/i.exec(line)
    if (posixWriteMatch) {
      const target = posixWriteMatch[1]?.trim()
      const reason = (posixWriteMatch[2] || '').toLowerCase()
      const kind = reason.includes('read-only')
        ? 'filesystem-write'
        : resolveFsKind(target, 'filesystem-write')
      pushViolation(kind, kind === 'filesystem-read' ? 'fs-read-denied' : 'fs-write-denied', target, line)
      continue
    }

    // 7. Standard POSIX `<tool>: <path>: Permission denied`
    const posixPermMatch = /(?:^|:\s+|\s)([A-Za-z]:[\\/][^\r\n:']+|[^\s:'"]+):\s*Permission denied\b/i.exec(line)
    if (posixPermMatch) {
      const target = posixPermMatch[1]?.trim()
      const kind = resolveFsKind(target, 'filesystem-read')
      pushViolation(kind, kind === 'filesystem-write' ? 'fs-write-denied' : 'fs-permission-denied', target, line)
    }
  }

  return violations
}

const QUICK_NON_SANDBOX_EXIT_CODES = new Set([0, 2, 126, 127])

export function analyzeOutputForSandboxDenial(options: {
  backend: PlatformSandboxBackendId
  exitCode: number | null
  exitSignal?: string | null
  stdout?: string
  stderr?: string
  commandLabel?: string
  existingViolations?: readonly PlatformSandboxViolation[]
  deniedWritePaths?: readonly string[]
  deniedReadPaths?: readonly string[]
}): {
  likelySandboxDenied: boolean
  synthesizedViolations: PlatformSandboxViolation[]
} {
  const existing = options.existingViolations ?? []
  if (options.backend === 'none') {
    return { likelySandboxDenied: false, synthesizedViolations: [] }
  }
  if (options.exitCode === 0 && !options.exitSignal) {
    return { likelySandboxDenied: false, synthesizedViolations: [] }
  }

  const stderrViolations = detectStderrSandboxViolations({
    backend: options.backend,
    stdout: options.stdout,
    stderr: options.stderr,
    commandLabel: options.commandLabel,
    deniedWritePaths: options.deniedWritePaths,
    deniedReadPaths: options.deniedReadPaths,
  })

  if (existing.length > 0) {
    // Supplement existing violations only with non-duplicate kinds/targets (e.g. when unified log returned empty)
    const novel = stderrViolations.filter(candidate =>
      !existing.some(e => e.kind === candidate.kind && (e.target === candidate.target || !candidate.target)),
    )
    return { likelySandboxDenied: true, synthesizedViolations: novel }
  }

  if (stderrViolations.length > 0) {
    return { likelySandboxDenied: true, synthesizedViolations: stderrViolations }
  }

  // Linux seccomp SIGSYS (signal 31 -> exit 159)
  if (options.exitSignal === 'SIGSYS' || options.exitCode === 159) {
    return {
      likelySandboxDenied: true,
      synthesizedViolations: [{
        timestamp: Date.now(),
        backend: options.backend,
        kind: 'syscall',
        operation: 'seccomp-sigsys',
        ...(options.commandLabel ? { command: options.commandLabel } : {}),
      }],
    }
  }

  if (options.exitCode !== null && QUICK_NON_SANDBOX_EXIT_CODES.has(options.exitCode)) {
    return { likelySandboxDenied: false, synthesizedViolations: [] }
  }

  const lower = `${options.stderr || ''}\n${options.stdout || ''}`.toLowerCase()
  const keywordHit = lower.includes('operation not permitted')
    || lower.includes('read-only file system')
    || lower.includes('access is denied')
    || lower.includes('unauthorizedaccessexception')
    || lower.includes('sandbox-exec:')
    || lower.includes('bwrap:')
  return {
    likelySandboxDenied: keywordHit,
    synthesizedViolations: keywordHit
      ? [{
        timestamp: Date.now(),
        backend: options.backend,
        kind: 'syscall',
        operation: 'sandbox-eperm',
        ...(options.commandLabel ? { command: options.commandLabel } : {}),
      }]
      : [],
  }
}
