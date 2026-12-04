import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, promises as fsPromises, readFileSync, rmSync } from 'node:fs'
import { constants as osConstants, setPriority, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CapabilityProfile } from '@fluxos/contracts/agentTypes'
import type { RuntimeTask, RuntimeTaskPresentation } from '@fluxos/contracts/runtimeTaskTypes'
import type { SandboxConfig } from '@fluxos/contracts/sandboxTypes'
import type {
  TerminalBufferResult,
  TerminalOutputChunk,
  TerminalSessionInfo,
  TerminalStartCommandResult,
} from '@fluxos/contracts/terminalTypes'
import type {
  CommandOutput,
  Result,
  RunCommandOptions,
  StartBackgroundCommandOptions,
  ToolExecutor,
} from '@fluxos/contracts/toolExecutor'
import { toolRecovery } from '@fluxos/contracts/toolResultData'
import { buildSanitizedChildEnv } from '@fluxos/platform/envScrubber'
import { createProcessTerminator, getChildProcessSpawnOptions, getDefaultShellSpec, type ProcessTerminationReceipt } from '@fluxos/platform/process'
import { type SandboxManager, SandboxPolicyViolationError, SandboxUnavailableError } from '@fluxos/platform/sandbox'
import { recordBackgroundCommand } from '../backgroundCommandOwnership'
import { type CapabilityBoundary, CapabilityViolationError, type FilesystemAccess } from '../capabilityBoundary'
import type { CodeNavigationService } from '../codeNavigation'
import { clampYieldTimeMs, shouldAutoBackgroundCommand } from '../commandExecutionPolicy'
import { spawnPtyOrPipeProcess, type PtyProvider, type TerminalProcessHandle } from '../ptyAdapter'
import { isAutomaticPytestCommand, preparePytestReporter, pytestCommandArgs, readPytestReport } from '../pytestCommand'
import { runtimeLogSegments } from '../runtimeLogSegments'
import { RuntimeLogWriter } from '../runtimeLogWriter'
import type { RuntimeTaskManager } from '../runtimeTaskManager'
import { analyzeShellCommandSecurity } from '../shellSecurity'
import {
  FLUX_CWD_ENV_VAR,
  FLUX_ENV_DUMP_VAR,
  type ShellSessionTracker,
  wrapPosixCommandWithCwdTracker,
} from '../shellSessionTracker'
import { getFastShellExecutionArgs, type ShellSnapshotManager } from '../shellSnapshot'
import { canonicalizeToolArguments } from '../toolArgumentNormalization'
import {
  COMMAND_TERMINATION_GRACE_MS,
  collectOrPromoteTerminalHandle,
  finalizeClosedBackgroundSession,
  formatCommandOutput,
  preCancelledCommand,
  stopManagedProcessAndWait,
  TerminalChunkRingBuffer,
  type BackgroundTerminalSession,
  type ManagedProcessLike,
  type ProcessCollectorHost,
  type ReadTerminalOptions,
  type TerminalLaunchSecurityPolicy,
} from './processCollector'

export const MAX_READ_TERMINAL_WAIT_MS = 30_000
const MAX_RECOVERED_TERMINAL_READ_BYTES = 2 * 1024 * 1024
export const RUNTIME_LOG_DIRECTORY = join('.fluxagent', 'runtime-logs')
const DEFAULT_SHELL = getDefaultShellSpec()

export const NON_TTY_DEFAULT_SHELL_ENV: Readonly<Record<string, string>> = Object.freeze({
  NO_COLOR: '1',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
  GH_PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  DEBIAN_FRONTEND: 'noninteractive',
  NPM_CONFIG_YES: 'false',
})

export interface TerminalSessionHost extends ProcessCollectorHost {
  readonly ownerSessionId?: string
  readonly persistShellCwd: boolean
  readonly runtimeLogsRoot?: string
  readonly readOnlyFallbackLogsRoot: string
  readonly ptyProvider?: PtyProvider | null
  readonly ptySearchPaths?: string[]
  readonly capabilityBoundary: CapabilityBoundary
  readonly sandboxManager: SandboxManager
  readonly shellSessionTracker: ShellSessionTracker
  readonly shellSnapshotManager: ShellSnapshotManager
  readonly codeNavigation: CodeNavigationService
  getSandboxConfig(): SandboxConfig
  getCapabilityProfile(): CapabilityProfile
  resolvePath(path: string, access?: FilesystemAccess): string
  collectProcess(
    proc: ChildProcessWithoutNullStreams,
    timeout: number,
    runtimeTaskId?: string,
    logPath?: string,
    signal?: AbortSignal,
  ): Promise<Result<CommandOutput>>
  recordCommandActivity(
    command: string,
    safeCwd: string,
    expectedExitCodes: readonly number[],
    result: Result<CommandOutput>,
  ): void
}

export function createRuntimeTaskLogPath(host: TerminalSessionHost, taskId: string): string {
  const directory = host.runtimeLogsRoot
    ?? (host.getCapabilityProfile() === 'read-only'
      ? host.readOnlyFallbackLogsRoot
      : host.capabilityBoundary.resolvePath(join(host.workspaceRoot, RUNTIME_LOG_DIRECTORY), 'write', { kernelInternal: true }))
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return host.runtimeLogsRoot || host.getCapabilityProfile() === 'read-only'
    ? join(directory, `${taskId}.jsonl`)
    : host.capabilityBoundary.resolvePath(join(directory, `${taskId}.jsonl`), 'write', { kernelInternal: true })
}

export function buildChildEnvironment(host: TerminalSessionHost, overrides?: Record<string, string>): NodeJS.ProcessEnv {
  return buildSanitizedChildEnv({
    overrides,
    scrubVcsTokens: host.getCapabilityProfile() === 'read-only',
    allowDangerousOverrides: host.getCapabilityProfile() === 'danger-full-access',
  })
}

export function validateCommandSync(
  host: TerminalSessionHost,
  _command: string,
  cwd: string,
  options?: { unsandboxed?: boolean; persistCwd?: boolean; explicitCwd?: boolean; sessionId?: string },
): { success: true; cwd: string } | { success: false; error: string; errorKind: 'permission' | 'validation' } {
  try {
    const sandboxConfig = host.getSandboxConfig()
    host.capabilityBoundary.assertCommandAllowed({
      sandboxEnabled: sandboxConfig.enabled,
      sandboxAvailable: host.sandboxManager.getStatus(host.workspaceRoot).available,
      failIfUnavailable: sandboxConfig.failIfUnavailable,
      unsandboxed: options?.unsandboxed,
    })
    const cwdAccess: FilesystemAccess = host.getCapabilityProfile() === 'read-only' ? 'read' : 'write'
    const safeCwd = options?.persistCwd
      ? host.shellSessionTracker.resolveCommandCwd(cwd, {
          sessionId: options.sessionId || host.ownerSessionId || 'default',
          explicitCwd: options.explicitCwd,
        })
      : host.resolvePath(cwd, cwdAccess)
    return { success: true, cwd: safeCwd }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      errorKind: error instanceof CapabilityViolationError ? 'permission' : 'validation',
    }
  }
}

export async function runHostCommand(
  host: TerminalSessionHost,
  command: string,
  cwd: string,
  env?: Record<string, string>,
  timeout?: number,
  approved?: boolean,
  signal?: AbortSignal,
  expectedExitCodes: number[] = [0],
  presentation?: RuntimeTaskPresentation,
  reporter?: 'pytest' | 'auto-pytest',
  options?: RunCommandOptions,
): Promise<Result<CommandOutput>> {
  const shouldPersistCwd = (options?.persistCwd ?? host.persistShellCwd) && process.platform !== 'win32'
  const sessionKey = options?.sessionKey || options?.sessionId || host.ownerSessionId || 'default'
  const previousTrackedCwd = shouldPersistCwd ? host.shellSessionTracker.getCwd(sessionKey) : undefined
  let safeCwd: string
  try {
    const validation = validateCommandSync(host, command, cwd, {
      ...options,
      persistCwd: shouldPersistCwd,
      sessionId: sessionKey,
    })
    if (!validation.success) {
      return {
        success: false,
        error: validation.error,
        errorKind: validation.errorKind,
        recovery: toolRecovery(validation.errorKind, 'none'),
        data: { stdout: '', stderr: validation.error || '', exitCode: null },
      }
    }
    if (approved !== true) {
      const error = 'Command execution requires an explicit permission decision'
      return {
        success: false,
        error,
        errorKind: 'permission',
        recovery: toolRecovery('permission', 'none'),
        data: { stdout: '', stderr: error, exitCode: null },
      }
    }
    safeCwd = validation.cwd
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }

  const execOpts = {
    ...options,
    persistCwd: shouldPersistCwd,
    sessionId: sessionKey,
    sessionKey,
    previousTrackedCwd,
    approved: approved === true,
  }
  if (!reporter || (reporter === 'auto-pytest' && !isAutomaticPytestCommand(command))) {
    return executeHostCommand(host, command, safeCwd, env, timeout, signal, expectedExitCodes, presentation, undefined, execOpts)
  }

  const direct = reporter === 'pytest' ? pytestCommandArgs(command) : undefined
  if (reporter === 'pytest' && !direct) {
    return {
      success: false,
      error: 'pytest verification needs one static pytest invocation',
      errorKind: 'validation',
      recovery: toolRecovery('validation', 'none'),
    }
  }
  if (signal?.aborted) return preCancelledCommand()
  let directory: string | undefined
  try {
    let reporterEnv: Record<string, string>
    try {
      const pytestBase = process.platform === 'darwin' && existsSync('/private/tmp') ? '/private/tmp' : tmpdir()
      directory = await fsPromises.mkdtemp(join(pytestBase, 'fluxos-pytest-'))
      reporterEnv = await preparePytestReporter(directory, buildChildEnvironment(host, env))
    } catch (error) {
      if (reporter === 'auto-pytest') {
        return await executeHostCommand(host, command, safeCwd, env, timeout, signal, expectedExitCodes, presentation, undefined, execOpts)
      }
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
    const invocation = direct ? { shell: direct.argv[0]!, shellArgs: direct.argv.slice(1) } : undefined
    const result = await executeHostCommand(
      host,
      command,
      safeCwd,
      { ...env, ...reporterEnv },
      timeout,
      signal,
      expectedExitCodes,
      presentation,
      invocation,
      {
        ...execOpts,
        persistCwd: direct ? false : shouldPersistCwd,
        promoteOnYield: false,
        yieldTimeMs: undefined,
        extraWritableRoots: [directory],
        trustedEnv: reporterEnv,
      },
    )
    if (result.data && result.data.exitCode !== null && !result.data.timedOut && !result.data.aborted) {
      result.data.pytestReport = await readPytestReport(join(directory, 'report.xml'))
    }
    return result
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (directory) await fsPromises.rm(directory, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function executeHostCommand(
  host: TerminalSessionHost,
  command: string,
  safeCwd: string,
  env: Record<string, string> | undefined,
  timeout: number | undefined,
  signal?: AbortSignal,
  expectedExitCodes: number[] = [0],
  presentation?: RuntimeTaskPresentation,
  invocation?: { shell: string; shellArgs: string[] },
  execOptions?: RunCommandOptions & {
    extraWritableRoots?: string[]
    previousTrackedCwd?: string
    approved?: boolean
    trustedEnv?: Record<string, string>
  },
): Promise<Result<CommandOutput>> {
  if (signal?.aborted) return preCancelledCommand()
  const sandboxConfig = host.getSandboxConfig()
  const sessionKey = execOptions?.sessionKey || execOptions?.sessionId || host.ownerSessionId || 'default'
  const preferPty = execOptions?.tty === true
  const hasExplicitYield = typeof execOptions?.yieldTimeMs === 'number' && Number.isFinite(execOptions.yieldTimeMs)
  const shouldPromoteOnYield = hasExplicitYield
    ? execOptions?.promoteOnYield !== false
    : execOptions?.promoteOnYield === true
      ? true
      : execOptions?.promoteOnYield === false
        ? false
        : Boolean(!invocation && shouldAutoBackgroundCommand(command))
  const yieldDeadlineMs = hasExplicitYield
    ? clampYieldTimeMs(execOptions!.yieldTimeMs!)
    : shouldPromoteOnYield
      ? clampYieldTimeMs(timeout || 30_000)
      : undefined

  const snapshot = !invocation && process.platform !== 'win32'
    ? await host.shellSnapshotManager.getSnapshot(DEFAULT_SHELL.command)
    : undefined
  const hasSnapshot = Boolean(snapshot && !snapshot.fromFallback)
  const sessionTrackedEnv = !invocation && process.platform !== 'win32'
    ? host.shellSessionTracker.getExportedEnv(sessionKey)
    : {}

  const trackPosixState = Boolean(execOptions?.persistCwd && !invocation && process.platform !== 'win32')
  const wrappedCommand = trackPosixState ? wrapPosixCommandWithCwdTracker(command) : command
  const { shell, shellArgs } = invocation
    ?? getFastShellExecutionArgs(DEFAULT_SHELL.command, wrappedCommand, hasSnapshot)

  const runtimeTask = host.runtimeTaskManager.createTask({
    kind: 'shell',
    command,
    cwd: safeCwd,
    interactive: preferPty,
    metadata: { expectedExitCodes: [...expectedExitCodes] },
    presentation,
  })
  let logPath: string | undefined
  let prepared: Awaited<ReturnType<SandboxManager['prepareInvocation']>> | undefined
  let unsandboxedCwdDir: string | undefined
  let promotedOwnershipTransferred = false
  try {
    if (signal?.aborted) {
      host.runtimeTaskManager.markStopped(runtimeTask.id, 'Cancelled before spawn', { metadata: { aborted: true } })
      return preCancelledCommand()
    }
    logPath = host.createRuntimeTaskLog(runtimeTask.id)
    const baseCfg: SandboxConfig = execOptions?.unsandboxed === true
      && !sandboxConfig.enabled
      && sandboxConfig.filesystem.denyRead.length === 0
      ? { ...sandboxConfig, failIfUnavailable: false }
      : sandboxConfig
    const effectiveConfig: SandboxConfig = execOptions?.extraWritableRoots?.length
      ? {
          ...baseCfg,
          filesystem: {
            ...baseCfg.filesystem,
            writableRoots: [...baseCfg.filesystem.writableRoots, ...execOptions.extraWritableRoots],
          },
        }
      : baseCfg

    const mergedEnv: Record<string, string> = {
      ...(snapshot?.env ?? {}),
      ...sessionTrackedEnv,
      ...(!preferPty ? NON_TTY_DEFAULT_SHELL_ENV : {}),
      ...(env ?? {}),
      ...(execOptions?.trustedEnv ?? {}),
    }

    const prepareReq: Parameters<SandboxManager['prepareInvocation']>[0] & { allowApprovedEnvOverrides?: boolean } = {
      executable: shell,
      args: shellArgs,
      cwd: safeCwd,
      workspaceRoot: host.workspaceRoot,
      profile: host.getCapabilityProfile(),
      config: effectiveConfig,
      env: mergedEnv,
      commandLabel: command,
      unsandboxed: execOptions?.unsandboxed,
      ...(execOptions?.approved === true ? { allowApprovedEnvOverrides: true } : {}),
    }
    prepared = await host.sandboxManager.prepareInvocation(prepareReq)

    let cwdMarkerFile: string | undefined
    let envMarkerFile: string | undefined
    const spawnEnv: NodeJS.ProcessEnv = { ...prepared.env }
    if (env?.PATH === undefined) {
      const trustedPath = sessionTrackedEnv.PATH ?? snapshot?.env.PATH
      if (trustedPath && !trustedPath.includes('\0') && spawnEnv.PATH === process.env.PATH) {
        spawnEnv.PATH = trustedPath
      }
    }
    if (execOptions?.trustedEnv?.PYTHONPATH) {
      spawnEnv.PYTHONPATH = execOptions.trustedEnv.PYTHONPATH
    } else if (env?.PYTHONPATH === undefined && sessionTrackedEnv.PYTHONPATH) {
      spawnEnv.PYTHONPATH = sessionTrackedEnv.PYTHONPATH
    }

    if (trackPosixState) {
      if (prepared.sandboxed && prepared.env.TMPDIR) {
        cwdMarkerFile = join(prepared.env.TMPDIR, '.flux_cwd')
        envMarkerFile = join(prepared.env.TMPDIR, '.flux_env')
      } else {
        const baseTmp = process.platform === 'darwin' && existsSync('/private/tmp') ? '/private/tmp' : tmpdir()
        unsandboxedCwdDir = mkdtempSync(join(baseTmp, 'fluxagent-cwd-'))
        cwdMarkerFile = join(unsandboxedCwdDir, '.flux_cwd')
        envMarkerFile = join(unsandboxedCwdDir, '.flux_env')
      }
      spawnEnv[FLUX_CWD_ENV_VAR] = cwdMarkerFile
      spawnEnv[FLUX_ENV_DUMP_VAR] = envMarkerFile
    }
    const preCommandEnvSnapshot: Record<string, string | undefined> = { ...spawnEnv }

    let result: Result<CommandOutput>
    if (shouldPromoteOnYield || preferPty) {
      const handle = spawnPtyOrPipeProcess(prepared.executable, prepared.args, {
        cwd: prepared.cwd,
        env: spawnEnv,
        preferPty,
        provider: host.ptyProvider,
        searchPaths: host.ptySearchPaths,
      })
      if (!shouldPromoteOnYield && !preferPty) {
        handle.stdin.end?.()
      }
      const launchPolicy: TerminalLaunchSecurityPolicy = {
        sandboxed: prepared.sandboxed,
        capabilityProfile: host.getCapabilityProfile(),
        deniedReadPaths: new Set(effectiveConfig.filesystem.denyRead),
        allowUnsandboxedAtLaunch: effectiveConfig.allowUnsandboxedCommands,
        unsandboxedEscalated: execOptions?.unsandboxed === true,
      }
      const pending = collectOrPromoteTerminalHandle(host, {
        proc: handle,
        command,
        shell,
        cwd: safeCwd,
        previousTrackedCwd: execOptions?.previousTrackedCwd ?? safeCwd,
        timeoutMs: timeout || 30_000,
        yieldDeadlineMs,
        runtimeTaskId: runtimeTask.id,
        logPath,
        signal,
        expectedExitCodes,
        launchPolicy,
        cleanupOnPromotedClose: async (code, closeSig) => {
          try {
            await prepared?.finalize({ exitCode: code, exitSignal: closeSig })
          } catch {}
          if (unsandboxedCwdDir) {
            try { rmSync(unsandboxedCwdDir, { recursive: true, force: true }) } catch {}
          }
        },
      })
      host.runtimeTaskManager.markRunning(runtimeTask.id, {
        pid: handle.pid,
        logPath,
        outputBytes: 0,
        outputOffset: 0,
        metadata: { tty: handle.tty, cols: handle.cols, rows: handle.rows },
      })
      result = await pending
      if (result.data?.promotedToBackground) {
        promotedOwnershipTransferred = true
        return result
      }
    } else {
      const proc = spawn(prepared.executable, prepared.args, {
        cwd: prepared.cwd,
        env: spawnEnv,
        ...getChildProcessSpawnOptions(),
      })
      try {
        proc.stdin?.end()
      } catch {}
      const pending = host.collectProcess(proc, timeout || 30_000, runtimeTask.id, logPath, signal)
      host.runtimeTaskManager.markRunning(runtimeTask.id, { pid: proc.pid, logPath, outputBytes: 0, outputOffset: 0 })
      result = await pending
    }

    if (result.data) {
      const baselineTrackedCwd = execOptions?.previousTrackedCwd ?? safeCwd
      let reportedCwd = safeCwd
      let cwdChanged = false
      if (trackPosixState && !result.data.timedOut && !result.data.aborted) {
        if (cwdMarkerFile && existsSync(cwdMarkerFile)) {
          try {
            const rawRecorded = readFileSync(cwdMarkerFile, 'utf-8')
            const recordedLine = host.shellSessionTracker.parseMarkerCwd(rawRecorded)
            if (recordedLine) {
              const candidateCheck = host.shellSessionTracker.validateOrClamp(recordedLine)
              if (execOptions?.explicitCwd && safeCwd !== host.workspaceRoot && candidateCheck.cwd === safeCwd) {
                reportedCwd = safeCwd
                cwdChanged = false
              } else {
                const updated = host.shellSessionTracker.updateFromMarker(sessionKey, rawRecorded)
                reportedCwd = updated.cwd
                cwdChanged = updated.cwd !== baselineTrackedCwd
              }
            }
          } catch {
            reportedCwd = host.shellSessionTracker.getCwd(sessionKey)
            cwdChanged = reportedCwd !== baselineTrackedCwd
          }
        } else if (execOptions?.explicitCwd && safeCwd === host.workspaceRoot) {
          reportedCwd = host.workspaceRoot
          cwdChanged = host.workspaceRoot !== baselineTrackedCwd
        }
        if (envMarkerFile && existsSync(envMarkerFile)) {
          try {
            const rawEnvDump = readFileSync(envMarkerFile, 'utf-8')
            host.shellSessionTracker.updateEnvFromMarker(sessionKey, rawEnvDump, preCommandEnvSnapshot, {
              postCwd: reportedCwd,
            })
          } catch {}
        }
      }
      result.data.cwd = reportedCwd
      result.data.previousCwd = baselineTrackedCwd
      result.data.cwdChanged = cwdChanged
    }

    const receipt = await prepared.finalize({
      exitCode: result.data?.exitCode ?? null,
      exitSignal: result.data?.exitSignal ?? null,
      stdout: result.data?.stdout,
      stderr: result.data?.stderr,
    })
    if (result.data) {
      result.data.sandbox = receipt
    }
    host.recordCommandActivity(command, safeCwd, expectedExitCodes, result)
    host.onCommandMaybeMutated(command)
    return result
  } catch (error) {
    if (prepared && !promotedOwnershipTransferred) {
      await prepared.finalize({ exitCode: null }).catch(() => undefined)
    }
    const message = error instanceof Error ? error.message : String(error)
    const isPolicyOrSandboxError = error instanceof SandboxUnavailableError
      || error instanceof SandboxPolicyViolationError
      || error instanceof CapabilityViolationError
    host.runtimeTaskManager.failTask(runtimeTask.id, message, { logPath, outputBytes: 0 })
    return {
      success: false,
      error: message,
      ...(isPolicyOrSandboxError ? { errorKind: 'permission' as const, recovery: toolRecovery('permission', 'none') } : {}),
      data: { stdout: '', stderr: message, exitCode: null, logPath, outputBytes: 0, runtimeTaskId: runtimeTask.id },
    }
  } finally {
    if (unsandboxedCwdDir && !promotedOwnershipTransferred) {
      try { rmSync(unsandboxedCwdDir, { recursive: true, force: true }) } catch {}
    }
  }
}

export async function runHostProcess(
  host: TerminalSessionHost,
  command: string,
  args: string[],
  cwd: string,
  env?: Record<string, string>,
  timeout?: number,
  signal?: AbortSignal,
  access: FilesystemAccess = 'write',
): Promise<Result<CommandOutput>> {
  if (signal?.aborted) return preCancelledCommand()
  let runtimeTaskId: string | undefined
  let logPath: string | undefined
  let prepared: Awaited<ReturnType<SandboxManager['prepareInvocation']>> | undefined
  try {
    const sandboxConfig = host.getSandboxConfig()
    const safeCwd = host.resolvePath(cwd, access)
    const runtimeTask = host.runtimeTaskManager.createTask({
      kind: 'shell',
      command: [command, ...args].join(' '),
      cwd: safeCwd,
      interactive: false,
      metadata: { executable: command, args: [...args] },
    })
    runtimeTaskId = runtimeTask.id
    if (signal?.aborted) {
      host.runtimeTaskManager.markStopped(runtimeTask.id, 'Cancelled before spawn', { metadata: { aborted: true } })
      return preCancelledCommand()
    }
    logPath = access === 'read' && host.getCapabilityProfile() === 'read-only'
      ? undefined
      : host.createRuntimeTaskLog(runtimeTask.id)
    const effectiveProfile: CapabilityProfile = access === 'read' ? 'read-only' : host.getCapabilityProfile()
    const sandboxAvailable = host.sandboxManager.getStatus(host.workspaceRoot).available
    if (sandboxAvailable && sandboxConfig.enabled && effectiveProfile !== 'danger-full-access') {
      const wrapReq = {
        executable: command,
        args,
        cwd: safeCwd,
        workspaceRoot: host.workspaceRoot,
        profile: effectiveProfile,
        config: sandboxConfig,
        env,
        commandLabel: [command, ...args].join(' '),
      }
      prepared = sandboxConfig.network.mode === 'allowlist' && effectiveProfile !== 'read-only'
        ? await host.sandboxManager.prepareInvocation(wrapReq)
        : host.sandboxManager.prepareInvocationSync(wrapReq)
    }
    const proc = spawn(prepared ? prepared.executable : command, prepared ? prepared.args : args, {
      cwd: prepared ? prepared.cwd : safeCwd,
      env: prepared ? prepared.env : buildChildEnvironment(host, env),
      ...getChildProcessSpawnOptions(),
    })
    try { proc.stdin?.end() } catch {}
    const pending = host.collectProcess(proc, timeout || 30_000, runtimeTask.id, logPath, signal)
    host.runtimeTaskManager.markRunning(runtimeTask.id, { pid: proc.pid, logPath, outputBytes: 0, outputOffset: 0 })
    const result = await pending
    if (prepared) {
      const receipt = await prepared.finalize({
        exitCode: result.data?.exitCode ?? null,
        exitSignal: result.data?.exitSignal ?? null,
        stdout: result.data?.stdout,
        stderr: result.data?.stderr,
      })
      if (result.data) result.data.sandbox = receipt
    }
    if (access !== 'read') {
      host.codeNavigation.clearNegativeLspBinaryCache()
    }
    return result
  } catch (error) {
    if (prepared) await prepared.finalize({ exitCode: null }).catch(() => undefined)
    const message = error instanceof Error ? error.message : String(error)
    if (runtimeTaskId) host.runtimeTaskManager.failTask(runtimeTaskId, message, { logPath, outputBytes: 0 })
    return { success: false, error: message, data: { stdout: '', stderr: message, exitCode: null, logPath, outputBytes: 0 } }
  }
}

export async function startHostBackgroundCommand(
  host: TerminalSessionHost,
  command: string,
  cwd: string,
  env?: Record<string, string>,
  approved?: boolean,
  presentation?: RuntimeTaskPresentation,
  expectedExitCodes: number[] = [0],
  signal?: AbortSignal,
  options?: StartBackgroundCommandOptions,
): Promise<Result<TerminalStartCommandResult>> {
  if (signal?.aborted) {
    return { success: false, error: 'Command cancelled before spawn', errorKind: 'abort', recovery: toolRecovery('abort', 'none') }
  }
  const sessionKey = options?.sessionKey || options?.sessionId || host.ownerSessionId || 'default'
  const shouldPersistCwd = host.persistShellCwd && process.platform !== 'win32'
  const validation = validateCommandSync(host, command, cwd, {
    ...options,
    persistCwd: shouldPersistCwd,
    sessionId: sessionKey,
  })
  if (!validation.success) {
    return { success: false, error: validation.error, errorKind: validation.errorKind, recovery: toolRecovery(validation.errorKind, 'none') }
  }
  if (approved !== true) {
    return { success: false, error: 'Command execution requires an explicit permission decision', errorKind: 'permission', recovery: toolRecovery('permission', 'none') }
  }
  const snapshot = process.platform !== 'win32'
    ? await host.shellSnapshotManager.getSnapshot(DEFAULT_SHELL.command)
    : undefined
  const hasSnapshot = Boolean(snapshot && !snapshot.fromFallback)
  const sessionTrackedEnv = process.platform !== 'win32'
    ? host.shellSessionTracker.getExportedEnv(sessionKey)
    : {}
  const { shell, shellArgs } = getFastShellExecutionArgs(DEFAULT_SHELL.command, command, hasSnapshot)
  const preferPty = options?.preferPty ?? options?.tty ?? false
  return spawnHostTerminalSession(host, {
    shell,
    shellArgs,
    shellId: DEFAULT_SHELL.id,
    shellLabel: DEFAULT_SHELL.label,
    command,
    cwd: validation.cwd,
    env,
    baseSessionEnv: { ...(snapshot?.env ?? {}), ...sessionTrackedEnv },
    cols: options?.cols,
    rows: options?.rows,
    commandSession: true,
    preferPty,
    signal,
    presentation,
    expectedExitCodes,
    unsandboxed: options?.unsandboxed,
    approved: true,
  })
}

export async function createHostPtySession(
  host: TerminalSessionHost,
  options?: {
    shell?: string
    cwd?: string
    env?: Record<string, string>
    cols?: number
    rows?: number
    tty?: boolean
    presentation?: RuntimeTaskPresentation
    expectedExitCodes?: number[]
    signal?: AbortSignal
    unsandboxed?: boolean
  },
): Promise<Result<{ sessionId: string; session: TerminalSessionInfo }>> {
  if (options?.signal?.aborted) {
    return { success: false, error: 'Terminal cancelled before spawn', errorKind: 'abort', recovery: toolRecovery('abort', 'none') }
  }
  let safeCwd: string
  try {
    const sandboxConfig = host.getSandboxConfig()
    host.capabilityBoundary.assertCommandAllowed({
      sandboxEnabled: sandboxConfig.enabled,
      sandboxAvailable: host.sandboxManager.getStatus(host.workspaceRoot).available,
      failIfUnavailable: sandboxConfig.failIfUnavailable,
      unsandboxed: options?.unsandboxed,
    })
    const cwdAccess: FilesystemAccess = host.getCapabilityProfile() === 'read-only' ? 'read' : 'write'
    safeCwd = host.resolvePath(options?.cwd || host.workspaceRoot, cwdAccess)
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
  const shell = options?.shell || DEFAULT_SHELL.command
  const snapshot = process.platform !== 'win32'
    ? await host.shellSnapshotManager.getSnapshot(shell)
    : undefined
  return spawnHostTerminalSession(host, {
    shell,
    shellArgs: options?.shell ? [] : DEFAULT_SHELL.args,
    shellId: options?.shell ? 'custom' : DEFAULT_SHELL.id,
    shellLabel: options?.shell ? shell : DEFAULT_SHELL.label,
    command: shell,
    cwd: safeCwd,
    env: options?.env,
    baseSessionEnv: snapshot?.env ? { ...snapshot.env } : undefined,
    cols: options?.cols,
    rows: options?.rows,
    preferPty: options?.tty !== false,
    commandSession: false,
    signal: options?.signal,
    presentation: options?.presentation,
    expectedExitCodes: options?.expectedExitCodes,
    unsandboxed: options?.unsandboxed,
    approved: true,
  })
}

export async function spawnHostTerminalSession(
  host: TerminalSessionHost,
  options: {
    shell: string
    shellArgs: string[]
    shellId: string
    shellLabel: string
    command: string
    cwd: string
    env?: Record<string, string>
    baseSessionEnv?: Record<string, string>
    cols?: number
    rows?: number
    preferPty?: boolean
    commandSession: boolean
    signal?: AbortSignal
    presentation?: RuntimeTaskPresentation
    expectedExitCodes?: number[]
    unsandboxed?: boolean
    approved?: boolean
  },
): Promise<Result<TerminalStartCommandResult>> {
  let runtimeTaskId: string | undefined
  let proc: TerminalProcessHandle | undefined
  let prepared: Awaited<ReturnType<SandboxManager['prepareInvocation']>> | undefined
  try {
    const sandboxConfig = host.getSandboxConfig()
    const now = Date.now()
    const sessionId = `term_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const expectedExitCodes = [...(options.expectedExitCodes ?? [0])]
    const runtimeTask = host.runtimeTaskManager.createTask({
      kind: 'terminal',
      command: options.command,
      cwd: options.cwd,
      interactive: true,
      presentation: options.presentation,
      metadata: {
        sessionId,
        shellId: options.shellId,
        commandSession: options.commandSession,
        expectedExitCodes,
      },
    })
    runtimeTaskId = runtimeTask.id
    if (options.signal?.aborted) {
      host.runtimeTaskManager.markStopped(runtimeTask.id, 'Cancelled before spawn', { metadata: { aborted: true } })
      return { success: false, error: 'Terminal cancelled before spawn', errorKind: 'abort', recovery: toolRecovery('abort', 'none') }
    }
    const logPath = host.createRuntimeTaskLog(runtimeTask.id)
    const preferPty = options.preferPty ?? !options.commandSession
    const effectiveEnv: Record<string, string> = {
      ...(options.baseSessionEnv ?? {}),
      ...(!preferPty ? NON_TTY_DEFAULT_SHELL_ENV : {}),
      ...(options.env ?? {}),
    }
    const effectiveSandboxConfig: SandboxConfig = options.unsandboxed === true
      && !sandboxConfig.enabled
      && sandboxConfig.filesystem.denyRead.length === 0
      ? { ...sandboxConfig, failIfUnavailable: false }
      : sandboxConfig
    const prepareReq: Parameters<SandboxManager['prepareInvocation']>[0] & { allowApprovedEnvOverrides?: boolean } = {
      executable: options.shell,
      args: options.shellArgs,
      cwd: options.cwd,
      workspaceRoot: host.workspaceRoot,
      profile: host.getCapabilityProfile(),
      config: effectiveSandboxConfig,
      env: effectiveEnv,
      commandLabel: options.command,
      unsandboxed: options.unsandboxed,
      ...(options.approved === true ? { allowApprovedEnvOverrides: true } : {}),
    }
    prepared = await host.sandboxManager.prepareInvocation(prepareReq)
    const spawnEnv: NodeJS.ProcessEnv = { ...prepared.env }
    if (options.env?.PATH === undefined && options.baseSessionEnv?.PATH && !options.baseSessionEnv.PATH.includes('\0') && spawnEnv.PATH === process.env.PATH) {
      spawnEnv.PATH = options.baseSessionEnv.PATH
    }
    if (options.env?.PYTHONPATH === undefined && options.baseSessionEnv?.PYTHONPATH) {
      spawnEnv.PYTHONPATH = options.baseSessionEnv.PYTHONPATH
    }
    proc = spawnPtyOrPipeProcess(prepared.executable, prepared.args, {
      cwd: prepared.cwd,
      env: spawnEnv,
      cols: options.cols,
      rows: options.rows,
      preferPty,
      provider: host.ptyProvider,
      searchPaths: host.ptySearchPaths,
    })
    const ownedProc = proc
    const baseTerminator = createProcessTerminator(proc.pid, () => ownedProc.exitCode !== null || ownedProc.signalCode !== null)
    host.processStops.set(proc, async () => {
      if (ownedProc.tty) {
        try { ownedProc.kill('SIGHUP') } catch {}
      }
      return baseTerminator()
    })
    if (proc.pid) {
      try { setPriority(proc.pid, osConstants.priority.PRIORITY_BELOW_NORMAL) } catch {}
    }

    const ringBuffer = new TerminalChunkRingBuffer()
    const info: TerminalSessionInfo & { tty?: boolean; cols?: number; rows?: number } = {
      id: sessionId,
      pid: proc.pid ?? 0,
      shell: options.shell,
      shellId: options.shellId,
      shellLabel: options.shellLabel,
      cwd: options.cwd,
      status: 'running',
      createdAt: now,
      updatedAt: now,
      isAgentSession: true,
      title: options.command,
      command: options.command,
      runtimeTaskId: runtimeTask.id,
      logPath,
      outputBytes: 0,
      omittedBytes: 0,
      firstSeq: 1,
      lastSeq: 0,
      canWrite: true,
      expectedExitCodes,
      tty: proc.tty,
      cols: proc.cols,
      rows: proc.rows,
    }
    const writer = new RuntimeLogWriter(logPath, {
      onDrain: () => {
        const active = host.backgroundTerminals.get(sessionId)
        if (!active?.pausedForLog) return
        active.pausedForLog = false
        if (!active.proc.stdout.destroyed) active.proc.stdout.resume()
        if (!active.proc.stderr.destroyed) active.proc.stderr.resume()
      },
      onError: error => {
        const active = host.backgroundTerminals.get(sessionId)
        if (active) active.logError = error.message
      },
    })
    const session: BackgroundTerminalSession = {
      info,
      proc,
      sandboxed: prepared.sandboxed,
      launchPolicy: {
        sandboxed: prepared.sandboxed,
        capabilityProfile: host.getCapabilityProfile(),
        deniedReadPaths: new Set(effectiveSandboxConfig.filesystem.denyRead),
        allowUnsandboxedAtLaunch: effectiveSandboxConfig.allowUnsandboxedCommands,
        unsandboxedEscalated: options.unsandboxed === true,
      },
      ringBuffer,
      headTailBuffer: ringBuffer.headTailBuffer,
      chunks: ringBuffer.chunks,
      nextSeq: ringBuffer.nextSeq,
      bufferChars: ringBuffer.bufferChars,
      runtimeTaskId: runtimeTask.id,
      logPath,
      outputBytes: 0,
      omittedBytes: 0,
      writer,
      commandSession: options.commandSession,
      pausedForLog: false,
      lastRuntimeSnapshotAt: now,
      stopRequested: false,
      outputListeners: new Set(),
    }
    host.backgroundTerminals.set(sessionId, session)
    host.runtimeTaskManager.setControl(runtimeTask.id, {
      stop: async () => {
        const result = await host.ptyKill(sessionId)
        if (!result.success) throw new Error(result.error || `Failed to stop terminal ${sessionId}`)
      },
      write: async data => {
        const result = await host.ptyWrite(sessionId, data)
        if (!result.success) throw new Error(result.error || `Failed to write terminal ${sessionId}`)
      },
    })
    host.runtimeTaskManager.markRunning(runtimeTask.id, {
      pid: proc.pid,
      logPath,
      outputBytes: 0,
      outputOffset: 0,
      metadata: {
        tty: proc.tty,
        cols: proc.cols,
        rows: proc.rows,
      },
    })

    const append = (channel: 'stdout' | 'stderr', data: Buffer | string) => {
      const { text, seq } = ringBuffer.append(channel, data)
      if (!session.logError && !session.writer.append(channel, data, seq)) {
        session.pausedForLog = true
        session.proc.stdout.pause()
        session.proc.stderr.pause()
      }
      if (!text) return
      ringBuffer.syncSessionState(session, host.runtimeTaskManager)
    }

    proc.stdout.on('data', data => append('stdout', data))
    proc.stderr.on('data', data => append('stderr', data))
    let processError: string | undefined
    proc.on('error', err => {
      processError = err.message
      session.info.error = err.message
      session.info.updatedAt = Date.now()
      append('stderr', `\n[terminal error] ${err.message}\n`)
    })
    proc.on('close', (code, closeSignal) => {
      finalizeClosedBackgroundSession({
        session,
        code,
        receivedSignal: closeSignal,
        processError,
        expectedExitCodes,
        appendFlushChunk: append,
        terminateProcess: p => host.terminateProcessTree(p),
        cleanupResources: async (exitCode, exitSignal) => {
          await prepared?.finalize({ exitCode, exitSignal }).catch(() => undefined)
        },
        onMutatingExit: () => {
          if (!options.commandSession || !analyzeShellCommandSecurity(options.command).isReadOnly) {
            host.codeNavigation.clearNegativeLspBinaryCache()
          }
        },
        runtimeTaskManager: host.runtimeTaskManager,
        releaseSession: s => host.releaseBackgroundTerminal(s),
      })
    })

    if (options.commandSession) {
      session.releaseOwnership = recordBackgroundCommand({ sessionId, workspace: host.workspaceRoot, cwd: options.cwd })
    }
    return { success: true, data: { sessionId, session: info }, session, sessionId }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    if (prepared) await prepared.finalize({ exitCode: null }).catch(() => undefined)
    if (proc) await host.terminateProcessTree(proc)
    if (runtimeTaskId) host.runtimeTaskManager.failTask(runtimeTaskId, message)
    return { success: false, error: message }
  }
}

export async function writeHostPty(
  host: TerminalSessionHost,
  sessionId: string,
  data: string,
  options?: { unsandboxed?: boolean },
): Promise<Result<void>> {
  const session = host.backgroundTerminals.get(sessionId)
  const sandboxConfig = host.getSandboxConfig()
  const isSignalOnly = data === '\x03' || data === '\x04'
  if (!isSignalOnly) {
    try {
      host.capabilityBoundary.assertCommandAllowed({
        sandboxEnabled: sandboxConfig.enabled,
        sandboxAvailable: host.sandboxManager.getStatus(host.workspaceRoot).available,
        failIfUnavailable: sandboxConfig.failIfUnavailable,
        unsandboxed: options?.unsandboxed ?? (session ? !session.sandboxed : undefined),
      })
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        errorKind: error instanceof CapabilityViolationError ? 'permission' : 'execution',
      }
    }
    if (session) {
      const addedDenyRead = sandboxConfig.filesystem.denyRead.some(
        rule => !session.launchPolicy.deniedReadPaths.has(rule),
      )
      if (addedDenyRead || (!session.sandboxed && sandboxConfig.filesystem.denyRead.length > 0)) {
        return {
          success: false,
          error: `Sandbox policy tightened with new filesystem.denyRead restrictions after terminal ${sessionId} was started. Start a fresh terminal session so the updated sandbox profile is enforced.`,
          errorKind: 'permission',
        }
      }
      if (
        !session.sandboxed
        && !sandboxConfig.allowUnsandboxedCommands
        && (
          session.launchPolicy.unsandboxedEscalated
          || session.launchPolicy.allowUnsandboxedAtLaunch
          || host.getCapabilityProfile() !== 'danger-full-access'
        )
      ) {
        return {
          success: false,
          error: `Sandbox policy tightened (allowUnsandboxedCommands=false) after unsandboxed terminal ${sessionId} was started. Start a fresh sandboxed terminal session.`,
          errorKind: 'permission',
        }
      }
      if (
        session.launchPolicy.capabilityProfile === 'danger-full-access'
        && host.getCapabilityProfile() !== 'danger-full-access'
        && !session.sandboxed
      ) {
        return {
          success: false,
          error: `Capability profile tightened from danger-full-access to ${host.getCapabilityProfile()} after unsandboxed terminal ${sessionId} was started. Start a fresh terminal session.`,
          errorKind: 'permission',
        }
      }
    }
  }
  if (!session) return { success: false, error: `Terminal not found: ${sessionId}` }
  if (session.info.status !== 'running') return { success: false, error: `Terminal ${sessionId} is ${session.info.status}` }

  try {
    session.proc.stdin.write(data)
    session.info.updatedAt = Date.now()
    const firstLine = data.split(/\r?\n/).find(line => line.trim())
    if (firstLine && !session.commandSession) {
      session.info.title = firstLine.trim()
      host.runtimeTaskManager.updateTask(session.runtimeTaskId, { command: firstLine.trim() })
    }
    host.onCommandMaybeMutated(data)
    return { success: true }
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function resizeHostPty(
  host: TerminalSessionHost,
  sessionId: string,
  cols: number,
  rows: number,
): Promise<Result<{ cols: number; rows: number; tty: boolean }>> {
  const session = host.backgroundTerminals.get(sessionId)
  if (!session) return { success: false, error: `Terminal not found: ${sessionId}` }
  if (session.info.status !== 'running') return { success: false, error: `Terminal ${sessionId} is ${session.info.status}` }

  try {
    const resized = session.proc.resize(cols, rows)
    const extInfo = session.info as TerminalSessionInfo & { cols?: number; rows?: number; tty?: boolean }
    extInfo.cols = session.proc.cols
    extInfo.rows = session.proc.rows
    extInfo.tty = session.proc.tty
    session.info.updatedAt = Date.now()
    host.runtimeTaskManager.updateTask(session.runtimeTaskId, {
      metadata: {
        cols: session.proc.cols,
        rows: session.proc.rows,
        tty: session.proc.tty,
      },
    })
    return {
      success: true,
      data: {
        cols: session.proc.cols,
        rows: session.proc.rows,
        tty: session.proc.tty && resized,
      },
    }
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) }
  }
}

function waitForTerminalOutputOrExit(
  session: BackgroundTerminalSession,
  baselineSeq: number,
  waitMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const budgetMs = Math.max(0, Math.min(MAX_READ_TERMINAL_WAIT_MS, Math.floor(waitMs)))
  if (budgetMs <= 0 || signal?.aborted) return Promise.resolve()
  if (session.rootClosed) {
    return (session.finalize ?? Promise.resolve()).catch(() => undefined)
  }

  return new Promise<void>(resolve => {
    let settled = false
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let coalesceTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (waitFinalize: boolean) => {
      if (settled) return
      settled = true
      if (deadlineTimer) clearTimeout(deadlineTimer)
      if (coalesceTimer) clearTimeout(coalesceTimer)
      session.outputListeners.delete(onActivity)
      signal?.removeEventListener('abort', onAbort)
      if (waitFinalize && session.finalize) {
        void session.finalize.catch(() => undefined).finally(resolve)
      } else {
        resolve()
      }
    }

    const startedAt = Date.now()
    const onAbort = () => finish(false)
    const onActivity = () => {
      if (settled) return
      if (session.rootClosed) {
        finish(true)
        return
      }
      if (session.nextSeq - 1 > baselineSeq) {
        if (coalesceTimer) clearTimeout(coalesceTimer)
        const remaining = Math.max(0, budgetMs - (Date.now() - startedAt))
        const coalesceMs = Math.min(25, remaining)
        coalesceTimer = setTimeout(() => finish(Boolean(session.rootClosed)), coalesceMs)
      }
    }

    session.outputListeners.add(onActivity)
    if (signal?.aborted) {
      finish(false)
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    deadlineTimer = setTimeout(() => finish(Boolean(session.rootClosed)), budgetMs)
    onActivity()
  })
}

export function runtimeTaskToSession(task: RuntimeTask, defaultCwd: string): TerminalSessionInfo {
  const sessionId = typeof task.metadata?.sessionId === 'string' ? task.metadata.sessionId : task.id
  const shellId = typeof task.metadata?.shellId === 'string' ? task.metadata.shellId : 'recovered'
  return {
    id: sessionId,
    pid: task.pid ?? 0,
    shell: shellId,
    shellId,
    shellLabel: shellId,
    cwd: task.cwd || defaultCwd,
    status: task.status === 'running' || task.status === 'starting'
      ? 'running'
      : task.status === 'failed' || task.status === 'orphaned'
        ? 'error'
        : 'exited',
    createdAt: task.startedAt,
    updatedAt: task.updatedAt,
    isAgentSession: true,
    title: task.command || shellId,
    command: task.command,
    runtimeTaskId: task.id,
    logPath: task.logPath,
    outputBytes: task.outputBytes,
    omittedBytes: typeof task.metadata?.omittedBytes === 'number' ? task.metadata.omittedBytes : 0,
    firstSeq: typeof task.metadata?.firstSeq === 'number' ? task.metadata.firstSeq : undefined,
    lastSeq: typeof task.metadata?.lastSeq === 'number' ? task.metadata.lastSeq : undefined,
    exitCode: task.exitCode,
    exitSignal: typeof task.metadata?.exitSignal === 'string' ? task.metadata.exitSignal : null,
    expectedExitCodes: Array.isArray(task.metadata?.expectedExitCodes) ? [...task.metadata.expectedExitCodes] : [0],
    stopped: task.status === 'stopped',
    error: task.error,
    recovered: task.metadata?.recovered === true,
    canWrite: false,
  }
}

export function readRecoveredTerminal(
  host: TerminalSessionHost,
  sessionId: string,
  sinceSeq: number,
): Result<string> & TerminalBufferResult {
  const task = host.runtimeTaskManager.listTasks().find(item => item.metadata?.sessionId === sessionId)
  if (!task) return { success: false, error: `Terminal not found: ${sessionId}` }
  const listed = runtimeTaskToSession(task, host.workspaceRoot)
  if (!task.logPath) {
    return { success: true, data: '', chunks: [], session: listed, firstSeq: 1, lastSeq: 0, omittedBytes: 0 }
  }
  try {
    const segments = runtimeLogSegments(task.logPath)
    const lastSegment = segments.at(-1)
    const fileSize = lastSegment ? lastSegment.start + lastSegment.size : 0
    const requestedOffset = Math.max(0, fileSize - MAX_RECOVERED_TERMINAL_READ_BYTES)
    const output = host.runtimeTaskManager.readTaskOutput(task.id, requestedOffset, MAX_RECOVERED_TERMINAL_READ_BYTES)
    const lines = output.content.split(/\r?\n/)
    if (output.offset > output.startOffset && host.runtimeTaskManager.readTaskOutput(task.id, output.offset - 1, 1).content !== '\n') {
      lines.shift()
    }
    const records = lines.filter(Boolean).flatMap((line, index) => {
      try {
        const record = JSON.parse(line) as Partial<TerminalOutputChunk>
        return [{
          seq: typeof record.seq === 'number' ? record.seq : index + 1,
          timestamp: record.timestamp || task.startedAt,
          data: String(record.data || ''),
          channel: record.channel,
        }]
      } catch {
        return []
      }
    })
    const chunks = sinceSeq > 0 ? records.filter(record => record.seq > sinceSeq) : records
    const firstSeq = records[0]?.seq ?? 1
    const currentOutputBytes = records.reduce((total, record) => total + Buffer.byteLength(record.data), 0)
    const knownOmittedBytes = Math.max(
      typeof task.metadata?.omittedBytes === 'number' ? task.metadata.omittedBytes : 0,
      Math.max(0, (task.outputBytes || 0) - currentOutputBytes),
    )
    const rawData = chunks.map(chunk => chunk.data).join('')
    return {
      success: true,
      data: rawData,
      chunks,
      session: listed,
      firstSeq,
      lastSeq: records.at(-1)?.seq ?? 0,
      omittedBytes: sinceSeq < firstSeq - 1 ? knownOmittedBytes : 0,
      formattedOutput: formatCommandOutput({
        stdout: rawData,
        exitCode: listed.exitCode ?? null,
        exitSignal: listed.exitSignal ?? undefined,
        running: listed.status === 'running',
      }),
    }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function readHostTerminal(
  host: TerminalSessionHost,
  rawArgs: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<Result<string>> {
  const args = canonicalizeToolArguments('read_terminal', rawArgs)
  const terminalId = typeof args.terminal_id === 'string' ? args.terminal_id.trim() : ''
  if (!terminalId) {
    return { success: false, error: 'terminal_id is required', errorKind: 'validation' }
  }
  return getHostPtyBuffer(host, terminalId, {
    sinceSeq: typeof args.since_seq === 'number' ? args.since_seq : 0,
    waitMs: typeof args.wait_ms === 'number' ? args.wait_ms : 0,
    chars: typeof args.chars === 'string' ? args.chars : undefined,
    tailLines: typeof args.tail_lines === 'number' ? args.tail_lines : undefined,
    signal,
  })
}

export async function getHostPtyBuffer(
  host: TerminalSessionHost,
  sessionId: string,
  sinceSeqOrOptions: number | ReadTerminalOptions = 0,
  waitMsOrExtraOptions?: number | Omit<ReadTerminalOptions, 'sinceSeq'>,
  signal?: AbortSignal,
): Promise<Result<string> & TerminalBufferResult> {
  const opts: ReadTerminalOptions = typeof sinceSeqOrOptions === 'number'
    ? typeof waitMsOrExtraOptions === 'number'
      ? { sinceSeq: sinceSeqOrOptions, waitMs: waitMsOrExtraOptions, signal }
      : { sinceSeq: sinceSeqOrOptions, ...waitMsOrExtraOptions, ...(signal ? { signal } : {}) }
    : { ...sinceSeqOrOptions, ...(signal ? { signal } : {}) }
  const sinceSeq = typeof opts.sinceSeq === 'number' && Number.isFinite(opts.sinceSeq) ? opts.sinceSeq : 0
  const waitMs = typeof opts.waitMs === 'number' && Number.isFinite(opts.waitMs)
    ? Math.max(0, Math.min(MAX_READ_TERMINAL_WAIT_MS, Math.floor(opts.waitMs)))
    : 0
  const chars = typeof opts.chars === 'string' && opts.chars.length > 0 ? opts.chars : undefined

  const session = host.backgroundTerminals.get(sessionId)
  if (!session) {
    if (chars !== undefined) {
      const writeRes = await host.ptyWrite(sessionId, chars)
      if (!writeRes.success) {
        return { success: false, error: writeRes.error, errorKind: writeRes.errorKind }
      }
    }
    return readRecoveredTerminal(host, sessionId, sinceSeq)
  }

  const currentLastSeq = session.nextSeq - 1
  const baselineSeq = chars !== undefined
    ? currentLastSeq
    : sinceSeq > 0 && currentLastSeq > sinceSeq
      ? sinceSeq
      : currentLastSeq
  if (chars !== undefined) {
    const writeRes = await host.ptyWrite(sessionId, chars)
    if (!writeRes.success) {
      return { success: false, error: writeRes.error, errorKind: writeRes.errorKind }
    }
  }

  if (waitMs > 0) {
    await waitForTerminalOutputOrExit(session, baselineSeq, waitMs, opts.signal)
  }

  const chunks = sinceSeq > 0
    ? session.chunks.filter(chunk => chunk.seq > sinceSeq)
    : session.chunks
  const firstSeq = session.chunks[0]?.seq ?? session.nextSeq
  const lastSeq = session.nextSeq - 1
  const rawData = chunks.map(chunk => chunk.data).join('')
  const isRunning = session.info.status === 'running'
  const formattedOutput = formatCommandOutput({
    stdout: rawData,
    exitCode: session.info.exitCode ?? null,
    exitSignal: session.info.exitSignal ?? undefined,
    running: isRunning,
  })
  return {
    success: true,
    data: rawData,
    chunks: [...chunks],
    session: { ...session.info },
    firstSeq,
    lastSeq,
    omittedBytes: sinceSeq < firstSeq - 1 ? session.omittedBytes : 0,
    formattedOutput,
  }
}

export async function interruptHostPtyCommand(
  host: TerminalSessionHost,
  sessionId: string,
): Promise<Result<void>> {
  const session = host.backgroundTerminals.get(sessionId)
  if (!session) return { success: false, error: `Terminal not found: ${sessionId}` }
  if (session.info.status !== 'running') return { success: false, error: `Terminal ${sessionId} is ${session.info.status}` }

  try {
    if (session.commandSession || process.platform === 'win32') {
      session.stopRequested = true
    }
    if (process.platform === 'win32') {
      await stopManagedProcessAndWait(p => host.terminateProcessTree(p), session.proc)
    } else {
      try {
        process.kill(-session.info.pid, 'SIGINT')
      } catch {
        session.proc.kill('SIGINT')
      }
    }
    if (session.stopRequested) host.runtimeTaskManager.markStopping(session.runtimeTaskId)
    session.info.updatedAt = Date.now()
    return { success: true }
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) }
  }
}

function waitForTerminalClose(session: BackgroundTerminalSession, timeoutMs: number): Promise<boolean> {
  if (session.rootClosed) return Promise.resolve(true)
  return new Promise(resolve => {
    let settled = false
    const done = (closed: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      session.proc.off('close', onClose)
      resolve(closed)
    }
    const onClose = () => done(true)
    const timer = setTimeout(() => done(false), timeoutMs)
    session.proc.once('close', onClose)
  })
}

export async function killHostPty(
  host: TerminalSessionHost,
  sessionId: string,
): Promise<Result<void>> {
  const session = host.backgroundTerminals.get(sessionId)
  if (!session) {
    const task = host.runtimeTaskManager.listTasks().find(item => item.metadata?.sessionId === sessionId)
    if (task && (task.status === 'running' || task.status === 'starting')) {
      try {
        const stopped = await host.runtimeTaskManager.stopTask(task.id, 'Terminal stopped')
        return stopped.status === 'stopped'
          ? { success: true }
          : { success: false, error: stopped.error || `Terminal termination unconfirmed: ${sessionId}` }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    const exitedWithFailure = task?.status === 'failed' && (typeof task.exitCode === 'number' || typeof task.metadata?.exitSignal === 'string')
    return task?.status === 'stopped' || task?.status === 'completed' || exitedWithFailure
      ? { success: true }
      : { success: false, error: `Terminal not found or termination unconfirmed: ${sessionId}` }
  }
  if (session.stopPromise) return session.stopPromise
  session.stopPromise = Promise.resolve().then(async () => {
    session.stopRequested = true
    host.runtimeTaskManager.markStopping(session.runtimeTaskId)
    if (session.rootClosed && process.platform !== 'win32' && !session.terminationPromise) {
      session.termination = { status: 'confirmed', scope: 'owned_group_and_observed_descendants', escalated: false }
    } else {
      session.terminationPromise ??= host.terminateProcessTree(session.proc)
      session.termination = await session.terminationPromise
    }
    session.proc.stdout?.resume()
    session.proc.stderr?.resume()
    const closed = await waitForTerminalClose(session, COMMAND_TERMINATION_GRACE_MS)
    if (session.termination.status !== 'confirmed' || !closed) {
      const error = session.termination.error || 'Terminal root/streams exit unconfirmed'
      host.runtimeTaskManager.interruptTask(session.runtimeTaskId, error, { metadata: { termination: session.termination } })
      return { success: false, error, recovery: toolRecovery('execution', 'unknown') }
    }
    try {
      await session.finalize
      await session.writer.close()
    } finally {
      host.releaseBackgroundTerminal(session)
    }
    return { success: true }
  }).catch(error => ({ success: false, error: error instanceof Error ? error.message : String(error) })).then(result => {
    if (!result.success) session.stopPromise = undefined
    return result
  })
  return session.stopPromise
}

export async function listHostPtys(host: TerminalSessionHost): Promise<Result<TerminalSessionInfo[]>> {
  const sessions = Array.from(host.backgroundTerminals.values()).map(session => ({ ...session.info }))
  const knownIds = new Set(sessions.map(session => session.id))
  for (const task of host.runtimeTaskManager.listTasks()) {
    const sessionId = typeof task.metadata?.sessionId === 'string' ? task.metadata.sessionId : undefined
    if (!sessionId || knownIds.has(sessionId)) continue
    sessions.push(runtimeTaskToSession(task, host.workspaceRoot))
  }
  sessions.sort((a, b) => a.createdAt - b.createdAt)
  return { success: true, data: sessions, sessions }
}

export function readHostCommandLog(
  host: TerminalSessionHost,
  taskId: string,
  conversationId: string,
  offset: number,
  maxBytes: number,
  authorize: (command: string, cwd: string) => void,
): ReturnType<NonNullable<ToolExecutor['readCommandLog']>> {
  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(taskId)) {
    return { success: false, error: 'Invalid command log identity', errorKind: 'validation' }
  }
  const task = host.runtimeTaskManager.getTask(taskId)
  const isCommand = task?.kind === 'shell' || (task?.kind === 'terminal' && task.metadata?.commandSession === true)
  if (!task || task.ownerSessionId !== conversationId || !isCommand || !task.command || !task.cwd || !task.logPath) {
    return { success: false, error: 'Command log is unavailable in this conversation', errorKind: 'environment' }
  }
  authorize(task.command, task.cwd)
  try {
    host.resolvePath(task.cwd)
    const expected = host.runtimeLogsRoot
      ? join(host.runtimeLogsRoot, `${taskId}.jsonl`)
      : host.getCapabilityProfile() === 'read-only'
        ? join(host.readOnlyFallbackLogsRoot, `${taskId}.jsonl`)
        : host.capabilityBoundary.resolvePath(join(host.workspaceRoot, RUNTIME_LOG_DIRECTORY, `${taskId}.jsonl`), 'read', { kernelInternal: true })
    if (task.logPath !== expected) {
      return { success: false, error: 'Command log does not belong to the runtime log directory', errorKind: 'permission' }
    }
    const page = host.runtimeTaskManager.readTaskOutput(taskId, offset, maxBytes)
    if (!page.endOffset && (task.outputBytes ?? 0) > 0) {
      return { success: false, error: 'Recorded command log output is no longer available', errorKind: 'environment' }
    }
    return { success: true, data: page }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      errorKind: error instanceof CapabilityViolationError ? 'permission' : 'environment',
    }
  }
}

export async function killAllHostPtys(host: TerminalSessionHost): Promise<Result<void>> {
  const errors: string[] = []
  for (const sessionId of host.backgroundTerminals.keys()) {
    const result = await host.ptyKill(sessionId)
    if (!result.success) errors.push(`${sessionId}: ${result.error || 'unknown error'}`)
  }
  for (const [proc, taskId] of host.unconfirmedProcesses) {
    const receipt = await host.terminateProcessTree(proc)
    if (taskId) host.runtimeTaskManager.updateTask(taskId, { metadata: { termination: receipt } })
    if (receipt.status === 'confirmed') host.unconfirmedProcesses.delete(proc)
    else errors.push(`${taskId || proc.pid}: ${receipt.error || 'process termination unconfirmed'}`)
  }
  await host.codeNavigation.shutdown().catch(() => undefined)
  await host.sandboxManager.shutdown().catch(() => undefined)
  if (errors.length > 0) return { success: false, error: errors.join('\n') }
  return { success: true }
}
