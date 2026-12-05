import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  resolveCapabilityProfileForApproval,
  type AgentMode,
  type AgentTurn,
  type ApprovalPolicy,
  type CapabilityProfile,
} from '@fluxos/contracts/agentTypes'
import type {
  ContextCompactionState,
  ContextReservoirEntry,
  ContextSegment,
} from '@fluxos/contracts/stateTypes'
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  loadConfig,
  type FluxAgentConfig,
  type FluxAgentProvider,
} from '@fluxos/models/config'
import { inferProviderFromBaseUrl, normalizeBaseUrl } from '@fluxos/models/normalizeBaseUrl'
import {
  DEFAULT_PROFILE,
  loadProfile,
  normalizeProfile,
  type FluxAgentProfile,
} from '@fluxos/models/profile'
import { writeFileAtomicSync } from '@fluxos/platform/fileIO'
import { validateSchemaValue } from '@fluxos/platform/schemaValidation'
import type { AgentEventType } from './agentEngine'
import { createAgentRuntime } from './runtime/agentRuntime'
import { createSessionId } from './runtime/sessionRegistry'
import type { AgentRuntimeConfig } from './runtime/stateProvider'

export type FluxSdkApprovalDecision = 'allow-once' | 'deny'

export interface FluxSdkApprovalRequest {
  requestId: string
  toolName?: string
  command?: string
  path?: string
  question: string
  reason?: string
  options?: string[]
}

export interface FluxSdkQueryOptions {
  workspacePath?: string
  provider?: FluxAgentProvider
  apiKey?: string
  baseUrl?: string
  model?: string
  contextWindow?: number
  maxTokens?: number
  mode?: AgentMode
  approvalPolicy?: ApprovalPolicy
  capabilityProfile?: CapabilityProfile
  onApprovalRequest?: (req: FluxSdkApprovalRequest) => Promise<FluxSdkApprovalDecision> | FluxSdkApprovalDecision
  systemPrompt?: string
  appendSystemPrompt?: string
  allowedTools?: string[]
  disallowedTools?: string[]
  maxTurns?: number
  signal?: AbortSignal
  sessionId?: string
  runtimeStoragePath?: string
  persistSession?: boolean
  connectMcp?: boolean
  jsonSchema?: Record<string, unknown>
}

export interface FluxSdkUsage {
  input: number
  output: number
  cached: number
  total: number
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens: number
}

export type FluxSdkSubAgentEvent = Extract<
  AgentEventType,
  { type: 'subagent:start' | 'subagent:progress' | 'subagent:end' | 'child-agent:update' }
>

export type FluxSdkEvent<TOutput = unknown> =
  | {
      type: 'init'
      sessionId: string
      model: string
      workspacePath: string
    }
  | {
      type: 'text_delta'
      delta: string
    }
  | {
      type: 'thinking_delta'
      delta: string
    }
  | {
      type: 'tool_start'
      toolCallId: string
      name: string
      input: Record<string, unknown>
    }
  | {
      type: 'tool_result'
      toolCallId: string
      name: string
      output: string
      isError: boolean
    }
  | {
      type: 'subagent'
      event: FluxSdkSubAgentEvent
    }
  | {
      type: 'result'
      sessionId: string
      text: string
      structuredOutput: TOutput | undefined
      turns: number
      usage: FluxSdkUsage
      durationMs: number
    }

export interface FluxSdkResult<TOutput = unknown> {
  sessionId: string
  text: string
  structuredOutput: TOutput | undefined
  turns: number
  usage: FluxSdkUsage
  durationMs: number
}

export class FluxSdkSchemaValidationError extends Error {
  readonly rawText: string
  readonly violations: string[]

  constructor(message: string, rawText: string, violations: string[] = []) {
    super(message)
    this.name = 'FluxSdkSchemaValidationError'
    this.rawText = rawText
    this.violations = violations
  }
}

interface PersistedSdkSessionSnapshot {
  version: 1
  sessionId: string
  workspacePath: string
  model: string
  createdAt: number
  updatedAt: number
  turns: AgentTurn[]
  contextSegments?: ContextSegment[]
  contextReservoir?: ContextReservoirEntry[]
  contextCompactionState?: ContextCompactionState | null
}

const NO_INTERACTIVE_USER_MESSAGE =
  'The user is not available in this programmatic SDK run. Continue autonomously without user input, or explain what information is needed.'

const DEFAULT_PROVIDER_BASE_URLS: Partial<Record<FluxAgentProvider, string>> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  deepseek: 'https://api.deepseek.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function validateSdkJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path = '$',
): string[] {
  const result = validateSchemaValue(schema, value, path)
  return result.valid ? [] : [result.error ?? `${path}: schema validation failed`]
}

export function stripJsonCodeFence(rawText: string): string {
  const trimmed = rawText.trim()
  if (!trimmed) return ''

  const fullFenceMatch = /^```(?:json|jsonc)?[ \t]*\r?\n([\s\S]*?)\r?\n?```\s*$/i.exec(trimmed)
  if (fullFenceMatch) {
    return fullFenceMatch[1]!.trim()
  }

  const singleLineFenceMatch = /^```(?:json|jsonc)?[ \t]+([\s\S]*?)[ \t]*```\s*$/i.exec(trimmed)
  if (singleLineFenceMatch) {
    return singleLineFenceMatch[1]!.trim()
  }

  return trimmed
}

function parseStructuredOutput<TOutput>(rawText: string, schema: Record<string, unknown>): TOutput {
  const stripped = stripJsonCodeFence(rawText)
  let parsed: unknown
  let parsedOk = false

  if (stripped) {
    try {
      parsed = JSON.parse(stripped)
      parsedOk = true
    } catch {
      const embeddedFenceMatch = /```(?:json|jsonc)?[ \t]*\r?\n([\s\S]*?)\r?\n?```/i.exec(rawText)
      if (embeddedFenceMatch) {
        try {
          parsed = JSON.parse(embeddedFenceMatch[1]!.trim())
          parsedOk = true
        } catch {
          // Fall through to descriptive error below
        }
      }
    }
  }

  if (!parsedOk) {
    throw new FluxSdkSchemaValidationError(
      `Model response is not valid JSON for structured output: ${rawText.slice(0, 200)}`,
      rawText,
    )
  }

  const violations = validateSdkJsonSchema(parsed, schema)
  if (violations.length > 0) {
    throw new FluxSdkSchemaValidationError(
      `Structured output failed JSON Schema validation: ${violations.join('; ')}`,
      rawText,
      violations,
    )
  }

  return parsed as TOutput
}

function toAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  if (typeof DOMException !== 'undefined') {
    return new DOMException(typeof reason === 'string' && reason ? reason : 'The operation was aborted.', 'AbortError')
  }
  const fallback = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted.')
  fallback.name = 'AbortError'
  return fallback
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (!error) return false
  if ((error as { aborted?: boolean }).aborted === true) return true
  if (error instanceof Error && error.name === 'AbortError') return true
  if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') return true
  return false
}

function resolveEnvModelFallback(providerHint?: FluxAgentProvider): {
  provider?: FluxAgentProvider
  apiKey?: string
  baseUrl?: string
  model?: string
} {
  const env = process.env
  const fluxKey = env.FLUXAGENT_API_KEY?.trim()
  const fluxBase = env.FLUXAGENT_BASE_URL?.trim()
  const fluxModel = env.FLUXAGENT_MODEL?.trim()

  if (providerHint === 'anthropic' || (!providerHint && !fluxKey && env.ANTHROPIC_API_KEY?.trim())) {
    return {
      provider: 'anthropic',
      apiKey: fluxKey || env.ANTHROPIC_API_KEY?.trim(),
      baseUrl: fluxBase || env.ANTHROPIC_BASE_URL?.trim() || DEFAULT_PROVIDER_BASE_URLS.anthropic,
      model: fluxModel,
    }
  }
  if (providerHint === 'deepseek' || (!providerHint && !fluxKey && env.DEEPSEEK_API_KEY?.trim())) {
    return {
      provider: 'deepseek',
      apiKey: fluxKey || env.DEEPSEEK_API_KEY?.trim(),
      baseUrl: fluxBase || env.DEEPSEEK_BASE_URL?.trim() || DEFAULT_PROVIDER_BASE_URLS.deepseek,
      model: fluxModel,
    }
  }
  if (providerHint === 'openai' || (!providerHint && !fluxKey && env.OPENAI_API_KEY?.trim())) {
    return {
      provider: 'openai',
      apiKey: fluxKey || env.OPENAI_API_KEY?.trim(),
      baseUrl: fluxBase || env.OPENAI_BASE_URL?.trim() || DEFAULT_PROVIDER_BASE_URLS.openai,
      model: fluxModel,
    }
  }

  return {
    provider: providerHint,
    apiKey: fluxKey,
    baseUrl: fluxBase,
    model: fluxModel,
  }
}

async function resolveSdkRuntimeConfig(
  options: FluxSdkQueryOptions,
  approvalPolicy: ApprovalPolicy,
): Promise<{ config: AgentRuntimeConfig; profile: FluxAgentProfile }> {
  const hasExplicitFullConnection = Boolean(
    options.provider
    && options.apiKey?.trim()
    && options.baseUrl?.trim()
    && options.model?.trim(),
  )

  let diskConfig: FluxAgentConfig | undefined
  if (!hasExplicitFullConnection) {
    try {
      diskConfig = await loadConfig()
    } catch (error) {
      if (!(options.apiKey?.trim() && options.baseUrl?.trim() && options.model?.trim())) {
        throw error
      }
    }
  }

  const envFallback = resolveEnvModelFallback(options.provider ?? diskConfig?.provider)
  const rawBaseUrl = (
    options.baseUrl?.trim()
    || diskConfig?.baseUrl?.trim()
    || envFallback.baseUrl
    || (options.provider ? DEFAULT_PROVIDER_BASE_URLS[options.provider] : undefined)
    || ''
  )
  const baseUrl = rawBaseUrl ? normalizeBaseUrl(rawBaseUrl) : ''
  const provider: FluxAgentProvider =
    options.provider
    ?? (baseUrl ? inferProviderFromBaseUrl(baseUrl, diskConfig?.provider ?? envFallback.provider ?? 'custom') : (diskConfig?.provider ?? envFallback.provider ?? 'custom'))
  const apiKey = options.apiKey?.trim() || diskConfig?.apiKey?.trim() || envFallback.apiKey || ''
  const model = options.model?.trim() || diskConfig?.model?.trim() || envFallback.model || ''

  if (!apiKey || !baseUrl || !model) {
    const missing = [
      !apiKey ? 'apiKey' : null,
      !baseUrl ? 'baseUrl' : null,
      !model ? 'model' : null,
    ].filter(Boolean).join(', ')
    throw new Error(
      `FluxSDK model configuration is missing required field(s): ${missing}. Provide them in FluxSdkQueryOptions or configure ~/.fluxagent/config.json.`,
    )
  }

  const capabilityProfile = options.capabilityProfile ?? resolveCapabilityProfileForApproval(
    approvalPolicy,
    diskConfig?.capabilityProfile,
  )

  let profile: FluxAgentProfile
  if (options.systemPrompt !== undefined) {
    profile = normalizeProfile(DEFAULT_PROFILE)
  } else {
    try {
      profile = loadProfile()
    } catch {
      profile = normalizeProfile(DEFAULT_PROFILE)
    }
  }

  const config: AgentRuntimeConfig = {
    provider,
    apiKey,
    baseUrl,
    model,
    contextWindow: options.contextWindow ?? diskConfig?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: options.maxTokens ?? diskConfig?.maxTokens ?? DEFAULT_MAX_TOKENS,
    maxOutputTokens: diskConfig?.maxOutputTokens,
    modelCapabilities: diskConfig?.modelCapabilities,
    approvalPolicy,
    capabilityProfile,
    sandbox: diskConfig?.sandbox,
    gitEnabled: diskConfig?.gitEnabled ?? true,
    reasoning: diskConfig?.reasoning,
    subAgentModels: diskConfig?.subAgentModels,
    apiConfigs: diskConfig?.apiConfigs,
    activeApiConfigId: diskConfig?.activeApiConfigId,
  }

  return { config, profile }
}

function sdkSessionSnapshotPath(storageRoot: string, sessionId: string): string {
  const key = createHash('sha256').update(sessionId).digest('hex').slice(0, 32)
  return join(storageRoot, 'sdk-sessions', `${key}.json`)
}

function loadSdkSessionSnapshot(storageRoot: string, sessionId: string): PersistedSdkSessionSnapshot | null {
  const filePath = sdkSessionSnapshotPath(storageRoot, sessionId)
  if (!existsSync(filePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as PersistedSdkSessionSnapshot
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.turns)) return null
    return parsed
  } catch {
    return null
  }
}

function saveSdkSessionSnapshot(
  storageRoot: string,
  snapshot: PersistedSdkSessionSnapshot,
): void {
  const filePath = sdkSessionSnapshotPath(storageRoot, snapshot.sessionId)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileAtomicSync(filePath, JSON.stringify(snapshot, null, 2), 0o600)
}

class AsyncEventChannel<T> {
  private readonly buffer: T[] = []
  private closed = false
  private failure: unknown = undefined
  private hasFailure = false
  private pendingResolve: ((step: IteratorResult<T, void>) => void) | null = null
  private pendingReject: ((error: unknown) => void) | null = null

  push(item: T): void {
    if (this.closed || this.hasFailure) return
    if (this.pendingResolve) {
      const resolve = this.pendingResolve
      this.pendingResolve = null
      this.pendingReject = null
      resolve({ value: item, done: false })
      return
    }
    this.buffer.push(item)
  }

  close(): void {
    if (this.closed || this.hasFailure) return
    this.closed = true
    if (this.pendingResolve) {
      const resolve = this.pendingResolve
      this.pendingResolve = null
      this.pendingReject = null
      resolve({ value: undefined, done: true })
    }
  }

  fail(error: unknown): void {
    if (this.closed || this.hasFailure) return
    this.hasFailure = true
    this.failure = error
    if (this.pendingReject) {
      const reject = this.pendingReject
      this.pendingResolve = null
      this.pendingReject = null
      reject(error)
    }
  }

  pull(): Promise<IteratorResult<T, void>> {
    if (this.buffer.length > 0) {
      const next = this.buffer.shift()!
      return Promise.resolve({ value: next, done: false })
    }
    if (this.hasFailure) {
      return Promise.reject(this.failure)
    }
    if (this.closed) {
      return Promise.resolve({ value: undefined, done: true })
    }
    return new Promise<IteratorResult<T, void>>((resolve, reject) => {
      this.pendingResolve = resolve
      this.pendingReject = reject
    })
  }

  [Symbol.asyncIterator](): AsyncIterator<T, void, void> {
    return {
      next: () => this.pull(),
    }
  }
}

function buildUsageSummary(
  providerTotals: { input: number; output: number; cached: number },
  turns: readonly AgentTurn[],
): FluxSdkUsage {
  let input = providerTotals.input
  let output = providerTotals.output
  let cached = providerTotals.cached

  if (input === 0 && output === 0 && cached === 0) {
    for (const turn of turns) {
      if (turn.role !== 'assistant') continue
      input += turn.metadata?.tokens?.input ?? 0
      output += turn.metadata?.tokens?.output ?? 0
      cached += turn.metadata?.tokens?.cached ?? 0
    }
  }

  const total = input + output + cached
  return {
    input,
    output,
    cached,
    total,
    inputTokens: input,
    outputTokens: output,
    cachedTokens: cached,
    totalTokens: total,
  }
}

/**
 * Streams an autonomous FluxAgent execution as strongly typed SDK events,
 * returning the final `FluxSdkResult` and deterministically releasing all
 * runtime resources (workers, PTYs, MCP servers, child agents) on completion,
 * cancellation, or early consumer `break`.
 */
export async function* query<TOutput = unknown>(
  prompt: string,
  options: FluxSdkQueryOptions = {},
): AsyncGenerator<FluxSdkEvent<TOutput>, FluxSdkResult<TOutput>, void> {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('FluxSDK query prompt must be a non-empty string.')
  }
  if (options.maxTurns !== undefined && (!Number.isInteger(options.maxTurns) || options.maxTurns < 1)) {
    throw new Error(`FluxSDK maxTurns must be a positive integer, got: ${String(options.maxTurns)}`)
  }
  if (options.jsonSchema !== undefined && !isPlainObject(options.jsonSchema)) {
    throw new Error('FluxSDK jsonSchema must be a plain JSON Schema object.')
  }
  if (options.signal?.aborted) {
    throw toAbortError(options.signal)
  }

  const startedAt = Date.now()
  const workspacePath = resolve(options.workspacePath || process.cwd())
  const approvalPolicy: ApprovalPolicy = options.approvalPolicy ?? 'full'
  const mode: AgentMode = options.mode ?? 'vibe'
  const persistSession = options.persistSession ?? true
  const runtimeStoragePath = resolve(options.runtimeStoragePath || join(workspacePath, '.fluxagent'))
  const sessionId = options.sessionId?.trim() || createSessionId('sdk')

  const { config: runtimeConfig, profile } = await resolveSdkRuntimeConfig(options, approvalPolicy)
  if (options.signal?.aborted) {
    throw toAbortError(options.signal)
  }

  const surfaceSystemPrompt = [options.systemPrompt?.trim(), options.appendSystemPrompt?.trim()]
    .filter((section): section is string => Boolean(section))
    .join('\n\n') || undefined

  const runtime = createAgentRuntime({
    workspacePath,
    workspaceName: basename(workspacePath) || 'workspace',
    config: runtimeConfig,
    runtimeStoragePath,
    conversationId: sessionId,
    conversationPrefix: 'sdk',
    mode,
    approvalPolicy,
    capabilityProfile: runtimeConfig.capabilityProfile,
    connectMcp: options.connectMcp ?? false,
    profile,
    surfaceSystemPrompt,
  })

  const channel = new AsyncEventChannel<FluxSdkEvent<TOutput>>()
  let unsubscribeEngine: (() => void) | null = null
  let runPromise: Promise<AgentTurn[]> | null = null
  let externalAborted = false
  let stoppedForMaxTurns = false
  let completedAssistantTurns = 0

  const onExternalAbort = () => {
    externalAborted = true
    runtime.engine.abort()
    channel.fail(toAbortError(options.signal))
  }

  try {
    if (options.signal) {
      if (options.signal.aborted) {
        onExternalAbort()
        throw toAbortError(options.signal)
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true })
    }

    // Rehydrate persisted multi-turn conversation state when resuming an existing sessionId
    const existingSnapshot = options.sessionId ? loadSdkSessionSnapshot(runtimeStoragePath, sessionId) : null
    if (existingSnapshot) {
      runtime.engine.restoreFromTurns(existingSnapshot.turns, {
        emitRunState: false,
        emitRuntimeEvents: false,
      })
      if (existingSnapshot.contextSegments?.length) {
        runtime.engine.setContextSegments(existingSnapshot.contextSegments)
      }
      if (existingSnapshot.contextReservoir?.length) {
        runtime.engine.setContextReservoir(existingSnapshot.contextReservoir)
      }
      if (existingSnapshot.contextCompactionState !== undefined) {
        runtime.engine.setContextCompactionState(existingSnapshot.contextCompactionState)
      }
    }

    // Apply tool allowlist / denylist filters
    const normalizedDisallowed = options.disallowedTools
      ? [...new Set(options.disallowedTools.map(item => item.trim()).filter(Boolean))]
      : undefined
    const disallowedSet = new Set(normalizedDisallowed ?? [])
    if (options.allowedTools !== undefined) {
      const normalizedAllowed = [...new Set(options.allowedTools.map(item => item.trim()).filter(Boolean))]
        .filter(name => !disallowedSet.has(name))
      runtime.engine.setAllowedTools(normalizedAllowed)
    }
    if (normalizedDisallowed !== undefined) {
      const mergedDisabled = [...new Set([...runtime.engine.getDisabledTools(), ...normalizedDisallowed])]
      runtime.engine.setDisabledTools(mergedDisabled)
    }

    if (options.maxTurns !== undefined) {
      runtime.engine.updateRuntimeConfiguration({ maxToolRounds: options.maxTurns })
    }

    const effectivePrompt = options.jsonSchema
      ? `${prompt}\n\nIMPORTANT: Respond ONLY with valid JSON conforming to the following JSON Schema (do not include extra prose outside the JSON):\n${JSON.stringify(options.jsonSchema)}`
      : prompt

    unsubscribeEngine = runtime.engine.subscribe((agentEvent: AgentEventType) => {
      if (agentEvent.type === 'stream:delta' && agentEvent.text) {
        channel.push({ type: 'text_delta', delta: agentEvent.text })
      } else if (agentEvent.type === 'stream:thinking_delta' && agentEvent.text) {
        channel.push({ type: 'thinking_delta', delta: agentEvent.text })
      } else if (agentEvent.type === 'tool:call') {
        channel.push({
          type: 'tool_start',
          toolCallId: agentEvent.toolCall.id,
          name: agentEvent.toolCall.name,
          input: { ...agentEvent.toolCall.arguments },
        })
      } else if (agentEvent.type === 'tool:result') {
        channel.push({
          type: 'tool_result',
          toolCallId: agentEvent.toolResult.toolCallId,
          name: agentEvent.toolResult.name,
          output: agentEvent.toolResult.output,
          isError: Boolean(agentEvent.toolResult.isError),
        })
      } else if (
        agentEvent.type === 'subagent:start'
        || agentEvent.type === 'subagent:progress'
        || agentEvent.type === 'subagent:end'
        || agentEvent.type === 'child-agent:update'
      ) {
        channel.push({ type: 'subagent', event: agentEvent })
      } else if (
        agentEvent.type === 'turn:complete'
        && agentEvent.turn.role === 'assistant'
        && !agentEvent.turn.metadata?.internal
      ) {
        completedAssistantTurns += 1
        if (
          options.maxTurns !== undefined
          && completedAssistantTurns >= options.maxTurns
          && !stoppedForMaxTurns
          && Boolean(agentEvent.turn.toolCalls?.length)
        ) {
          stoppedForMaxTurns = true
          runtime.engine.abort()
        }
      } else if (agentEvent.type === 'ask:user' && agentEvent.requestId) {
        const requestId = agentEvent.requestId
        const isPermissionPrompt = agentEvent.options?.includes('deny') ?? false
        if (isPermissionPrompt) {
          const approvalRequest: FluxSdkApprovalRequest = {
            requestId,
            toolName: agentEvent.toolName,
            command: agentEvent.command,
            path: agentEvent.path,
            question: agentEvent.question,
            reason: agentEvent.reason,
            options: agentEvent.options ? [...agentEvent.options] : undefined,
          }
          void Promise.resolve()
            .then(() => (options.onApprovalRequest ? options.onApprovalRequest(approvalRequest) : 'deny'))
            .catch((): FluxSdkApprovalDecision => 'deny')
            .then(decision => {
              const normalized: FluxSdkApprovalDecision = decision === 'allow-once' ? 'allow-once' : 'deny'
              runtime.engine.submitAskUserResponse(normalized, requestId)
            })
        } else {
          setImmediate(() => {
            runtime.engine.submitAskUserResponse(NO_INTERACTIVE_USER_MESSAGE, requestId)
          })
        }
      }
    })

    yield {
      type: 'init',
      sessionId,
      model: runtimeConfig.model,
      workspacePath,
    }

    let runTurns: AgentTurn[] = []
    let runFailure: unknown = undefined

    runPromise = runtime.engine.run(effectivePrompt)
    void runPromise.then(
      turns => {
        runTurns = turns
        channel.close()
      },
      error => {
        if (externalAborted || options.signal?.aborted) {
          channel.fail(toAbortError(options.signal))
          return
        }
        if (stoppedForMaxTurns && isAbortLikeError(error, options.signal)) {
          runTurns = runtime.engine.getSession().turns
          channel.close()
          return
        }
        runFailure = error
        channel.fail(error)
      },
    )

    for await (const event of channel) {
      yield event
    }

    if (externalAborted || options.signal?.aborted) {
      throw toAbortError(options.signal)
    }
    if (runFailure !== undefined) {
      throw runFailure
    }

    await runtime.engine.waitUntilIdle()

    if (persistSession) {
      const now = Date.now()
      saveSdkSessionSnapshot(runtimeStoragePath, {
        version: 1,
        sessionId,
        workspacePath,
        model: runtimeConfig.model,
        createdAt: existingSnapshot?.createdAt ?? startedAt,
        updatedAt: now,
        turns: runtime.engine.getFullConversationTurns(),
        contextSegments: runtime.engine.getContextSegments(),
        contextReservoir: runtime.engine.getContextReservoir(),
        contextCompactionState: runtime.engine.getContextCompactionState(),
      })
    }

    const assistantTurns = runTurns.filter(
      turn => turn.role === 'assistant' && !turn.metadata?.internal && turn.metadata?.internalKind !== 'empty_conclusion',
    )
    const text =
      [...assistantTurns].reverse().find(turn => turn.content.trim().length > 0)?.content.trim()
      ?? runtime.engine
        .getFullConversationTurns()
        .filter(turn => turn.role === 'assistant' && !turn.metadata?.internal && turn.metadata?.internalKind !== 'empty_conclusion')
        .reverse()
        .find(turn => turn.content.trim().length > 0)?.content.trim()
      ?? ''

    const structuredOutput: TOutput | undefined = options.jsonSchema
      ? parseStructuredOutput<TOutput>(text, options.jsonSchema)
      : undefined

    const turns = Math.max(completedAssistantTurns, assistantTurns.length)
    const usage = buildUsageSummary(runtime.stateProvider.getTotalTokens(), runTurns)
    const durationMs = Math.max(0, Date.now() - startedAt)

    const finalResult: FluxSdkResult<TOutput> = {
      sessionId,
      text,
      structuredOutput,
      turns,
      usage,
      durationMs,
    }

    yield {
      type: 'result',
      ...finalResult,
    }

    return finalResult
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort)
    unsubscribeEngine?.()
    runtime.engine.abort()
    await runPromise?.catch(() => undefined)
    await runtime.destroy()
  }
}

/**
 * Convenience Promise wrapper around `query(...)` that consumes the streaming
 * generator to completion and resolves with the final `FluxSdkResult`.
 */
export async function runQuery<TOutput = unknown>(
  prompt: string,
  options: FluxSdkQueryOptions = {},
): Promise<FluxSdkResult<TOutput>> {
  const generator = query<TOutput>(prompt, options)
  const consume = async (): Promise<FluxSdkResult<TOutput>> => {
    const step = await generator.next()
    return step.done ? step.value : consume()
  }
  return consume()
}
