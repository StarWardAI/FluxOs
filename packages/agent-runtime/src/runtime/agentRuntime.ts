import {
  resolveCapabilityProfileForApproval,
  type AgentConfig,
  type AgentMode,
  type ApprovalPolicy,
  type CapabilityProfile,
} from '@fluxos/contracts/agentTypes'
import { normalizeSandboxConfig, type SandboxConfig } from '@fluxos/contracts/sandboxTypes'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryHistorySource } from '@fluxos/contracts/memoryTypes'
import { AgentEngine } from '../agentEngine'
import { McpClient } from '@fluxos/extensions/mcp/client'
import { createDefaultProfileMcpOAuthTokenStore } from '@fluxos/extensions/mcp/oauth'
import { isProjectExecutionTrusted, loadMcpSettings, sanitizeMcpOAuthConfig } from '@fluxos/extensions/mcp/settings'
import { HookEngine } from '@fluxos/extensions/hooks/hookEngine'
import { SkillRuntime } from '@fluxos/extensions/skills/runtime'
import { syncAgentSkills } from '../subAgentRegistry'
import { NodeToolExecutor } from '@fluxos/tools/nodeToolExecutor'
import { defaultUserExecPolicyPath, defaultWorkspaceExecPolicyPath } from '@fluxos/tools/permissions'
import { RuntimeTaskManager } from '@fluxos/tools/runtimeTaskManager'
import { ToolOperationStore } from '@fluxos/tools/toolOperationStore'
import { cleanupOrPreserveWorktree } from '@fluxos/platform'
import { SubAgentTaskManager } from './subAgentTaskManager'
import { ChildAgentController, type ChildLaunch } from './childAgentController'
import { SwarmTaskBoard } from './swarmTaskBoard'
import { WorkspaceCasStore } from './workspaceCasStore'
import { AGENT_CONTROL_TOOLS } from '../agentOrchestrator'
import type { SubAgentBudgetConfig } from '../subAgentBudget'
import { DefaultAgentStateProvider, type AgentRuntimeConfig } from './stateProvider'
import { readCachedModelDiscovery } from '@fluxos/models/modelDiscovery'
import type { FluxAgentConfig } from '@fluxos/models/config'
import { buildProfileSystemPromptSection, loadProfile, type FluxAgentProfile } from '@fluxos/models/profile'
import { createSessionId, SessionRegistry } from './sessionRegistry'

export interface CreateAgentRuntimeOptions {
  workspacePath: string
  workspaceName: string
  config: AgentRuntimeConfig
  runtimeStoragePath?: string
  userSkillsRoot?: string
  memoryRoot?: string
  globalMemoryRoot?: string
  memoryHistory?: MemoryHistorySource
  memoryWorkspaceId?: string
  runtimeLogsRoot?: string
  conversationId?: string
  conversationPrefix?: string
  mode?: AgentMode
  approvalPolicy?: ApprovalPolicy
  capabilityProfile?: CapabilityProfile
  sandbox?: SandboxConfig
  shell?: string
  connectMcp?: boolean
  mcpServers?: string[]
  /** Digest of the workspace's project MCP settings that the user trusted; other project servers do not start. */
  trustedProjectMcpDigest?: string | null
  registerSkills?: (skillRuntime: SkillRuntime) => void
  profile?: FluxAgentProfile
  surfaceSystemPrompt?: string
  subAgentBudget?: Partial<SubAgentBudgetConfig>
  /** Internal child authority, already intersected with the parent. */
  childCapabilityProfile?: CapabilityProfile
  delegationEnabled?: boolean
  registerChildSystemPlugins?: (client: McpClient, context: { conversationId: string; ownerConversationId: string }) => void | (() => void)
}

export interface AgentRuntime {
  engine: AgentEngine
  hookEngine: HookEngine
  stateProvider: DefaultAgentStateProvider
  toolExecutor: NodeToolExecutor
  runtimeTaskManager: RuntimeTaskManager
  subAgentTaskManager: SubAgentTaskManager
  skillRuntime: SkillRuntime
  mcpClient: McpClient
  sessionRegistry: SessionRegistry
  refreshProjectExecutionTrust: (trustedProjectDigest: string | null) => void
  applyConfiguration: (config: AgentRuntimeConfig, options?: {
    profile?: FluxAgentProfile
    approvalPolicy?: ApprovalPolicy
    capabilityProfile?: CapabilityProfile
    sandbox?: SandboxConfig
  }) => void
  disconnect: () => Promise<void>
  destroy: () => Promise<void>
}

function getDefaultShell(): string {
  return process.platform === 'win32' ? 'powershell' : 'bash'
}

function existsSyncSafe(targetPath?: string): boolean {
  if (!targetPath) return false
  try {
    return existsSync(targetPath)
  } catch {
    return false
  }
}

export function composeRuntimeProfileSystemPrompt(
  profile: FluxAgentProfile,
  surfaceSystemPrompt?: string,
): string {
  return [buildProfileSystemPromptSection(profile), surfaceSystemPrompt?.trim()]
    .filter((section): section is string => Boolean(section))
    .join('\n\n')
}

function toEngineConfig(options: CreateAgentRuntimeOptions, conversationId: string): AgentConfig {
  const approvalPolicy = options.approvalPolicy || options.config.approvalPolicy || 'ask'
  const capabilityProfile = resolveCapabilityProfileForApproval(
    approvalPolicy,
    options.capabilityProfile || options.config.capabilityProfile,
  )
  return {
    mode: options.mode || 'vibe',
    approvalPolicy,
    capabilityProfile: options.childCapabilityProfile || capabilityProfile,
    sandbox: normalizeSandboxConfig(options.sandbox ?? options.config.sandbox),
    gitEnabled: options.config.gitEnabled !== false,
    temperature: 0.7,
    workspacePath: options.workspacePath,
    workspaceName: options.workspaceName,
    profileSystemPrompt: composeRuntimeProfileSystemPrompt(
      options.profile ?? loadProfile(),
      options.surfaceSystemPrompt,
    ),
    conversationId,
    contextWindow: options.config.contextWindow,
    contextPolicy: 'normal',
    maxTokens: options.config.maxTokens,
    shell: options.shell || getDefaultShell(),
  }
}

function conversationRuntimeStorage(rootPath: string, conversationId: string): {
  journalPath: string
  subAgentStorageDir: string
  casDir: string
} {
  const sessionKey = createHash('sha256').update(conversationId).digest('hex').slice(0, 32)
  const sessionRoot = join(rootPath, 'sessions', sessionKey)
  return {
    journalPath: join(sessionRoot, 'runtime', 'journal.jsonl'),
    subAgentStorageDir: join(sessionRoot, 'runtime-agents'),
    casDir: join(sessionRoot, 'cas'),
  }
}

function intersectLimit(...values: Array<number | undefined>): number | undefined {
  const limits = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0)
  return limits.length ? Math.min(...limits) : undefined
}

function childRuntimeConfig(launch: ChildLaunch, inherited: AgentRuntimeConfig): AgentRuntimeConfig {
  const outputLimits = [launch.modelConfig.maxTokens, inherited.maxTokens, launch.limits?.maxOutputTokens]
    .filter((limit): limit is number => typeof limit === 'number' && Number.isFinite(limit) && limit > 0)
  return {
    ...inherited,
    provider: launch.modelConfig.provider as AgentRuntimeConfig['provider'],
    apiKey: launch.modelConfig.apiKey, baseUrl: launch.modelConfig.baseUrl,
    model: launch.model, modelCapabilities: launch.modelConfig.modelCapabilities,
    reasoning: launch.reasoning, gitEnabled: false,
    contextWindow: launch.modelConfig.contextWindow || inherited.contextWindow,
    maxTokens: outputLimits.length ? Math.min(...outputLimits) : inherited.maxTokens,
  }
}

export function createAgentRuntime(options: CreateAgentRuntimeOptions): AgentRuntime {
  let destroyPromise: Promise<void> | null = null
  const conversationId = options.conversationId || createSessionId(options.conversationPrefix || 'agent')
  const runtimeStorageRoot = options.runtimeStoragePath || join(options.workspacePath, '.fluxagent')
  const initialStorage = conversationRuntimeStorage(runtimeStorageRoot, conversationId)
  const engineConfig = toEngineConfig(options, conversationId)
  const sessionRegistry = new SessionRegistry(conversationId)
  const stateProvider = new DefaultAgentStateProvider({
    ...options.config,
    approvalPolicy: engineConfig.approvalPolicy,
    capabilityProfile: engineConfig.capabilityProfile,
  }, options.workspacePath, { conversationId })
  const runtimeTaskManager = new RuntimeTaskManager({
    defaultOwnerSessionId: conversationId,
    journalPath: initialStorage.journalPath,
  })
  const subAgentTaskManager = new SubAgentTaskManager({
    workspacePath: options.workspacePath,
    runtimeTaskManager,
    ownerSessionId: conversationId,
    storageDir: initialStorage.subAgentStorageDir,
  })
  const toolExecutor = new NodeToolExecutor(options.workspacePath, {
    runtimeTaskManager,
    ownerSessionId: conversationId,
    capabilityProfile: engineConfig.capabilityProfile,
    sandbox: engineConfig.sandbox,
    memoryRoot: options.memoryRoot,
    memoryHistory: options.memoryHistory,
    memoryWorkspaceId: options.memoryWorkspaceId,
    globalMemoryRoot: options.globalMemoryRoot,
    runtimeLogsRoot: options.runtimeLogsRoot,
  })
  let currentRuntimeConfig = options.config
  let childAuthorityCeiling = options.childCapabilityProfile
  const engine = new AgentEngine(
    {
      ...engineConfig,
      conversationId,
    },
    toolExecutor,
    stateProvider,
    subAgentTaskManager,
    {
      store: new ToolOperationStore(join(runtimeStorageRoot, 'tool-operations')),
      memoryRoot: options.memoryRoot,
      globalMemoryRoot: options.globalMemoryRoot,
      casStore: existsSyncSafe(options.workspacePath)
        ? new WorkspaceCasStore(initialStorage.casDir, { workspaceRoot: options.workspacePath })
        : undefined,
    },
  )
  if (options.subAgentBudget) engine.setSubAgentBudget(options.subAgentBudget)
  const syncDiscoveredPresetsFromCache = (cfg: AgentRuntimeConfig): void => {
    if (!cfg.baseUrl) {
      engine.setAvailableModelPresets(undefined)
      return
    }
    const cached = readCachedModelDiscovery(cfg as FluxAgentConfig, false)
    const apiModels = cached?.models.filter(item => item.availability === 'api')
    engine.setAvailableModelPresets(apiModels?.length ? apiModels : undefined)
  }
  syncDiscoveredPresetsFromCache(options.config)
  const swarmBoardsBySession = new Map<string, SwarmTaskBoard>()
  const getOrCreateSwarmBoard = (sessionId: string, storageDir: string): SwarmTaskBoard => {
    const existing = swarmBoardsBySession.get(sessionId)
    if (existing) return existing
    const created = new SwarmTaskBoard({
      storagePath: join(storageDir, 'swarm-board.json'),
    })
    swarmBoardsBySession.set(sessionId, created)
    return created
  }
  let activeSessionId = conversationId
  let currentSwarmBoard = getOrCreateSwarmBoard(activeSessionId, initialStorage.subAgentStorageDir)
  engine.setSwarmTaskBoard(currentSwarmBoard)
  let currentTrustedDigest: string | null = options.trustedProjectMcpDigest ?? null
  const workspaceTrusted = isProjectExecutionTrusted(options.workspacePath, currentTrustedDigest)
  const syncRuntimeExecPolicy = (trusted: boolean): void => {
    const permissions = engine.getPermissions()
    permissions.setWorkspaceTrusted(trusted)
    const userPolicyPath = defaultUserExecPolicyPath()
    permissions.setUserExecPolicyPath(userPolicyPath)
    const policyEngine = permissions.getExecPolicyEngine()
    policyEngine.loadFromFile(userPolicyPath, { scope: 'user', workspaceTrusted: true })
    if (options.workspacePath) {
      policyEngine.loadFromFile(defaultWorkspaceExecPolicyPath(options.workspacePath), {
        scope: 'workspace',
        workspaceTrusted: trusted,
      })
    }
  }
  syncRuntimeExecPolicy(workspaceTrusted)
  const hookEngine = new HookEngine({
    workspacePath: options.workspacePath,
    workspaceTrusted,
    capabilityProfile: engineConfig.capabilityProfile,
    sandboxConfig: engineConfig.sandbox,
  })
  engine.setHookEngine(hookEngine)
  subAgentTaskManager.setHookEngine(hookEngine)
  const refreshProjectExecutionTrust = (trustedProjectDigest: string | null): void => {
    currentTrustedDigest = trustedProjectDigest
    const trusted = isProjectExecutionTrusted(options.workspacePath, trustedProjectDigest)
    if (hookEngine.isWorkspaceTrusted() !== trusted) {
      hookEngine.setWorkspaceTrusted(trusted)
    } else {
      hookEngine.reload()
    }
    syncRuntimeExecPolicy(trusted)
  }
  const unsubscribeRuntimeTasks = runtimeTaskManager.subscribe(event => {
    engine.publishRuntimeTaskEvent(event)
  })
  const removeSessionGuard = sessionRegistry.addGuard(() => {
    if (destroyPromise) throw new Error('Agent runtime is shutting down')
    if (engine.isRunning()) throw new Error('Cannot switch conversations while the agent is running')
    if (runtimeTaskManager.hasActiveTasks()) {
      throw new Error('Cannot switch conversations while runtime tasks are active')
    }
  })
  const unsubscribeSessionIdentity = sessionRegistry.subscribe(({ currentId }) => {
    activeSessionId = currentId
    const storage = conversationRuntimeStorage(runtimeStorageRoot, currentId)
    engine.setConversationId(currentId)
    if (existsSyncSafe(options.workspacePath)) {
      engine.setWorkspaceCasStore(new WorkspaceCasStore(storage.casDir, { workspaceRoot: options.workspacePath }))
    }
    currentSwarmBoard = getOrCreateSwarmBoard(currentId, storage.subAgentStorageDir)
    engine.setSwarmTaskBoard(currentSwarmBoard)
    stateProvider.setConversationId(currentId)
    runtimeTaskManager.switchSession(currentId, storage.journalPath)
    subAgentTaskManager.switchSession(currentId, storage.subAgentStorageDir)
  })

  const skillRuntime = new SkillRuntime(options.workspacePath, options.userSkillsRoot)
  options.registerSkills?.(skillRuntime)
  syncAgentSkills(skillRuntime, engine.getAgentDefinitions())
  engine.setEnabledSkills(
    skillRuntime.getAll().map(skill => ({
      id: skill.id,
      name: skill.name,
      command: skill.command,
      description: skill.description,
      systemPrompt: skill.systemPrompt,
      capabilities: (skill as any).capabilities,
      principles: (skill as any).principles,
    })),
  )

  const mcpClient = new McpClient()
  engine.setMcpClient(mcpClient)
  const childController = options.delegationEnabled === false ? null : new ChildAgentController(
    join(runtimeStorageRoot, 'child-sessions'),
    launch => {
      let currentWorktree = launch.worktree
      const childWorkspacePath = currentWorktree?.worktreePath ?? options.workspacePath
      // Keep surfaceSystemPrompt byte-identical to parent (`SPEC-02` §2.2);
      // ChildAgentController injects `<subagent_directive>` into the child's initial user prompt.
      const child = createAgentRuntime({
        ...options,
        workspacePath: childWorkspacePath,
        trustedProjectMcpDigest: currentTrustedDigest,
        config: childRuntimeConfig(launch, currentRuntimeConfig),
        conversationId: launch.agentId, runtimeStoragePath: join(runtimeStorageRoot, 'children', launch.agentId),
        childCapabilityProfile: launch.capabilityProfile, delegationEnabled: false,
        approvalPolicy: launch.parentConfig.approvalPolicy, connectMcp: false,
        surfaceSystemPrompt: options.surfaceSystemPrompt,
      })
      child.mcpClient.borrowConnectedServers(mcpClient, options.registerChildSystemPlugins ? ['browser', 'computer'] : [])
      const disposeSystems = options.registerChildSystemPlugins?.(child.mcpClient, { conversationId: launch.agentId, ownerConversationId: launch.ownerSessionId })
      const configure = (next: ChildLaunch) => {
        if (next.worktree) currentWorktree = next.worktree
        const effectiveOwnerId = next.ownerSessionId || activeSessionId
        const ownerStorage = conversationRuntimeStorage(runtimeStorageRoot, effectiveOwnerId)
        child.engine.setSwarmTaskBoard(
          getOrCreateSwarmBoard(effectiveOwnerId, ownerStorage.subAgentStorageDir),
        )
        if (next.preserveToolSchemaPrefix && child.engine.getContextSegments().length === 0) {
          const parentSegments = engine.getContextSegments()
          if (parentSegments.length > 0) {
            child.engine.setContextSegments(structuredClone(parentSegments))
          }
        }
        child.engine.setModelRequestGuard(next.beforeModelRequest)
        child.applyConfiguration(childRuntimeConfig(next, currentRuntimeConfig), {
          approvalPolicy: next.parentConfig.approvalPolicy, capabilityProfile: next.capabilityProfile,
        })
        child.engine.updateRuntimeConfiguration({
          maxToolRounds: intersectLimit(next.parentConfig.maxToolRounds, next.limits?.maxToolRounds),
          maxParallelToolCalls: intersectLimit(next.parentConfig.maxParallelToolCalls, next.limits?.maxParallelTools),
        })
        child.engine.setEnabledSkills(next.parentConfig.enabledSkills)
        child.engine.setAllowedTools(next.parentConfig.allowedTools)
        // Nested spawning and interactive blocking prompts are disabled at execution on child workers.
        child.engine.setDisabledTools([
          ...AGENT_CONTROL_TOOLS,
          'swarm_plan',
          'ask_user',
          'present_workflow',
          ...(next.parentConfig.disabledTools || []),
        ])
        child.engine.setWireToolPrefixPolicy({
          preserve: next.preserveToolSchemaPrefix === true,
          wireDisabledTools: next.parentWireDisabledTools,
          promotedTools: next.parentPromotedTools,
        })
      }
      configure(launch)
      return {
        engine: child.engine,
        workspacePath: childWorkspacePath,
        configure,
        destroy: async (destroyOpts?: { evictOnly?: boolean }) => {
          try {
            await child.destroy()
          } finally {
            disposeSystems?.()
            if (!destroyOpts?.evictOnly && currentWorktree) {
              await cleanupOrPreserveWorktree({
                worktreePath: currentWorktree.worktreePath,
                baseSha: currentWorktree.baseSha,
                repoRoot: currentWorktree.repoRoot,
                sharedSymlinks: currentWorktree.sharedSymlinks,
              }).catch(() => {})
            }
          }
        },
      }

    }, agent => engine.publishChildAgentSnapshot(agent), { hookEngine },
  )
  if (childController) engine.setChildAgentController(childController)

  if (options.connectMcp === true) {
    const mcpSettings = loadMcpSettings(options.workspacePath, options.trustedProjectMcpDigest ?? null)
    const oauthTokenStore = createDefaultProfileMcpOAuthTokenStore()
    const selected = new Set(options.mcpServers || ['all'])
    const servers = Object.entries(mcpSettings.mcpServers).filter(([name, config]) =>
      config.enabled && (selected.has('all') || selected.has(name))
    )
    for (const [name, config] of servers) {
      const persistedOAuth = sanitizeMcpOAuthConfig(config.oauth)
      const runtimeConfig = persistedOAuth
        ? {
            ...config,
            oauth: {
              redirectUrl: `http://127.0.0.1:${persistedOAuth.callbackPort ?? 33418}/oauth/callback`,
              clientMetadata: {
                redirect_uris: [`http://127.0.0.1:${persistedOAuth.callbackPort ?? 33418}/oauth/callback`],
                client_name: 'FluxAgent',
                grant_types: ['authorization_code', 'refresh_token'],
                response_types: ['code'],
                token_endpoint_auth_method: 'none',
                ...(persistedOAuth.scopes?.length ? { scope: persistedOAuth.scopes.join(' ') } : {}),
              },
              tokenStore: oauthTokenStore,
            },
          }
        : config
      mcpClient.connect(name, runtimeConfig).catch(() => {})
    }
  }

  const disconnect = async () => {
    await mcpClient.disconnectAll()
  }

  const applyConfiguration: AgentRuntime['applyConfiguration'] = (config, updateOptions = {}) => {
    if (destroyPromise) throw new Error('Agent runtime is shutting down')
    const approvalPolicy = updateOptions.approvalPolicy ?? config.approvalPolicy ?? 'ask'
    const requestedCapability = resolveCapabilityProfileForApproval(
      approvalPolicy,
      updateOptions.capabilityProfile ?? config.capabilityProfile,
    )
    const authority = ['read-only', 'workspace-write', 'danger-full-access'] as const
    const capabilityProfile = childAuthorityCeiling
      ? authority[Math.min(authority.indexOf(childAuthorityCeiling), authority.indexOf(updateOptions.capabilityProfile ?? requestedCapability))]!
      : requestedCapability
    if (childAuthorityCeiling) childAuthorityCeiling = capabilityProfile
    currentRuntimeConfig = config
    const sandbox = normalizeSandboxConfig(updateOptions.sandbox ?? config.sandbox)
    stateProvider.updateConfig({ ...config, approvalPolicy, capabilityProfile, sandbox })
    syncDiscoveredPresetsFromCache(config)
    toolExecutor.setCapabilityProfile(capabilityProfile)
    toolExecutor.setSandboxConfig(sandbox)
    hookEngine.setCapabilityProfile(capabilityProfile)
    hookEngine.setSandboxConfig(sandbox)
    engine.updateRuntimeConfiguration({
      approvalPolicy,
      capabilityProfile,
      sandbox,
      gitEnabled: config.gitEnabled !== false,
      contextWindow: config.contextWindow,
      maxTokens: config.maxTokens,
      profileSystemPrompt: composeRuntimeProfileSystemPrompt(
        updateOptions.profile ?? loadProfile(),
        options.surfaceSystemPrompt,
      ),
    })
  }

  return {
    engine,
    hookEngine,
    stateProvider,
    toolExecutor,
    runtimeTaskManager,
    subAgentTaskManager,
    skillRuntime,
    mcpClient,
    sessionRegistry,
    refreshProjectExecutionTrust,
    applyConfiguration,
    disconnect,
    destroy: () => {
      if (destroyPromise) return destroyPromise
      const sessionEndHook = (
        hookEngine.listConfiguredHooks().some(h => h.event === 'SessionEnd')
        || hookEngine.getRules().some(r => r.event === 'SessionEnd')
      )
        ? hookEngine.evaluate({
            event: 'SessionEnd',
            timestamp: Date.now(),
            sessionId: engine.getSession().id,
            conversationId: activeSessionId,
            workspacePath: options.workspacePath,
            mode: engine.getMode(),
          }).then(() => undefined, () => undefined)
        : Promise.resolve()
      const engineShutdown = engine.shutdown()
      destroyPromise = Promise.resolve().then(async () => {
        // Independent resources must all be released, even if one cleanup fails.
        const results = await Promise.allSettled([
          sessionEndHook,
          engineShutdown,
          Promise.resolve().then(() => childController?.destroy()),
          Promise.resolve().then(disconnect),
          Promise.resolve().then(async () => {
            const errors = await runtimeTaskManager.stopAll('Agent runtime destroyed')
            if (errors.length) {
              throw new AggregateError(errors.map(({ taskId, error }) => new Error(`${taskId}: ${error}`)), 'Runtime task shutdown failed')
            }
          }),
          Promise.resolve().then(async () => {
            const result = await toolExecutor.ptyKillAll()
            if (!result.success) throw new Error(result.error || 'Terminal shutdown failed')
          }),
          Promise.resolve().then(() => toolExecutor.getCodeNavigationService().shutdown()),
        ])
        unsubscribeSessionIdentity()
        removeSessionGuard()
        unsubscribeRuntimeTasks()
        const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
        if (errors.length) throw new AggregateError(errors, 'Agent runtime shutdown failed')
      })
      return destroyPromise
    },
  }
}
