import { existsSync, lstatSync } from 'node:fs'
import {
  collectProtectedAncestorsWithinRoots,
  computeDefaultDenyReadPaths,
  computeProtectedWriteCarveouts,
  detectToolchainWritableCaches,
  findSymlinkedWritableRootComponent,
  normalizeMacSystemAliases,
  safeRealpath,
} from './pathCarveouts'
import type { PlatformCapabilityProfile, PlatformSandboxConfig } from './types'

export const MACOS_SEATBELT_EXECUTABLE = '/usr/bin/sandbox-exec'

const SEATBELT_BASE_BODY = `
(allow process-exec)
(allow process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))

(allow file-write-data
  (require-all
    (path "/dev/null")
    (vnode-type CHARACTER-DEVICE)))

(allow sysctl-read
  (sysctl-name "hw.activecpu")
  (sysctl-name "hw.busfrequency_compat")
  (sysctl-name "hw.byteorder")
  (sysctl-name "hw.cacheconfig")
  (sysctl-name "hw.cachelinesize_compat")
  (sysctl-name "hw.cpufamily")
  (sysctl-name "hw.cpufrequency_compat")
  (sysctl-name "hw.cputype")
  (sysctl-name "hw.l1dcachesize_compat")
  (sysctl-name "hw.l1icachesize_compat")
  (sysctl-name "hw.l2cachesize_compat")
  (sysctl-name "hw.l3cachesize_compat")
  (sysctl-name "hw.logicalcpu_max")
  (sysctl-name "hw.machine")
  (sysctl-name "hw.model")
  (sysctl-name "hw.memsize")
  (sysctl-name "hw.ncpu")
  (sysctl-name "hw.nperflevels")
  (sysctl-name-prefix "hw.optional.arm.")
  (sysctl-name-prefix "hw.optional.armv8_")
  (sysctl-name "hw.packages")
  (sysctl-name "hw.pagesize_compat")
  (sysctl-name "hw.pagesize")
  (sysctl-name "hw.physicalcpu")
  (sysctl-name "hw.physicalcpu_max")
  (sysctl-name "hw.logicalcpu")
  (sysctl-name "hw.cpufrequency")
  (sysctl-name "hw.tbfrequency_compat")
  (sysctl-name "hw.vectorunit")
  (sysctl-name "machdep.cpu.brand_string")
  (sysctl-name "kern.argmax")
  (sysctl-name "kern.boottime")
  (sysctl-name "kern.hostname")
  (sysctl-name "kern.maxfilesperproc")
  (sysctl-name "kern.maxproc")
  (sysctl-name "kern.osproductversion")
  (sysctl-name "kern.osrelease")
  (sysctl-name "kern.ostype")
  (sysctl-name "kern.osvariant_status")
  (sysctl-name "kern.osversion")
  (sysctl-name "kern.secure_kernel")
  (sysctl-name "kern.sysv.semmns")
  (sysctl-name "kern.usrstack64")
  (sysctl-name "kern.version")
  (sysctl-name "sysctl.proc_cputype")
  (sysctl-name "vm.loadavg")
  (sysctl-name-prefix "hw.perflevel")
  (sysctl-name-prefix "kern.proc.pgrp.")
  (sysctl-name-prefix "kern.proc.pid.")
  (sysctl-name-prefix "net.routetable."))

(allow sysctl-write
  (sysctl-name "kern.grade_cputype"))

(allow iokit-open
  (iokit-registry-entry-class "RootDomainUserClient"))

(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.PowerManagement.control")
  (global-name "com.apple.bsd.dirhelper")
  (global-name "com.apple.system.logger"))

(allow ipc-posix-sem)

(allow ipc-posix-shm-read-data
  ipc-posix-shm-write-create
  ipc-posix-shm-write-unlink
  (ipc-posix-name-regex #"^/__KMP_REGISTERED_LIB_[0-9]+$"))

(allow pseudo-tty)
(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))
(allow file-read* file-write*
  (require-all
    (regex #"^/dev/ttys[0-9]+")
    (extension "com.apple.sandbox.pty")))
(allow file-ioctl (regex #"^/dev/ttys[0-9]+"))
`.trim()

const SEATBELT_NETWORK_SUPPORT_SERVICES = `
(allow system-socket
  (require-all
    (socket-domain AF_SYSTEM)
    (socket-protocol 2)))

(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.membership")
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.networkd")
  (global-name "com.apple.ocspd")
  (global-name "com.apple.trustd.agent")
  (global-name "com.apple.TrustEvaluationAgent")
  (global-name "com.apple.SystemConfiguration.DNSConfiguration")
  (global-name "com.apple.SystemConfiguration.configd"))
`.trim()

const SEATBELT_PREFERENCES_READ = `
(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))
(allow mach-lookup
  (global-name "com.apple.cfprefsd.daemon")
  (global-name "com.apple.cfprefsd.agent")
  (local-name "com.apple.cfprefsd.agent"))
(allow user-preference-read)
`.trim()

export function isMacosSeatbeltAvailable(executablePath = MACOS_SEATBELT_EXECUTABLE): boolean {
  return process.platform === 'darwin' && existsSync(executablePath)
}

export function escapeSbplRegexLiteral(text: string): string {
  return text.replace(/[\\^$.|?*+()[\]{}#"]/g, ch => {
    if (ch === '"') return '\\"'
    return `\\${ch}`
  })
}

export function globToSbplRegex(pattern: string): string {
  let regex = '^'
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regex += '(.*/)?'
          i += 3
          continue
        }
        regex += '.*'
        i += 2
        continue
      }
      regex += '[^/]*'
      i += 1
      continue
    }
    if (ch === '?') {
      regex += '[^/]'
      i += 1
      continue
    }
    regex += escapeSbplRegexLiteral(ch)
    i += 1
  }
  regex += '(/.*)?$'
  return regex
}

function hasGlobSyntax(pattern: string): boolean {
  return /[*?[\]{}]/.test(pattern)
}

export interface SeatbeltCompilationInput {
  sessionTag: string
  profile: PlatformCapabilityProfile
  workspaceRoot: string
  scratchDir: string
  omitScratchDir?: boolean
  config: PlatformSandboxConfig
  proxyPorts?: {
    httpPort: number
    socksPort?: number
  }
  /** Optional explicit readable roots for minimal plugin sandboxes; omit for standard full-read minus denyRead. */
  explicitReadableRoots?: string[]
}

export interface CompiledSeatbeltInvocation {
  executable: string
  policy: string
  parameterArgs: string[]
  writableRoots: string[]
  deniedWritePaths: string[]
  deniedReadPaths: string[]
  buildCommandArgs(command: string, args: readonly string[]): string[]
}

export function compileMacosSeatbeltPolicy(input: SeatbeltCompilationInput): CompiledSeatbeltInvocation {
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(input.sessionTag)) {
    throw new Error(`Invalid Seatbelt session tag: ${input.sessionTag}`)
  }
  const escapedTag = input.sessionTag.replace(/\\/g, '\\\\').replace(/"/g, '\\"')

  const params = new Map<string, string>()
  const bindParam = (prefix: string, value: string): string => {
    const key = `${prefix}_${params.size}`
    params.set(key, value)
    return key
  }

  // 1. Resolve and validate writable roots (including ecosystem toolchain caches in workspace-write mode)
  const rawWritableRoots: string[] = input.omitScratchDir ? [] : [input.scratchDir]
  const toolchainCacheRoots = input.profile === 'workspace-write'
    ? detectToolchainWritableCaches(input.workspaceRoot, undefined, { platform: 'darwin' })
    : []
  const toolchainCacheSet = new Set<string>(toolchainCacheRoots)
  if (input.profile === 'workspace-write') {
    rawWritableRoots.unshift(input.workspaceRoot)
  }
  for (const extra of input.config.filesystem.writableRoots) {
    rawWritableRoots.push(extra)
  }
  for (const cacheRoot of toolchainCacheRoots) {
    rawWritableRoots.push(cacheRoot)
  }

  const writableRoots: string[] = []
  const seenWritable = new Set<string>()
  for (const candidate of rawWritableRoots) {
    const symlinkHit = findSymlinkedWritableRootComponent(candidate, 'darwin')
    if (symlinkHit && candidate !== input.scratchDir) {
      throw new Error(`Refusing symlinked writable sandbox root component: ${symlinkHit}`)
    }
    const resolved = safeRealpath(candidate, 'darwin')
    if (!seenWritable.has(resolved)) {
      seenWritable.add(resolved)
      writableRoots.push(resolved)
    }
  }

  // 2. Compute protected write carveouts and protected ancestors on user workspace roots
  const canonicalScratch = safeRealpath(input.scratchDir, 'darwin')
  const userWriteRoots = writableRoots.filter(r => r !== canonicalScratch && !toolchainCacheSet.has(r))
  const carveouts = computeProtectedWriteCarveouts(userWriteRoots, input.config.filesystem.denyWrite, {
    allowGitConfig: input.config.filesystem.allowGitConfig,
    platform: 'darwin',
  })
  const protectedAncestors = collectProtectedAncestorsWithinRoots(userWriteRoots, carveouts, 'darwin')

  // 3. Compute denyRead & allowRead paths/globs
  const defaultDenyReads = computeDefaultDenyReadPaths('darwin')
  const userDenyReads = input.config.filesystem.denyRead
  const denyReadLiterals = new Set<string>(defaultDenyReads)
  const denyReadGlobs: string[] = []
  for (const entry of userDenyReads) {
    if (hasGlobSyntax(entry)) {
      denyReadGlobs.push(entry)
    } else {
      denyReadLiterals.add(normalizeMacSystemAliases(entry, 'darwin'))
      denyReadLiterals.add(safeRealpath(entry, 'darwin'))
    }
  }

  // Do not block reading the active workspace root itself if workspace happens to sit inside a test path,
  // unless the user explicitly added it to denyRead.
  const canonicalWorkspace = safeRealpath(input.workspaceRoot, 'darwin')
  for (const item of [...denyReadLiterals]) {
    if (canonicalWorkspace === item || canonicalWorkspace.startsWith(`${item}/`)) {
      if (!userDenyReads.some(u => safeRealpath(u, 'darwin') === item)) {
        denyReadLiterals.delete(item)
      }
    }
  }

  const allowReadPaths = new Set<string>()
  for (const entry of input.config.filesystem.allowRead) {
    allowReadPaths.add(normalizeMacSystemAliases(entry, 'darwin'))
    allowReadPaths.add(safeRealpath(entry, 'darwin'))
  }

  const sections: string[] = [
    '(version 1)',
    `(deny default (with message "${escapedTag}"))`,
    SEATBELT_BASE_BODY,
  ]

  // 4. File Read Section
  if (input.explicitReadableRoots && input.explicitReadableRoots.length > 0) {
    sections.push('(allow file-read-metadata (vnode-type DIRECTORY))')
    const systemReadPaths = [
      '/System',
      '/Library/Apple',
      '/usr/lib',
      '/usr/share',
      '/bin',
      '/sbin',
      '/usr/bin',
      '/usr/sbin',
      '/opt/homebrew/lib',
      '/usr/local/lib',
      '/private/etc',
      '/private/var/db/timezone',
      '/dev',
    ]
    for (const sysPath of systemReadPaths) {
      const key = bindParam('SYS_READ', sysPath)
      sections.push(`(allow file-read* (subpath (param "${key}")))`)
    }
    for (const root of input.explicitReadableRoots) {
      const resolved = safeRealpath(root, 'darwin')
      const key = bindParam('READABLE_ROOT', resolved)
      sections.push(`(allow file-read* (literal (param "${key}")) (subpath (param "${key}")))`)
    }
  } else {
    sections.push('(allow file-read*)')
    if (userDenyReads.length === 0) {
      sections.push(SEATBELT_PREFERENCES_READ)
    }
  }

  // 5. File Write Section
  for (const root of writableRoots) {
    const rootKey = bindParam('WRITABLE_ROOT', root)
    let isFile = false
    try {
      const stat = lstatSync(root)
      isFile = !stat.isDirectory()
    } catch {
      isFile = false
    }
    if (isFile) {
      sections.push(`(allow file-write* (literal (param "${rootKey}")))`)
      continue
    }

    const exclusions: string[] = []
    for (const carveout of carveouts) {
      const matchesRoot = carveout.logicalPath.startsWith(`${root}/`) || carveout.resolvedPath.startsWith(`${root}/`)
      if (!matchesRoot) continue
      const logicalKey = bindParam('CARVEOUT', carveout.logicalPath)
      exclusions.push(`(require-not (literal (param "${logicalKey}")))`)
      exclusions.push(`(require-not (subpath (param "${logicalKey}")))`)
      if (carveout.resolvedPath !== carveout.logicalPath) {
        const resolvedKey = bindParam('CARVEOUT_REAL', carveout.resolvedPath)
        exclusions.push(`(require-not (literal (param "${resolvedKey}")))`)
        exclusions.push(`(require-not (subpath (param "${resolvedKey}")))`)
      }
      if (carveout.writableRootCreationGuard && carveout.writableRootCreationGuard.rootPath === root) {
        const escapedRoot = escapeSbplRegexLiteral(root)
        const escapedRel = escapeSbplRegexLiteral(carveout.writableRootCreationGuard.relativeName)
        exclusions.push(`(require-not (regex #"^${escapedRoot}/${escapedRel}(/.*)?$"))`)
      }
    }

    if (exclusions.length === 0) {
      sections.push(`(allow file-write* (subpath (param "${rootKey}")))`)
    } else {
      sections.push(
        `(allow file-write*\n  (require-all\n    (subpath (param "${rootKey}"))\n    ${exclusions.join('\n    ')}))`,
      )
    }

    // Prevent unlinking or renaming the writable root directory boundary itself
    sections.push(
      `(deny file-write-unlink (require-all (literal (param "${rootKey}")) (vnode-type DIRECTORY)) (with message "${escapedTag}"))`,
    )
  }

  // 6. Network Section (Fail-Closed by Default)
  const netMode = input.config.network.mode
  if (netMode === 'open') {
    sections.push(SEATBELT_NETWORK_SUPPORT_SERVICES)
    sections.push('(allow network-outbound)')
    sections.push('(allow network-inbound)')
    sections.push('(allow network-bind)')
    sections.push('(allow system-socket (socket-domain AF_UNIX))')
  } else if (netMode === 'allowlist') {
    // Fail-closed guard: if proxy ports are missing or invalid, emit NO outbound rules!
    const httpPort = input.proxyPorts?.httpPort
    const socksPort = input.proxyPorts?.socksPort
    if (httpPort && Number.isInteger(httpPort) && httpPort > 0) {
      sections.push(SEATBELT_NETWORK_SUPPORT_SERVICES)
      sections.push(`(allow network-outbound (remote ip "localhost:${httpPort}"))`)
      if (socksPort && Number.isInteger(socksPort) && socksPort > 0) {
        sections.push(`(allow network-outbound (remote ip "localhost:${socksPort}"))`)
      }
    }
    if (input.config.network.allowLocalBinding === true && input.profile !== 'read-only') {
      sections.push('(allow network-bind (local ip "localhost:*"))')
      sections.push('(allow network-inbound (local ip "localhost:*"))')
      sections.push('(allow network-outbound (remote ip "localhost:*"))')
    }
  } else {
    // 'isolated' mode: block loopback bind/inbound/outbound by default unless allowLocalBinding === true
    // (and read-only profile never opens unrestricted loopback outbound).
    if (input.config.network.allowLocalBinding === true && input.profile !== 'read-only') {
      sections.push('(allow network-bind (local ip "localhost:*"))')
      sections.push('(allow network-inbound (local ip "localhost:*"))')
      sections.push('(allow network-outbound (remote ip "localhost:*"))')
    }
  }

  if (netMode !== 'open' && input.config.network.allowUnixSockets.length > 0) {
    sections.push('(allow system-socket (socket-domain AF_UNIX))')
    for (const sockPath of input.config.network.allowUnixSockets) {
      const resolvedSock = safeRealpath(sockPath, 'darwin')
      const sockKey = bindParam('UNIX_SOCK', resolvedSock)
      sections.push(`(allow network-outbound (remote unix-socket (path-literal (param "${sockKey}"))))`)
      sections.push(`(allow network-inbound (local unix-socket (path-literal (param "${sockKey}"))))`)
    }
  }

  // Allow AF_UNIX socketpair() for internal pipes/jobservers while keeping filesystem socket connects blocked
  sections.push('(allow system-socket (socket-domain AF_UNIX))')

  // 7. Final Mandatory Kernel Overrides (Last-Rule-Wins, all tagged with sessionTag)
  sections.push(`(deny mach-lookup (xpc-service-name-prefix "") (with message "${escapedTag}"))`)

  // Enforce denyRead literals and globs (and block writes to them as well)
  const deniedReadReport: string[] = []
  for (const deniedPath of denyReadLiterals) {
    deniedReadReport.push(deniedPath)
    const key = bindParam('DENY_READ', deniedPath)
    sections.push(
      `(deny file-read-data file-read-xattr (literal (param "${key}")) (subpath (param "${key}")) (with message "${escapedTag}"))`,
    )
    sections.push(
      `(deny file-write* (literal (param "${key}")) (subpath (param "${key}")) (with message "${escapedTag}"))`,
    )
  }
  for (const glob of denyReadGlobs) {
    deniedReadReport.push(glob)
    const sbplRegex = globToSbplRegex(glob)
    sections.push(`(deny file-read-data file-read-xattr (regex #"${sbplRegex}") (with message "${escapedTag}"))`)
    sections.push(`(deny file-write* (regex #"${sbplRegex}") (with message "${escapedTag}"))`)
  }

  // Re-open explicit narrow allowRead exceptions (for read only, never write)
  for (const allowedRead of allowReadPaths) {
    const key = bindParam('ALLOW_READ', allowedRead)
    sections.push(`(allow file-read* (literal (param "${key}")) (subpath (param "${key}")))`)
  }

  // Re-assert write denial on all protected carveouts & ancestor unlink protection
  const deniedWriteReport = new Set<string>()
  const emittedFinalDenyWrite = new Set<string>()
  for (const carveout of carveouts) {
    deniedWriteReport.add(carveout.resolvedPath)
    for (const targetPath of [carveout.logicalPath, carveout.resolvedPath]) {
      if (emittedFinalDenyWrite.has(targetPath)) continue
      emittedFinalDenyWrite.add(targetPath)
      const key = bindParam('FINAL_DENY_WRITE', targetPath)
      sections.push(
        `(deny file-write* (literal (param "${key}")) (subpath (param "${key}")) (with message "${escapedTag}"))`,
      )
    }
  }
  for (const ancestor of protectedAncestors) {
    const ancKey = bindParam('PROTECTED_ANCESTOR', ancestor)
    sections.push(
      `(deny file-write-unlink (require-all (literal (param "${ancKey}")) (vnode-type DIRECTORY)) (with message "${escapedTag}"))`,
    )
  }

  // Block APFS mutating fcntl commands F_MAKECOMPRESSED (80) and F_TRANSFEREXTENTS (110)
  // which can truncate/corrupt files opened O_RDONLY, bypassing file-write* rules.
  sections.push(`(deny system-fcntl (fcntl-command 80 110) (with message "${escapedTag}"))`)

  // Block TIOCSTI (0x80017472) terminal input injection on all file descriptors including PTYs.
  sections.push(`; Block TIOCSTI (0x80017472)`)
  sections.push(`(deny file-ioctl (ioctl-command #x80017472) (with message "${escapedTag}"))`)

  const policy = sections.join('\n\n')
  const parameterArgs: string[] = []
  for (const [key, value] of params.entries()) {
    parameterArgs.push(`-D${key}=${value}`)
  }

  return {
    executable: MACOS_SEATBELT_EXECUTABLE,
    policy,
    parameterArgs,
    writableRoots,
    deniedWritePaths: [...deniedWriteReport],
    deniedReadPaths: deniedReadReport,
    buildCommandArgs(command: string, args: readonly string[]): string[] {
      return ['-p', policy, ...parameterArgs, '--', command, ...args]
    },
  }
}
