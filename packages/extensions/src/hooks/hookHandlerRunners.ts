import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import type {
  CallbackHookHandlerConfig,
  CommandHookHandlerConfig,
  FluxScriptHookHandlerConfig,
  HookDecision,
  HookEvaluationResult,
  HookEventName,
  HookFailurePolicy,
  HookHandlerConfig,
  HookPayload,
  HookSecurityWarning,
  HttpHookHandlerConfig,
} from '@fluxos/contracts/hookTypes'
import { buildSanitizedChildEnv } from '@fluxos/platform/envScrubber'
import { createProcessTerminator } from '@fluxos/platform/process'
import {
  SandboxUnavailableError,
  type PlatformCapabilityProfile,
  type PlatformSandboxConfig,
  type SandboxManager,
} from '@fluxos/platform/sandbox'
import { runFluxScriptHook } from './fluxScriptHookRunner'
import {
  cloneHookPayload,
  defaultBlockingDecisionForEvent,
  isTeardownHookEvent,
  normalizeHookTimeoutMs,
  parseStructuredHookOutput,
  substituteHookTemplateVars,
  TEARDOWN_MAX_HOOK_TIMEOUT_MS,
} from './hookMatcher'
import {
  createPinnedHttpAgent,
  HookSsrfBlockedError,
  interpolateHookHeaders,
  MAX_HOOK_OUTPUT_BYTES,
  validateAndResolvePublicHookTarget,
  type HookDnsLookupFn,
  type HttpHookTransportFn,
} from './httpHookTransport'

export interface HookHandlerRunnerContext {
  workspacePath?: string
  baseEnv: NodeJS.ProcessEnv
  capabilityProfile: PlatformCapabilityProfile
  sandboxConfig?: PlatformSandboxConfig
  getSandboxManager: () => SandboxManager | undefined
  lookupFn: HookDnsLookupFn
  httpTransport: HttpHookTransportFn
  recordWarning: (warning: HookSecurityWarning) => void
}

function isSandboxUnavailable(error: unknown): boolean {
  if (error instanceof SandboxUnavailableError) return true
  if (!error || typeof error !== 'object') return false
  return (error as { name?: string }).name === 'SandboxUnavailableError'
}

export function applyFailurePolicy(
  onFailure: HookFailurePolicy | undefined,
  event: HookEventName,
  reason: string,
): HookEvaluationResult {
  if (onFailure === 'block') {
    return {
      decision: defaultBlockingDecisionForEvent(event),
      reason,
    }
  }
  return {}
}

export async function runFluxScriptHookHandler(
  context: HookHandlerRunnerContext,
  handler: FluxScriptHookHandlerConfig,
  payload: HookPayload,
  signal: AbortSignal | undefined,
  callWarnings: HookSecurityWarning[],
  pluginRoot?: string,
): Promise<HookEvaluationResult> {
  const maxTimeoutCapMs = isTeardownHookEvent(payload.event) ? TEARDOWN_MAX_HOOK_TIMEOUT_MS : undefined
  try {
    return await runFluxScriptHook(handler, payload, {
      workspacePath: payload.workspacePath ?? context.workspacePath,
      pluginRoot,
      signal,
      maxTimeoutCapMs,
    })
  } catch (error) {
    const isTimeout = Boolean(
      error
      && typeof error === 'object'
      && (error as { code?: string }).code === 'HOOK_TIMEOUT',
    )
    const message = error instanceof Error ? error.message : String(error)
    const warning: HookSecurityWarning = {
      code: isTimeout ? 'HOOK_TIMEOUT' : 'HOOK_EXECUTION_ERROR',
      message,
      event: payload.event,
    }
    context.recordWarning(warning)
    callWarnings.push(warning)
    return applyFailurePolicy(handler.onFailure, payload.event, message)
  }
}

export async function runCommandHook(
  context: HookHandlerRunnerContext,
  handler: CommandHookHandlerConfig,
  payload: HookPayload,
  signal: AbortSignal | undefined,
  callWarnings: HookSecurityWarning[],
  pluginRoot?: string,
): Promise<HookEvaluationResult> {
  const timeoutMs = normalizeHookTimeoutMs(handler.timeoutMs, payload.event)
  const baseCwd = payload.cwd ?? payload.workspacePath ?? context.workspacePath ?? process.cwd()
  const workspaceRoot = payload.workspacePath ?? context.workspacePath ?? baseCwd
  const templateVars = {
    workspaceDir: workspaceRoot,
    pluginRoot,
  }

  const rawCwd = handler.cwd ? substituteHookTemplateVars(handler.cwd, templateVars) : undefined
  const cwd = rawCwd
    ? resolve(pluginRoot ?? context.workspacePath ?? process.cwd(), rawCwd)
    : baseCwd

  const substitutedCommand = substituteHookTemplateVars(handler.command, templateVars)
  const isDirectArgvMode = Array.isArray(handler.args)

  let initialExecutable: string
  let initialArgs: string[]
  if (isDirectArgvMode) {
    initialExecutable = substitutedCommand
    initialArgs = handler.args!.map(arg => substituteHookTemplateVars(arg, templateVars))
  } else {
    const shellExecutable = handler.shell
      || (process.platform === 'win32' ? (context.baseEnv.COMSPEC || 'cmd.exe') : '/bin/sh')
    initialExecutable = shellExecutable
    initialArgs = process.platform === 'win32' && !handler.shell
      ? ['/d', '/s', '/c', substitutedCommand]
      : ['-c', substitutedCommand]
  }

  const interpolatedEnvOverrides = handler.env
    ? Object.fromEntries(
        Object.entries(handler.env).map(([k, v]) => [k, substituteHookTemplateVars(v, templateVars)]),
      )
    : undefined

  const hookExtraEnv: Record<string, string> = {
    ...interpolatedEnvOverrides,
    FLUXAGENT_HOOK_EVENT: payload.event,
    ...(workspaceRoot ? { FLUXAGENT_PROJECT_DIR: workspaceRoot, FLUX_WORKSPACE_DIR: workspaceRoot } : {}),
    ...(pluginRoot ? { FLUX_PLUGIN_ROOT: pluginRoot } : {}),
  }

  const sanitizedEnv = buildSanitizedChildEnv({
    baseEnv: context.baseEnv,
    overrides: hookExtraEnv,
    allowDangerousOverrides: false,
  })

  let executable = initialExecutable
  let args = initialArgs
  let spawnEnv: NodeJS.ProcessEnv = sanitizedEnv
  let finalizeSandbox: ((outcome: {
    exitCode: number | null
    exitSignal?: string | null
    stdout?: string
    stderr?: string
  }) => Promise<unknown>) | undefined

  const activeSandboxManager = context.getSandboxManager()
  const shouldWrapInSandbox = Boolean(
    activeSandboxManager
    && context.sandboxConfig
    && (context.sandboxConfig.enabled || handler.sandboxed !== false),
  )

  if (shouldWrapInSandbox && activeSandboxManager && context.sandboxConfig) {
    try {
      const prepared = await activeSandboxManager.prepareInvocation({
        executable: initialExecutable,
        args: initialArgs,
        cwd,
        workspaceRoot,
        profile: context.capabilityProfile,
        config: context.sandboxConfig,
        env: interpolatedEnvOverrides,
        commandLabel: `hook:${payload.event}`,
      })
      executable = prepared.executable
      args = prepared.args
      spawnEnv = {
        ...prepared.env,
        FLUXAGENT_HOOK_EVENT: payload.event,
        ...(workspaceRoot ? { FLUXAGENT_PROJECT_DIR: workspaceRoot, FLUX_WORKSPACE_DIR: workspaceRoot } : {}),
        ...(pluginRoot ? { FLUX_PLUGIN_ROOT: pluginRoot } : {}),
      }
      finalizeSandbox = prepared.finalize
    } catch (error) {
      // SPEC-27 §2.2: On Windows / hosts without an OS kernel sandbox (`SandboxUnavailableError`),
      // execute trusted user / approved-project / plugin hooks with `buildSanitizedChildEnv`
      // unless `handler.sandboxed === true` or `sandboxConfig.failIfUnavailable === true`!
      const canFallbackToSanitizedHostExec =
        isSandboxUnavailable(error)
        && handler.sandboxed !== true
        && !context.sandboxConfig.failIfUnavailable

      if (!canFallbackToSanitizedHostExec) {
        const message = `Failed to prepare sandbox for command hook on "${payload.event}": ${error instanceof Error ? error.message : String(error)}`
        const warning: HookSecurityWarning = {
          code: 'HOOK_EXECUTION_ERROR',
          message,
          event: payload.event,
        }
        context.recordWarning(warning)
        callWarnings.push(warning)
        return applyFailurePolicy(handler.onFailure, payload.event, message)
      }
    }
  }

  const stdinJson = JSON.stringify(payload)

  return new Promise<HookEvaluationResult>(resolvePromise => {
    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let timedOut = false
    let aborted = false
    let settled = false
    let terminationPromise: Promise<unknown> | undefined

    const child = spawn(executable, args, {
      cwd,
      env: spawnEnv,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    })

    const terminateChildTree = () => {
      if (!terminationPromise) {
        const terminator = createProcessTerminator(
          child.pid,
          () => child.exitCode !== null || child.signalCode !== null,
        )
        terminationPromise = terminator().catch(() => {}).finally(() => {
          try { child.kill('SIGKILL') } catch {}
        })
      }
    }

    const finish = async (exitCode: number | null, exitSignal: NodeJS.Signals | null, spawnError?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)

      if (terminationPromise) {
        await terminationPromise.catch(() => {})
      }

      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')

      if (finalizeSandbox) {
        await finalizeSandbox({
          exitCode,
          exitSignal,
          stdout,
          stderr,
        }).catch(() => {})
      }

      if (spawnError) {
        const message = `Command hook failed to spawn for "${payload.event}": ${spawnError.message}`
        const warning: HookSecurityWarning = {
          code: 'HOOK_EXECUTION_ERROR',
          message,
          event: payload.event,
        }
        context.recordWarning(warning)
        callWarnings.push(warning)
        resolvePromise(applyFailurePolicy(handler.onFailure, payload.event, message))
        return
      }

      if (timedOut) {
        const message = `Command hook timed out after ${timeoutMs}ms for "${payload.event}"`
        const warning: HookSecurityWarning = {
          code: 'HOOK_TIMEOUT',
          message,
          event: payload.event,
        }
        context.recordWarning(warning)
        callWarnings.push(warning)
        resolvePromise(applyFailurePolicy(handler.onFailure, payload.event, message))
        return
      }

      if (aborted) {
        resolvePromise({ stopped: true, reason: 'Command hook aborted' })
        return
      }

      if (exitCode === 0) {
        resolvePromise(parseStructuredHookOutput(stdout))
        return
      }

      if (exitCode === 2) {
        const parsedFromStdout = stdout.trim().startsWith('{')
          ? parseStructuredHookOutput(stdout)
          : {}
        const defaultBlockingDecision = defaultBlockingDecisionForEvent(payload.event)
        const blockingDecision: HookDecision =
          parsedFromStdout.decision === 'deny' || parsedFromStdout.decision === 'block'
            ? parsedFromStdout.decision
            : defaultBlockingDecision
        const reason =
          parsedFromStdout.reason
          || stderr.trim()
          || stdout.trim()
          || `Blocked by ${payload.event} command hook (exit code 2)`
        resolvePromise({
          ...parsedFromStdout,
          decision: blockingDecision,
          reason,
        })
        return
      }

      const message = `Command hook exited with code ${String(exitCode)} for "${payload.event}"${stderr.trim() ? `: ${stderr.trim().slice(0, 240)}` : ''}`
      const warning: HookSecurityWarning = {
        code: 'HOOK_EXECUTION_ERROR',
        message,
        event: payload.event,
      }
      context.recordWarning(warning)
      callWarnings.push(warning)
      resolvePromise(applyFailurePolicy(handler.onFailure, payload.event, message))
    }

    const onAbort = () => {
      aborted = true
      terminateChildTree()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      terminateChildTree()
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      if (stdoutBytes < MAX_HOOK_OUTPUT_BYTES) {
        const slice = buf.subarray(0, MAX_HOOK_OUTPUT_BYTES - stdoutBytes)
        stdoutChunks.push(slice)
        stdoutBytes += slice.byteLength
      }
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      if (stderrBytes < MAX_HOOK_OUTPUT_BYTES) {
        const slice = buf.subarray(0, MAX_HOOK_OUTPUT_BYTES - stderrBytes)
        stderrChunks.push(slice)
        stderrBytes += slice.byteLength
      }
    })

    child.on('error', err => {
      void finish(null, null, err)
    })

    child.on('close', (code, exitSignal) => {
      void finish(code, exitSignal)
    })

    child.stdin?.on('error', () => {
      // Ignore EPIPE when child exits before reading stdin
    })
    child.stdin?.end(stdinJson, 'utf8')
  })
}

export async function runHttpHook(
  context: HookHandlerRunnerContext,
  handler: HttpHookHandlerConfig,
  payload: HookPayload,
  signal: AbortSignal | undefined,
  callWarnings: HookSecurityWarning[],
): Promise<HookEvaluationResult> {
  const timeoutMs = normalizeHookTimeoutMs(handler.timeoutMs, payload.event)
  try {
    const { url, hostname, pinned } = await validateAndResolvePublicHookTarget(
      handler.url,
      context.lookupFn,
      signal,
      { allowLoopback: handler.allowLoopback === true },
    )
    const headers = interpolateHookHeaders(handler.headers, handler.allowedEnvVars, context.baseEnv)
    const agent = createPinnedHttpAgent(url.protocol as 'http:' | 'https:', hostname, pinned)
    const response = await context.httpTransport({
      url,
      headers,
      body: JSON.stringify(payload),
      agent,
      pinnedAddress: pinned,
      timeoutMs,
      signal,
    })

    if (response.statusCode >= 200 && response.statusCode < 300) {
      return parseStructuredHookOutput(response.body)
    }

    const message = `HTTP hook returned status ${response.statusCode} for "${payload.event}"`
    const warning: HookSecurityWarning = {
      code: 'HOOK_EXECUTION_ERROR',
      message,
      event: payload.event,
    }
    context.recordWarning(warning)
    callWarnings.push(warning)
    return applyFailurePolicy(handler.onFailure, payload.event, message)
  } catch (error) {
    if (error instanceof HookSsrfBlockedError) {
      const warning: HookSecurityWarning = {
        code: 'HOOK_SSRF_BLOCKED',
        message: error.message,
        event: payload.event,
      }
      context.recordWarning(warning)
      callWarnings.push(warning)
      return applyFailurePolicy(handler.onFailure, payload.event, error.message)
    }
    const isTimeout = Boolean(
      error
      && typeof error === 'object'
      && (error as { code?: string }).code === 'HOOK_TIMEOUT',
    )
    const message = error instanceof Error ? error.message : String(error)
    const warning: HookSecurityWarning = {
      code: isTimeout ? 'HOOK_TIMEOUT' : 'HOOK_EXECUTION_ERROR',
      message,
      event: payload.event,
    }
    context.recordWarning(warning)
    callWarnings.push(warning)
    return applyFailurePolicy(handler.onFailure, payload.event, message)
  }
}

export async function runCallbackHook(
  context: HookHandlerRunnerContext,
  handler: CallbackHookHandlerConfig,
  payload: HookPayload,
  signal: AbortSignal | undefined,
  callWarnings: HookSecurityWarning[],
): Promise<HookEvaluationResult> {
  const timeoutMs = normalizeHookTimeoutMs(handler.timeoutMs, payload.event)
  const controller = new AbortController()
  const onParentAbort = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onParentAbort, { once: true })
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const outcome = await Promise.race([
      Promise.resolve(handler.callback(cloneHookPayload(payload), { signal: controller.signal })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Callback hook timed out after ${timeoutMs}ms for "${payload.event}"`)
          ;(err as Error & { code?: string }).code = 'HOOK_TIMEOUT'
          controller.abort(err)
          reject(err)
        }, timeoutMs)
      }),
    ])
    return outcome ? { ...outcome } : {}
  } catch (error) {
    const isTimeout = Boolean(
      error
      && typeof error === 'object'
      && (error as { code?: string }).code === 'HOOK_TIMEOUT',
    )
    const message = error instanceof Error ? error.message : String(error)
    const warning: HookSecurityWarning = {
      code: isTimeout ? 'HOOK_TIMEOUT' : 'HOOK_EXECUTION_ERROR',
      message,
      event: payload.event,
    }
    context.recordWarning(warning)
    callWarnings.push(warning)
    return applyFailurePolicy(handler.onFailure, payload.event, message)
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', onParentAbort)
  }
}

export async function executeHookHandler(
  context: HookHandlerRunnerContext,
  handler: HookHandlerConfig,
  payload: HookPayload,
  signal: AbortSignal | undefined,
  callWarnings: HookSecurityWarning[],
  pluginRoot?: string,
): Promise<HookEvaluationResult> {
  switch (handler.type) {
    case 'command':
      return runCommandHook(context, handler, payload, signal, callWarnings, pluginRoot)
    case 'http':
      return runHttpHook(context, handler, payload, signal, callWarnings)
    case 'flux_script':
      return runFluxScriptHookHandler(context, handler, payload, signal, callWarnings, pluginRoot)
    case 'callback':
      return runCallbackHook(context, handler, payload, signal, callWarnings)
  }
}
