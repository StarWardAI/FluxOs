import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { constants as osConstants } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough, type Readable } from 'node:stream'
import { getChildProcessSpawnOptions } from '@fluxos/platform/process'

export interface PtySpawnOptions {
  name?: string
  cols?: number
  rows?: number
  cwd?: string
  env?: Record<string, string>
}

export interface RawPtyHandle {
  readonly pid: number
  readonly cols?: number
  readonly rows?: number
  onData(listener: (data: string) => void): { dispose(): void } | void
  onExit(listener: (event: { exitCode: number; signal?: number | string }) => void): { dispose(): void } | void
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  pause?(): void
  resume?(): void
}

export interface PtyProvider {
  spawn(file: string, args: string[], options: PtySpawnOptions): RawPtyHandle
}

export interface TerminalProcessStream extends EventEmitter {
  readonly destroyed: boolean
  pause(): this
  resume(): this
}

export interface TerminalProcessHandle extends EventEmitter {
  readonly pid: number | undefined
  readonly tty: boolean
  cols: number
  rows: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  readonly stdout: TerminalProcessStream
  readonly stderr: TerminalProcessStream
  readonly stdin: {
    write(chunk: string | Uint8Array): boolean
    end?(): void
  }
  resize(cols: number, rows: number): boolean
  kill(signal?: NodeJS.Signals | number): boolean
}

export interface SpawnTerminalProcessOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  cols?: number
  rows?: number
  preferPty?: boolean
  provider?: PtyProvider | null
  searchPaths?: readonly string[]
}

const SIGNAL_NUMBER_MAP = new Map<number, NodeJS.Signals>()
for (const [name, num] of Object.entries(osConstants.signals)) {
  if (typeof num === 'number' && !SIGNAL_NUMBER_MAP.has(num)) {
    SIGNAL_NUMBER_MAP.set(num, name as NodeJS.Signals)
  }
}

function signalToNodeSignal(signal: number | string | undefined): NodeJS.Signals | null {
  if (signal === undefined || signal === 0 || signal === '') return null
  if (typeof signal === 'string') return signal as NodeJS.Signals
  if (typeof signal === 'number' && signal > 0) {
    return SIGNAL_NUMBER_MAP.get(signal) ?? ('SIGTERM' as NodeJS.Signals)
  }
  return null
}

function clampDimension(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.floor(value)))
}

function sanitizePtyEnv(env?: NodeJS.ProcessEnv): Record<string, string> {
  const clean: Record<string, string> = {}
  const source = env ?? process.env
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') {
      clean[key] = value
    }
  }
  if (!clean.TERM) {
    clean.TERM = 'xterm-256color'
  }
  return clean
}

let cachedDefaultPtyProvider: PtyProvider | null | undefined
const verifiedSpawnHelperRoots = new Set<string>()

function collectSpawnHelperCandidates(packageDir: string): string[] {
  const roots = [packageDir]
  if (packageDir.includes('app.asar') && !packageDir.includes('app.asar.unpacked')) {
    roots.push(packageDir.replace('app.asar', 'app.asar.unpacked'))
  }
  const candidates: string[] = []
  for (const root of roots) {
    candidates.push(join(root, 'build', 'Release', 'spawn-helper'))
    candidates.push(join(root, 'build', 'Debug', 'spawn-helper'))
    const prebuildsDir = join(root, 'prebuilds')
    try {
      if (existsSync(prebuildsDir) && statSync(prebuildsDir).isDirectory()) {
        for (const entry of readdirSync(prebuildsDir)) {
          candidates.push(join(prebuildsDir, entry, 'spawn-helper'))
        }
      }
    } catch {
      // Ignore unreadable prebuilds directory
    }
  }
  return candidates
}

/**
 * On macOS, packaged Electron `.app` (`app.asar.unpacked`) or tarball-extracted installs
 * can strip the `+x` execute permission bit on `node-pty`'s `spawn-helper`, causing
 * `posix_spawnp failed`. Inspects candidate helper paths and repairs `0o755` when owned
 * by the current user before `pty.spawn`.
 */
export function ensureDarwinSpawnHelperExecutable(
  nodePtyPackageDir: string,
  options?: { platform?: NodeJS.Platform; getuid?: () => number },
): string[] {
  const platform = options?.platform ?? process.platform
  if (platform !== 'darwin' || !nodePtyPackageDir) return []

  const getuidFn = options?.getuid ?? process.getuid
  const currentUid = typeof getuidFn === 'function' ? getuidFn.call(process) : undefined
  const repaired: string[] = []

  for (const helperPath of collectSpawnHelperCandidates(nodePtyPackageDir)) {
    try {
      if (!existsSync(helperPath)) continue
      const st = statSync(helperPath)
      if (!st.isFile()) continue
      if ((st.mode & 0o111) === 0o111) continue
      if (currentUid !== undefined && st.uid !== currentUid) continue
      chmodSync(helperPath, 0o755)
      repaired.push(helperPath)
    } catch {
      // Best-effort permission repair (ignore read-only volume errors)
    }
  }
  return repaired
}

function locateNodePtyPackageDir(hostRequire: NodeRequire, moduleId: string): string | null {
  try {
    return dirname(hostRequire.resolve(`${moduleId}/package.json`))
  } catch {
    try {
      let current = dirname(hostRequire.resolve(moduleId))
      for (let depth = 0; depth < 5; depth += 1) {
        if (existsSync(join(current, 'package.json'))) return current
        const parent = dirname(current)
        if (parent === current) break
        current = parent
      }
    } catch {
      // Ignore resolution error
    }
    return null
  }
}

export function resetNodePtyProviderCache(): void {
  cachedDefaultPtyProvider = undefined
  verifiedSpawnHelperRoots.clear()
}

function toRequireAnchor(candidate: string): string | null {
  try {
    const resolved = resolve(candidate)
    if (existsSync(resolved)) {
      return statSync(resolved).isDirectory() ? join(resolved, 'package.json') : resolved
    }
    return join(resolved, 'package.json')
  } catch {
    return null
  }
}

/**
 * Dynamically probes `node-pty` from caller/host module paths (`process.cwd()`,
 * `process.argv[1]`, `import.meta.url`, or explicit `searchPaths`) without adding
 * a mandatory native compilation dependency to `@fluxos/tools`.
 */
export function resolveNodePtyProvider(searchPaths?: readonly string[]): PtyProvider | null {
  const hasCustomSearch = Boolean(searchPaths && searchPaths.length > 0)
  if (!hasCustomSearch && cachedDefaultPtyProvider !== undefined) {
    return cachedDefaultPtyProvider
  }

  const anchors: Array<string | URL> = []
  if (searchPaths) {
    for (const entry of searchPaths) {
      const anchor = toRequireAnchor(entry)
      if (anchor) anchors.push(anchor)
    }
  }
  const cwdAnchor = toRequireAnchor(process.cwd())
  if (cwdAnchor) anchors.push(cwdAnchor)
  if (process.argv[1]) {
    const argvAnchor = toRequireAnchor(process.argv[1])
    if (argvAnchor) anchors.push(argvAnchor)
  }
  anchors.push(import.meta.url)

  const moduleId = ['node', 'pty'].join('-')
  for (const anchor of anchors) {
    try {
      const hostRequire = createRequire(anchor)
      const mod = hostRequire(moduleId) as { spawn?: PtyProvider['spawn']; default?: { spawn?: PtyProvider['spawn'] } }
      const spawnFn = typeof mod?.spawn === 'function'
        ? mod.spawn.bind(mod)
        : typeof mod?.default?.spawn === 'function'
          ? mod.default.spawn.bind(mod.default)
          : null
      if (spawnFn) {
        const pkgDir = locateNodePtyPackageDir(hostRequire, moduleId)
        if (pkgDir && !verifiedSpawnHelperRoots.has(pkgDir)) {
          verifiedSpawnHelperRoots.add(pkgDir)
          ensureDarwinSpawnHelperExecutable(pkgDir)
        }
        const provider: PtyProvider = {
          spawn: (file, args, opts) => {
            if (pkgDir && !verifiedSpawnHelperRoots.has(pkgDir)) {
              verifiedSpawnHelperRoots.add(pkgDir)
              ensureDarwinSpawnHelperExecutable(pkgDir)
            }
            return spawnFn(file, args, opts)
          },
        }
        if (!hasCustomSearch) cachedDefaultPtyProvider = provider
        return provider
      }
    } catch {
      // Continue checking remaining candidate anchors
    }
  }

  if (!hasCustomSearch) {
    cachedDefaultPtyProvider = null
  }
  return null
}

class PipeBackedTerminalProcess extends EventEmitter implements TerminalProcessHandle {
  readonly tty = false
  cols: number
  rows: number
  readonly stdout: Readable
  readonly stderr: Readable
  readonly stdin: { write(chunk: string | Uint8Array): boolean; end(): void }
  private readonly child: ChildProcessWithoutNullStreams

  constructor(executable: string, args: readonly string[], options: SpawnTerminalProcessOptions) {
    super()
    this.cols = clampDimension(options.cols, 80, 2, 1000)
    this.rows = clampDimension(options.rows, 24, 1, 500)
    this.child = spawn(executable, [...args], {
      cwd: options.cwd,
      env: options.env,
      ...getChildProcessSpawnOptions(),
    })
    this.stdout = this.child.stdout
    this.stderr = this.child.stderr
    this.stdin = {
      write: chunk => this.child.stdin.write(chunk),
      end: () => {
        this.child.stdin.end()
      },
    }
    this.child.on('error', err => this.emit('error', err))
    this.child.on('exit', (code, signal) => this.emit('exit', code, signal))
    this.child.on('close', (code, signal) => this.emit('close', code, signal))
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  get exitCode(): number | null {
    return this.child.exitCode
  }

  get signalCode(): NodeJS.Signals | null {
    return this.child.signalCode
  }

  resize(cols: number, rows: number): boolean {
    this.cols = clampDimension(cols, this.cols, 2, 1000)
    this.rows = clampDimension(rows, this.rows, 1, 500)
    return false
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    return this.child.kill(signal)
  }
}

class PtyBackedTerminalProcess extends EventEmitter implements TerminalProcessHandle {
  readonly tty = true
  cols: number
  rows: number
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly stdin: { write(chunk: string | Uint8Array): boolean; end(): void }
  private readonly rawPty: RawPtyHandle
  private closed = false

  constructor(
    provider: PtyProvider,
    executable: string,
    args: readonly string[],
    options: SpawnTerminalProcessOptions,
  ) {
    super()
    this.cols = clampDimension(options.cols, 80, 2, 1000)
    this.rows = clampDimension(options.rows, 24, 1, 500)
    const env = sanitizePtyEnv(options.env)
    env.COLUMNS = String(this.cols)
    env.LINES = String(this.rows)

    this.rawPty = provider.spawn(executable, [...args], {
      name: env.TERM || 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd: options.cwd,
      env,
    })

    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const origPause = stdout.pause.bind(stdout)
    const origResume = stdout.resume.bind(stdout)
    stdout.pause = () => {
      try {
        this.rawPty.pause?.()
      } catch {}
      return origPause()
    }
    stdout.resume = () => {
      try {
        this.rawPty.resume?.()
      } catch {}
      return origResume()
    }

    this.stdout = stdout
    this.stderr = stderr
    this.stdin = {
      write: chunk => {
        if (this.closed) return false
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        this.rawPty.write(text)
        return true
      },
      end: () => {
        if (!this.closed && process.platform !== 'win32') {
          try {
            this.rawPty.write('\x04')
          } catch {}
        }
      },
    }

    const dataSub = this.rawPty.onData(data => {
      if (!this.stdout.destroyed && data.length > 0) {
        this.stdout.write(Buffer.from(data, 'utf8'))
      }
    })

    const exitSub = this.rawPty.onExit(({ exitCode, signal }) => {
      if (this.closed) return
      this.closed = true
      const mappedSignal = signalToNodeSignal(signal)
      this.signalCode = mappedSignal
      this.exitCode = mappedSignal ? null : (typeof exitCode === 'number' ? exitCode : 0)
      try {
        dataSub?.dispose()
        exitSub?.dispose()
      } catch {}
      if (!this.stdout.destroyed) this.stdout.end()
      if (!this.stderr.destroyed) this.stderr.end()
      this.emit('exit', this.exitCode, this.signalCode)
      this.emit('close', this.exitCode, this.signalCode)
    })
  }

  get pid(): number | undefined {
    return this.rawPty.pid
  }

  resize(cols: number, rows: number): boolean {
    const nextCols = clampDimension(cols, this.cols, 2, 1000)
    const nextRows = clampDimension(rows, this.rows, 1, 500)
    this.cols = nextCols
    this.rows = nextRows
    if (this.closed) return false
    this.rawPty.resize(nextCols, nextRows)
    return true
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    if (this.closed) return false
    try {
      if (process.platform === 'win32' || signal === undefined) {
        this.rawPty.kill()
      } else if (typeof signal === 'number') {
        const sigName = signalToNodeSignal(signal)
        this.rawPty.kill(sigName ?? undefined)
      } else {
        this.rawPty.kill(signal)
      }
      return true
    } catch {
      return false
    }
  }
}

export function spawnPipeProcess(
  executable: string,
  args: readonly string[],
  options: SpawnTerminalProcessOptions,
): TerminalProcessHandle {
  return new PipeBackedTerminalProcess(executable, args, options)
}

export function spawnPtyOrPipeProcess(
  executable: string,
  args: readonly string[],
  options: SpawnTerminalProcessOptions,
): TerminalProcessHandle {
  const preferPty = options.preferPty ?? true
  if (!preferPty || options.provider === null) {
    return spawnPipeProcess(executable, args, options)
  }
  const provider = options.provider !== undefined
    ? options.provider
    : resolveNodePtyProvider(options.searchPaths)
  if (!provider) {
    return spawnPipeProcess(executable, args, options)
  }
  try {
    return new PtyBackedTerminalProcess(provider, executable, args, options)
  } catch {
    return spawnPipeProcess(executable, args, options)
  }
}
