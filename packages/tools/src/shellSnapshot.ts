import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { buildSanitizedChildEnv } from '@fluxos/platform/envScrubber'
import { getDefaultShellSpec } from '@fluxos/platform/process'

export const DEFAULT_SHELL_SNAPSHOT_TIMEOUT_MS = 5_000
const MAX_SNAPSHOT_STDOUT_BYTES = 1024 * 1024

const TRANSIENT_SNAPSHOT_EXCLUDED_KEYS = new Set([
  'PWD',
  'OLDPWD',
  'SHLVL',
  '_',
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
  'ZDOTDIR',
  'BASH_ENV',
  'ENV',
  'NODE_OPTIONS',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TMPPREFIX',
  'FLUX_PROBE_NODE',
  'FLUX_PROBE_SENTINEL',
  'FLUX_CWD_FILE',
  'FLUX_ENV_FILE',
  'DISABLE_AUTO_UPDATE',
  'ZSH_TMUX_AUTOSTART',
  'POWERLEVEL9K_INSTANT_PROMPT',
])

export interface ShellSnapshotResult {
  readonly env: Readonly<Record<string, string>>
  readonly shellPath: string
  readonly homeDir: string
  readonly capturedAt: number
  readonly fromFallback: boolean
}

export interface ShellSnapshotOptions {
  timeoutMs?: number
  baseEnv?: NodeJS.ProcessEnv
  nodeExecutable?: string
  platform?: NodeJS.Platform
}

function sanitizeCapturedToolchainEnv(
  rawEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const scrubbed = buildSanitizedChildEnv({
    baseEnv: rawEnv,
    scrubVcsTokens: false,
    allowDangerousOverrides: false,
    platform,
  })
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(scrubbed)) {
    if (typeof value !== 'string') continue
    if (key.includes('\0') || value.includes('\0')) continue
    const upper = key.toUpperCase()
    if (TRANSIENT_SNAPSHOT_EXCLUDED_KEYS.has(upper)) continue
    if (upper.startsWith('FLUXAGENT_SANDBOX') || upper.startsWith('BASH_FUNC_')) continue
    clean[key] = value
  }
  return Object.freeze(clean) as Record<string, string>
}

function extractSentinelJsonPayload(stdout: string, sentinel: string): Record<string, string> | null {
  const startMarker = `${sentinel}\n`
  const endMarker = `\n${sentinel}`
  const startIdx = stdout.indexOf(startMarker)
  if (startIdx < 0) return null
  const contentStart = startIdx + startMarker.length
  const endIdx = stdout.indexOf(endMarker, contentStart)
  if (endIdx < 0) return null
  const jsonSlice = stdout.slice(contentStart, endIdx)
  try {
    const parsed = JSON.parse(jsonSlice) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') {
        record[key] = value
      }
    }
    return record
  } catch {
    return null
  }
}

function killProbeProcessGroup(pid: number | undefined): void {
  if (!pid || pid <= 1) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
}

/**
 * Computes fast non-login shell arguments once a toolchain snapshot has been captured,
 * avoiding repeated `.zprofile`/`.zshrc`/`.bash_profile`/`.bashrc` sourcing on every
 * `run_command` invocation while preserving safe `-lc` fallback if snapshot failed.
 */
export function getFastShellExecutionArgs(
  shellPath: string,
  command: string,
  hasSnapshot: boolean,
  platform: NodeJS.Platform = process.platform,
): { shell: string; shellArgs: string[] } {
  if (platform === 'win32') {
    const wrapped = [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding',
      command,
      '$fluxagentSucceeded = $?',
      '$fluxagentExitCode = $LASTEXITCODE',
      'if (-not $fluxagentSucceeded) { if ($null -ne $fluxagentExitCode) { exit $fluxagentExitCode }; exit 1 }',
    ].join('\n')
    return {
      shell: shellPath,
      shellArgs: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', wrapped],
    }
  }

  const shellName = basename(shellPath).toLowerCase()
  if (hasSnapshot) {
    if (shellName === 'zsh') {
      return { shell: shellPath, shellArgs: ['--no-rcs', '-c', command] }
    }
    if (shellName === 'bash') {
      return { shell: shellPath, shellArgs: ['--noprofile', '--norc', '-c', command] }
    }
    return { shell: shellPath, shellArgs: ['-c', command] }
  }

  if (shellName === 'zsh' || shellName === 'bash') {
    return { shell: shellPath, shellArgs: ['-lc', command] }
  }
  return { shell: shellPath, shellArgs: ['-c', command] }
}

/**
 * One-shot login + interactive shell environment snapshot manager (SPEC-24 §2.2).
 * Captures user developer toolchains (`brew`, `nvm`, `volta`, `conda`, `pyenv`,
 * `cargo`, `bun`, `go`, `sdkman`, `GOPATH`, `JAVA_HOME`, `RUSTUP_HOME`, etc.) once
 * per `(shellPath, homeDir)` with a strict timeout, scrubs secrets via
 * `buildSanitizedChildEnv`, and caches in memory.
 */
export class ShellSnapshotManager {
  private readonly cache = new Map<string, ShellSnapshotResult>()
  private readonly inflight = new Map<string, Promise<ShellSnapshotResult>>()
  private readonly timeoutMs: number
  private readonly baseEnv?: NodeJS.ProcessEnv
  private readonly nodeExecutable: string
  private readonly platform: NodeJS.Platform

  constructor(options: ShellSnapshotOptions = {}) {
    this.timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(100, Math.min(30_000, Math.floor(options.timeoutMs)))
      : DEFAULT_SHELL_SNAPSHOT_TIMEOUT_MS
    this.baseEnv = options.baseEnv
    this.nodeExecutable = options.nodeExecutable ?? process.execPath
    this.platform = options.platform ?? process.platform
  }

  private resolveKeyParts(shellPath?: string, homeDir?: string): {
    shellPath: string
    homeDir: string
    cacheKey: string
    sourceEnv: NodeJS.ProcessEnv
  } {
    const sourceEnv = this.baseEnv ?? process.env
    const resolvedShell = shellPath || getDefaultShellSpec(this.platform).command
    const resolvedHome = homeDir || sourceEnv.HOME || sourceEnv.USERPROFILE || homedir()
    return {
      shellPath: resolvedShell,
      homeDir: resolvedHome,
      cacheKey: `${resolvedShell}\0${resolvedHome}`,
      sourceEnv,
    }
  }

  getCachedSnapshot(shellPath?: string, homeDir?: string): ShellSnapshotResult | undefined {
    const { cacheKey } = this.resolveKeyParts(shellPath, homeDir)
    return this.cache.get(cacheKey)
  }

  invalidate(shellPath?: string, homeDir?: string): void {
    if (shellPath === undefined && homeDir === undefined) {
      this.cache.clear()
      return
    }
    const { cacheKey } = this.resolveKeyParts(shellPath, homeDir)
    this.cache.delete(cacheKey)
  }

  async getSnapshot(shellPath?: string, homeDir?: string): Promise<ShellSnapshotResult> {
    const { shellPath: resolvedShell, homeDir: resolvedHome, cacheKey, sourceEnv } = this.resolveKeyParts(shellPath, homeDir)
    const cached = this.cache.get(cacheKey)
    if (cached) return cached

    const existing = this.inflight.get(cacheKey)
    if (existing) return existing

    const pending = this.captureSnapshot(resolvedShell, resolvedHome, sourceEnv).then(result => {
      this.cache.set(cacheKey, result)
      this.inflight.delete(cacheKey)
      return result
    })
    this.inflight.set(cacheKey, pending)
    return pending
  }

  private async captureSnapshot(
    shellPath: string,
    homeDir: string,
    sourceEnv: NodeJS.ProcessEnv,
  ): Promise<ShellSnapshotResult> {
    if (this.platform === 'win32') {
      return {
        env: sanitizeCapturedToolchainEnv(sourceEnv, this.platform),
        shellPath,
        homeDir,
        capturedAt: Date.now(),
        fromFallback: false,
      }
    }

    if (!existsSync(shellPath)) {
      return {
        env: sanitizeCapturedToolchainEnv(sourceEnv, this.platform),
        shellPath,
        homeDir,
        capturedAt: Date.now(),
        fromFallback: true,
      }
    }

    const shellName = basename(shellPath).toLowerCase()
    const startedAt = Date.now()
    const probeModes: string[][] = shellName === 'zsh' || shellName === 'bash'
      ? [['-lic'], ['-lc']]
      : [['-lc'], ['-c']]

    for (const modeFlags of probeModes) {
      const elapsed = Date.now() - startedAt
      const remainingMs = this.timeoutMs - elapsed
      if (remainingMs < 100) break

      const rawCaptured = await this.runSingleProbe(shellPath, modeFlags, homeDir, sourceEnv, remainingMs)
      if (rawCaptured) {
        return {
          env: sanitizeCapturedToolchainEnv(rawCaptured, this.platform),
          shellPath,
          homeDir,
          capturedAt: Date.now(),
          fromFallback: false,
        }
      }
    }

    return {
      env: sanitizeCapturedToolchainEnv(sourceEnv, this.platform),
      shellPath,
      homeDir,
      capturedAt: Date.now(),
      fromFallback: true,
    }
  }

  private runSingleProbe(
    shellPath: string,
    modeFlags: readonly string[],
    homeDir: string,
    sourceEnv: NodeJS.ProcessEnv,
    budgetMs: number,
  ): Promise<Record<string, string> | null> {
    return new Promise(resolve => {
      const sentinel = `__FLUX_SNAP_${randomBytes(8).toString('hex')}__`
      const probeEnv = buildSanitizedChildEnv({
        baseEnv: sourceEnv,
        overrides: {
          HOME: homeDir,
          TERM: 'dumb',
          DISABLE_AUTO_UPDATE: 'true',
          ZSH_TMUX_AUTOSTART: 'false',
          POWERLEVEL9K_INSTANT_PROMPT: 'off',
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
          PAGER: 'cat',
          FLUX_PROBE_NODE: this.nodeExecutable,
          FLUX_PROBE_SENTINEL: sentinel,
        },
        scrubVcsTokens: false,
        allowDangerousOverrides: false,
        platform: this.platform,
      })

      const shellName = basename(shellPath).toLowerCase()
      const needsBashrcBootstrap =
        shellName === 'bash'
        && modeFlags.includes('-lic')
        && existsSync(join(homeDir, '.bashrc'))
        && !existsSync(join(homeDir, '.bash_profile'))
        && !existsSync(join(homeDir, '.bash_login'))
        && !existsSync(join(homeDir, '.profile'))
      const baseProbeCommand = '"$FLUX_PROBE_NODE" -e \'const s=process.env.FLUX_PROBE_SENTINEL;process.stdout.write(s+"\\n"+JSON.stringify(process.env)+"\\n"+s+"\\n")\''
      const probeCommand = needsBashrcBootstrap
        ? `[ -r "$HOME/.bashrc" ] && . "$HOME/.bashrc"; ${baseProbeCommand}`
        : baseProbeCommand
      let settled = false
      let stdout = ''
      let stdoutBytes = 0
      let timer: ReturnType<typeof setTimeout> | undefined

      const finish = (value: Record<string, string> | null) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve(value)
      }

      let proc: ReturnType<typeof spawn>
      try {
        proc = spawn(shellPath, [...modeFlags, probeCommand], {
          cwd: existsSync(homeDir) ? homeDir : undefined,
          env: probeEnv,
          detached: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
      } catch {
        finish(null)
        return
      }

      proc.stdout?.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
        stdoutBytes += buf.byteLength
        if (stdoutBytes <= MAX_SNAPSHOT_STDOUT_BYTES) {
          stdout += buf.toString('utf8')
        }
      })

      proc.on('error', () => {
        killProbeProcessGroup(proc.pid)
        finish(null)
      })

      proc.on('close', () => {
        finish(extractSentinelJsonPayload(stdout, sentinel))
      })

      timer = setTimeout(() => {
        killProbeProcessGroup(proc.pid)
        finish(null)
      }, Math.max(50, budgetMs))
      timer.unref?.()
    })
  }
}

export const defaultShellSnapshotManager = new ShellSnapshotManager()
