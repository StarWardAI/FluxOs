import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const execute = promisify(execFile)

export interface ProcessTerminationReceipt {
  status: 'confirmed' | 'unknown'
  /** Confirmation applies only to this local observed scope, never remote effects. */
  scope: 'owned_group_and_observed_descendants' | 'windows_taskkill_tree'
  escalated: boolean
  error?: string
}

export interface ProcessIdentity {
  pid: number
  ppid: number
  group: number
  state: string
  started: string
}

export interface CreateProcessTerminatorOptions {
  graceMs?: number
  killWaitMs?: number
  platform?: NodeJS.Platform
  initial?: ProcessIdentity[]
}

export function processIsAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function inventory(): Promise<ProcessIdentity[]> {
  const { stdout } = await execute(
    '/bin/ps',
    ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart='],
    { timeout: 1000, maxBuffer: 8 * 1024 * 1024 },
  )
  return stdout.trim().split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line)
    return match ? [{ pid: +match[1], ppid: +match[2], group: +match[3], state: match[4], started: match[5].trim() }] : []
  })
}

export async function queryProcessStartSignature(
  pid: number | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  if (!pid || !Number.isInteger(pid) || pid <= 1 || platform === 'win32') return undefined
  try {
    const { stdout } = await execute(
      '/bin/ps',
      ['-p', String(pid), '-o', 'lstart='],
      { timeout: 500, maxBuffer: 16 * 1024 },
    )
    const trimmed = stdout.trim()
    return trimmed || undefined
  } catch {
    return undefined
  }
}

function isWindowsTaskkillNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: unknown; message?: unknown; stderr?: unknown; stdout?: unknown }
  if (err.code === 128 || err.code === '128') return true
  const combined = [
    typeof err.message === 'string' ? err.message : '',
    typeof err.stderr === 'string' ? err.stderr : '',
    typeof err.stdout === 'string' ? err.stdout : '',
  ].join(' ')
  return /\bnot found\b|no running instance|there is no running instance/i.test(combined)
}

/** Only call for a process owned by this host. POSIX spawns must have their own group.
 * Lazily walks descendants on termination, including PTY job-control groups and Seatbelt EPERM fallbacks.
 * Escaped processes absent from the snapshot and remote effects are outside the receipt. */
export async function terminateOwnedProcess(pid: number | undefined, options: {
  graceMs?: number
  killWaitMs?: number
  platform?: NodeJS.Platform
  initial?: ProcessIdentity[]
} = {}): Promise<ProcessTerminationReceipt> {
  const platform = options.platform ?? process.platform
  const scope = platform === 'win32' ? 'windows_taskkill_tree' : 'owned_group_and_observed_descendants'
  let escalated = false
  if (!pid || pid <= 1 || pid === process.pid) {
    return { status: 'unknown', scope, escalated, error: 'Owned process PID is unavailable or unsafe' }
  }
  try {
    if (platform === 'win32') {
      let alreadyGone = false
      try {
        await execute('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 3000,
          maxBuffer: 64 * 1024,
        })
        escalated = true
      } catch (taskkillError) {
        if (!isWindowsTaskkillNotFound(taskkillError)) {
          throw taskkillError
        }
        alreadyGone = true
      }
      // Confirm root disappearance (whether taskkill succeeded or reported PID not found).
      const until = Date.now() + (options.killWaitMs ?? 1500)
      do {
        try {
          process.kill(pid, 0)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
            return { status: 'confirmed', scope, escalated: !alreadyGone }
          }
          throw error
        }
        await delay(25)
      } while (Date.now() < until)
      return { status: 'unknown', scope, escalated: true, error: 'taskkill returned but root exit is unconfirmed' }
    }

    const owned = new Map<number, string>()
    const capture = (table: ProcessIdentity[]) => {
      const byPid = new Map(table.map(item => [item.pid, item]))
      const root = byPid.get(pid)
      if (root && owned.has(pid) && owned.get(pid) !== root.started) {
        throw new Error('Owned root PID was reused during termination')
      }
      let changed = true
      while (changed) {
        changed = false
        for (const item of table) {
          if (item.pid === process.pid || owned.has(item.pid)) continue
          const parent = byPid.get(item.ppid)
          if (item.pid === pid || item.group === pid || (parent && owned.get(parent.pid) === parent.started)) {
            owned.set(item.pid, item.started)
            changed = true
          }
        }
      }
      return table.filter(item => owned.get(item.pid) === item.started && !item.state.startsWith('Z'))
    }

    if (options.initial) capture(options.initial)
    const current = await inventory()
    const initialRoot = options.initial?.find(item => item.pid === pid)
    const currentRoot = current.find(item => item.pid === pid)
    if (options.initial && currentRoot && currentRoot.started !== initialRoot?.started) {
      return { status: 'unknown', scope, escalated, error: 'Owned root identity changed; refusing to signal a reused PID' }
    }

    let live = capture(current)
    const signal = (name: NodeJS.Signals) => {
      let groupSignaled = false
      try {
        process.kill(-pid, name)
        groupSignaled = true
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ESRCH') {
          groupSignaled = true
        } else if (code !== 'EPERM') {
          throw error
        }
      }

      // If process.kill(-pid, sig) threw EPERM (e.g. inside macOS Seatbelt), enumerate all
      // PGID and PPID members from the ps snapshot and signal each member individually, root PID last.
      const targets = groupSignaled ? live.filter(item => item.group !== pid) : live
      const ordered = [
        ...targets.filter(item => item.pid !== pid).reverse(),
        ...targets.filter(item => item.pid === pid),
      ]
      let signaledAny = groupSignaled
      let lastPermError: NodeJS.ErrnoException | undefined
      for (const item of ordered) {
        try {
          process.kill(item.pid, name)
          signaledAny = true
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ESRCH') {
            signaledAny = true
            continue
          }
          if (code === 'EPERM') {
            lastPermError = error as NodeJS.ErrnoException
            continue
          }
          throw error
        }
      }
      if (!signaledAny && lastPermError) {
        throw lastPermError
      }
    }

    if (live.length === 0) return { status: 'confirmed', scope, escalated }
    signal('SIGTERM')
    const grace = Date.now() + (options.graceMs ?? 500)
    do {
      await delay(25)
      live = capture(await inventory())
      if (live.length === 0) return { status: 'confirmed', scope, escalated }
    } while (Date.now() < grace)

    escalated = true
    signal('SIGKILL')
    const deadline = Date.now() + (options.killWaitMs ?? 1500)
    do {
      await delay(25)
      live = capture(await inventory())
      if (live.length === 0) return { status: 'confirmed', scope, escalated }
      signal('SIGKILL')
    } while (Date.now() < deadline)
    return { status: 'unknown', scope, escalated, error: 'Owned processes remained alive after SIGKILL deadline' }
  } catch (error) {
    return { status: 'unknown', scope, escalated, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Zero-tax lazy process-tree reaper: spawns ZERO subprocesses at construction time (`0ms` overhead).
 * Walks `/bin/ps` on POSIX or invokes `taskkill.exe /PID <pid> /T /F` on Windows only when `terminate()` is called.
 */
export function createProcessTerminator(
  pid: number | undefined,
  rootExitedOrPlatform?: (() => boolean) | NodeJS.Platform | CreateProcessTerminatorOptions,
  explicitPlatform?: NodeJS.Platform,
): () => Promise<ProcessTerminationReceipt> {
  const options: CreateProcessTerminatorOptions = typeof rootExitedOrPlatform === 'string'
    ? { platform: rootExitedOrPlatform }
    : (rootExitedOrPlatform && typeof rootExitedOrPlatform === 'object'
        ? { ...rootExitedOrPlatform, ...(explicitPlatform ? { platform: explicitPlatform } : {}) }
        : (explicitPlatform ? { platform: explicitPlatform } : {}))

  let pending: Promise<ProcessTerminationReceipt> | undefined
  return () => {
    if (pending) return pending
    pending = terminateOwnedProcess(pid, options).then(receipt => {
      // Concurrent requests share one attempt. Failed confirmation may be retried.
      if (receipt.status === 'unknown') pending = undefined
      return receipt
    })
    return pending
  }
}
