import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { AgentConfig, AgentSession, ToolResult } from '@fluxos/contracts/agentTypes'
import type { HookEventName } from '@fluxos/contracts/hookTypes'
import type { RuntimeTaskPresentation, RuntimeTaskPresentationKind } from '@fluxos/contracts/runtimeTaskTypes'
import { formatSandboxViolationsTag } from '@fluxos/contracts/sandboxTypes'
import type { TerminalSessionInfo } from '@fluxos/contracts/terminalTypes'
import type { Result, RunCommandOptions, ToolExecutor } from '@fluxos/contracts/toolExecutor'
import { commandProcessOutcome, toolRecovery, type CommandProcessOutcome, type ToolResultData } from '@fluxos/contracts/toolResultData'
import type { HookEngine } from '@fluxos/extensions/hooks/hookEngine'
import { hashText } from '@fluxos/platform/fileIO'
import { resolvePath, toWorkspaceRelative } from '@fluxos/platform/pathUtils'
import { inspectGitCommitCommand } from '@fluxos/tools/permissions'
import { analyzeShellCommandSecurity } from '@fluxos/tools/shellSecurity'
import { formatCwdNotice } from '@fluxos/tools/shellSessionTracker'
import { isAutomaticPytestCommand } from '@fluxos/tools/pytestCommand'
import type { ObservedFileRegistry } from './observedFileRegistry'
import { pytestVerification } from './pytestVerification'
import type { AgentRunControl } from './runControl'
import { inferNodeTestReportCommand, isNodeTestReportCommand } from './testDiscovery'
import { nodeTestVerification, verificationSources, vitestVerification } from './testVerification'
import { toolFailure, type ToolDispatchOutput, type ToolDispatchResult } from './toolDispatchResult'
import { isFluxOsSpillPath } from './toolOutputStore'
import type { WorkspaceCasStoreLike } from './workspaceCasStore'
import { observeWorkspaceFileVersions } from './workspaceFileVersions'

const COMMAND_TERMINAL_TOOL_NAMES = new Set([
  'run_command',
  'read_terminal',
  'write_terminal',
  'kill_terminal',
  'list_terminals',
])

export type BackgroundTerminalEntry = {
  command: string
  startedAt: number
  expectedExitCodes: number[]
}

export interface CommandTerminalToolsHost {
  getConfig(): AgentConfig
  getSession(): AgentSession
  getToolExecutor(): ToolExecutor
  getConversationId(): string | undefined
  getCurrentRunId(): string | null
  getRunControl(): AgentRunControl
  getCasStore(): WorkspaceCasStoreLike | undefined
  getObservedFiles(): ObservedFileRegistry
  getAgentBackgroundSessions(): Map<string, BackgroundTerminalEntry>
  getHookEngine(): HookEngine | null
  hasHookRulesForEvent(event: HookEventName): boolean
  currentTurnIdForCas(): string
  syncObservedFilesAfterCommand(basePath: string, signal?: AbortSignal): Promise<string[]>
  emitTerminalSessionsEvent(sessions: TerminalSessionInfo[]): void
}

function normalizeLocalPreviewUrl(value: string): string | undefined {
  try {
    const parsed = new URL(value.trim())
    const hostname = parsed.hostname.toLowerCase()
    if (!['http:', 'https:'].includes(parsed.protocol)) return undefined
    if (hostname === '0.0.0.0') parsed.hostname = 'localhost'
    else if (hostname !== 'localhost' && hostname !== '[::1]' && hostname !== '::1' && !hostname.startsWith('127.')) return undefined
    return parsed.href
  } catch {
    return undefined
  }
}

export class CommandTerminalTools {
  constructor(private readonly host: CommandTerminalToolsHost) {}

  handles(name: string): boolean {
    return COMMAND_TERMINAL_TOOL_NAMES.has(name)
  }

  async stopOwnedBackgroundTerminal(sessionId: string): Promise<Result<void> | undefined> {
    try {
      const result = await this.host.getToolExecutor().ptyKill?.(sessionId)
      if (result?.success) this.host.getAgentBackgroundSessions().delete(sessionId)
      return result
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async emitTerminalSessions(): Promise<void> {
    const result = await this.host.getToolExecutor().ptyList?.()
    if (!result?.success) {
      this.host.emitTerminalSessionsEvent([])
      return
    }
    const bgSessions = this.host.getAgentBackgroundSessions()
    const rawSessions = (result.sessions || result.data || []) as TerminalSessionInfo[]
    const sessions = rawSessions.filter(s => s.isAgentSession || bgSessions.has(s.id))
    this.host.emitTerminalSessionsEvent(sessions)
  }

  capturePreCommandCasCheckpoint(basePath: string, command: string): void {
    const casStore = this.host.getCasStore()
    if (!casStore || !basePath || !existsSync(basePath)) return
    if (this.host.getConfig().capabilityProfile === 'read-only') return
    if (analyzeShellCommandSecurity(command).isReadOnly) return
    try {
      const turnId = this.host.currentTurnIdForCas()
      casStore.beginTurn(turnId)
      const deadline = Date.now() + 50
      const recentObserved = this.host
        .getObservedFiles()
        .list()
        .slice()
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 32)
      for (const entry of recentObserved) {
        if (Date.now() >= deadline) break
        if (isFluxOsSpillPath(entry.canonicalPath)) continue
        try {
          casStore.captureBeforeWrite(turnId, basePath, entry.canonicalPath)
        } catch {
          // Ignore unreadable or out-of-workspace entries
        }
      }
    } catch {
      // Fast pre-command CAS snapshot is best-effort and never blocks execution
    }
  }

  async dispatch(
    name: string,
    args: Record<string, unknown>,
    basePath: string,
    operationSignal?: AbortSignal,
  ): Promise<ToolDispatchOutput> {
    const executor = this.host.getToolExecutor()
    const bgSessions = this.host.getAgentBackgroundSessions()

    switch (name) {
      case 'run_command': {
        const expectedExitCodes = Array.isArray(args.expected_exit_codes) ? args.expected_exit_codes as number[] : [0]
        const cwd = args.cwd ? resolvePath(basePath, args.cwd as string) : basePath
        const env = args.env == null ? undefined : Object.fromEntries(
          (args.env as Array<{ name: string; value: string }>).map(entry => [entry.name, entry.value]),
        )
        const timeout = args.timeout as number | undefined
        const approved = args.approved === true
        const runInBackground = args.run_in_background === true
        const requestedCommand = args.command as string
        const requestedRunner = args.verification === 'vitest' || args.verification === 'node-test' || args.verification === 'pytest'
          ? args.verification
          : undefined
        const hasVerificationPaths = Array.isArray(args.verification_paths)
        const useBackground = runInBackground
        const optedInPytest = hasVerificationPaths && !requestedRunner && !useBackground && isAutomaticPytestCommand(requestedCommand)
        const inferredCommand = hasVerificationPaths && (!requestedRunner || requestedRunner === 'node-test') && !env && !useBackground
          ? await inferNodeTestReportCommand(executor, basePath, cwd, requestedCommand)
          : undefined
        const foregroundCommand = inferredCommand ?? requestedCommand
        const testRunner = hasVerificationPaths
          ? (requestedRunner ?? (optedInPytest ? 'pytest' : inferredCommand ? 'node-test' : undefined))
          : undefined
        const verifyTests = testRunner !== undefined
        const commandFailure = (output: string, errorKind: NonNullable<ToolResult['errorKind']> = 'execution'): ToolDispatchResult => ({
          ...toolFailure(output, errorKind, errorKind === 'validation' ? 'none' : 'unknown'),
          data: { kind: 'command', command: foregroundCommand, cwd, stdout: '', process: { state: 'execution_failed' }, expectedExitCodes },
        })
        if (requestedRunner && runInBackground) {
          return commandFailure('Explicit test reporter verification requires a foreground command.', 'validation')
        }
        const displayTitle = typeof args.display_title === 'string' ? args.display_title.trim() : ''
        const displayDetail = typeof args.display_detail === 'string' ? args.display_detail.trim() : undefined
        const previewUrl = typeof args.preview_url === 'string' ? normalizeLocalPreviewUrl(args.preview_url) : undefined
        if (args.preview_url && !previewUrl) {
          return commandFailure('Error: preview_url must be an http(s) localhost URL.', 'validation')
        }
        const displayKind = verifyTests ? 'check'
          : (args.display_kind as RuntimeTaskPresentationKind | undefined) || (previewUrl ? 'service' : 'work')
        const defaultTitles: Record<RuntimeTaskPresentationKind, string> = {
          work: '执行工作步骤',
          install: '安装项目依赖',
          build: '构建项目',
          check: '检查执行结果',
          service: '运行本地服务',
          export: '导出工作结果',
        }
        const presentation: RuntimeTaskPresentation = {
          kind: displayKind,
          title: displayTitle || defaultTitles[displayKind],
          detail: displayDetail,
          previewUrl,
        }
        const explicitCwd = typeof args.cwd === 'string' && args.cwd.trim().length > 0
        const yieldTimeMs = typeof args.yield_time_ms === 'number' && Number.isFinite(args.yield_time_ms)
          ? args.yield_time_ms
          : undefined
        const wantsTty = args.tty === true

        const commitGate = inspectGitCommitCommand(foregroundCommand, cwd)
        if (commitGate.blocked) {
          const findingLines = commitGate.stagedFindings
            .map(finding => `- [${finding.ruleId}] ${finding.summary} -> ${finding.remediation}`)
            .join('\n')
          const report = `Error: ${commitGate.reason || 'Credential firewall blocked git commit due to staged secrets.'}${findingLines ? `\n${findingLines}` : ''}`
          return commandFailure(report, 'validation')
        }

        if (useBackground) {
          const command = foregroundCommand
          const validation = await executor.validateCommand?.(command, cwd)
          if (validation && !validation.success) {
            return {
              ...commandFailure(`Error: ${validation.error || 'command validation failed'}`, validation.errorKind ?? 'validation'),
              recovery: validation.recovery ?? toolRecovery(validation.errorKind ?? 'validation', 'none'),
            }
          }

          const directResult = executor.startBackgroundCommand
            ? await executor.startBackgroundCommand(
                command,
                cwd,
                env,
                approved,
                presentation,
                expectedExitCodes,
                operationSignal,
                {
                  preferPty: wantsTty,
                  ...(wantsTty ? { tty: true } : {}),
                  unsandboxed: args.unsandboxed === true,
                  ...(explicitCwd ? { explicitCwd: true } : {}),
                  sessionKey: this.host.getSession().id,
                },
              )
            : undefined
          const ptyResult = directResult || await executor.ptyCreate?.({
            cwd,
            env,
            tty: wantsTty,
            unsandboxed: args.unsandboxed === true,
            presentation,
            expectedExitCodes,
            signal: operationSignal,
          })
          const sessionId = ptyResult?.data?.sessionId
          if (!sessionId) {
            return {
              ...commandFailure(`Error: failed to spawn agent terminal${ptyResult?.error ? ` — ${ptyResult.error}` : ''}`, ptyResult?.errorKind ?? 'execution'),
              ...(ptyResult?.recovery ? { recovery: ptyResult.recovery } : {}),
            }
          }
          const terminalLogPath = ptyResult.data?.session?.logPath
          const cancelledBeforeStdin = !directResult && operationSignal?.aborted === true
          if (!directResult && !cancelledBeforeStdin) {
            const writeResult = await executor.ptyWrite?.(sessionId, `${command}\n`)
            if (!writeResult?.success) {
              await this.stopOwnedBackgroundTerminal(sessionId)
              await this.emitTerminalSessions()
              return commandFailure(`Error: failed to start background command — ${writeResult?.error || 'unknown error'}`)
            }
          }
          bgSessions.set(sessionId, { command, startedAt: Date.now(), expectedExitCodes: [...expectedExitCodes] })
          if (cancelledBeforeStdin || this.host.getRunControl().getRunSignal()?.aborted) {
            const stopped = await this.stopOwnedBackgroundTerminal(sessionId)
            await this.emitTerminalSessions()
            return {
              ...toolFailure(
                stopped?.success
                  ? `Background terminal ${sessionId} ended during cancellation.`
                  : `Background terminal ${sessionId} termination is unconfirmed: ${stopped?.error || 'no stop receipt'}`,
                'abort',
                'unknown',
              ),
              data: {
                kind: 'command',
                command,
                cwd,
                stdout: '',
                sessionId,
                expectedExitCodes,
                process: stopped?.success ? { state: 'aborted', exitCode: null } : { state: 'unknown' },
              },
            }
          }
          await this.emitTerminalSessions()
          return {
            isError: false,
            output: `Background command started. Agent terminal: ${sessionId}\nCommand: ${command}${terminalLogPath ? `\nLog: ${terminalLogPath}` : ''}\nUse read_terminal(session_id="${sessionId}") to view output, write_terminal to send stdin, or kill_terminal to stop.`,
            data: { kind: 'command', command, cwd, stdout: '', sessionId, process: { state: 'running' }, expectedExitCodes },
          }
        }

        try {
          this.capturePreCommandCasCheckpoint(basePath, foregroundCommand)
          const paths = verifyTests && Array.isArray(args.verification_paths) ? args.verification_paths as string[] : []
          const before = paths.length ? await observeWorkspaceFileVersions(executor, basePath, paths, operationSignal) : undefined
          const commandArgs = [foregroundCommand, cwd, env, timeout, approved, operationSignal, expectedExitCodes, presentation] as const
          const runOpts: RunCommandOptions = {
            ...(args.unsandboxed === true ? { unsandboxed: true } : {}),
            ...(explicitCwd ? { explicitCwd: true } : {}),
            ...(yieldTimeMs !== undefined ? { yieldTimeMs } : {}),
            tty: wantsTty,
            sessionKey: this.host.getSession().id,
          }
          const result = await executor.runCommand(
            ...commandArgs,
            testRunner === 'pytest' ? 'pytest' : undefined,
            runOpts,
          )
          const commandOutput = result.data
          const effectiveCwd = commandOutput?.cwd || cwd
          const process = commandProcessOutcome(result)
          const reportWorkspace = verifyTests ? await realpath(basePath).catch(() => basePath) : basePath
          const reportCwd = effectiveCwd === basePath ? reportWorkspace : verifyTests ? await realpath(effectiveCwd).catch(() => effectiveCwd) : effectiveCwd
          const parseVerification = testRunner === 'node-test' ? nodeTestVerification : vitestVerification
          const displayPath = (path: string) => toWorkspaceRelative(reportWorkspace, resolvePath(reportCwd, path))
          const verification = testRunner === 'pytest'
            ? pytestVerification(commandOutput?.pytestReport, process, path => isAbsolute(path) ? displayPath(path) : path.replaceAll('\\', '/'))
            : verifyTests
              ? parseVerification(commandOutput?.stdout || '', process, commandOutput?.truncated === true, displayPath)
              : undefined
          if (verification && commandOutput?.logPath && commandOutput.runtimeTaskId && this.host.getConversationId() && executor.readCommandLog) {
            verification.logSource = `command-log/${commandOutput.runtimeTaskId}`
          }
          if (verification && before && !operationSignal?.aborted) {
            const after = await observeWorkspaceFileVersions(executor, basePath, paths)
            verification.sources = verificationSources(before, after)
            verification.observationRoot = hashText(reportWorkspace)
          }
          const data: ToolResultData = {
            kind: 'command',
            command: foregroundCommand,
            cwd: effectiveCwd,
            stdout: commandOutput?.stdout || '',
            stderr: commandOutput?.stderr,
            error: result.error,
            process,
            expectedExitCodes,
            truncated: commandOutput?.truncated,
            ...(verification ? { verification } : {}),
          }
          const outputSections: string[] = []
          if (commandOutput?.stdout) outputSections.push(`stdout:\n${commandOutput.stdout}`)
          if (commandOutput?.stderr) outputSections.push(`stderr:\n${commandOutput.stderr}`)
          if (commandOutput?.truncated) outputSections.push('[command output truncated]')
          if (commandOutput?.logPath) outputSections.push(`log: ${commandOutput.logPath}`)
          if (!result.success && commandOutput?.sandbox?.violations?.length) {
            outputSections.push(formatSandboxViolationsTag(commandOutput.sandbox.violations))
          }
          const updatedTrackedPaths = !operationSignal?.aborted
            ? await this.host.syncObservedFilesAfterCommand(basePath, operationSignal)
            : []
          const trackedSyncNote = updatedTrackedPaths.length > 0
            ? `\n[Note: command updated tracked file(s): ${updatedTrackedPaths.join(', ')}]`
            : ''
          let cwdNoticeSuffix = ''
          if (commandOutput?.cwdChanged && commandOutput.previousCwd && commandOutput.cwd) {
            const cwdNotice = formatCwdNotice(commandOutput.previousCwd, commandOutput.cwd, basePath || undefined)
            if (cwdNotice) cwdNoticeSuffix = `\n${cwdNotice}`
            if (this.host.hasHookRulesForEvent('CwdChanged')) {
              const hookEngine = this.host.getHookEngine()
              const config = this.host.getConfig()
              try {
                await hookEngine!.evaluate({
                  event: 'CwdChanged',
                  timestamp: Date.now(),
                  sessionId: this.host.getSession().id,
                  conversationId: config.conversationId,
                  runId: this.host.getCurrentRunId() || undefined,
                  workspacePath: basePath || config.workspacePath,
                  mode: config.mode,
                  cwd: commandOutput.cwd,
                  previousCwd: commandOutput.previousCwd,
                  nextCwd: commandOutput.cwd,
                }, { signal: operationSignal })
              } catch {
                // Non-fatal lifecycle hook evaluation
              }
            }
          }
          const formattedOutput = (outputSections.join('\n\n') || 'No output') + trackedSyncNote + cwdNoticeSuffix
          const statusDetails = [
            `code ${commandOutput?.exitCode ?? 'unknown'}`,
            commandOutput?.timedOut ? 'timed out' : '',
            commandOutput?.aborted ? 'aborted' : '',
          ].filter(Boolean).join(', ')
          const bgMovedSessionId = (commandOutput as { sessionId?: string } | undefined)?.sessionId
          if (commandOutput?.timedOut && bgMovedSessionId) {
            const elapsedYieldMs = yieldTimeMs ?? timeout ?? 60_000
            bgSessions.set(bgMovedSessionId, { command: foregroundCommand, startedAt: Date.now(), expectedExitCodes: [...expectedExitCodes] })
            await this.emitTerminalSessions()
            return {
              data: { ...data, sessionId: bgMovedSessionId, process: { state: 'running' } },
              isError: false,
              output: `[still running after ${elapsedYieldMs}ms; moved to background terminal ${bgMovedSessionId}. Call read_terminal(terminal_id, wait_ms) to await completion.]\n${formattedOutput}`,
            }
          }
          if (!result.success) {
            return {
              data,
              isError: true,
              errorKind: commandOutput?.aborted ? 'abort' : commandOutput?.timedOut ? 'timeout' : result.errorKind ?? 'execution',
              ...(result.recovery ? { recovery: result.recovery } : {}),
              output: `Error (${statusDetails})${result.error ? `: ${result.error}` : ''}\n${formattedOutput}`,
            }
          }
          if (verification && verification.status !== 'passed') {
            const runnerLabel = { 'node-test': 'Node test', vitest: 'Vitest', pytest: 'pytest' }[verification.runner]
            return {
              data,
              isError: true,
              errorKind: 'execution' as const,
              output: `${runnerLabel} verification: ${verification.status}\n${formattedOutput}`,
            }
          }
          const exitStatus = typeof commandOutput?.exitCode === 'number'
            ? `Process exited with code ${commandOutput.exitCode}`
            : commandOutput?.exitSignal ? `Process exited with signal ${commandOutput.exitSignal}`
            : 'Process finished without an exit code'
          return { data, isError: false, output: `${exitStatus}\n${formattedOutput}` }
        } catch (e) {
          return commandFailure(`Error executing command: ${e instanceof Error ? e.message : String(e)}`)
        }
      }

      case 'read_terminal': {
        const sessionId = (args.terminal_id ?? args.session_id) as string
        if (!sessionId) return toolFailure('Error: terminal_id is required', 'validation', 'none')
        if (typeof args.chars === 'string' && args.chars.length > 0) {
          const writeRes = await executor.ptyWrite?.(sessionId, args.chars)
          if (!writeRes?.success) return toolFailure(`Error: ${writeRes?.error || 'failed to write terminal stdin'}`, 'execution', 'unknown')
        }
        const waitMs = typeof args.wait_ms === 'number' && Number.isFinite(args.wait_ms)
          ? Math.max(0, Math.min(30_000, Math.floor(args.wait_ms)))
          : 0
        const tail = typeof args.tail_lines === 'number' ? args.tail_lines : 200
        const sinceSeq = typeof args.since_seq === 'number' ? args.since_seq : 0
        const result = await executor.ptyGetBuffer?.(sessionId, sinceSeq, waitMs, operationSignal)
        if (!result?.success) return toolFailure(`Error: ${result?.error || 'failed to read terminal buffer'}`, 'execution', 'none')
        await this.emitTerminalSessions()
        const session = result.session
        const chunks = (result.chunks || []) as Array<{ seq: number; data: string }>
        const combined = chunks.map((c: { data: string }) => c.data).join('')
        // eslint-disable-next-line no-control-regex
        const stripped = combined.replace(/\u001B(?:[@-Z\-_]|\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\))/g, '')
        const lines = stripped.split('\n')
        const tailed = tail > 0 ? lines.slice(-tail) : lines
        const truncatedNotice = tail > 0 && lines.length > tail
          ? `[showing last ${tailed.length} of ${lines.length} lines]\n`
          : ''
        const lastSeq = typeof result.lastSeq === 'number'
          ? result.lastSeq
          : chunks.length > 0 ? chunks[chunks.length - 1]!.seq : sinceSeq
        const sinceNotice = sinceSeq > 0
          ? ` • since_seq=${sinceSeq} • new_chunks=${chunks.length}`
          : ''
        const statusLine = session
          ? `[session ${sessionId} • status=${session.status}${typeof session.exitCode === 'number' ? ` • exit=${session.exitCode}` : ''}${session.exitSignal ? ` • signal=${session.exitSignal}` : ''}${session.stopped ? ' • stopped' : ''} • cwd=${session.cwd}${session.logPath ? ` • log=${session.logPath}` : ''} • last_seq=${lastSeq}${sinceNotice}]`
          : `[session ${sessionId} • last_seq=${lastSeq}${sinceNotice}]`
        const omittedNotice = (result.omittedBytes || 0) > 0
          ? `[${result.omittedBytes} earlier output byte(s) omitted from memory; full output remains in the session log]\n`
          : ''
        const body = chunks.length === 0 && sinceSeq > 0
          ? '[no new output since last read]'
          : `${omittedNotice}${truncatedNotice}${tailed.join('\n')}`
        const process: CommandProcessOutcome = session?.stopped
          ? { state: 'aborted', exitCode: session.exitCode ?? null, ...(session.exitSignal ? { signal: session.exitSignal } : {}) }
          : session?.status === 'running' || session?.status === 'starting'
          ? { state: 'running' }
          : session?.exitSignal ? { state: 'signaled', signal: session.exitSignal }
          : typeof session?.exitCode === 'number' ? { state: 'exited', exitCode: session.exitCode }
          : { state: 'unknown' }
        const launchData = [...this.host.getSession().turns].reverse().flatMap(turn => turn.toolResults || [])
          .map(r => r.data).find(data => data?.kind === 'command' && data.sessionId === sessionId)
        const background = bgSessions.get(sessionId)
        const expectedExitCodes = background?.expectedExitCodes
          ?? (launchData?.kind === 'command' ? launchData.expectedExitCodes : session?.expectedExitCodes ?? [0])
        const command = background?.command ?? session?.command ?? (launchData?.kind === 'command' ? launchData.command : undefined)
        let verification
        if (session?.isAgentSession && command && isNodeTestReportCommand(command) && process.state !== 'running') {
          const report = sinceSeq > 0 && process.state === 'exited' ? await executor.ptyGetBuffer?.(sessionId, 0) : result
          const stdout = report?.chunks?.filter(chunk => chunk.channel === 'stdout').map(chunk => chunk.data).join('') ?? ''
          const reportWorkspace = await realpath(basePath).catch(() => basePath)
          verification = nodeTestVerification(
            stdout,
            process,
            Boolean(!report?.success || report.omittedBytes || report.session?.omittedBytes),
            path => toWorkspaceRelative(reportWorkspace, resolvePath(session.cwd, path)),
          )
          if (session.logPath && session.runtimeTaskId && this.host.getConversationId() && executor.readCommandLog) {
            verification.logSource = `command-log/${session.runtimeTaskId}`
          }
        }
        const testStatus = verification
          ? `\n[Node test ${verification.status}${verification.counts ? ` • ${verification.counts.passed}/${verification.counts.total} passed • ${verification.counts.failed} failed` : ''}]`
          : ''
        return {
          isError: false,
          output: `${statusLine}${testStatus}\n${body}`,
          data: {
            kind: 'command',
            sessionId,
            command,
            cwd: session?.cwd,
            stdout: tailed.join('\n'),
            process,
            expectedExitCodes,
            truncated: Boolean(truncatedNotice || omittedNotice),
            ...(verification ? { verification } : {}),
          },
        }
      }

      case 'write_terminal': {
        const sessionId = (args.terminal_id ?? args.session_id) as string
        const data = args.data as string
        if (!sessionId) return toolFailure('Error: terminal_id is required', 'validation', 'none')
        if (typeof data !== 'string' || data.length === 0) return toolFailure('Error: data is required', 'validation', 'none')
        const result = await executor.ptyWrite?.(sessionId, data)
        if (!result?.success) return toolFailure(`Error: ${result?.error || 'failed to write terminal stdin'}`, 'execution', 'unknown')
        await this.emitTerminalSessions()
        return `Wrote ${Buffer.byteLength(data)} byte(s) to terminal ${sessionId}.`
      }

      case 'kill_terminal': {
        const sessionId = (args.terminal_id ?? args.session_id) as string
        if (!sessionId) return toolFailure('Error: terminal_id is required', 'validation', 'none')
        const hard = args.hard === true
        if (!hard) {
          const interrupt = await executor.ptyInterruptCommand?.(sessionId)
          if (interrupt?.success) await new Promise(resolve => setTimeout(resolve, 750))
        }
        const killed = await this.stopOwnedBackgroundTerminal(sessionId)
        if (killed && killed.success) {
          await this.emitTerminalSessions()
          return `Terminal ${sessionId} is no longer running.`
        }
        return toolFailure(`Error: failed to kill terminal ${sessionId} — ${killed?.error || 'unknown error'}`, 'execution', 'unknown')
      }

      case 'list_terminals': {
        const result = await executor.ptyList?.()
        if (!result?.success) return toolFailure(`Error: ${result?.error || 'failed to list terminals'}`, 'execution', 'none')
        const rawSessions = (result.sessions || []) as Array<{
          isAgentSession?: boolean
          id: string
          status: string
          exitCode?: number
          cwd: string
          logPath?: string
          command?: string
          title?: string
        }>
        const sessions = rawSessions.filter(s => s.isAgentSession || bgSessions.has(s.id))
        await this.emitTerminalSessions()
        if (sessions.length === 0) return { isError: false, output: 'No agent terminal sessions active.', data: { kind: 'items', items: [] } }
        const lines = sessions.map(s => {
          const meta = bgSessions.get(s.id)
          const command = meta?.command || s.command || s.title
          const cmd = command ? ` • command: ${command}` : ''
          const exit = typeof s.exitCode === 'number' ? ` • exit=${s.exitCode}` : ''
          const log = s.logPath ? ` • log=${s.logPath}` : ''
          return `- ${s.id} • ${s.status}${exit} • cwd=${s.cwd}${log}${cmd}`
        })
        return {
          isError: false,
          output: `${sessions.length} agent terminal session(s):\n${lines.join('\n')}`,
          data: {
            kind: 'items',
            items: sessions.map(session => ({
              title: bgSessions.get(session.id)?.command || session.command || session.title || session.id,
              status: session.status,
              path: session.cwd,
            })),
          },
        }
      }

      default:
        return toolFailure(`Unknown terminal tool: ${name}`, 'validation', 'none')
    }
  }
}
