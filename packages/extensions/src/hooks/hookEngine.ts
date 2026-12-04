import { join, resolve } from 'node:path'
import {
  isHookEventName,
  type AsyncHookNotification,
  type CommandHookHandlerConfig,
  type ConfiguredHookSummary,
  type HookCallbackFn,
  type HookEvaluationResult,
  type HookEventName,
  type HookFailurePolicy,
  type HookHandlerConfig,
  type HookMatcherRule,
  type HookPayload,
  type HookSecurityWarning,
  type HookSourceScope,
} from '@fluxos/contracts/hookTypes'
import {
  SandboxManager,
  type PlatformCapabilityProfile,
  type PlatformSandboxConfig,
} from '@fluxos/platform/sandbox'
import {
  HookOutputSpiller,
  type HookOutputSpillerOptions,
} from './hookOutputSpiller'
import {
  executeHookHandler,
  runCommandHook,
  type HookHandlerRunnerContext,
} from './hookHandlerRunners'
import {
  cloneHookPayload,
  computeOnceHandlerKey,
  matchesHookIfCondition,
  matchesHookRule,
  mergeHookEvaluationSteps,
} from './hookMatcher'
import {
  enforceHookRuleOverrideInvariant,
  type PolicyCheckEvaluation,
  type PreToolUseEvaluationOutcome,
} from './hookPolicyEnforcement'
import {
  loadConfiguredHookSources,
  parsePluginHookSource,
} from './hookSettingsParser'
import {
  defaultDnsLookup,
  defaultHttpTransport,
  type HookDnsLookupFn,
  type HttpHookTransportFn,
} from './httpHookTransport'

export * from './fluxScriptHookRunner'
export * from './hookOutputSpiller'
export * from './httpHookTransport'
export * from './hookMatcher'
export * from './hookSettingsParser'
export * from './hookPolicyEnforcement'
export * from './hookHandlerRunners'

const MAX_CONCURRENT_ASYNC_HOOKS = 8
const MAX_PENDING_ASYNC_NOTIFICATIONS = 64

export interface HookEngineOptions {
  workspacePath?: string
  workspaceTrusted?: boolean
  globalSettingsPath?: string | null
  globalHooksPath?: string | null
  projectSettingsPath?: string | null
  projectHooksPath?: string | null
  rules?: HookMatcherRule[]
  env?: NodeJS.ProcessEnv
  sandboxManager?: SandboxManager
  sandboxConfig?: PlatformSandboxConfig
  capabilityProfile?: PlatformCapabilityProfile
  lookupFn?: HookDnsLookupFn
  httpTransport?: HttpHookTransportFn
  outputSpillerOptions?: HookOutputSpillerOptions
  onWarning?: (warning: HookSecurityWarning) => void
  onAsyncRewake?: (notification: AsyncHookNotification) => void
}

export interface HookEvaluateOptions {
  signal?: AbortSignal
}

export class HookEngine {
  private configuredRules: HookMatcherRule[] = []
  private readonly pluginRulesByPluginId = new Map<string, HookMatcherRule[]>()
  private readonly runtimeRules: HookMatcherRule[] = []
  private readonly skippedUntrustedProjectRules: HookMatcherRule[] = []
  private readonly securityWarnings: HookSecurityWarning[] = []
  private readonly firedOnceHandlerRefs = new WeakSet<HookHandlerConfig>()
  private readonly firedOnceHandlerKeys = new Set<string>()
  private readonly pendingAsyncNotifications: AsyncHookNotification[] = []
  private readonly activeAsyncTasks = new Set<Promise<void>>()
  private readonly asyncQueue: Array<() => void> = []
  private runningAsyncCount = 0

  private workspaceTrusted: boolean
  private readonly workspacePath?: string
  private readonly explicitGlobalSettingsPath: string | null | undefined
  private readonly explicitGlobalHooksPath: string | null | undefined
  private readonly explicitProjectSettingsPath: string | null | undefined
  private readonly explicitProjectHooksPath: string | null | undefined
  private readonly baseEnv: NodeJS.ProcessEnv
  private sandboxManager?: SandboxManager
  private sandboxConfig?: PlatformSandboxConfig
  private capabilityProfile: PlatformCapabilityProfile
  private readonly lookupFn: HookDnsLookupFn
  private readonly httpTransport: HttpHookTransportFn
  private readonly outputSpiller: HookOutputSpiller
  private readonly onWarning?: (warning: HookSecurityWarning) => void
  private onAsyncRewake?: (notification: AsyncHookNotification) => void

  constructor(options: HookEngineOptions = {}) {
    this.workspacePath = options.workspacePath ? resolve(options.workspacePath) : undefined
    this.workspaceTrusted = options.workspaceTrusted === true
    this.explicitGlobalSettingsPath = options.globalSettingsPath
    this.explicitGlobalHooksPath = options.globalHooksPath
    this.explicitProjectSettingsPath = options.projectSettingsPath
    this.explicitProjectHooksPath = options.projectHooksPath
    this.baseEnv = options.env ?? process.env
    this.sandboxManager = options.sandboxManager
    this.sandboxConfig = options.sandboxConfig
    this.capabilityProfile = options.capabilityProfile ?? 'workspace-write'
    this.ensureSandboxManager()
    this.lookupFn = options.lookupFn ?? defaultDnsLookup
    this.httpTransport = options.httpTransport ?? defaultHttpTransport
    this.outputSpiller = new HookOutputSpiller(options.outputSpillerOptions)
    this.onWarning = options.onWarning
    this.onAsyncRewake = options.onAsyncRewake

    this.reload()

    if (options.rules?.length) {
      for (const rule of options.rules) {
        this.registerRule(rule)
      }
    }
  }

  setSandboxConfig(config: PlatformSandboxConfig | undefined): void {
    this.sandboxConfig = config
    this.ensureSandboxManager()
  }

  setCapabilityProfile(profile: PlatformCapabilityProfile): void {
    this.capabilityProfile = profile
  }

  setAsyncRewakeHandler(handler: ((notification: AsyncHookNotification) => void) | undefined): void {
    this.onAsyncRewake = handler
  }

  setWorkspaceTrusted(trusted: boolean): void {
    const next = Boolean(trusted)
    if (this.workspaceTrusted === next) return
    this.workspaceTrusted = next
    this.reload()
  }

  isWorkspaceTrusted(): boolean {
    return this.workspaceTrusted
  }

  private ensureSandboxManager(): SandboxManager | undefined {
    if (!this.sandboxManager && this.sandboxConfig?.enabled) {
      this.sandboxManager = new SandboxManager()
    }
    return this.sandboxManager
  }

  private recordWarning(warning: HookSecurityWarning): void {
    this.securityWarnings.push(warning)
    this.onWarning?.(warning)
  }

  private runnerContext(): HookHandlerRunnerContext {
    return {
      workspacePath: this.workspacePath,
      baseEnv: this.baseEnv,
      capabilityProfile: this.capabilityProfile,
      sandboxConfig: this.sandboxConfig,
      getSandboxManager: () => this.ensureSandboxManager(),
      lookupFn: this.lookupFn,
      httpTransport: this.httpTransport,
      recordWarning: warning => this.recordWarning(warning),
    }
  }

  getSecurityWarnings(): HookSecurityWarning[] {
    return [...this.securityWarnings]
  }

  private getAllActiveRules(): HookMatcherRule[] {
    const pluginRules: HookMatcherRule[] = []
    for (const rules of this.pluginRulesByPluginId.values()) {
      pluginRules.push(...rules)
    }
    return [...this.configuredRules, ...pluginRules, ...this.runtimeRules]
  }

  getRules(): HookMatcherRule[] {
    return this.getAllActiveRules().map(rule => ({ ...rule, handlers: [...rule.handlers] }))
  }

  listConfiguredHooks(): ConfiguredHookSummary[] {
    const active = this.getAllActiveRules().map<ConfiguredHookSummary>(rule => ({
      ...(rule.id ? { id: rule.id } : {}),
      event: rule.event,
      ...(rule.matcher ? { matcher: rule.matcher } : {}),
      source: rule.source ?? 'runtime',
      ...(rule.sourcePath ? { sourcePath: rule.sourcePath } : {}),
      ...(rule.pluginId ? { pluginId: rule.pluginId } : {}),
      trusted: true,
      handlerTypes: rule.handlers.map(h => h.type),
      handlerCount: rule.handlers.length,
    }))

    const untrusted = this.skippedUntrustedProjectRules.map<ConfiguredHookSummary>(rule => ({
      ...(rule.id ? { id: rule.id } : {}),
      event: rule.event,
      ...(rule.matcher ? { matcher: rule.matcher } : {}),
      source: 'project',
      ...(rule.sourcePath ? { sourcePath: rule.sourcePath } : {}),
      trusted: false,
      handlerTypes: rule.handlers.map(h => h.type),
      handlerCount: rule.handlers.length,
    }))

    return [...active, ...untrusted]
  }

  getPendingAsyncNotifications(options: { consume?: boolean } = {}): AsyncHookNotification[] {
    const snapshot = this.pendingAsyncNotifications.map(item => ({ ...item }))
    if (options.consume) {
      this.pendingAsyncNotifications.length = 0
    }
    return snapshot
  }

  consumePendingAsyncNotifications(): AsyncHookNotification[] {
    return this.getPendingAsyncNotifications({ consume: true })
  }

  async waitForAsyncHooks(): Promise<void> {
    while (this.activeAsyncTasks.size > 0) {
      await Promise.allSettled([...this.activeAsyncTasks])
    }
  }

  reload(): void {
    this.configuredRules = []
    this.skippedUntrustedProjectRules.length = 0
    if (this.workspaceTrusted) {
      for (let i = this.securityWarnings.length - 1; i >= 0; i -= 1) {
        if (this.securityWarnings[i]?.code === 'UNTRUSTED_WORKSPACE_HOOKS_SKIPPED') {
          this.securityWarnings.splice(i, 1)
        }
      }
    }

    const loaded = loadConfiguredHookSources({
      workspacePath: this.workspacePath,
      workspaceTrusted: this.workspaceTrusted,
      explicitGlobalSettingsPath: this.explicitGlobalSettingsPath,
      explicitGlobalHooksPath: this.explicitGlobalHooksPath,
      explicitProjectSettingsPath: this.explicitProjectSettingsPath,
      explicitProjectHooksPath: this.explicitProjectHooksPath,
      onWarning: warning => this.recordWarning(warning),
    })
    this.configuredRules.push(...loaded.configuredRules)
    this.skippedUntrustedProjectRules.push(...loaded.skippedUntrustedProjectRules)
  }

  registerPluginHooks(pluginId: string, pluginRoot: string, rawHooks: unknown): HookMatcherRule[] {
    const parsedRules = parsePluginHookSource(
      pluginId,
      pluginRoot,
      rawHooks,
      warning => this.recordWarning(warning),
    )
    if (parsedRules.length > 0) {
      this.pluginRulesByPluginId.set(pluginId, parsedRules)
    } else {
      this.pluginRulesByPluginId.delete(pluginId)
    }
    return parsedRules.map(rule => ({ ...rule, handlers: [...rule.handlers] }))
  }

  unregisterPluginHooks(pluginId: string): void {
    this.pluginRulesByPluginId.delete(pluginId)
  }

  clearPluginHooks(): void {
    this.pluginRulesByPluginId.clear()
  }

  registerRule(rule: HookMatcherRule): void {
    if (!isHookEventName(rule.event)) {
      throw new Error(`Invalid hook event name: ${String(rule.event)}`)
    }
    const source = rule.source ?? 'runtime'
    if (source === 'project' && !this.workspaceTrusted) {
      this.skippedUntrustedProjectRules.push({ ...rule, source: 'project', handlers: [...rule.handlers] })
      this.recordWarning({
        code: 'UNTRUSTED_WORKSPACE_HOOKS_SKIPPED',
        message: `Skipped project hook rule for event "${rule.event}" because workspaceTrusted is false`,
        event: rule.event,
        ...(rule.sourcePath
          ? { sourcePath: rule.sourcePath }
          : this.workspacePath
            ? { sourcePath: join(this.workspacePath, '.fluxagent', 'settings.json') }
            : {}),
      })
      return
    }
    this.runtimeRules.push({
      ...rule,
      source,
      handlers: [...rule.handlers],
    })
  }

  registerCallback(
    event: HookEventName,
    callback: HookCallbackFn,
    options: {
      id?: string
      matcher?: string
      if?: string
      once?: boolean
      onFailure?: HookFailurePolicy
      timeoutMs?: number
      source?: HookSourceScope
    } = {},
  ): void {
    this.registerRule({
      id: options.id,
      event,
      matcher: options.matcher,
      source: options.source ?? 'runtime',
      handlers: [{
        type: 'callback',
        id: options.id,
        callback,
        ...(options.if ? { if: options.if } : {}),
        ...(options.once !== undefined ? { once: options.once } : {}),
        ...(options.onFailure ? { onFailure: options.onFailure } : {}),
        timeoutMs: options.timeoutMs,
      }],
    })
  }

  private checkAndMarkOnceHandler(rule: HookMatcherRule, handler: HookHandlerConfig, indexInRule: number): boolean {
    if (handler.once !== true) return true
    if (this.firedOnceHandlerRefs.has(handler)) return false
    const key = computeOnceHandlerKey(rule, handler, indexInRule)
    if (this.firedOnceHandlerKeys.has(key)) return false
    this.firedOnceHandlerRefs.add(handler)
    this.firedOnceHandlerKeys.add(key)
    return true
  }

  private enqueueAsyncHook(taskFn: () => Promise<void>): void {
    const startTask = () => {
      this.runningAsyncCount += 1
      const promise = taskFn()
        .catch(() => {})
        .finally(() => {
          this.runningAsyncCount -= 1
          this.activeAsyncTasks.delete(promise)
          const next = this.asyncQueue.shift()
          if (next) next()
        })
      this.activeAsyncTasks.add(promise)
    }

    if (this.runningAsyncCount < MAX_CONCURRENT_ASYNC_HOOKS) {
      startTask()
    } else {
      this.asyncQueue.push(startTask)
    }
  }

  private dispatchBackgroundCommandHook(
    rule: HookMatcherRule,
    handler: CommandHookHandlerConfig,
    payload: HookPayload,
  ): void {
    const clonedPayload = cloneHookPayload(payload)
    this.enqueueAsyncHook(async () => {
      const asyncWarnings: HookSecurityWarning[] = []
      const res = await runCommandHook(this.runnerContext(), handler, clonedPayload, undefined, asyncWarnings, rule.pluginRoot)
      const isBlocking = res.decision === 'deny' || res.decision === 'block'
      let contextText = res.additionalContext?.trim()
      if (contextText) {
        contextText = this.outputSpiller.spillIfNeeded(contextText, clonedPayload.sessionId).text
      }
      if (!contextText && !isBlocking && !res.reason) {
        return
      }
      const notification: AsyncHookNotification = {
        event: clonedPayload.event,
        timestamp: Date.now(),
        ...(contextText ? { additionalContext: contextText } : {}),
        ...(res.reason ? { reason: res.reason } : {}),
        ...(isBlocking ? { blocking: true } : {}),
        ...(handler.asyncRewake && isBlocking ? { rewake: true } : {}),
        source: rule.source ?? 'runtime',
        ...(rule.pluginId ? { pluginId: rule.pluginId } : {}),
      }
      if (this.pendingAsyncNotifications.length >= MAX_PENDING_ASYNC_NOTIFICATIONS) {
        this.pendingAsyncNotifications.shift()
      }
      this.pendingAsyncNotifications.push(notification)
      if (handler.asyncRewake && isBlocking) {
        try {
          this.onAsyncRewake?.(notification)
        } catch {
          // Never crash background loop on callback error
        }
      }
    })
  }

  async evaluate(
    payload: HookPayload,
    options: HookEvaluateOptions = {},
  ): Promise<HookEvaluationResult> {
    const callWarnings: HookSecurityWarning[] = []
    if (!this.workspaceTrusted) {
      const skippedMatching = this.skippedUntrustedProjectRules.filter(rule => rule.event === payload.event)
      if (skippedMatching.length > 0) {
        callWarnings.push({
          code: 'UNTRUSTED_WORKSPACE_HOOKS_SKIPPED',
          message: `Skipped ${skippedMatching.length} untrusted workspace hook rule(s) for event "${payload.event}"`,
          event: payload.event,
          ...(skippedMatching[0]?.sourcePath
            ? { sourcePath: skippedMatching[0].sourcePath }
            : this.workspacePath
              ? { sourcePath: join(this.workspacePath, '.fluxagent', 'settings.json') }
              : {}),
        })
      }
    }

    const matchingRules = this.getAllActiveRules().filter(rule =>
      matchesHookRule(rule, payload, warning => {
        this.recordWarning(warning)
        callWarnings.push(warning)
      }),
    )
    if (matchingRules.length === 0) {
      return {
        executedCount: 0,
        ...(callWarnings.length > 0 ? { warnings: callWarnings } : {}),
      }
    }

    if (options.signal?.aborted) {
      return {
        reason: 'Hook evaluation aborted',
        stopped: true,
        executedCount: 0,
        ...(callWarnings.length > 0 ? { warnings: callWarnings } : {}),
      }
    }

    const eligibleEntries: Array<{ rule: HookMatcherRule; handler: HookHandlerConfig }> = []
    for (const rule of matchingRules) {
      for (let idx = 0; idx < rule.handlers.length; idx += 1) {
        const handler = rule.handlers[idx]!
        if (!matchesHookIfCondition(handler.if, payload)) continue
        if (!this.checkAndMarkOnceHandler(rule, handler, idx)) continue
        eligibleEntries.push({ rule, handler })
      }
    }

    if (eligibleEntries.length === 0) {
      return {
        executedCount: 0,
        ...(callWarnings.length > 0 ? { warnings: callWarnings } : {}),
      }
    }

    // Execute all matching handlers concurrently while preserving declaration-order deterministic merge!
    const context = this.runnerContext()
    const settledSteps = await Promise.all(
      eligibleEntries.map(async ({ rule, handler }) => {
        const localWarnings: HookSecurityWarning[] = []
        if (handler.type === 'command' && handler.async === true) {
          this.dispatchBackgroundCommandHook(rule, handler, payload)
          return { result: {} as HookEvaluationResult, warnings: localWarnings }
        }
        const stepPayload = cloneHookPayload(payload)
        const result = await executeHookHandler(context, handler, stepPayload, options.signal, localWarnings, rule.pluginRoot)
        return { result, warnings: localWarnings }
      }),
    )

    return mergeHookEvaluationSteps(settledSteps, payload.sessionId, this.outputSpiller, callWarnings)
  }

  async evaluatePreToolUse(
    payload: Omit<HookPayload, 'event'> & { toolName: string; toolInput: Record<string, unknown> },
    evaluatePolicy: (
      toolName: string,
      effectiveInput: Record<string, unknown>,
    ) => PolicyCheckEvaluation | Promise<PolicyCheckEvaluation>,
    options: HookEvaluateOptions = {},
  ): Promise<PreToolUseEvaluationOutcome> {
    const hookResult = await this.evaluate(
      {
        ...payload,
        event: 'PreToolUse',
      },
      options,
    )
    return await enforceHookRuleOverrideInvariant({
      toolName: payload.toolName,
      originalInput: payload.toolInput,
      hookResult,
      evaluatePolicy: async (toolName, effectiveInput) => await evaluatePolicy(toolName, effectiveInput),
    })
  }
}
