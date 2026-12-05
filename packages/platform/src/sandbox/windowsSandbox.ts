import type { ProtectedDotfileGuardPlan } from './pathCarveouts'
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

const WINDOWS_SANDBOX_UNSUPPORTED_REASON =
  'Windows native process sandboxing is not supported; explicit host approval is required for command execution'

/**
 * Honestly reports native Windows process sandboxing as unavailable.
 * We intentionally do not mutate host NTFS ACLs (e.g. via `icacls /deny`), which
 * provides no real process isolation and can leave workspace directories locked on crash.
 */
export function detectWindowsSandboxSupport(options: DetectWindowsSandboxOptions = {}): WindowsSandboxSupport {
  const effectivePlatform = options.platform ?? process.platform
  if (effectivePlatform !== 'win32') {
    return {
      available: false,
      reason: `Windows native process sandboxing is not supported on ${effectivePlatform}`,
    }
  }
  return {
    available: false,
    reason: WINDOWS_SANDBOX_UNSUPPORTED_REASON,
  }
}

export function prepareWindowsRestrictedSandbox(
  input: WindowsSandboxCompilationInput,
): CompiledWindowsSandboxInvocation {
  throw new Error(input.support.reason || WINDOWS_SANDBOX_UNSUPPORTED_REASON)
}
