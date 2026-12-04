import type { CapabilityProfile } from './agentTypes'

export type SandboxBackendId = 'macos-seatbelt' | 'linux-bwrap' | 'windows-restricted' | 'none'

export type SandboxNetworkMode = 'isolated' | 'allowlist' | 'open'

export interface SandboxFilesystemConfig {
  /** Extra host directories allowed for writes in workspace-write mode. */
  writableRoots: string[]
  /** Subpaths or basenames inside writable roots that remain kernel-protected read-only. */
  denyWrite: string[]
  /** Paths or glob patterns denied for reading inside the OS sandbox. */
  denyRead: string[]
  /** Narrow paths re-allowed inside denied read roots. */
  allowRead: string[]
  /** Allow sandboxed processes to mutate .git/config (hooks remain blocked). */
  allowGitConfig: boolean
}

export interface SandboxNetworkConfig {
  /** Kernel network isolation mode for sandboxed processes. */
  mode: SandboxNetworkMode
  /** Allowed destination hostnames or subdomain patterns (e.g. `*.npmjs.org`, `github.com`) when mode is `allowlist`. */
  allowedDomains: string[]
  /** Explicitly denied destination hostnames or patterns (always overrides allowedDomains). */
  deniedDomains: string[]
  /** Allow binding and connecting to loopback 127.0.0.1 / ::1 ports for local dev/test servers. */
  allowLocalBinding: boolean
  /** Explicit Unix domain socket paths permitted inside the sandbox. */
  allowUnixSockets: string[]
}

export interface SandboxConfig {
  /** Enable OS-level kernel sandboxing for shell, background, and subprocess execution. */
  enabled: boolean
  /** Refuse command execution instead of downgrading to unsandboxed host execution when OS sandboxing is unavailable. */
  failIfUnavailable: boolean
  /** Auto-approve non-destructive sandboxed commands under `agent` approval policy. */
  autoAllowSandboxedCommands: boolean
  /** Permit explicit user-approved unsandboxed escalation when no denyRead restrictions are active. */
  allowUnsandboxedCommands: boolean
  /** Command prefixes that require unsandboxed host execution and explicit approval (e.g. `docker`). */
  excludedCommands: string[]
  filesystem: SandboxFilesystemConfig
  network: SandboxNetworkConfig
}

export type SandboxViolationKind =
  | 'filesystem-read'
  | 'filesystem-write'
  | 'network'
  | 'process'
  | 'ipc'
  | 'syscall'

export interface SandboxViolationRecord {
  timestamp: number
  backend: SandboxBackendId
  kind: SandboxViolationKind
  operation: string
  target?: string
  command?: string
  raw?: string
}

export interface SandboxExecutionReceipt {
  sandboxed: boolean
  backend: SandboxBackendId
  profile: CapabilityProfile
  networkMode: SandboxNetworkMode
  writableRoots: string[]
  deniedWritePaths: string[]
  deniedReadPaths: string[]
  proxy?: {
    httpPort: number
    socksPort?: number
  }
  likelySandboxDenied?: boolean
  violations?: SandboxViolationRecord[]
}

export interface SandboxRuntimeCapabilities {
  filesystemReadDeny: boolean
  filesystemWriteAllowlist: boolean
  protectedSubpathCarveouts: boolean
  networkIsolation: boolean
  proxyDomainFiltering: boolean
  violationTelemetry: boolean
}

export interface SandboxRuntimeStatus {
  available: boolean
  backend: SandboxBackendId
  platform: string
  reason?: string
  capabilities: SandboxRuntimeCapabilities
}

export const SANDBOX_NETWORK_MODES: readonly SandboxNetworkMode[] = ['isolated', 'allowlist', 'open'] as const

export const DEFAULT_SANDBOX_ALLOWED_DOMAINS: readonly string[] = [
  'registry.npmjs.org',
  '*.npmjs.org',
  'registry.yarnpkg.com',
  '*.pnpm.io',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'static.crates.io',
  'index.crates.io',
  'proxy.golang.org',
  'sum.golang.org',
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'jsr.io',
  'npm.jsr.io',
] as const

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  enabled: true,
  failIfUnavailable: true,
  autoAllowSandboxedCommands: true,
  allowUnsandboxedCommands: true,
  excludedCommands: [],
  filesystem: {
    writableRoots: [],
    denyWrite: [],
    denyRead: [],
    allowRead: [],
    allowGitConfig: false,
  },
  network: {
    mode: 'allowlist',
    allowedDomains: [...DEFAULT_SANDBOX_ALLOWED_DOMAINS],
    deniedDomains: [],
    allowLocalBinding: true,
    allowUnixSockets: [],
  },
}

function normalizeStringList(value: unknown, fallback: readonly string[] = []): string[] {
  if (!Array.isArray(value)) return [...fallback]
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.includes('\0') || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

export function normalizeSandboxNetworkMode(
  value: unknown,
  fallback: SandboxNetworkMode = DEFAULT_SANDBOX_CONFIG.network.mode,
): SandboxNetworkMode {
  if (value === 'isolated' || value === 'allowlist' || value === 'open') return value
  return fallback
}

export function normalizeDomainPattern(pattern: string): string | null {
  const trimmed = pattern.trim().toLowerCase()
  if (!trimmed || trimmed === '*' || trimmed === '**' || trimmed === '*.*') return null
  if (trimmed.includes('/') || trimmed.includes(':') || trimmed.includes(' ')) return null
  return trimmed
}

export function normalizeDomainList(value: unknown, fallback: readonly string[] = []): string[] {
  const raw = Array.isArray(value) ? value : fallback
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const normalized = normalizeDomainPattern(entry)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

export function normalizeSandboxConfig(raw?: Partial<SandboxConfig> | null): SandboxConfig {
  const fsRaw = raw?.filesystem
  const netRaw = raw?.network
  return {
    enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : DEFAULT_SANDBOX_CONFIG.enabled,
    failIfUnavailable: raw?.failIfUnavailable !== undefined
      ? Boolean(raw.failIfUnavailable)
      : DEFAULT_SANDBOX_CONFIG.failIfUnavailable,
    autoAllowSandboxedCommands: raw?.autoAllowSandboxedCommands !== undefined
      ? Boolean(raw.autoAllowSandboxedCommands)
      : DEFAULT_SANDBOX_CONFIG.autoAllowSandboxedCommands,
    allowUnsandboxedCommands: raw?.allowUnsandboxedCommands !== undefined
      ? Boolean(raw.allowUnsandboxedCommands)
      : DEFAULT_SANDBOX_CONFIG.allowUnsandboxedCommands,
    excludedCommands: normalizeStringList(raw?.excludedCommands, DEFAULT_SANDBOX_CONFIG.excludedCommands),
    filesystem: {
      writableRoots: normalizeStringList(fsRaw?.writableRoots, DEFAULT_SANDBOX_CONFIG.filesystem.writableRoots),
      denyWrite: normalizeStringList(fsRaw?.denyWrite, DEFAULT_SANDBOX_CONFIG.filesystem.denyWrite),
      denyRead: normalizeStringList(fsRaw?.denyRead, DEFAULT_SANDBOX_CONFIG.filesystem.denyRead),
      allowRead: normalizeStringList(fsRaw?.allowRead, DEFAULT_SANDBOX_CONFIG.filesystem.allowRead),
      allowGitConfig: fsRaw?.allowGitConfig === true,
    },
    network: {
      mode: normalizeSandboxNetworkMode(netRaw?.mode, DEFAULT_SANDBOX_CONFIG.network.mode),
      allowedDomains: normalizeDomainList(
        netRaw?.allowedDomains !== undefined ? netRaw.allowedDomains : DEFAULT_SANDBOX_CONFIG.network.allowedDomains,
      ),
      deniedDomains: normalizeDomainList(netRaw?.deniedDomains, DEFAULT_SANDBOX_CONFIG.network.deniedDomains),
      allowLocalBinding: netRaw?.allowLocalBinding !== undefined
        ? Boolean(netRaw.allowLocalBinding)
        : DEFAULT_SANDBOX_CONFIG.network.allowLocalBinding,
      allowUnixSockets: normalizeStringList(netRaw?.allowUnixSockets, DEFAULT_SANDBOX_CONFIG.network.allowUnixSockets),
    },
  }
}

/**
 * Enforces the Denied-Read Invariant: when any `denyRead` rules are configured,
 * unsandboxed execution on the host is strictly forbidden so read restrictions
 * cannot be bypassed by command escalation.
 */
export function canExecuteUnsandboxed(config: SandboxConfig): boolean {
  if (!config.allowUnsandboxedCommands) return false
  if (config.filesystem.denyRead.length > 0) return false
  return true
}

export function formatSandboxViolationsTag(violations: readonly SandboxViolationRecord[]): string {
  if (!violations.length) return ''
  const lines = violations.slice(0, 12).map(v => {
    const target = v.target ? ` target="${v.target.replace(/"/g, "'")}"` : ''
    return `  <violation backend="${v.backend}" kind="${v.kind}" operation="${v.operation}"${target} />`
  })
  return `<sandbox_violations>\n${lines.join('\n')}\n</sandbox_violations>`
}
