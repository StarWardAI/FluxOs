import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { constants as osConstants, setPriority } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import type { CapabilityProfile } from '@fluxos/contracts/agentTypes'
import type { TerminalOutputChunk, TerminalSessionInfo } from '@fluxos/contracts/terminalTypes'
import type { CommandOutput, Result } from '@fluxos/contracts/toolExecutor'
import { toolRecovery } from '@fluxos/contracts/toolResultData'
import { createProcessTerminator, getDefaultShellSpec, type ProcessTerminationReceipt } from '@fluxos/platform/process'
import { recordBackgroundCommand } from '../backgroundCommandOwnership'
import { HeadTailBuffer } from '../headTailBuffer'
import type { TerminalProcessHandle } from '../ptyAdapter'
import { RuntimeLogWriter } from '../runtimeLogWriter'
import type { RuntimeTaskManager } from '../runtimeTaskManager'

export type ManagedProcessLike = ChildProcessWithoutNullStreams | TerminalProcessHandle

export interface TerminalLaunchSecurityPolicy {
  sandboxed: boolean
  capabilityProfile: CapabilityProfile
  deniedReadPaths: ReadonlySet<string>
  allowUnsandboxedAtLaunch: boolean
  unsandboxedEscalated: boolean
}

export interface BackgroundTerminalSession {
  info: TerminalSessionInfo
  proc: TerminalProcessHandle
  sandboxed: boolean
  launchPolicy: TerminalLaunchSecurityPolicy
  ringBuffer: TerminalChunkRingBuffer
  headTailBuffer: HeadTailBuffer
  chunks: TerminalOutputChunk[]
  nextSeq: number
  bufferChars: number
  runtimeTaskId: string
  logPath: string
  outputBytes: number
  omittedBytes: number
  writer: RuntimeLogWriter
  commandSession: boolean
  pausedForLog: boolean
  lastRuntimeSnapshotAt: number
  stopRequested: boolean
  logError?: string
  rootClosed?: boolean
  stopPromise?: Promise<Result<void>>
  terminationPromise?: Promise<ProcessTerminationReceipt>
  termination?: ProcessTerminationReceipt
  finalize?: Promise<void>
  releaseOwnership?: () => void
  outputListeners: Set<() => void>
}

export interface ReadTerminalOptions {
  sinceSeq?: number
  waitMs?: number
  chars?: string
  tailLines?: number
  signal?: AbortSignal
}

export const MAX_TERMINAL_CHUNKS = 500
export const MAX_TERMINAL_BUFFER_CHARS = 1_000_000
export const COMMAND_TERMINATION_GRACE_MS = 2000
export const RUNTIME_TASK_SNAPSHOT_INTERVAL_MS = 5000
const DEFAULT_SHELL = getDefaultShellSpec()

/**
 * Format command output with deterministic trailing `[exit code: <code>]` receipt.
 */
export function formatCommandOutput(
  output: Partial<CommandOutput> & { running?: boolean },
): string {
  const parts: string[] = []
  if (output.stdout) parts.push(output.stdout.replace(/\n$/, ''))
  if (output.stderr) parts.push(output.stderr.replace(/\n$/, ''))
  const codeLabel = output.running
    ? 'running'
    : typeof output.exitCode === 'number'
      ? String(output.exitCode)
      : output.exitSignal
        ? `signal ${output.exitSignal}`
        : 'null'
  parts.push(`[exit code: ${codeLabel}]`)
  return parts.join('\n')
}

export function preCancelledCommand(): Result<CommandOutput> {
  return {
    success: false,
    error: 'Command cancelled before spawn',
    errorKind: 'abort',
    recovery: toolRecovery('abort', 'none'),
    data: { stdout: '', stderr: '', exitCode: null, aborted: true },
  }
}

/**
 * Bounded UTF-8 streaming ring buffer shared across promoted foreground commands
 * and background/PTY terminal sessions.
 */
export class TerminalChunkRingBuffer {
  readonly headTailBuffer = new HeadTailBuffer()
  readonly chunks: TerminalOutputChunk[] = []
  private readonly decoders = {
    stdout: new StringDecoder('utf8'),
    stderr: new StringDecoder('utf8'),
  }
  nextSeq = 1
  bufferChars = 0
  outputBytes = 0
  omittedBytes = 0

  append(channel: 'stdout' | 'stderr', data: Buffer | string): { text: string; seq: number | undefined } {
    const text = typeof data === 'string' ? data : this.decoders[channel].write(data)
    const seq = text ? this.nextSeq++ : undefined
    this.outputBytes += Buffer.byteLength(data)
    this.headTailBuffer.append(data)
    if (!text) return { text: '', seq: undefined }

    this.chunks.push({
      seq: seq!,
      data: text,
      timestamp: Date.now(),
      channel,
    })
    this.bufferChars += text.length

    if (this.chunks.length > MAX_TERMINAL_CHUNKS) {
      const removed = this.chunks.splice(0, this.chunks.length - MAX_TERMINAL_CHUNKS)
      this.bufferChars -= removed.reduce((sum, item) => sum + item.data.length, 0)
      this.omittedBytes += removed.reduce((sum, item) => sum + Buffer.byteLength(item.data), 0)
    }
    while (this.bufferChars > MAX_TERMINAL_BUFFER_CHARS && this.chunks.length > 1) {
      const removed = this.chunks.shift()
      if (removed) {
        this.bufferChars -= removed.data.length
        this.omittedBytes += Buffer.byteLength(removed.data)
      }
    }
    if (this.bufferChars > MAX_TERMINAL_BUFFER_CHARS) {
      const first = this.chunks[0]!
      let cut = first.data.length - MAX_TERMINAL_BUFFER_CHARS
      if (/^[\uDC00-\uDFFF]$/.test(first.data[cut] || '')) cut += 1
      this.omittedBytes += Buffer.byteLength(first.data.slice(0, cut))
      first.data = first.data.slice(cut)
      this.bufferChars = first.data.length
    }

    return { text, seq }
  }

  flushDecoders(): { stdout: string; stderr: string } {
    return {
      stdout: this.decoders.stdout.end(),
      stderr: this.decoders.stderr.end(),
    }
  }

  syncSessionState(session: BackgroundTerminalSession, runtimeTaskManager: RuntimeTaskManager): void {
    const updatedAt = Date.now()
    session.outputBytes = this.outputBytes
    session.omittedBytes = this.omittedBytes
    session.nextSeq = this.nextSeq
    session.bufferChars = this.bufferChars
    session.info.updatedAt = updatedAt
    session.info.outputBytes = this.outputBytes
    session.info.omittedBytes = this.omittedBytes
    session.info.firstSeq = this.chunks[0]?.seq ?? this.nextSeq
    session.info.lastSeq = this.nextSeq - 1
    if (updatedAt - session.lastRuntimeSnapshotAt >= RUNTIME_TASK_SNAPSHOT_INTERVAL_MS) {
      session.lastRuntimeSnapshotAt = updatedAt
      runtimeTaskManager.updateTask(session.runtimeTaskId, {
        outputBytes: this.outputBytes,
        outputOffset: this.outputBytes,
        metadata: {
          firstSeq: session.info.firstSeq,
          lastSeq: session.info.lastSeq,
          omittedBytes: this.omittedBytes,
        },
      })
    }
    for (const notify of [...session.outputListeners]) {
      notify()
    }
  }
}

export function terminateManagedProcessTree(
  processStops: WeakMap<ManagedProcessLike, () => Promise<ProcessTerminationReceipt>>,
  proc: ManagedProcessLike,
): Promise<ProcessTerminationReceipt> {
  const existing = processStops.get(proc)
  if (existing) return existing()
  const terminate = createProcessTerminator(proc.pid, () => proc.exitCode != null || proc.signalCode != null)
  processStops.set(proc, terminate)
  return terminate()
}

export function waitForManagedProcessExit(proc: ManagedProcessLike, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode != null || proc.signalCode != null) return Promise.resolve(true)
  return new Promise(resolve => {
    const done = (exited: boolean) => {
      clearTimeout(timer)
      proc.off('exit', onExit)
      resolve(exited)
    }
    const onExit = () => done(true)
    const timer = setTimeout(() => done(false), timeoutMs)
    proc.once('exit', onExit)
  })
}

export async function stopManagedProcessAndWait(
  terminateProcess: (proc: ManagedProcessLike) => Promise<ProcessTerminationReceipt>,
  proc: ManagedProcessLike,
): Promise<void> {
  const receipt = await terminateProcess(proc)
  if (receipt.status === 'confirmed') return
  if (await waitForManagedProcessExit(proc, 1000)) return
  throw new Error(receipt.error || 'Process termination unconfirmed')
}

export function finishProcessRuntimeTask(
  runtimeTaskManager: RuntimeTaskManager,
  taskId: string,
  result: Result<CommandOutput>,
  logError?: string,
): void {
  const output = result.data
  const patch = {
    exitCode: output?.exitCode ?? null,
    outputBytes: output?.outputBytes || 0,
    logPath: output?.logPath,
    metadata: {
      timedOut: output?.timedOut === true,
      aborted: output?.aborted === true,
      ...(output?.exitSignal ? { exitSignal: output.exitSignal } : {}),
      truncated: output?.truncated === true,
      ...(output?.termination ? { termination: output.termination } : {}),
      ...(logError ? { logError } : {}),
    },
  }
  const expected = runtimeTaskManager.getTask(taskId)?.metadata?.expectedExitCodes
  const expectedExitCodes = Array.isArray(expected) ? expected : [0]
  if (output?.aborted) {
    if (output.termination?.status === 'confirmed') {
      runtimeTaskManager.markStopped(taskId, 'Command aborted', patch)
    } else {
      runtimeTaskManager.interruptTask(taskId, result.error || 'Command aborted; process termination unconfirmed', patch)
    }
    return
  }
  if (result.success && !output?.exitSignal && typeof output?.exitCode === 'number' && expectedExitCodes.includes(output.exitCode)) {
    runtimeTaskManager.completeTask(taskId, patch)
    return
  }
  runtimeTaskManager.failTask(
    taskId,
    result.error || (output?.exitSignal ? `Process exited with signal ${output.exitSignal}` : `Process exited with code ${patch.exitCode ?? 'unknown'}`),
    patch,
  )
}

export function finalizeClosedBackgroundSession(params: {
  session: BackgroundTerminalSession
  code: number | null
  receivedSignal: NodeJS.Signals | null
  processError?: string
  expectedExitCodes: readonly number[]
  appendFlushChunk: (channel: 'stdout' | 'stderr', text: string) => void
  terminateProcess: (proc: ManagedProcessLike) => Promise<ProcessTerminationReceipt>
  cleanupResources: (code: number | null, signal: NodeJS.Signals | null) => Promise<void>
  onMutatingExit: () => void
  runtimeTaskManager: RuntimeTaskManager
  releaseSession: (session: BackgroundTerminalSession) => void
}): void {
  const { session, code, receivedSignal, processError, expectedExitCodes, runtimeTaskManager } = params
  session.rootClosed = true
  session.finalize = (async () => {
    const flushed = session.ringBuffer.flushDecoders()
    if (flushed.stdout) params.appendFlushChunk('stdout', flushed.stdout)
    if (flushed.stderr) params.appendFlushChunk('stderr', flushed.stderr)
    if (session.stopRequested && !session.terminationPromise) {
      session.terminationPromise = params.terminateProcess(session.proc)
    }
    if (session.terminationPromise) session.termination = await session.terminationPromise
    await params.cleanupResources(code, receivedSignal)
    await session.writer.close()
    params.onMutatingExit()

    const stopped = session.stopRequested
      || ['stopping', 'stopped'].includes(runtimeTaskManager.getTask(session.runtimeTaskId)?.status || '')
    const failed = !stopped && Boolean(processError || receivedSignal || code === null || !expectedExitCodes.includes(code))
    session.info.status = failed ? 'error' : 'exited'
    session.info.exitCode = code
    session.info.exitSignal = receivedSignal ?? null
    session.info.stopped = stopped && session.termination?.status !== 'unknown'
    session.info.canWrite = false
    session.info.error = failed
      ? processError || (receivedSignal ? `Terminal exited with signal ${receivedSignal}` : `Terminal exited with code ${code ?? 'unknown'}`)
      : undefined
    session.info.updatedAt = Date.now()

    const patch = {
      exitCode: code,
      outputBytes: session.outputBytes,
      outputOffset: session.outputBytes,
      logPath: session.logPath,
      error: undefined,
      metadata: {
        exitSignal: receivedSignal ?? null,
        durationMs: Date.now() - session.info.createdAt,
        ...(session.termination ? { termination: session.termination } : {}),
        omittedBytes: session.omittedBytes,
        firstSeq: session.info.firstSeq,
        lastSeq: session.info.lastSeq,
        ...(session.logError ? { logError: session.logError } : {}),
      },
    }
    if (stopped && session.termination?.status === 'unknown') {
      runtimeTaskManager.interruptTask(session.runtimeTaskId, session.termination.error || 'Terminal termination unconfirmed', patch)
    } else if (stopped) {
      runtimeTaskManager.markStopped(session.runtimeTaskId, 'Terminal stopped', patch)
    } else if (!failed) {
      runtimeTaskManager.completeTask(session.runtimeTaskId, patch)
    } else {
      runtimeTaskManager.failTask(session.runtimeTaskId, session.info.error!, patch)
    }
  })().finally(() => {
    for (const notify of [...session.outputListeners]) notify()
    session.outputListeners.clear()
    if (!session.stopRequested || session.termination?.status === 'confirmed') {
      params.releaseSession(session)
    }
  })
  for (const notify of [...session.outputListeners]) notify()
  void session.finalize.catch(err => {
    session.logError ??= err instanceof Error ? err.message : String(err)
  })
}

export interface ProcessCollectorHost {
  readonly workspaceRoot: string
  readonly runtimeTaskManager: RuntimeTaskManager
  readonly backgroundTerminals: Map<string, BackgroundTerminalSession>
  readonly processStops: WeakMap<ManagedProcessLike, () => Promise<ProcessTerminationReceipt>>
  readonly unconfirmedProcesses: Map<ManagedProcessLike, string | undefined>
  createRuntimeTaskLog(taskId: string): string
  terminateProcessTree(proc: ManagedProcessLike): Promise<ProcessTerminationReceipt>
  ptyKill(sessionId: string): Promise<Result<void>>
  ptyWrite(sessionId: string, data: string): Promise<Result<void>>
  releaseBackgroundTerminal(session: BackgroundTerminalSession): void
  onCommandMaybeMutated(command: string): void
}

export function collectChildProcess(
  host: ProcessCollectorHost,
  proc: ChildProcessWithoutNullStreams,
  timeout: number,
  runtimeTaskId?: string,
  logPath?: string,
  signal?: AbortSignal,
): Promise<Result<CommandOutput>> {
  return new Promise(resolve => {
    const buffers = { stdout: new HeadTailBuffer(), stderr: new HeadTailBuffer() }
    let timedOut = false
    let aborted = false
    let settled = false
    let closed = false
    let outputBytes = 0
    let exitCode: number | null = null
    let exitSignal: NodeJS.Signals | null = null
    let processError: string | undefined
    let logError: string | undefined
    let stop: Promise<void> | undefined
    let termination: ProcessTerminationReceipt | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let timeoutCheckImmediate: ReturnType<typeof setImmediate> | undefined
    let closedResolve: (() => void) | undefined
    const closedPromise = new Promise<void>(done => { closedResolve = done })

    const logWriter = logPath ? new RuntimeLogWriter(logPath, {
      onDrain: () => {
        if (!proc.stdout.destroyed) proc.stdout.resume()
        if (!proc.stderr.destroyed) proc.stderr.resume()
      },
      onError: error => { logError = error.message },
    }) : undefined

    const liveDecoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
    let liveRollingTail = ''
    let lastLiveUpdateAt = 0

    const record = (channel: 'stdout' | 'stderr', data: Buffer | string) => {
      outputBytes += Buffer.byteLength(data)
      buffers[channel].append(data)
      if (logWriter && !logError && !logWriter.append(channel, data)) {
        proc.stdout.pause()
        proc.stderr.pause()
      }
      if (runtimeTaskId && !settled) {
        const decoded = typeof data === 'string' ? data : liveDecoders[channel].write(data)
        if (decoded) {
          liveRollingTail = (liveRollingTail + decoded).slice(-2048)
          const now = Date.now()
          if (now - lastLiveUpdateAt >= 150) {
            lastLiveUpdateAt = now
            const previewLines = liveRollingTail
              .replace(/\r\n?/g, '\n')
              .split('\n')
              .map(line => line.trimEnd())
              .filter(line => line.trim().length > 0)
              .slice(-4)
              .map(line => (line.length > 160 ? `${line.slice(0, 157)}…` : line))
            if (previewLines.length > 0) {
              host.runtimeTaskManager.updateTask(runtimeTaskId, {
                outputBytes,
                metadata: { livePreview: previewLines.join('\n') },
              })
            }
          }
        }
      }
    }

    const finish = async () => {
      if (settled) return
      settled = true
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (timeoutCheckImmediate) clearImmediate(timeoutCheckImmediate)
      proc.stdout.off('data', onStdout)
      proc.stderr.off('data', onStderr)
      proc.off('error', onError)
      proc.off('close', onClose)
      signal?.removeEventListener('abort', onAbort)
      await logWriter?.close()
      if (termination?.status === 'unknown' && !(process.platform === 'win32' && closed)) {
        host.unconfirmedProcesses.set(proc, runtimeTaskId)
        proc.on('error', () => {})
        proc.stdout.resume()
        proc.stderr.resume()
      }
      const stdoutSnap = buffers.stdout.snapshot()
      const stderrSnap = buffers.stderr.snapshot()
      const truncated = stdoutSnap.truncated || stderrSnap.truncated
      const error = aborted
        ? 'Command aborted'
        : timedOut
          ? `Command timed out after ${timeout}ms`
          : processError || (exitCode === null ? 'Command terminated without an exit code' : undefined)
      const commandData: CommandOutput & { formattedOutput?: string } = {
        stdout: stdoutSnap.text,
        stderr: stderrSnap.text,
        exitCode,
        runtimeTaskId,
        ...(exitSignal ? { exitSignal } : {}),
        ...(termination ? { termination } : {}),
        timedOut,
        aborted,
        truncated,
        logPath,
        outputBytes,
      }
      commandData.formattedOutput = formatCommandOutput(commandData)
      const result: Result<CommandOutput> = {
        success: !aborted && !timedOut && !processError && (exitCode !== null || exitSignal !== null),
        ...(error ? { error: termination?.status === 'unknown' ? `${error}; local termination unconfirmed: ${termination.error}` : error } : {}),
        ...((aborted || timedOut) ? {
          errorKind: aborted ? 'abort' as const : 'timeout' as const,
          recovery: toolRecovery(aborted ? 'abort' : 'timeout', 'unknown'),
        } : {}),
        data: commandData,
        formattedOutput: commandData.formattedOutput,
      }
      if (runtimeTaskId) finishProcessRuntimeTask(host.runtimeTaskManager, runtimeTaskId, result, logError)
      resolve(result)
    }

    const cancel = (reason: 'abort' | 'timeout'): Promise<void> => {
      if (stop) return stop
      if (settled) return Promise.resolve()
      if (reason === 'abort') aborted = true
      else timedOut = true
      stop = Promise.resolve().then(async () => {
        termination = await host.terminateProcessTree(proc)
        proc.stdout.resume()
        proc.stderr.resume()
        if (!closed) {
          let timer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([closedPromise, new Promise<void>(done => { timer = setTimeout(done, COMMAND_TERMINATION_GRACE_MS) })])
          if (timer) clearTimeout(timer)
        }
        if (!closed) {
          termination = { ...termination!, status: 'unknown', error: 'Process streams/exit did not close within the termination deadline' }
        }
        await finish()
      })
      return stop
    }

    const onStdout = (data: Buffer | string) => record('stdout', data)
    const onStderr = (data: Buffer | string) => record('stderr', data)
    const onError = (error: Error) => {
      processError = error.message
      if (!stop) void finish()
    }
    const onClose = (code: number | null, receivedSignal: NodeJS.Signals | null) => {
      closed = true
      exitCode = code
      exitSignal = receivedSignal
      closedResolve?.()
      if (!stop) void finish()
    }
    const onAbort = () => { void cancel('abort') }

    proc.stdout.on('data', onStdout)
    proc.stderr.on('data', onStderr)
    proc.on('error', onError)
    proc.on('close', onClose)

    if (runtimeTaskId) {
      host.runtimeTaskManager.setControl(runtimeTaskId, {
        stop: async () => {
          await cancel('abort')
          if (termination?.status === 'unknown' && !(process.platform === 'win32' && closed)) {
            throw new Error(termination.error || 'Process termination unconfirmed')
          }
        },
      })
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })

    timeoutTimer = setTimeout(() => {
      timeoutCheckImmediate = setImmediate(() => {
        timeoutCheckImmediate = undefined
        if (settled || stop) return
        let rootExited = proc.exitCode != null || proc.signalCode != null
        try { if (typeof proc.kill === 'function' && !proc.kill(0)) rootExited = true } catch {}
        if (rootExited) {
          timeoutTimer = setTimeout(() => { if (!settled && !stop) void cancel('timeout') }, 50)
        } else {
          void cancel('timeout')
        }
      })
    }, Math.max(1, timeout))
  })
}

export function collectOrPromoteTerminalHandle(
  host: ProcessCollectorHost,
  params: {
    proc: TerminalProcessHandle
    command: string
    shell: string
    cwd: string
    previousTrackedCwd: string
    timeoutMs: number
    yieldDeadlineMs?: number
    runtimeTaskId: string
    logPath?: string
    signal?: AbortSignal
    expectedExitCodes: number[]
    launchPolicy: TerminalLaunchSecurityPolicy
    cleanupOnPromotedClose: (exitCode: number | null, exitSignal: NodeJS.Signals | null) => Promise<void>
  },
): Promise<Result<CommandOutput>> {
  return new Promise(resolve => {
    const { proc, runtimeTaskId, logPath, signal } = params
    const fgBuffers = { stdout: new HeadTailBuffer(), stderr: new HeadTailBuffer() }
    const ringBuffer = new TerminalChunkRingBuffer()
    let timedOut = false
    let aborted = false
    let settled = false
    let closed = false
    let promotedSession: BackgroundTerminalSession | undefined
    let exitCode: number | null = null
    let exitSignal: NodeJS.Signals | null = null
    let processError: string | undefined
    let logError: string | undefined
    let stop: Promise<void> | undefined
    let termination: ProcessTerminationReceipt | undefined
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let deadlineImmediate: ReturnType<typeof setImmediate> | undefined
    let closedResolve: (() => void) | undefined
    const closedPromise = new Promise<void>(done => { closedResolve = done })

    const logWriter = logPath ? new RuntimeLogWriter(logPath, {
      onDrain: () => {
        if (promotedSession) {
          if (!promotedSession.pausedForLog) return
          promotedSession.pausedForLog = false
        }
        if (!proc.stdout.destroyed) proc.stdout.resume()
        if (!proc.stderr.destroyed) proc.stderr.resume()
      },
      onError: error => {
        logError = error.message
        if (promotedSession) promotedSession.logError = error.message
      },
    }) : undefined

    const recordChunk = (channel: 'stdout' | 'stderr', data: Buffer | string) => {
      if (!promotedSession) {
        fgBuffers[channel].append(data)
      }
      const { text, seq } = ringBuffer.append(channel, data)
      if (logWriter && !logError && !logWriter.append(channel, data, seq)) {
        if (promotedSession) promotedSession.pausedForLog = true
        proc.stdout.pause()
        proc.stderr.pause()
      }
      if (text && promotedSession) {
        ringBuffer.syncSessionState(promotedSession, host.runtimeTaskManager)
      }
    }

    const promoteToBackground = () => {
      if (settled || stop || closed || aborted || processError) return
      settled = true
      if (deadlineTimer) clearTimeout(deadlineTimer)
      if (deadlineImmediate) clearImmediate(deadlineImmediate)
      signal?.removeEventListener('abort', onAbort)

      const now = Date.now()
      const sessionId = `term_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      const baseTerminator = createProcessTerminator(proc.pid, () => proc.exitCode !== null || proc.signalCode !== null)
      host.processStops.set(proc, async () => {
        if (proc.tty) {
          try { proc.kill('SIGHUP') } catch {}
        }
        return baseTerminator()
      })
      if (proc.pid) {
        try { setPriority(proc.pid, osConstants.priority.PRIORITY_BELOW_NORMAL) } catch {}
      }

      const firstSeq = ringBuffer.chunks[0]?.seq ?? ringBuffer.nextSeq
      const lastSeq = ringBuffer.nextSeq - 1
      const info: TerminalSessionInfo = {
        id: sessionId,
        pid: proc.pid ?? 0,
        shell: params.shell,
        shellId: DEFAULT_SHELL.id,
        shellLabel: DEFAULT_SHELL.label,
        cwd: params.cwd,
        status: 'running',
        createdAt: now,
        updatedAt: now,
        isAgentSession: true,
        title: params.command,
        command: params.command,
        runtimeTaskId,
        logPath,
        outputBytes: ringBuffer.outputBytes,
        omittedBytes: ringBuffer.omittedBytes,
        firstSeq,
        lastSeq,
        canWrite: true,
        expectedExitCodes: [...params.expectedExitCodes],
        tty: proc.tty,
        cols: proc.cols,
        rows: proc.rows,
      }

      const writer = logWriter ?? new RuntimeLogWriter(logPath || host.createRuntimeTaskLog(runtimeTaskId))
      const session: BackgroundTerminalSession = {
        info,
        proc,
        sandboxed: params.launchPolicy.sandboxed,
        launchPolicy: params.launchPolicy,
        ringBuffer,
        headTailBuffer: ringBuffer.headTailBuffer,
        chunks: ringBuffer.chunks,
        nextSeq: ringBuffer.nextSeq,
        bufferChars: ringBuffer.bufferChars,
        runtimeTaskId,
        logPath: info.logPath || '',
        outputBytes: ringBuffer.outputBytes,
        omittedBytes: ringBuffer.omittedBytes,
        writer,
        commandSession: true,
        pausedForLog: false,
        lastRuntimeSnapshotAt: now,
        stopRequested: false,
        logError,
        outputListeners: new Set(),
        releaseOwnership: recordBackgroundCommand({
          sessionId,
          workspace: host.workspaceRoot,
          cwd: params.cwd,
        }),
      }
      promotedSession = session
      host.backgroundTerminals.set(sessionId, session)

      host.runtimeTaskManager.setControl(runtimeTaskId, {
        stop: async () => {
          const killRes = await host.ptyKill(sessionId)
          if (!killRes.success) throw new Error(killRes.error || `Failed to stop terminal ${sessionId}`)
        },
        write: async data => {
          const writeRes = await host.ptyWrite(sessionId, data)
          if (!writeRes.success) throw new Error(writeRes.error || `Failed to write terminal ${sessionId}`)
        },
      })
      host.runtimeTaskManager.updateTask(runtimeTaskId, {
        outputBytes: ringBuffer.outputBytes,
        outputOffset: ringBuffer.outputBytes,
        metadata: {
          sessionId,
          shellId: DEFAULT_SHELL.id,
          commandSession: true,
          promotedFromForeground: true,
          tty: proc.tty,
          cols: proc.cols,
          rows: proc.rows,
          firstSeq,
          lastSeq,
          omittedBytes: ringBuffer.omittedBytes,
        },
      })

      const stdoutSnap = fgBuffers.stdout.snapshot()
      const stderrSnap = fgBuffers.stderr.snapshot()
      const truncated = stdoutSnap.truncated || stderrSnap.truncated
      const commandData: CommandOutput & { formattedOutput?: string } = {
        stdout: stdoutSnap.text,
        stderr: stderrSnap.text,
        exitCode: null,
        timedOut: true,
        promotedToBackground: true,
        sessionId,
        cwd: params.cwd,
        previousCwd: params.previousTrackedCwd,
        cwdChanged: false,
        truncated,
        logPath,
        runtimeTaskId,
        outputBytes: ringBuffer.outputBytes,
      }
      commandData.formattedOutput = formatCommandOutput({ ...commandData, running: true })
      resolve({
        success: true,
        data: commandData,
        formattedOutput: commandData.formattedOutput,
      })
    }

    const finishForeground = async () => {
      if (settled) return
      settled = true
      if (deadlineTimer) clearTimeout(deadlineTimer)
      if (deadlineImmediate) clearImmediate(deadlineImmediate)
      proc.stdout.off('data', onStdout)
      proc.stderr.off('data', onStderr)
      proc.off('error', onError)
      proc.off('close', onClose)
      signal?.removeEventListener('abort', onAbort)
      const flushed = ringBuffer.flushDecoders()
      if (flushed.stdout) fgBuffers.stdout.append(flushed.stdout)
      if (flushed.stderr) fgBuffers.stderr.append(flushed.stderr)
      await logWriter?.close()

      if (termination?.status === 'unknown' && !(process.platform === 'win32' && closed)) {
        host.unconfirmedProcesses.set(proc, runtimeTaskId)
        proc.on('error', () => {})
        proc.stdout.resume()
        proc.stderr.resume()
      }

      const stdoutSnap = fgBuffers.stdout.snapshot()
      const stderrSnap = fgBuffers.stderr.snapshot()
      const truncated = stdoutSnap.truncated || stderrSnap.truncated
      const error = aborted
        ? 'Command aborted'
        : timedOut
          ? `Command timed out after ${params.timeoutMs}ms`
          : processError || (exitCode === null ? 'Command terminated without an exit code' : undefined)
      const commandData: CommandOutput & { formattedOutput?: string } = {
        stdout: stdoutSnap.text,
        stderr: stderrSnap.text,
        exitCode,
        runtimeTaskId,
        ...(exitSignal ? { exitSignal } : {}),
        ...(termination ? { termination } : {}),
        timedOut,
        aborted,
        truncated,
        logPath,
        outputBytes: ringBuffer.outputBytes,
      }
      commandData.formattedOutput = formatCommandOutput(commandData)
      const result: Result<CommandOutput> = {
        success: !aborted && !timedOut && !processError && (exitCode !== null || exitSignal !== null),
        ...(error ? { error: termination?.status === 'unknown' ? `${error}; local termination unconfirmed: ${termination.error}` : error } : {}),
        ...((aborted || timedOut) ? {
          errorKind: aborted ? 'abort' as const : 'timeout' as const,
          recovery: toolRecovery(aborted ? 'abort' : 'timeout', 'unknown'),
        } : {}),
        data: commandData,
        formattedOutput: commandData.formattedOutput,
      }
      finishProcessRuntimeTask(host.runtimeTaskManager, runtimeTaskId, result, logError)
      resolve(result)
    }

    const cancelForeground = (reason: 'abort' | 'timeout'): Promise<void> => {
      if (stop) return stop
      if (settled) return Promise.resolve()
      if (reason === 'abort') aborted = true
      else timedOut = true
      stop = Promise.resolve().then(async () => {
        termination = await host.terminateProcessTree(proc)
        proc.stdout.resume()
        proc.stderr.resume()
        if (!closed) {
          let timer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([
            closedPromise,
            new Promise<void>(done => { timer = setTimeout(done, COMMAND_TERMINATION_GRACE_MS) }),
          ])
          if (timer) clearTimeout(timer)
        }
        if (!closed) {
          termination = { ...termination!, status: 'unknown', error: 'Process streams/exit did not close within the termination deadline' }
        }
        await finishForeground()
      })
      return stop
    }

    const onStdout = (data: Buffer | string) => recordChunk('stdout', data)
    const onStderr = (data: Buffer | string) => recordChunk('stderr', data)
    const onError = (err: Error) => {
      processError = err.message
      if (promotedSession) {
        promotedSession.info.error = err.message
        promotedSession.info.updatedAt = Date.now()
        recordChunk('stderr', `\n[terminal error] ${err.message}\n`)
        return
      }
      if (!stop) void finishForeground()
    }
    const onClose = (code: number | null, receivedSignal: NodeJS.Signals | null) => {
      closed = true
      exitCode = code
      exitSignal = receivedSignal
      closedResolve?.()
      if (promotedSession) {
        finalizeClosedBackgroundSession({
          session: promotedSession,
          code,
          receivedSignal,
          processError,
          expectedExitCodes: params.expectedExitCodes,
          appendFlushChunk: recordChunk,
          terminateProcess: p => host.terminateProcessTree(p),
          cleanupResources: params.cleanupOnPromotedClose,
          onMutatingExit: () => host.onCommandMaybeMutated(params.command),
          runtimeTaskManager: host.runtimeTaskManager,
          releaseSession: s => host.releaseBackgroundTerminal(s),
        })
        return
      }
      if (!stop) void finishForeground()
    }
    const onAbort = () => { void cancelForeground('abort') }

    proc.stdout.on('data', onStdout)
    proc.stderr.on('data', onStderr)
    proc.on('error', onError)
    proc.on('close', onClose)

    host.runtimeTaskManager.setControl(runtimeTaskId, {
      stop: async () => {
        await cancelForeground('abort')
        if (termination?.status === 'unknown' && !(process.platform === 'win32' && closed)) {
          throw new Error(termination.error || 'Process termination unconfirmed')
        }
      },
    })

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const waitBudget = params.yieldDeadlineMs ?? Math.max(1, params.timeoutMs)
    deadlineTimer = setTimeout(() => {
      deadlineImmediate = setImmediate(() => {
        deadlineImmediate = undefined
        if (settled || stop) return
        let rootExited = proc.exitCode != null || proc.signalCode != null
        try {
          if (typeof proc.kill === 'function' && proc.pid && !process.kill(proc.pid, 0)) rootExited = true
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') rootExited = true
        }
        if (rootExited) {
          deadlineTimer = setTimeout(() => {
            if (!settled && !stop) {
              if (params.yieldDeadlineMs !== undefined) promoteToBackground()
              else void cancelForeground('timeout')
            }
          }, 50)
        } else if (params.yieldDeadlineMs !== undefined) {
          promoteToBackground()
        } else {
          void cancelForeground('timeout')
        }
      })
    }, waitBudget)
  })
}
