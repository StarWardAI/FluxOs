import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { userInfo } from 'node:os'
import { basename, join, win32 as win32Path } from 'node:path'
import {
  computeProtectedWriteCarveouts,
  detectToolchainWritableCaches,
  findSymlinkedWritableRootComponent,
  prepareProtectedDotfileGuardPlan,
  resolveGitdirFromDotGitFile,
  safeRealpath,
  type ProtectedDotfileGuardPlan,
} from './pathCarveouts'
import type { PlatformCapabilityProfile, PlatformSandboxConfig } from './types'

export interface WindowsSandboxSupport {
  available: boolean
  powershellPath?: string
  icaclsPath?: string
  currentPrincipal?: string
  reason?: string
}

export interface DetectWindowsSandboxOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  fileExists?: (candidatePath: string) => boolean
}

export type WindowsAclRunner = (
  icaclsPath: string,
  args: readonly string[],
) => { status: number | null; stderr?: string; error?: Error }

export interface WindowsAclLockEntry {
  path: string
  isDirectory: boolean
  principal: string
}

function resolveCurrentWindowsPrincipal(env: NodeJS.ProcessEnv): string | undefined {
  const rawUsername = (env.USERNAME || '').trim()
  const rawDomain = (env.USERDOMAIN || '').trim()
  if (rawUsername) {
    return rawDomain ? `${rawDomain}\\${rawUsername}` : rawUsername
  }
  try {
    const info = userInfo()
    if (info.username?.trim()) return info.username.trim()
  } catch {
    // Fallback unavailable
  }
  return undefined
}

export function detectWindowsSandboxSupport(options: DetectWindowsSandboxOptions = {}): WindowsSandboxSupport {
  const effectivePlatform = options.platform ?? process.platform
  if (effectivePlatform !== 'win32') {
    return {
      available: false,
      reason: `Windows restricted sandbox is not supported on ${effectivePlatform}`,
    }
  }

  const env = options.env ?? process.env
  const checkExists = options.fileExists ?? existsSync
  const systemRoot = (env.SystemRoot || env.WINDIR || 'C:\\Windows').trim()
  const rawPath = env.Path ?? env.PATH ?? ''
  const pathDirs = rawPath
    .split(';')
    .map(part => part.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean)

  const icaclsCandidates = [
    win32Path.join(systemRoot, 'System32', 'icacls.exe'),
    ...pathDirs.map(dir => win32Path.join(dir, 'icacls.exe')),
  ]
  const icaclsPath = icaclsCandidates.find(candidate => checkExists(candidate))

  const programFiles = (env.ProgramFiles || 'C:\\Program Files').trim()
  const powershellCandidates = [
    win32Path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    win32Path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
    ...pathDirs.flatMap(dir => [
      win32Path.join(dir, 'powershell.exe'),
      win32Path.join(dir, 'pwsh.exe'),
    ]),
  ]
  const powershellPath = powershellCandidates.find(candidate => checkExists(candidate))
  const currentPrincipal = resolveCurrentWindowsPrincipal(env)

  if (!icaclsPath || !powershellPath) {
    const missing = [
      !powershellPath ? 'PowerShell' : '',
      !icaclsPath ? 'icacls.exe' : '',
    ].filter(Boolean).join(' and ')
    return {
      available: false,
      ...(powershellPath ? { powershellPath } : {}),
      ...(icaclsPath ? { icaclsPath } : {}),
      ...(currentPrincipal ? { currentPrincipal } : {}),
      reason: `Windows restricted sandbox requires ${missing} in System32 or PATH`,
    }
  }

  if (!currentPrincipal) {
    return {
      available: false,
      powershellPath,
      icaclsPath,
      reason: 'Unable to determine current Windows user principal for icacls write-deny ACEs',
    }
  }

  return {
    available: true,
    powershellPath,
    icaclsPath,
    currentPrincipal,
  }
}

/**
 * Uses granular write/delete access rights `(WD,AD,WEA,WA,DC,DE,WDAC,WO)` instead of generic `W`/`M`
 * so NTFS `SYNCHRONIZE` and `READ_DATA` are never denied on readable protected files like `.git/config`.
 */
export function buildIcaclsDenyArgs(targetPath: string, isDirectory: boolean, principal: string): string[] {
  const ace = isDirectory
    ? `${principal}:(OI)(CI)(WD,AD,WEA,WA,DC,DE,WDAC,WO)`
    : `${principal}:(WD,AD,WEA,WA,DE,WDAC,WO)`
  return [targetPath, '/deny', ace, '/C', '/Q']
}

export function buildIcaclsRestoreArgs(targetPath: string, principal: string): string[] {
  return [targetPath, '/remove:d', principal, '/C', '/Q']
}

const defaultWindowsAclRunner: WindowsAclRunner = (icaclsPath, args) => {
  const proc = spawnSync(icaclsPath, [...args], {
    windowsHide: true,
    timeout: 3000,
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  return {
    status: proc.status,
    stderr: typeof proc.stderr === 'string' ? proc.stderr : undefined,
    error: proc.error,
  }
}

export interface WindowsSandboxCompilationInput {
  support: WindowsSandboxSupport
  profile: PlatformCapabilityProfile
  workspaceRoot: string
  cwd: string
  scratchDir: string
  config: PlatformSandboxConfig
  aclRunner?: WindowsAclRunner
}

export interface CompiledWindowsSandboxInvocation {
  writableRoots: string[]
  deniedWritePaths: string[]
  deniedReadPaths: string[]
  lockedEntries: WindowsAclLockEntry[]
  dotfileGuardPlan: ProtectedDotfileGuardPlan
  extraEnv: Record<string, string>
  wrapExecutableAndArgs(executable: string, args: readonly string[]): { executable: string; args: string[] }
  restoreLocks(): void
}

function isPowerShellBinary(executable: string): boolean {
  const base = basename(executable.replace(/\\/g, '/')).toLowerCase()
  return base === 'powershell' || base === 'powershell.exe' || base === 'pwsh' || base === 'pwsh.exe'
}

function normalizeComparableWinPath(p: string): string {
  return p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

export function prepareWindowsRestrictedSandbox(
  input: WindowsSandboxCompilationInput,
): CompiledWindowsSandboxInvocation {
  if (!input.support.available || !input.support.icaclsPath || !input.support.currentPrincipal) {
    throw new Error(input.support.reason || 'Windows restricted sandbox support is unavailable')
  }

  const rawWritableRoots: string[] = [input.scratchDir]
  const toolchainCacheRoots = input.profile === 'workspace-write'
    ? detectToolchainWritableCaches(input.workspaceRoot, undefined, { platform: 'win32', uid: null })
    : []
  const toolchainCacheSet = new Set<string>(toolchainCacheRoots)
  if (input.profile === 'workspace-write') {
    rawWritableRoots.unshift(input.workspaceRoot)
    for (const extra of input.config.filesystem.writableRoots) {
      rawWritableRoots.push(extra)
    }
    for (const cacheRoot of toolchainCacheRoots) {
      rawWritableRoots.push(cacheRoot)
    }
  }

  const writableRoots: string[] = []
  const seenWritable = new Set<string>()
  for (const candidate of rawWritableRoots) {
    const symlinkHit = findSymlinkedWritableRootComponent(candidate, 'win32')
    if (symlinkHit && candidate !== input.scratchDir) {
      throw new Error(`Refusing symlinked writable sandbox root component: ${symlinkHit}`)
    }
    const resolved = safeRealpath(candidate, 'win32')
    const key = normalizeComparableWinPath(resolved)
    if (!seenWritable.has(key)) {
      seenWritable.add(key)
      writableRoots.push(resolved)
    }
  }

  const canonicalScratch = safeRealpath(input.scratchDir, 'win32')
  const guardRoots = input.profile === 'workspace-write'
    ? writableRoots.filter(
        r => normalizeComparableWinPath(r) !== normalizeComparableWinPath(canonicalScratch) && !toolchainCacheSet.has(r),
      )
    : [safeRealpath(input.workspaceRoot, 'win32')]

  const carveouts = computeProtectedWriteCarveouts(guardRoots, input.config.filesystem.denyWrite, {
    allowGitConfig: input.config.filesystem.allowGitConfig,
    platform: 'win32',
  })

  // Collect existing non-symlink ACL lock targets (prioritizing .git/hooks, .git/config when !allowGitConfig, .fluxagent, and existing carveouts)
  const candidateTargets: Array<{ path: string; isDirectory: boolean }> = []
  const pushIfExistingReal = (targetPath: string) => {
    try {
      const st = lstatSync(targetPath)
      if (st.isSymbolicLink()) return
      candidateTargets.push({ path: targetPath, isDirectory: st.isDirectory() })
    } catch {
      // Missing path; guarded via post-run dotfile integrity check
    }
  }

  for (const root of guardRoots) {
    const dotGit = join(root, '.git')
    pushIfExistingReal(join(dotGit, 'hooks'))
    if (!input.config.filesystem.allowGitConfig) {
      pushIfExistingReal(join(dotGit, 'config'))
    }
    for (const externalGitdir of resolveGitdirFromDotGitFile(dotGit)) {
      pushIfExistingReal(join(externalGitdir, 'hooks'))
      if (!input.config.filesystem.allowGitConfig) {
        pushIfExistingReal(join(externalGitdir, 'config'))
      }
    }
    pushIfExistingReal(join(root, '.fluxagent'))
  }

  for (const carveout of carveouts) {
    if (!carveout.exists || !carveout.writableRootCreationGuard) continue
    // On Windows, lock `.git/hooks` + `.git/config` individually instead of the entire `.git` folder
    // so `git status` can still update `.git/index.lock` when appropriate in read-only inspections.
    if (carveout.writableRootCreationGuard.relativeName === '.git') continue
    pushIfExistingReal(carveout.resolvedPath)
  }

  // Sort shallowest first and skip targets already covered by an ancestor directory lock
  candidateTargets.sort((a, b) => a.path.length - b.path.length)
  const dedupedTargets: Array<{ path: string; isDirectory: boolean }> = []
  const lockedDirPrefixes: string[] = []
  const seenLockKeys = new Set<string>()
  for (const item of candidateTargets) {
    const norm = normalizeComparableWinPath(item.path)
    if (seenLockKeys.has(norm)) continue
    if (lockedDirPrefixes.some(prefix => norm === prefix || norm.startsWith(`${prefix}\\`))) {
      continue
    }
    seenLockKeys.add(norm)
    dedupedTargets.push(item)
    if (item.isDirectory) {
      lockedDirPrefixes.push(norm)
    }
  }

  const runner = input.aclRunner ?? defaultWindowsAclRunner
  const icaclsPath = input.support.icaclsPath
  const principal = input.support.currentPrincipal
  const appliedLocks: WindowsAclLockEntry[] = []

  const rollbackApplied = () => {
    for (let i = appliedLocks.length - 1; i >= 0; i -= 1) {
      const entry = appliedLocks[i]!
      try {
        runner(icaclsPath, buildIcaclsRestoreArgs(entry.path, entry.principal))
      } catch {
        // Best-effort restore
      }
    }
    appliedLocks.length = 0
  }

  try {
    for (const target of dedupedTargets) {
      const outcome = runner(icaclsPath, buildIcaclsDenyArgs(target.path, target.isDirectory, principal))
      if (outcome.status !== 0 || outcome.error) {
        const detail = (outcome.stderr || outcome.error?.message || `exit code ${outcome.status ?? 'null'}`).trim()
        throw new Error(`icacls failed to lock protected path "${target.path}": ${detail}`)
      }
      appliedLocks.push({
        path: target.path,
        isDirectory: target.isDirectory,
        principal,
      })
    }
  } catch (error) {
    rollbackApplied()
    throw error
  }

  let restored = false
  const restoreLocks = () => {
    if (restored) return
    restored = true
    for (let i = appliedLocks.length - 1; i >= 0; i -= 1) {
      const entry = appliedLocks[i]!
      try {
        runner(icaclsPath, buildIcaclsRestoreArgs(entry.path, entry.principal))
      } catch {
        // Best-effort restore
      }
    }
  }

  const extraEnv: Record<string, string> = {
    FLUX_SANDBOX_ACTIVE: '1',
  }
  if (input.config.network.mode === 'isolated') {
    const blackhole = 'http://127.0.0.1:1'
    const socksBlackhole = 'socks5h://127.0.0.1:1'
    const noProxy = input.config.network.allowLocalBinding ? 'localhost,127.0.0.1,::1' : ''
    extraEnv.HTTP_PROXY = blackhole
    extraEnv.HTTPS_PROXY = blackhole
    extraEnv.http_proxy = blackhole
    extraEnv.https_proxy = blackhole
    extraEnv.ALL_PROXY = socksBlackhole
    extraEnv.all_proxy = socksBlackhole
    extraEnv.NODE_USE_ENV_PROXY = '1'
    extraEnv.NODE_NO_WARNINGS = '1'
    extraEnv.NO_PROXY = noProxy
    extraEnv.no_proxy = noProxy
  }

  const deniedWriteSet = new Set<string>(carveouts.map(c => c.resolvedPath))
  for (const locked of appliedLocks) {
    deniedWriteSet.add(locked.path)
  }
  const dotfileGuardPlan = prepareProtectedDotfileGuardPlan(carveouts, [])

  return {
    writableRoots,
    deniedWritePaths: [...deniedWriteSet],
    deniedReadPaths: [],
    lockedEntries: [...appliedLocks],
    dotfileGuardPlan,
    extraEnv,
    wrapExecutableAndArgs(executable: string, args: readonly string[]): { executable: string; args: string[] } {
      if (!isPowerShellBinary(executable)) {
        return { executable, args: [...args] }
      }
      const lowerArgs = args.map(a => a.toLowerCase())
      const prefix: string[] = []
      if (!lowerArgs.includes('-nologo')) prefix.push('-NoLogo')
      if (!lowerArgs.includes('-noprofile')) prefix.push('-NoProfile')
      if (!lowerArgs.includes('-noninteractive') && lowerArgs.some(a => a === '-command' || a === '-c' || a === '-encodedcommand')) {
        prefix.push('-NonInteractive')
      }
      return {
        executable,
        args: [...prefix, ...args],
      }
    },
    restoreLocks,
  }
}
