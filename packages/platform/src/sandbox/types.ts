export type PlatformCapabilityProfile = 'read-only' | 'workspace-write' | 'danger-full-access'

export type PlatformSandboxBackendId = 'macos-seatbelt' | 'linux-bwrap' | 'windows-restricted' | 'none'

export type PlatformSandboxNetworkMode = 'isolated' | 'allowlist' | 'open'

export interface PlatformSandboxFilesystemConfig {
  writableRoots: string[]
  denyWrite: string[]
  denyRead: string[]
  allowRead: string[]
  allowGitConfig: boolean
}

export interface PlatformSandboxNetworkConfig {
  mode: PlatformSandboxNetworkMode
  allowedDomains: string[]
  deniedDomains: string[]
  allowLocalBinding: boolean
  allowUnixSockets: string[]
}

export interface PlatformSandboxConfig {
  enabled: boolean
  failIfUnavailable: boolean
  autoAllowSandboxedCommands: boolean
  allowUnsandboxedCommands: boolean
  excludedCommands: string[]
  filesystem: PlatformSandboxFilesystemConfig
  network: PlatformSandboxNetworkConfig
}

export type PlatformSandboxViolationKind =
  | 'filesystem-read'
  | 'filesystem-write'
  | 'network'
  | 'process'
  | 'ipc'
  | 'syscall'

export interface PlatformSandboxViolation {
  timestamp: number
  backend: PlatformSandboxBackendId
  kind: PlatformSandboxViolationKind
  operation: string
  target?: string
  command?: string
  raw?: string
}

export interface PlatformSandboxReceipt {
  sandboxed: boolean
  backend: PlatformSandboxBackendId
  profile: PlatformCapabilityProfile
  networkMode: PlatformSandboxNetworkMode
  writableRoots: string[]
  deniedWritePaths: string[]
  deniedReadPaths: string[]
  proxy?: {
    httpPort: number
    socksPort?: number
  }
  likelySandboxDenied?: boolean
  violations?: PlatformSandboxViolation[]
}

export interface PlatformSandboxStatus {
  available: boolean
  backend: PlatformSandboxBackendId
  platform: string
  reason?: string
  capabilities: {
    filesystemReadDeny: boolean
    filesystemWriteAllowlist: boolean
    protectedSubpathCarveouts: boolean
    networkIsolation: boolean
    proxyDomainFiltering: boolean
    violationTelemetry: boolean
  }
}

export interface SandboxWrapRequest {
  executable: string
  args: string[]
  cwd: string
  workspaceRoot: string
  profile: PlatformCapabilityProfile
  config: PlatformSandboxConfig
  env?: Record<string, string | undefined>
  commandLabel?: string
  /** Force unsandboxed host execution when explicitly approved and permitted by policy. */
  unsandboxed?: boolean
  /** Permit explicit user-approved dangerous env overrides (e.g. PATH, PYTHONPATH) through env scrubbing. */
  allowApprovedEnvOverrides?: boolean
}

export type SandboxInvocationRequest = SandboxWrapRequest

export interface PreparedSandboxInvocation {
  executable: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  sandboxed: boolean
  backend: PlatformSandboxBackendId
  sessionTag?: string
  /** Empty mountpoint stub directories created for Linux bwrap read-only tmpfs masks, removed in finalize(). */
  cleanupEmptyMountStubs?: string[]
  finalize(outcome: {
    exitCode: number | null
    exitSignal?: string | null
    stdout?: string
    stderr?: string
  }): Promise<PlatformSandboxReceipt>
}
