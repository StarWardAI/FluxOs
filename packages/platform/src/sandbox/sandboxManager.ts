import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSanitizedChildEnv } from '../envScrubber'
import {
  compileLinuxBwrapInvocation,
  detectLinuxBwrapAvailability,
  type LinuxSandboxAvailability,
} from './bwrap'
import {
  BARE_GIT_ESCAPE_MARKERS,
  prepareBareGitScrubPlan,
  safeRealpath,
  type BareGitScrubPlan,
  type ProtectedDotfileGuardPlan,
} from './pathCarveouts'
import { DEFAULT_INNER_HTTP_PROXY_PORT, DEFAULT_INNER_SOCKS_PROXY_PORT, SandboxNetworkProxy } from './sandboxProxy'
import { compileMacosSeatbeltPolicy, isMacosSeatbeltAvailable } from './seatbelt'
import { compileSeccompBpf, isSeccompArchSupported } from './seccompBpf'
import type {
  PlatformSandboxBackendId,
  PlatformSandboxConfig,
  PlatformSandboxReceipt,
  PlatformSandboxStatus,
  PlatformSandboxViolation,
  PreparedSandboxInvocation,
  SandboxWrapRequest,
} from './types'
import {
  analyzeOutputForSandboxDenial,
  DEFAULT_SEATBELT_LOG_TIMEOUT_MS,
  queryMacosSeatbeltViolations,
  shouldQueryMacosSeatbeltLog,
} from './violationDetector'
import {
  detectWindowsSandboxSupport,
  prepareWindowsRestrictedSandbox,
  type WindowsAclRunner,
  type WindowsSandboxSupport,
} from './windowsSandbox'

export class SandboxUnavailableError extends Error {
  readonly code = 'SANDBOX_UNAVAILABLE'

  constructor(message: string) {
    super(message)
    this.name = 'SandboxUnavailableError'
  }
}

export class SandboxPolicyViolationError extends Error {
  readonly code = 'SANDBOX_POLICY_VIOLATION'

  constructor(message: string) {
    super(message)
    this.name = 'SandboxPolicyViolationError'
  }
}

export function detectSandboxRuntimeStatus(
  platform: NodeJS.Platform = process.platform,
  disallowedRoots: readonly string[] = [],
): PlatformSandboxStatus {
  if (platform === 'darwin') {
    const available = isMacosSeatbeltAvailable()
    return {
      available,
      backend: available ? 'macos-seatbelt' : 'none',
      platform,
      ...(available ? {} : { reason: '/usr/bin/sandbox-exec is missing on this macOS host' }),
      capabilities: {
        filesystemReadDeny: available,
        filesystemWriteAllowlist: available,
        protectedSubpathCarveouts: available,
        networkIsolation: available,
        proxyDomainFiltering: available,
        violationTelemetry: available,
      },
    }
  }

  if (platform === 'linux') {
    const probe = detectLinuxBwrapAvailability(disallowedRoots)
    return {
      available: probe.available,
      backend: probe.available ? 'linux-bwrap' : 'none',
      platform,
      ...(probe.reason ? { reason: probe.reason } : {}),
      capabilities: {
        filesystemReadDeny: probe.available,
        filesystemWriteAllowlist: probe.available,
        protectedSubpathCarveouts: probe.available,
        networkIsolation: probe.available,
        proxyDomainFiltering: probe.available && Boolean(probe.socatPath),
        violationTelemetry: probe.available,
      },
    }
  }

  if (platform === 'win32') {
    const probe = detectWindowsSandboxSupport({ platform })
    return {
      available: probe.available,
      backend: probe.available ? 'windows-restricted' : 'none',
      platform,
      ...(probe.reason ? { reason: probe.reason } : {}),
      capabilities: {
        filesystemReadDeny: false,
        filesystemWriteAllowlist: false,
        protectedSubpathCarveouts: probe.available,
        networkIsolation: false,
        proxyDomainFiltering: probe.available,
        violationTelemetry: probe.available,
      },
    }
  }

  return {
    available: false,
    backend: 'none',
    platform,
    reason: `Native OS kernel sandboxing is not supported on ${platform}; explicit host approval is required for command execution`,
    capabilities: {
      filesystemReadDeny: false,
      filesystemWriteAllowlist: false,
      protectedSubpathCarveouts: false,
      networkIsolation: false,
      proxyDomainFiltering: false,
      violationTelemetry: false,
    },
  }
}

function createIsolatedScratchDir(platform: NodeJS.Platform = process.platform): string {
  const base = platform === 'darwin' && existsSync('/private/tmp') ? '/private/tmp' : tmpdir()
  const created = mkdtempSync(join(base, 'fluxagent-sbx-'))
  try {
    chmodSync(created, 0o700)
  } catch {
    // Best-effort mode tightening
  }
  return safeRealpath(created, platform)
}

function cleanupEmptyMountStubDirs(stubPaths: readonly string[]): void {
  const sorted = [...stubPaths].sort((a, b) => b.length - a.length)
  for (const stubPath of sorted) {
    try {
      if (!existsSync(stubPath)) continue
      const st = lstatSync(stubPath)
      if (!st.isSymbolicLink() && st.isDirectory()) {
        const entries = readdirSync(stubPath)
        if (entries.length === 0) {
          rmdirSync(stubPath)
        }
      }
    } catch {
      // Ignore cleanup race
    }
  }
}

function scrubProtectedDotfileViolations(
  plan: ProtectedDotfileGuardPlan,
  backend: PlatformSandboxBackendId,
  commandLabel?: string,
): PlatformSandboxViolation[] {
  const violations: PlatformSandboxViolation[] = []
  for (const target of plan.nonExistentTargets) {
    let created = false
    try {
      lstatSync(target)
      created = true
    } catch {
      created = false
    }
    if (!created) continue
    try {
      rmSync(target, { recursive: true, force: true })
    } catch {
      // Best-effort removal
    }
    violations.push({
      timestamp: Date.now(),
      backend,
      kind: 'filesystem-write',
      operation: 'protected-path-scrubbed',
      target,
      ...(commandLabel ? { command: commandLabel } : {}),
      raw: `Scrubbed newly created protected file/directory "${target}" after sandboxed execution`,
    })
  }
  return violations
}

function scrubBareGitEscapeMarkers(
  plan: BareGitScrubPlan,
  backend: PlatformSandboxBackendId,
  commandLabel?: string,
): PlatformSandboxViolation[] {
  const violations: PlatformSandboxViolation[] = []
  for (const entry of plan.nonGitRoots) {
    // If a normal `.git` directory was intentionally initialized, skip bare-git scrubbing
    if (existsSync(join(entry.root, '.git'))) continue
    for (const marker of BARE_GIT_ESCAPE_MARKERS) {
      if (entry.preExistingMarkers.has(marker)) continue
      const target = join(entry.root, marker)
      if (!existsSync(target)) continue
      try {
        rmSync(target, { recursive: true, force: true })
        violations.push({
          timestamp: Date.now(),
          backend,
          kind: 'filesystem-write',
          operation: 'bare-git-escape-scrubbed',
          target,
          ...(commandLabel ? { command: commandLabel } : {}),
          raw: `Scrubbed newly created bare-git marker "${marker}" in non-git root ${entry.root}`,
        })
      } catch {
        // Ignore
      }
    }
  }
  return violations
}

export interface PreparedProxyContext {
  httpPort: number
  socksPort: number
  env: Record<string, string>
  httpSocketPath?: string
  socksSocketPath?: string
  scratchDir?: string
  captureBlockedCursor?: () => number
  collectBlockedViolations?: (
    sinceCursor: number,
    backend: PlatformSandboxBackendId,
    commandLabel?: string,
  ) => PlatformSandboxViolation[]
  dispose?: () => Promise<void>
}

export interface SandboxManagerOptions {
  statusResolver?: (workspaceRoot?: string) => PlatformSandboxStatus
  linuxBwrapProbe?: (disallowedRoots: readonly string[]) => LinuxSandboxAvailability
  windowsSandboxProbe?: () => WindowsSandboxSupport
  windowsAclRunner?: WindowsAclRunner
}

function mapBlockedProxyEntriesToViolations(
  proxy: SandboxNetworkProxy,
  sinceCursor: number,
  backend: PlatformSandboxBackendId,
  commandLabel?: string,
): PlatformSandboxViolation[] {
  const entries = proxy.getBlockedRequests(sinceCursor)
  const seenHosts = new Set<string>()
  const out: PlatformSandboxViolation[] = []
  for (const entry of entries) {
    const key = `${entry.host}`
    if (seenHosts.has(key)) continue
    seenHosts.add(key)
    out.push({
      timestamp: entry.timestamp,
      backend,
      kind: 'network',
      operation: 'proxy-connect',
      target: entry.host,
      ...(commandLabel ? { command: commandLabel } : {}),
      raw: entry.reason,
    })
  }
  return out
}

export class SandboxManager {
  private proxy: SandboxNetworkProxy | null = null
  private readonly activeUdsProxies = new Set<SandboxNetworkProxy>()
  private readonly recentViolations: PlatformSandboxViolation[] = []

  constructor(private readonly options: SandboxManagerOptions = {}) {}

  getStatus(workspaceRoot?: string): PlatformSandboxStatus {
    if (this.options.statusResolver) {
      return this.options.statusResolver(workspaceRoot)
    }
    return detectSandboxRuntimeStatus(process.platform, workspaceRoot ? [workspaceRoot] : [])
  }

  getRecentViolations(): PlatformSandboxViolation[] {
    return [...this.recentViolations]
  }

  private pushViolations(items: readonly PlatformSandboxViolation[]): void {
    for (const item of items) {
      this.recentViolations.push(item)
      if (this.recentViolations.length > 200) {
        this.recentViolations.shift()
      }
    }
  }

  private async ensureNetworkProxy(
    config: PlatformSandboxConfig,
    backend: PlatformSandboxStatus['backend'],
  ): Promise<PreparedProxyContext> {
    if (!this.proxy) {
      this.proxy = new SandboxNetworkProxy({
        allowedDomains: config.network.allowedDomains,
        deniedDomains: config.network.deniedDomains,
        allowLocalBinding: config.network.allowLocalBinding,
        backend,
      })
    } else {
      this.proxy.updatePolicy({
        allowedDomains: config.network.allowedDomains,
        deniedDomains: config.network.deniedDomains,
        allowLocalBinding: config.network.allowLocalBinding,
        backend,
      })
    }
    const activeProxy = this.proxy
    const ports = await activeProxy.start()
    const targetPlatform: NodeJS.Platform = backend === 'windows-restricted' ? 'win32' : process.platform
    return {
      httpPort: ports.httpPort,
      socksPort: ports.socksPort,
      env: activeProxy.buildProxyEnvironment({ platform: targetPlatform }),
      captureBlockedCursor: () => activeProxy.getBlockedRequestCursor(),
      collectBlockedViolations: (sinceCursor, activeBackend, commandLabel) =>
        mapBlockedProxyEntriesToViolations(activeProxy, sinceCursor, activeBackend, commandLabel),
    }
  }

  private async startLinuxUdsProxy(
    config: PlatformSandboxConfig,
    scratchDir: string,
  ): Promise<PreparedProxyContext> {
    const unixSocketsDir = join(scratchDir, 'proxy')
    const udsProxy = new SandboxNetworkProxy({
      allowedDomains: config.network.allowedDomains,
      deniedDomains: config.network.deniedDomains,
      allowLocalBinding: config.network.allowLocalBinding,
      backend: 'linux-bwrap',
      unixSocketsDir,
      listenTcp: false,
    })
    const started = await udsProxy.start()
    this.activeUdsProxies.add(udsProxy)
    const innerHttpPort = DEFAULT_INNER_HTTP_PROXY_PORT
    const innerSocksPort = DEFAULT_INNER_SOCKS_PROXY_PORT
    return {
      httpPort: innerHttpPort,
      socksPort: innerSocksPort,
      httpSocketPath: started.httpSocketPath,
      socksSocketPath: started.socksSocketPath,
      scratchDir,
      env: udsProxy.buildProxyEnvironment({
        httpPort: innerHttpPort,
        socksPort: innerSocksPort,
        platform: 'linux',
      }),
      captureBlockedCursor: () => udsProxy.getBlockedRequestCursor(),
      collectBlockedViolations: (sinceCursor, activeBackend, commandLabel) =>
        mapBlockedProxyEntriesToViolations(udsProxy, sinceCursor, activeBackend, commandLabel),
      dispose: async () => {
        this.activeUdsProxies.delete(udsProxy)
        await udsProxy.stop()
      },
    }
  }

  async prepareInvocation(request: SandboxWrapRequest): Promise<PreparedSandboxInvocation> {
    const wantsUnsandboxed = request.unsandboxed === true || request.profile === 'danger-full-access' || !request.config.enabled
    const forcedByDenyRead = (request.unsandboxed === true || request.profile === 'danger-full-access')
      && request.config.enabled
      && request.config.filesystem.denyRead.length > 0
      && (request.unsandboxed !== true || request.config.allowUnsandboxedCommands)
    const effectiveProfile = forcedByDenyRead ? 'workspace-write' : request.profile
    const effectiveNetworkMode = effectiveProfile === 'read-only' && request.config.network.mode === 'open'
      ? 'isolated'
      : request.config.network.mode

    let proxyInfo: PreparedProxyContext | undefined
    if ((!wantsUnsandboxed || forcedByDenyRead) && effectiveNetworkMode === 'allowlist') {
      const status = this.getStatus(request.workspaceRoot)
      if (status.available && (status.backend === 'macos-seatbelt' || status.backend === 'windows-restricted')) {
        proxyInfo = await this.ensureNetworkProxy(request.config, status.backend)
      } else if (status.available && status.backend === 'linux-bwrap') {
        if (status.capabilities.proxyDomainFiltering) {
          const scratchDir = createIsolatedScratchDir('linux')
          try {
            proxyInfo = await this.startLinuxUdsProxy(request.config, scratchDir)
          } catch (error) {
            try { rmSync(scratchDir, { recursive: true, force: true }) } catch {}
            throw error
          }
        } else if (request.config.failIfUnavailable) {
          throw new SandboxUnavailableError(
            'Linux sandbox network allowlist mode requires both bubblewrap (bwrap) and socat, which is unavailable on this host.',
          )
        }
      }
    }

    try {
      return this.prepareInvocationSync(request, proxyInfo)
    } catch (error) {
      if (proxyInfo?.dispose) {
        await proxyInfo.dispose()
      }
      if (proxyInfo?.scratchDir) {
        try { rmSync(proxyInfo.scratchDir, { recursive: true, force: true }) } catch {}
      }
      throw error
    }
  }

  prepareInvocationSync(
    request: SandboxWrapRequest,
    prewarmedProxy?: PreparedProxyContext,
  ): PreparedSandboxInvocation {
    const wantsUnsandboxed = request.unsandboxed === true || request.profile === 'danger-full-access' || !request.config.enabled

    // Enforce Denied-Read Invariant & allowUnsandboxedCommands lock
    if (wantsUnsandboxed) {
      if (request.profile !== 'danger-full-access' && !request.config.enabled && request.config.failIfUnavailable) {
        throw new SandboxUnavailableError(
          `Capability profile "${request.profile}" requires OS sandboxing, which is currently disabled in configuration.`,
        )
      }
      if (request.unsandboxed === true && !request.config.allowUnsandboxedCommands) {
        throw new SandboxPolicyViolationError(
          'Unsandboxed command escalation is prohibited by sandbox.allowUnsandboxedCommands=false.',
        )
      }
      if ((request.unsandboxed === true || request.profile === 'danger-full-access') && request.config.filesystem.denyRead.length > 0) {
        // When denyRead restrictions exist, never drop the OS sandbox: widen to workspace-write inside an OS sandbox that supports read-deny!
        const status = this.getStatus(request.workspaceRoot)
        if (!status.available || !status.capabilities.filesystemReadDeny) {
          throw new SandboxUnavailableError(
            'Cannot enforce sandbox.filesystem.denyRead restrictions because OS read-deny sandboxing is unavailable on this host.',
          )
        }
        return this.prepareSandboxedInvocationSync({
          ...request,
          unsandboxed: false,
          profile: 'workspace-write',
        }, status, prewarmedProxy)
      }

      const env = buildSanitizedChildEnv({
        overrides: request.env,
        scrubVcsTokens: false,
        allowDangerousOverrides: request.profile === 'danger-full-access' || Boolean(request.allowApprovedEnvOverrides),
      })
      return {
        executable: request.executable,
        args: [...request.args],
        cwd: request.cwd,
        env,
        sandboxed: false,
        backend: 'none',
        finalize: async (): Promise<PlatformSandboxReceipt> => ({
          sandboxed: false,
          backend: 'none',
          profile: request.profile,
          networkMode: 'open',
          writableRoots: [],
          deniedWritePaths: [],
          deniedReadPaths: [],
        }),
      }
    }

    const status = this.getStatus(request.workspaceRoot)
    if (!status.available) {
      if (request.config.failIfUnavailable || request.profile !== 'danger-full-access') {
        throw new SandboxUnavailableError(
          status.reason || `OS-level sandboxing is required for "${request.profile}" profile, but no supported kernel sandbox is available.`,
        )
      }
      const env = buildSanitizedChildEnv({
        overrides: request.env,
        allowDangerousOverrides: Boolean(request.allowApprovedEnvOverrides),
      })
      return {
        executable: request.executable,
        args: [...request.args],
        cwd: request.cwd,
        env,
        sandboxed: false,
        backend: 'none',
        finalize: async (): Promise<PlatformSandboxReceipt> => ({
          sandboxed: false,
          backend: 'none',
          profile: request.profile,
          networkMode: 'open',
          writableRoots: [],
          deniedWritePaths: [],
          deniedReadPaths: [],
        }),
      }
    }

    return this.prepareSandboxedInvocationSync(request, status, prewarmedProxy)
  }

  private prepareSandboxedInvocationSync(
    request: SandboxWrapRequest,
    status: PlatformSandboxStatus,
    proxyInfo?: PreparedProxyContext,
  ): PreparedSandboxInvocation {
    if (
      request.config.filesystem.denyRead.length > 0
      && !status.capabilities.filesystemReadDeny
      && request.config.failIfUnavailable
    ) {
      throw new SandboxUnavailableError(
        `Cannot enforce sandbox.filesystem.denyRead restrictions because backend "${status.backend}" does not support kernel read-deny.`,
      )
    }

    const effectiveNetworkMode = request.profile === 'read-only' && request.config.network.mode === 'open'
      ? 'isolated'
      : request.config.network.mode

    if (
      status.backend === 'linux-bwrap'
      && effectiveNetworkMode === 'allowlist'
      && !status.capabilities.proxyDomainFiltering
      && request.config.failIfUnavailable
    ) {
      throw new SandboxUnavailableError(
        'Linux sandbox network allowlist mode requires both bubblewrap (bwrap) and socat, which is unavailable on this host.',
      )
    }

    const backendPlatform: NodeJS.Platform = status.backend === 'linux-bwrap'
      ? 'linux'
      : (status.backend === 'windows-restricted' ? 'win32' : process.platform)

    const scratchDir = proxyInfo?.scratchDir ?? createIsolatedScratchDir(backendPlatform)
    const sessionTag = `FLUXSBX_${randomBytes(6).toString('hex')}`
    const effectiveConfig: PlatformSandboxConfig = {
      ...request.config,
      network: {
        ...request.config.network,
        mode: effectiveNetworkMode,
      },
    }

    const bareGitPlan = request.profile === 'workspace-write'
      ? prepareBareGitScrubPlan([request.workspaceRoot, request.cwd], backendPlatform)
      : { nonGitRoots: [] }

    const proxyBlockedCursor = proxyInfo?.captureBlockedCursor?.() ?? 0
    const scrubVcsTokens = request.profile === 'read-only' || effectiveNetworkMode === 'isolated'

    // Sanitize baseEnv + caller overrides FIRST (preserving dangerous overrides ONLY when explicitly approved),
    // then layer trusted sandbox proxy & scratch variables so GIT_SSH_COMMAND from proxy is never stripped.
    const childEnv = buildSanitizedChildEnv({
      overrides: request.env,
      scrubVcsTokens,
      allowDangerousOverrides: Boolean(request.allowApprovedEnvOverrides),
      platform: backendPlatform,
    })

    if (proxyInfo) {
      for (const [key, value] of Object.entries(proxyInfo.env)) {
        if (key === 'GIT_SSH_COMMAND' && childEnv.GIT_SSH_COMMAND) {
          continue
        }
        childEnv[key] = value
      }
    }

    childEnv.FLUXAGENT_SANDBOX = '1'
    childEnv.FLUXAGENT_SANDBOX_BACKEND = status.backend
    childEnv.FLUXAGENT_SANDBOX_PROFILE = request.profile
    childEnv.TMPDIR = scratchDir
    childEnv.TMP = scratchDir
    childEnv.TEMP = scratchDir
    childEnv.TMPPREFIX = join(scratchDir, 'zsh')
    childEnv.GIT_EDITOR = 'true'

    if (status.backend === 'macos-seatbelt') {
      try {
        const compiled = compileMacosSeatbeltPolicy({
          sessionTag,
          profile: request.profile,
          workspaceRoot: request.workspaceRoot,
          scratchDir,
          config: effectiveConfig,
          proxyPorts: proxyInfo ? { httpPort: proxyInfo.httpPort, socksPort: proxyInfo.socksPort } : undefined,
        })
        const wrappedArgs = compiled.buildCommandArgs(request.executable, request.args)
        return {
          executable: compiled.executable,
          args: wrappedArgs,
          cwd: request.cwd,
          env: childEnv,
          sandboxed: true,
          backend: 'macos-seatbelt',
          sessionTag,
          finalize: async outcome => {
            const proxyViolations = proxyInfo?.collectBlockedViolations
              ? proxyInfo.collectBlockedViolations(proxyBlockedCursor, 'macos-seatbelt', request.commandLabel)
              : []
            if (proxyInfo?.dispose) {
              await proxyInfo.dispose()
            }
            try {
              rmSync(scratchDir, { recursive: true, force: true })
            } catch {}
            const scrubViolations = scrubBareGitEscapeMarkers(bareGitPlan, 'macos-seatbelt', request.commandLabel)
            const seatbeltViolations = shouldQueryMacosSeatbeltLog(
              outcome.exitCode,
              outcome.exitSignal,
              outcome.stderr,
              outcome.stdout,
              proxyViolations,
            )
              ? await queryMacosSeatbeltViolations(sessionTag, request.commandLabel, DEFAULT_SEATBELT_LOG_TIMEOUT_MS)
              : []
            const merged = [...proxyViolations, ...seatbeltViolations, ...scrubViolations]
            const analysis = analyzeOutputForSandboxDenial({
              backend: 'macos-seatbelt',
              exitCode: outcome.exitCode,
              exitSignal: outcome.exitSignal,
              stdout: outcome.stdout,
              stderr: outcome.stderr,
              commandLabel: request.commandLabel,
              existingViolations: merged,
              deniedWritePaths: compiled.deniedWritePaths,
              deniedReadPaths: compiled.deniedReadPaths,
            })
            const allViolations = [...merged, ...analysis.synthesizedViolations]
            if (allViolations.length > 0) {
              this.pushViolations(allViolations)
            }
            return {
              sandboxed: true,
              backend: 'macos-seatbelt',
              profile: request.profile,
              networkMode: effectiveNetworkMode,
              writableRoots: compiled.writableRoots,
              deniedWritePaths: compiled.deniedWritePaths,
              deniedReadPaths: compiled.deniedReadPaths,
              ...(proxyInfo ? { proxy: { httpPort: proxyInfo.httpPort, socksPort: proxyInfo.socksPort } } : {}),
              likelySandboxDenied: analysis.likelySandboxDenied || proxyViolations.length > 0 || scrubViolations.length > 0,
              ...(allViolations.length > 0 ? { violations: allViolations } : {}),
            }
          },
        }
      } catch (error) {
        try {
          rmSync(scratchDir, { recursive: true, force: true })
        } catch {}
        throw error
      }
    }

    if (status.backend === 'linux-bwrap') {
      try {
        const probe = this.options.linuxBwrapProbe
          ? this.options.linuxBwrapProbe([request.workspaceRoot])
          : detectLinuxBwrapAvailability([request.workspaceRoot])
        if (!probe.available || !probe.bwrapPath) {
          throw new SandboxUnavailableError(probe.reason || 'Linux bwrap executable unavailable')
        }

        let seccompBpfPath: string | undefined
        if (isSeccompArchSupported(process.arch)) {
          const bpfBytecode = compileSeccompBpf({
            arch: process.arch,
            blockVsock: effectiveNetworkMode !== 'open',
          })
          seccompBpfPath = join(scratchDir, 'seccomp.bpf')
          writeFileSync(seccompBpfPath, bpfBytecode, { mode: 0o400 })
        }

        const compiled = compileLinuxBwrapInvocation({
          bwrapPath: probe.bwrapPath,
          socatPath: probe.socatPath,
          profile: request.profile,
          workspaceRoot: request.workspaceRoot,
          cwd: request.cwd,
          scratchDir,
          config: effectiveConfig,
          seccompBpfPath,
          proxyUnixSockets: proxyInfo?.httpSocketPath
            ? {
                httpSocketPath: proxyInfo.httpSocketPath,
                socksSocketPath: proxyInfo.socksSocketPath,
                innerHttpPort: proxyInfo.httpPort,
                innerSocksPort: proxyInfo.socksPort,
              }
            : undefined,
        })
        const wrappedArgs = compiled.buildCommandArgs(request.executable, request.args)
        return {
          executable: compiled.executable,
          args: wrappedArgs,
          cwd: request.cwd,
          env: childEnv,
          sandboxed: true,
          backend: 'linux-bwrap',
          sessionTag,
          cleanupEmptyMountStubs: [...compiled.cleanupEmptyMountStubs],
          finalize: async outcome => {
            const proxyViolations = proxyInfo?.collectBlockedViolations
              ? proxyInfo.collectBlockedViolations(proxyBlockedCursor, 'linux-bwrap', request.commandLabel)
              : []
            if (proxyInfo?.dispose) {
              await proxyInfo.dispose()
            }
            try {
              rmSync(scratchDir, { recursive: true, force: true })
            } catch {}
            cleanupEmptyMountStubDirs(compiled.cleanupEmptyMountStubs)
            const dotfileViolations = scrubProtectedDotfileViolations(
              compiled.dotfileGuardPlan,
              'linux-bwrap',
              request.commandLabel,
            )
            const scrubViolations = scrubBareGitEscapeMarkers(bareGitPlan, 'linux-bwrap', request.commandLabel)
            const merged = [...proxyViolations, ...dotfileViolations, ...scrubViolations]
            const analysis = analyzeOutputForSandboxDenial({
              backend: 'linux-bwrap',
              exitCode: outcome.exitCode,
              exitSignal: outcome.exitSignal,
              stdout: outcome.stdout,
              stderr: outcome.stderr,
              commandLabel: request.commandLabel,
              existingViolations: merged,
              deniedWritePaths: compiled.deniedWritePaths,
              deniedReadPaths: compiled.deniedReadPaths,
            })
            const allViolations = [...merged, ...analysis.synthesizedViolations]
            if (allViolations.length > 0) {
              this.pushViolations(allViolations)
            }
            return {
              sandboxed: true,
              backend: 'linux-bwrap',
              profile: request.profile,
              networkMode: effectiveNetworkMode,
              writableRoots: compiled.writableRoots,
              deniedWritePaths: compiled.deniedWritePaths,
              deniedReadPaths: compiled.deniedReadPaths,
              ...(proxyInfo ? { proxy: { httpPort: proxyInfo.httpPort, socksPort: proxyInfo.socksPort } } : {}),
              likelySandboxDenied:
                analysis.likelySandboxDenied
                || proxyViolations.length > 0
                || dotfileViolations.length > 0
                || scrubViolations.length > 0,
              ...(allViolations.length > 0 ? { violations: allViolations } : {}),
            }
          },
        }
      } catch (error) {
        try {
          rmSync(scratchDir, { recursive: true, force: true })
        } catch {}
        throw error
      }
    }

    if (status.backend === 'windows-restricted') {
      try {
        const support = this.options.windowsSandboxProbe
          ? this.options.windowsSandboxProbe()
          : detectWindowsSandboxSupport({ platform: 'win32' })
        if (!support.available) {
          throw new SandboxUnavailableError(support.reason || 'Windows restricted sandbox is unavailable')
        }

        const compiled = prepareWindowsRestrictedSandbox({
          support,
          profile: request.profile,
          workspaceRoot: request.workspaceRoot,
          cwd: request.cwd,
          scratchDir,
          config: effectiveConfig,
          aclRunner: this.options.windowsAclRunner,
        })

        for (const [key, value] of Object.entries(compiled.extraEnv)) {
          childEnv[key] = value
        }

        const wrapped = compiled.wrapExecutableAndArgs(request.executable, request.args)
        return {
          executable: wrapped.executable,
          args: wrapped.args,
          cwd: request.cwd,
          env: childEnv,
          sandboxed: true,
          backend: 'windows-restricted',
          sessionTag,
          finalize: async outcome => {
            try {
              compiled.restoreLocks()
            } finally {
              if (proxyInfo?.dispose) {
                await proxyInfo.dispose()
              }
              try {
                rmSync(scratchDir, { recursive: true, force: true })
              } catch {}
            }
            const proxyViolations = proxyInfo?.collectBlockedViolations
              ? proxyInfo.collectBlockedViolations(proxyBlockedCursor, 'windows-restricted', request.commandLabel)
              : []
            const dotfileViolations = scrubProtectedDotfileViolations(
              compiled.dotfileGuardPlan,
              'windows-restricted',
              request.commandLabel,
            )
            const scrubViolations = scrubBareGitEscapeMarkers(bareGitPlan, 'windows-restricted', request.commandLabel)
            const merged = [...proxyViolations, ...dotfileViolations, ...scrubViolations]
            const analysis = analyzeOutputForSandboxDenial({
              backend: 'windows-restricted',
              exitCode: outcome.exitCode,
              exitSignal: outcome.exitSignal,
              stdout: outcome.stdout,
              stderr: outcome.stderr,
              commandLabel: request.commandLabel,
              existingViolations: merged,
              deniedWritePaths: compiled.deniedWritePaths,
              deniedReadPaths: compiled.deniedReadPaths,
            })
            const allViolations = [...merged, ...analysis.synthesizedViolations]
            if (allViolations.length > 0) {
              this.pushViolations(allViolations)
            }
            return {
              sandboxed: true,
              backend: 'windows-restricted',
              profile: request.profile,
              networkMode: effectiveNetworkMode,
              writableRoots: compiled.writableRoots,
              deniedWritePaths: compiled.deniedWritePaths,
              deniedReadPaths: compiled.deniedReadPaths,
              ...(proxyInfo ? { proxy: { httpPort: proxyInfo.httpPort, socksPort: proxyInfo.socksPort } } : {}),
              likelySandboxDenied:
                analysis.likelySandboxDenied
                || proxyViolations.length > 0
                || dotfileViolations.length > 0
                || scrubViolations.length > 0,
              ...(allViolations.length > 0 ? { violations: allViolations } : {}),
            }
          },
        }
      } catch (error) {
        try {
          rmSync(scratchDir, { recursive: true, force: true })
        } catch {}
        throw error
      }
    }

    try {
      rmSync(scratchDir, { recursive: true, force: true })
    } catch {}
    throw new SandboxUnavailableError(`Unsupported sandbox backend: ${status.backend}`)
  }

  async shutdown(): Promise<void> {
    const tasks: Promise<void>[] = []
    if (this.proxy) {
      const active = this.proxy
      this.proxy = null
      tasks.push(active.stop())
    }
    for (const udsProxy of [...this.activeUdsProxies]) {
      this.activeUdsProxies.delete(udsProxy)
      tasks.push(udsProxy.stop())
    }
    await Promise.allSettled(tasks)
  }
}
