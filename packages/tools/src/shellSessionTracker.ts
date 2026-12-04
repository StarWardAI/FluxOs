import { existsSync, realpathSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, relative, resolve, sep } from 'node:path'
import {
  isDangerousExecEnvKey,
  NON_INHERITABLE_ENV_PREFIXES,
  SCRUBBED_SECRET_ENV_NAMES,
  VCS_TOKEN_ENV_NAMES,
} from '@fluxos/platform/envScrubber'
import type { CapabilityBoundary, FilesystemAccess } from './capabilityBoundary'

export {
  DEFAULT_SHELL_SNAPSHOT_TIMEOUT_MS,
  defaultShellSnapshotManager,
  getFastShellExecutionArgs,
  ShellSnapshotManager,
  type ShellSnapshotOptions,
  type ShellSnapshotResult,
} from './shellSnapshot'

export const FLUX_CWD_ENV_VAR = 'FLUX_CWD_FILE'
export const FLUX_ENV_DUMP_VAR = 'FLUX_ENV_FILE'

const MAX_TRACKED_SESSION_ENV_KEYS = 256
const MAX_TRACKED_ENV_VALUE_LENGTH = 32_768
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

const TRANSIENT_OR_INTERNAL_ENV_KEYS = new Set([
  'PWD',
  'OLDPWD',
  'SHLVL',
  '_',
  'IFS',
  'OPTIND',
  'OPTARG',
  'RANDOM',
  'SECONDS',
  'LINENO',
  'EPOCHSECONDS',
  'EPOCHREALTIME',
  'TERM',
  'COLUMNS',
  'LINES',
  'PS1',
  'PS2',
  'PS3',
  'PS4',
  'PROMPT',
  'RPROMPT',
  'PROMPT_COMMAND',
  'CDPATH',
  'BASH_XTRACEFD',
  'GLIBC_TUNABLES',
  'PERL5LIB',
  'RUBYLIB',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TMPPREFIX',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'COMSPEC',
  'SYSTEMROOT',
  'WINDIR',
  'ELECTRON_RUN_AS_NODE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SOCKS_PROXY',
  'FTP_PROXY',
  'GIT_EDITOR',
])

function normalizePlatformPath(value: string): string {
  return process.platform === 'darwin' ? value.normalize('NFC') : value
}

function isContainedWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function canonicalizeSafe(inputPath: string): string {
  try {
    return normalizePlatformPath(realpathSync.native(resolve(inputPath)))
  } catch {
    return normalizePlatformPath(resolve(inputPath))
  }
}

/**
 * Formats `[cwd: <relPath>]` when `previousCwd !== nextCwd` (or relative to `workspaceRoot`).
 */
export function formatCwdNotice(
  previousCwd: string,
  nextCwd: string,
  workspaceRoot?: string,
): string {
  if (!nextCwd || previousCwd === nextCwd) {
    return ''
  }
  if (workspaceRoot) {
    const rel = relative(workspaceRoot, nextCwd)
    if (!rel || rel === '.') {
      return '[cwd: .]'
    }
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) {
      return `[cwd: ${rel.split(sep).join('/')}]`
    }
  }
  return `[cwd: ${nextCwd.split(sep).join('/')}]`
}

/**
 * Wraps a POSIX shell command (`zsh` / `bash` / `sh`) so its final physical working
 * directory (`pwd -P`) and exported environment (`export -p`) are captured on shell exit
 * while preserving:
 * - exact `$?` exit status (including explicit `exit N`, `set -e` failures, and `false`)
 * - user-installed `trap ... EXIT` handlers (chaining user traps before capturing state)
 * - zero extra bytes on `stdout` or `stderr` and zero extra subprocess spawns (`0ms`)
 */
export function wrapPosixCommandWithCwdTracker(command: string): string {
  return [
    '__flux_save_state() {',
    '  __flux_save_ec=$?',
    '  if [ -n "${__flux_state_saved:-}" ]; then return $__flux_save_ec; fi',
    '  __flux_state_saved=1',
    '  if [ -n "${FLUX_CWD_FILE:-}" ]; then',
    '    command pwd -P >| "$FLUX_CWD_FILE" 2>/dev/null || command pwd -P > "$FLUX_CWD_FILE" 2>/dev/null || true',
    '  fi',
    '  if [ -n "${FLUX_ENV_FILE:-}" ]; then',
    '    export -p >| "$FLUX_ENV_FILE" 2>/dev/null || export -p > "$FLUX_ENV_FILE" 2>/dev/null || true',
    '  fi',
    '  return $__flux_save_ec',
    '}',
    'if [ -n "${ZSH_VERSION:-}" ]; then',
    '  typeset -ga zshexit_functions',
    '  zshexit_functions+=(__flux_save_state)',
    'elif [ -n "${BASH_VERSION:-}" ]; then',
    '  __flux_user_exit_trap=""',
    '  builtin trap \'__flux_ec=$?; builtin trap - EXIT; if [ -n "${__flux_user_exit_trap}" ]; then eval "${__flux_user_exit_trap}"; fi; __flux_save_state; exit $__flux_ec\' EXIT',
    '  eval \'trap() {',
    '    if [ "${BASH_SUBSHELL:-0}" -eq 0 ]; then',
    '      if [ "$#" -eq 2 ] && [ "$1" = "-p" ] && { [ "$2" = "EXIT" ] || [ "$2" = "0" ]; }; then',
    '        if [ -n "${__flux_user_exit_trap}" ]; then printf "trap -- %q EXIT\\n" "${__flux_user_exit_trap}"; fi',
    '        return 0',
    '      fi',
    '      if [ "$#" -ge 2 ] && [ "$1" != "-p" ] && [ "$1" != "-l" ]; then',
    '        local __flux_sig="${!#}"',
    '        if [ "$__flux_sig" = "EXIT" ] || [ "$__flux_sig" = "0" ]; then',
    '          if [ "$1" = "-" ]; then __flux_user_exit_trap=""; else __flux_user_exit_trap="$1"; fi',
    '          return 0',
    '        fi',
    '      fi',
    '    fi',
    '    builtin trap "$@"',
    '  }\'',
    'else',
    '  trap \'__flux_ec=$?; trap - EXIT; __flux_save_state; exit $__flux_ec\' EXIT',
    'fi',
    command,
  ].join('\n')
}

function decodeAnsiCSequence(src: string, start: number): { value: string; nextIndex: number } {
  let out = ''
  let i = start
  while (i < src.length) {
    const ch = src[i]!
    if (ch === "'") {
      return { value: out, nextIndex: i + 1 }
    }
    if (ch !== '\\') {
      out += ch
      i += 1
      continue
    }
    i += 1
    if (i >= src.length) {
      out += '\\'
      break
    }
    const esc = src[i]!
    i += 1
    switch (esc) {
      case 'a': out += '\x07'; break
      case 'b': out += '\b'; break
      case 'e':
      case 'E': out += '\x1b'; break
      case 'f': out += '\f'; break
      case 'n': out += '\n'; break
      case 'r': out += '\r'; break
      case 't': out += '\t'; break
      case 'v': out += '\v'; break
      case '\\': out += '\\'; break
      case "'": out += "'"; break
      case '"': out += '"'; break
      case '?': out += '?'; break
      case 'x': {
        const hex = src.slice(i, i + 2).match(/^[0-9a-fA-F]{1,2}/)?.[0]
        if (hex) {
          out += String.fromCharCode(parseInt(hex, 16))
          i += hex.length
        } else {
          out += '\\x'
        }
        break
      }
      case 'u': {
        const hex = src.slice(i, i + 4).match(/^[0-9a-fA-F]{1,4}/)?.[0]
        if (hex) {
          out += String.fromCodePoint(parseInt(hex, 16))
          i += hex.length
        } else {
          out += '\\u'
        }
        break
      }
      case 'U': {
        const hex = src.slice(i, i + 8).match(/^[0-9a-fA-F]{1,8}/)?.[0]
        if (hex) {
          const cp = parseInt(hex, 16)
          out += cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
          i += hex.length
        } else {
          out += '\\U'
        }
        break
      }
      default: {
        if (esc >= '0' && esc <= '7') {
          const octRest = src.slice(i, i + 2).match(/^[0-7]{0,2}/)?.[0] ?? ''
          const oct = esc + octRest
          out += String.fromCharCode(parseInt(oct, 8))
          i += octRest.length
        } else {
          out += `\\${esc}`
        }
        break
      }
    }
  }
  return { value: out, nextIndex: i }
}

/**
 * Parses either `env -0` NUL-delimited output or POSIX `export -p` / `declare -x` output
 * (`zsh`, `bash`, `sh`) into a key-value map.
 */
export function parseExportedEnvDump(raw: string): Record<string, string> {
  const result: Record<string, string> = {}
  if (!raw) return result

  if (raw.includes('\0')) {
    for (const entry of raw.split('\0')) {
      if (!entry) continue
      const eq = entry.indexOf('=')
      if (eq <= 0) continue
      const key = entry.slice(0, eq)
      const value = entry.slice(eq + 1)
      if (VALID_ENV_KEY_RE.test(key)) {
        result[key] = value
      }
    }
    return result
  }

  let i = 0
  const n = raw.length
  const skipLine = () => {
    while (i < n && raw[i] !== '\n') i += 1
    if (i < n && raw[i] === '\n') i += 1
  }

  while (i < n) {
    while (i < n && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\r' || raw[i] === '\n')) {
      i += 1
    }
    if (i >= n) break

    const tail = raw.slice(i)
    const headerMatch = /^(?:export|declare\s+-[A-Za-z]*x[A-Za-z]*|typeset\s+-[A-Za-z]*x[A-Za-z]*)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(tail)
    if (!headerMatch) {
      skipLine()
      continue
    }

    const key = headerMatch[1]!
    i += headerMatch[0].length
    if (i >= n || raw[i] !== '=') {
      skipLine()
      continue
    }
    i += 1 // consume '='

    let value = ''
    while (i < n && raw[i] !== '\n' && raw[i] !== '\r') {
      if (raw[i] === "'" ) {
        i += 1
        while (i < n && raw[i] !== "'") {
          value += raw[i]!
          i += 1
        }
        if (i < n && raw[i] === "'") i += 1
      } else if (raw[i] === '$' && raw[i + 1] === "'") {
        const decoded = decodeAnsiCSequence(raw, i + 2)
        value += decoded.value
        i = decoded.nextIndex
      } else if (raw[i] === '"') {
        i += 1
        while (i < n && raw[i] !== '"') {
          if (raw[i] === '\\' && i + 1 < n) {
            const next = raw[i + 1]!
            if (next === '"' || next === '\\' || next === '$' || next === '`') {
              value += next
              i += 2
              continue
            }
            if (next === '\n') {
              i += 2
              continue
            }
          }
          value += raw[i]!
          i += 1
        }
        if (i < n && raw[i] === '"') i += 1
      } else if (raw[i] === ' ' || raw[i] === '\t') {
        break
      } else if (raw[i] === '\\' && i + 1 < n && raw[i + 1] !== '\n') {
        value += raw[i + 1]!
        i += 2
      } else {
        value += raw[i]!
        i += 1
      }
    }
    skipLine()
    result[key] = value
  }

  return result
}

export interface CwdUpdateResult {
  cwd: string
  previousCwd: string
  changed: boolean
  clampedToWorkspaceRoot: boolean
}

export interface EnvDeltaUpdateResult {
  exportedEnv: Record<string, string>
  addedOrUpdated: string[]
  removed: string[]
  rejected: string[]
}

export class ShellSessionTracker {
  private readonly sessionCwds = new Map<string, string>()
  private readonly sessionExportedEnvs = new Map<string, Record<string, string>>()

  constructor(private capabilityBoundary: CapabilityBoundary) {}

  setCapabilityBoundary(boundary: CapabilityBoundary): void {
    this.capabilityBoundary = boundary
  }

  get workspaceRoot(): string {
    return this.capabilityBoundary.workspaceRoot
  }

  private getCwdAccess(): FilesystemAccess {
    return this.capabilityBoundary.getProfile() === 'read-only' ? 'read' : 'write'
  }

  private isAllowedSessionRoot(resolvedCandidate: string): boolean {
    if (isContainedWithin(this.workspaceRoot, resolvedCandidate)) {
      return true
    }
    const extraRoots = this.capabilityBoundary.getSandboxConfig()?.filesystem.writableRoots ?? []
    for (const extra of extraRoots) {
      const canonicalExtra = canonicalizeSafe(extra)
      if (isContainedWithin(canonicalExtra, resolvedCandidate)) {
        return true
      }
    }
    return false
  }

  private isValidPersistedPathEnv(value: string): boolean {
    if (!value || value.includes('\0')) return false
    const segments = value.split(delimiter).filter(Boolean)
    if (segments.length === 0) return false
    let hasExistingDir = false
    for (const segment of segments) {
      if (!isAbsolute(segment)) return false
      try {
        if (existsSync(segment) && statSync(segment).isDirectory()) {
          hasExistingDir = true
        }
      } catch {
        // Ignore unreadable segment
      }
    }
    return hasExistingDir
  }

  private isValidPersistedPythonPath(
    value: string,
    postCwd: string,
    postEnv?: Readonly<Record<string, string>>,
  ): boolean {
    if (!value || value.includes('\0')) return false
    const segments = value.split(delimiter).filter(Boolean)
    if (segments.length === 0) return false
    const rawVenv = postEnv?.VIRTUAL_ENV
    const canonicalVenv = rawVenv && !rawVenv.includes('\0') ? canonicalizeSafe(rawVenv) : undefined
    const allowedVenv = canonicalVenv && this.isAllowedSessionRoot(canonicalVenv) ? canonicalVenv : undefined

    for (const segment of segments) {
      const resolved = canonicalizeSafe(isAbsolute(segment) ? segment : resolve(postCwd, segment))
      const insideSessionRoot = this.isAllowedSessionRoot(resolved)
      const insideAllowedVenv = Boolean(allowedVenv && isContainedWithin(allowedVenv, resolved))
      if (!insideSessionRoot && !insideAllowedVenv) {
        return false
      }
    }
    return true
  }

  /**
   * Strictly validates whether a newly exported/updated environment variable may be
   * persisted across shell invocations for this session (SPEC-24 §2.3).
   */
  isAllowedEnvDelta(
    key: string,
    value: string,
    options?: { postCwd?: string; postEnv?: Readonly<Record<string, string>> },
  ): boolean {
    if (!VALID_ENV_KEY_RE.test(key)) return false
    if (key.includes('\0') || value.includes('\0')) return false
    if (value.length > MAX_TRACKED_ENV_VALUE_LENGTH) return false

    const upper = key.toUpperCase()
    if (TRANSIENT_OR_INTERNAL_ENV_KEYS.has(upper)) return false
    if (upper.startsWith('FLUX_') || upper.startsWith('FLUXAGENT_') || upper.startsWith('BASH_FUNC_')) {
      return false
    }
    if (SCRUBBED_SECRET_ENV_NAMES.has(upper) || VCS_TOKEN_ENV_NAMES.has(upper)) {
      return false
    }
    if (NON_INHERITABLE_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))) {
      return false
    }

    if (upper === 'PATH') {
      return this.isValidPersistedPathEnv(value)
    }
    if (upper === 'PYTHONPATH') {
      return this.isValidPersistedPythonPath(value, options?.postCwd ?? this.workspaceRoot, options?.postEnv)
    }
    if (isDangerousExecEnvKey(key)) {
      return false
    }

    return true
  }

  getExportedEnv(sessionId = 'default'): Record<string, string> {
    const stored = this.sessionExportedEnvs.get(sessionId || 'default')
    return stored ? { ...stored } : {}
  }

  updateEnvFromMarker(
    sessionId: string,
    rawDumpContent: string,
    preCommandEnv: Readonly<Record<string, string | undefined>>,
    options?: { postCwd?: string },
  ): EnvDeltaUpdateResult {
    const key = sessionId || 'default'
    const current = { ...(this.sessionExportedEnvs.get(key) ?? {}) }
    const postEnv = parseExportedEnvDump(rawDumpContent)
    if (Object.keys(postEnv).length === 0) {
      return {
        exportedEnv: current,
        addedOrUpdated: [],
        removed: [],
        rejected: [],
      }
    }

    const addedOrUpdated: string[] = []
    const removed: string[] = []
    const rejected: string[] = []

    // Detect variables previously exported in this session that the user `unset`
    for (const trackedKey of Object.keys(current)) {
      if (preCommandEnv[trackedKey] !== undefined && !Object.prototype.hasOwnProperty.call(postEnv, trackedKey)) {
        delete current[trackedKey]
        removed.push(trackedKey)
      }
    }

    for (const [envKey, envVal] of Object.entries(postEnv)) {
      if (preCommandEnv[envKey] === envVal) continue
      if (!this.isAllowedEnvDelta(envKey, envVal, { postCwd: options?.postCwd, postEnv })) {
        rejected.push(envKey)
        continue
      }
      if (
        !Object.prototype.hasOwnProperty.call(current, envKey)
        && Object.keys(current).length >= MAX_TRACKED_SESSION_ENV_KEYS
      ) {
        rejected.push(envKey)
        continue
      }
      current[envKey] = envVal
      addedOrUpdated.push(envKey)
    }

    if (Object.keys(current).length > 0) {
      this.sessionExportedEnvs.set(key, current)
    } else {
      this.sessionExportedEnvs.delete(key)
    }

    return {
      exportedEnv: { ...current },
      addedOrUpdated,
      removed,
      rejected,
    }
  }

  /**
   * Validates `candidate` against `CapabilityBoundary`, workspace containment, and live
   * directory existence. Returns `{ cwd, clampedToWorkspaceRoot }`, falling back to
   * `workspaceRoot` whenever deleted or out-of-bounds.
   */
  validateOrClamp(candidate: string): { cwd: string; clampedToWorkspaceRoot: boolean } {
    const trimmed = candidate.trim()
    if (!trimmed) {
      return { cwd: this.workspaceRoot, clampedToWorkspaceRoot: false }
    }
    try {
      const resolved = this.capabilityBoundary.resolvePath(trimmed, this.getCwdAccess())
      if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
        return { cwd: this.workspaceRoot, clampedToWorkspaceRoot: true }
      }
      if (!this.isAllowedSessionRoot(resolved)) {
        return { cwd: this.workspaceRoot, clampedToWorkspaceRoot: true }
      }
      return { cwd: resolved, clampedToWorkspaceRoot: false }
    } catch {
      return { cwd: this.workspaceRoot, clampedToWorkspaceRoot: true }
    }
  }

  getCwd(sessionId = 'default'): string {
    const current = this.sessionCwds.get(sessionId)
    if (!current) {
      return this.workspaceRoot
    }
    const check = this.validateOrClamp(current)
    if (check.clampedToWorkspaceRoot) {
      this.sessionCwds.set(sessionId, this.workspaceRoot)
    } else if (check.cwd !== current) {
      this.sessionCwds.set(sessionId, check.cwd)
    }
    return check.cwd
  }

  /**
   * Resolves the effective working directory for a command invocation:
   * - If `requestedCwd` is empty, `'.'`, or equals `workspaceRoot` (without `explicitCwd: true`),
   *   uses the session's tracked CWD (auto-clamped if deleted or escaped).
   * - If `explicitCwd: true` and `requestedCwd` resolves to `workspaceRoot` (`'.'` or absolute
   *   `workspaceRoot`), resets the tracked session CWD back to `workspaceRoot`.
   * - If `requestedCwd` explicitly targets a specific path different from `workspaceRoot`,
   *   resolves it directly through `CapabilityBoundary` (throwing `CapabilityViolationError`
   *   on disallowed explicit paths).
   */
  resolveCommandCwd(
    requestedCwd: string | undefined,
    options?: { sessionId?: string; explicitCwd?: boolean },
  ): string
  resolveCommandCwd(
    sessionId: string,
    requestedCwd: string | undefined,
    options?: { explicitCwd?: boolean },
  ): string
  resolveCommandCwd(
    arg1: string | undefined,
    arg2?: string | { sessionId?: string; explicitCwd?: boolean },
    arg3?: { explicitCwd?: boolean },
  ): string {
    let sessionId: string
    let requestedCwd: string | undefined
    let explicitCwd: boolean

    if (arguments.length >= 3 || typeof arg2 === 'string') {
      sessionId = arg1 || 'default'
      requestedCwd = typeof arg2 === 'string' ? arg2 : undefined
      explicitCwd = arg3?.explicitCwd === true
    } else {
      requestedCwd = arg1
      sessionId = arg2?.sessionId || 'default'
      explicitCwd = arg2?.explicitCwd === true
    }

    if (!requestedCwd) {
      return this.getCwd(sessionId)
    }
    if (requestedCwd === '.' && !explicitCwd) {
      return this.getCwd(sessionId)
    }
    const resolvedRequested = this.capabilityBoundary.resolvePath(requestedCwd, this.getCwdAccess())
    if (resolvedRequested === this.workspaceRoot) {
      if (explicitCwd) {
        this.sessionCwds.set(sessionId, this.workspaceRoot)
        return this.workspaceRoot
      }
      return this.getCwd(sessionId)
    }
    return resolvedRequested
  }

  /**
   * Formats `[cwd: <relPath>]` whenever the session's tracked CWD differs from `workspaceRoot`,
   * or when `(previousCwd, nextCwd)` are explicitly supplied and differ.
   */
  formatCwdNotice(sessionId?: string): string
  formatCwdNotice(previousCwd: string, nextCwd: string): string
  formatCwdNotice(arg1 = 'default', arg2?: string): string {
    if (typeof arg2 === 'string') {
      return formatCwdNotice(arg1, arg2, this.workspaceRoot)
    }
    const cwd = this.getCwd(arg1)
    if (cwd === this.workspaceRoot) {
      return ''
    }
    return formatCwdNotice(this.workspaceRoot, cwd, this.workspaceRoot)
  }

  parseMarkerCwd(rawMarkerContent: string): string | undefined {
    const lines = rawMarkerContent
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
    return lines.at(-1)
  }

  updateFromMarker(sessionId: string, rawMarkerContent: string): CwdUpdateResult {
    const key = sessionId || 'default'
    const previousCwd = this.getCwd(key)
    const recorded = this.parseMarkerCwd(rawMarkerContent)
    if (!recorded) {
      return {
        cwd: previousCwd,
        previousCwd,
        changed: false,
        clampedToWorkspaceRoot: false,
      }
    }
    const { cwd, clampedToWorkspaceRoot } = this.validateOrClamp(recorded)
    this.sessionCwds.set(key, cwd)
    return {
      cwd,
      previousCwd,
      changed: cwd !== previousCwd,
      clampedToWorkspaceRoot,
    }
  }

  setCwd(sessionId: string, candidate: string): CwdUpdateResult {
    return this.updateFromMarker(sessionId, candidate)
  }

  reset(sessionId?: string): void {
    if (sessionId !== undefined) {
      this.sessionCwds.delete(sessionId)
      this.sessionExportedEnvs.delete(sessionId)
    } else {
      this.sessionCwds.clear()
      this.sessionExportedEnvs.clear()
    }
  }
}
