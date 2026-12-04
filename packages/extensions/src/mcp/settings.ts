import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  isHookEventName,
  type ProjectExecutionTrustBundle,
  type ProjectExecutionTrustSummary,
} from '@fluxos/contracts/hookTypes'
import { getActiveProfilePaths } from '@fluxos/platform/profilePaths'
import type { McpOAuthConnectOptions, McpServerConfig, McpSettings } from './types'

export type { ProjectExecutionTrustBundle, ProjectExecutionTrustSummary }

/**
 * Non-secret OAuth endpoint & client metadata safe to persist in MCP settings.
 * Secrets (`clientSecret`, `accessToken`, `refreshToken`) are strictly forbidden
 * here and must only be stored in `McpOAuthTokenStore`.
 */
export interface McpPersistedOAuthConfig {
  clientId?: string
  authorizationUrl?: string
  tokenUrl?: string
  revocationUrl?: string
  scopes?: string[]
  callbackPort?: number
}

export type LoadedMcpServerConfig = Omit<McpServerConfig, 'oauth'> & {
  oauth?: McpOAuthConnectOptions & McpPersistedOAuthConfig
}

export type McpSettingsServerInput = Omit<McpServerConfig, 'oauth'> & {
  oauth?: McpOAuthConnectOptions | McpPersistedOAuthConfig | (McpOAuthConnectOptions & McpPersistedOAuthConfig)
}

export interface McpSettingsInput {
  mcpServers: Record<string, McpSettingsServerInput>
}

/** A project-defined server that was not started because the project settings are not trusted. */
export interface UntrustedMcpServer {
  name: string
  command?: string
  args?: string[]
  url?: string
  cwd?: string
  envKeys?: string[]
  httpHeaderKeys?: string[]
  oauth?: McpPersistedOAuthConfig
}

export interface McpSettingsLoad extends McpSettings {
  mcpServers: Record<string, LoadedMcpServerConfig>
  untrustedProjectServers: UntrustedMcpServer[]
  /** Digest of the project's server definitions; null when the project defines none. */
  projectDigest: string | null
  /** Unified execution bundle digest covering MCP servers, hooks, and execPolicy. */
  executionTrustDigest: string | null
  /** Detailed execution bundle metadata for workspace trust prompts and diagnostics. */
  trustBundle: ProjectExecutionTrustBundle
  /** Unreadable or malformed settings files. Their servers are not loaded. */
  errors: string[]
}

function projectSettingsPath(workspacePath: string): string {
  return join(workspacePath, '.fluxagent', 'settings.json')
}

function projectLocalSettingsPath(workspacePath: string): string {
  return join(workspacePath, '.fluxagent', 'settings.local.json')
}

function projectHooksPath(workspacePath: string): string {
  return join(workspacePath, '.fluxagent', 'hooks.json')
}

function projectExecPolicyPath(workspacePath: string): string {
  return join(workspacePath, '.fluxagent', 'rules', 'execpolicy.json')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeOAuthEndpointUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname)
    if (parsed.username || parsed.password || parsed.hash) return undefined
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) return undefined
    return trimmed
  } catch {
    return undefined
  }
}

export function sanitizeMcpOAuthConfig(raw: unknown): McpPersistedOAuthConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const next: McpPersistedOAuthConfig = {}
  if (typeof record.clientId === 'string' && record.clientId.trim()) {
    next.clientId = record.clientId.trim()
  }
  const authorizationUrl = sanitizeOAuthEndpointUrl(record.authorizationUrl)
  if (authorizationUrl) next.authorizationUrl = authorizationUrl
  const tokenUrl = sanitizeOAuthEndpointUrl(record.tokenUrl)
  if (tokenUrl) next.tokenUrl = tokenUrl
  const revocationUrl = sanitizeOAuthEndpointUrl(record.revocationUrl)
  if (revocationUrl) next.revocationUrl = revocationUrl
  if (Array.isArray(record.scopes)) {
    const scopes = record.scopes
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map(item => item.trim())
    if (scopes.length > 0) next.scopes = scopes
  }
  if (
    typeof record.callbackPort === 'number'
    && Number.isInteger(record.callbackPort)
    && record.callbackPort >= 1
    && record.callbackPort <= 65535
  ) {
    next.callbackPort = record.callbackPort
  }
  return Object.keys(next).length > 0 ? next : undefined
}

function sanitizeServerEntry(rawServer: unknown): LoadedMcpServerConfig {
  if (!rawServer || typeof rawServer !== 'object' || Array.isArray(rawServer)) {
    throw new Error('mcpServers entries must be objects')
  }
  const { oauth, onElicitation: _onElicitation, ...rest } = rawServer as Record<string, unknown>
  const persistedOAuth = sanitizeMcpOAuthConfig(oauth)
  const cleaned = Object.fromEntries(
    Object.entries(rest).filter(([, value]) => value !== undefined),
  )
  return (persistedOAuth ? { ...cleaned, oauth: persistedOAuth } : cleaned) as LoadedMcpServerConfig
}

function sanitizeServersMap(servers: Record<string, McpSettingsServerInput>): Record<string, LoadedMcpServerConfig> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, serverConfig]) => [name, sanitizeServerEntry(serverConfig)]),
  )
}

function readServers(path: string, errors: string[]): Record<string, LoadedMcpServerConfig> {
  if (!existsSync(path)) return {}
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as unknown
    if (!isPlainObject(raw)) throw new Error('settings root must be a JSON object')
    if (raw.mcpServers === undefined) return {}
    if (!isPlainObject(raw.mcpServers)) throw new Error('mcpServers must be an object')
    return Object.fromEntries(
      Object.entries(raw.mcpServers).map(([name, value]) => [name, sanitizeServerEntry(value)]),
    )
  } catch (error) {
    errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
    return {}
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    // Same keys as the JSON file: undefined values are not written, so they do not count.
    return `{${Object.keys(record).filter(key => record[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function countHookRulesInSection(rawHooks: unknown): number {
  if (Array.isArray(rawHooks)) {
    return rawHooks.length
  }
  if (!isPlainObject(rawHooks)) {
    return 0
  }
  let count = 0
  for (const [, value] of Object.entries(rawHooks)) {
    if (Array.isArray(value)) {
      count += value.length
    } else if (value !== undefined && value !== null) {
      count += 1
    }
  }
  return count
}

function extractHooksSectionFromHooksFile(rawDoc: unknown, filePath: string): unknown {
  if (Array.isArray(rawDoc)) {
    return rawDoc
  }
  if (!isPlainObject(rawDoc)) {
    throw new Error(`${filePath} must contain a JSON object or array`)
  }
  if (rawDoc.hooks !== undefined) {
    if (!Array.isArray(rawDoc.hooks) && !isPlainObject(rawDoc.hooks)) {
      throw new Error('"hooks" must be an object or array')
    }
    return rawDoc.hooks
  }
  const eventEntries = Object.entries(rawDoc).filter(([key]) => isHookEventName(key))
  if (eventEntries.length > 0) {
    return Object.fromEntries(eventEntries)
  }
  return undefined
}

/**
 * Computes the canonical SHA-256 execution bundle digest across all repository-supplied
 * executable configuration files in `<workspace>/.fluxagent/`:
 * 1. `.fluxagent/settings.json` (`mcpServers` + `hooks`)
 * 2. `.fluxagent/settings.local.json` (`mcpServers` + `hooks`)
 * 3. `.fluxagent/hooks.json` (`hooks` or direct event map)
 * 4. `.fluxagent/rules/execpolicy.json` (`rules` + `networkRules`)
 */
export function computeProjectExecutionTrustDigest(workspacePath: string): ProjectExecutionTrustBundle {
  const emptySummary: ProjectExecutionTrustSummary = {
    mcpServerNames: [],
    hookRuleCount: 0,
    execPolicyAllowRuleCount: 0,
    execPolicyTotalRuleCount: 0,
  }
  if (!workspacePath || !workspacePath.trim()) {
    return {
      digest: null,
      projectMcpDigest: null,
      hasMcpServers: false,
      hasHooks: false,
      hasExecPolicy: false,
      sources: [],
      errors: [],
      summary: emptySummary,
    }
  }

  const resolvedWorkspace = resolve(workspacePath)
  const settingsFile = projectSettingsPath(resolvedWorkspace)
  const settingsLocalFile = projectLocalSettingsPath(resolvedWorkspace)
  const hooksFile = projectHooksPath(resolvedWorkspace)
  const execPolicyFile = projectExecPolicyPath(resolvedWorkspace)

  const errors: string[] = []
  const sources: string[] = []

  let settingsServers: Record<string, LoadedMcpServerConfig> = {}
  let localServers: Record<string, LoadedMcpServerConfig> = {}
  let settingsHooks: unknown = undefined
  let localHooks: unknown = undefined
  let standaloneHooks: unknown = undefined
  let execPolicyRules: unknown[] = []
  let execPolicyNetworkRules: unknown[] = []

  const readSettingsVariant = (
    filePath: string,
  ): { servers: Record<string, LoadedMcpServerConfig>; hooks: unknown; contributed: boolean } => {
    if (!existsSync(filePath)) {
      return { servers: {}, hooks: undefined, contributed: false }
    }
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown
      if (!isPlainObject(raw)) {
        throw new Error('settings root must be a JSON object')
      }
      let servers: Record<string, LoadedMcpServerConfig> = {}
      if (raw.mcpServers !== undefined) {
        if (!isPlainObject(raw.mcpServers)) {
          throw new Error('mcpServers must be an object')
        }
        servers = Object.fromEntries(
          Object.entries(raw.mcpServers).map(([name, value]) => [name, sanitizeServerEntry(value)]),
        )
      }
      let hooks: unknown = undefined
      if (raw.hooks !== undefined) {
        if (!Array.isArray(raw.hooks) && !isPlainObject(raw.hooks)) {
          throw new Error('hooks must be an object or array')
        }
        hooks = raw.hooks
      }
      const contributed = Object.keys(servers).length > 0 || countHookRulesInSection(hooks) > 0
      return { servers, hooks, contributed }
    } catch (error) {
      errors.push(`${filePath}: ${error instanceof Error ? error.message : String(error)}`)
      return { servers: {}, hooks: undefined, contributed: false }
    }
  }

  const mainSettings = readSettingsVariant(settingsFile)
  settingsServers = mainSettings.servers
  settingsHooks = mainSettings.hooks
  if (mainSettings.contributed) sources.push(settingsFile)

  const localSettings = readSettingsVariant(settingsLocalFile)
  localServers = localSettings.servers
  localHooks = localSettings.hooks
  if (localSettings.contributed) sources.push(settingsLocalFile)

  if (existsSync(hooksFile)) {
    try {
      const rawHooksDoc = JSON.parse(readFileSync(hooksFile, 'utf-8')) as unknown
      standaloneHooks = extractHooksSectionFromHooksFile(rawHooksDoc, hooksFile)
      if (countHookRulesInSection(standaloneHooks) > 0) {
        sources.push(hooksFile)
      }
    } catch (error) {
      errors.push(`${hooksFile}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (existsSync(execPolicyFile)) {
    try {
      const rawPolicyDoc = JSON.parse(readFileSync(execPolicyFile, 'utf-8')) as unknown
      if (!isPlainObject(rawPolicyDoc)) {
        throw new Error('execpolicy root must be a JSON object')
      }
      if (rawPolicyDoc.rules !== undefined && !Array.isArray(rawPolicyDoc.rules)) {
        throw new Error('execpolicy "rules" must be an array')
      }
      if (rawPolicyDoc.networkRules !== undefined && !Array.isArray(rawPolicyDoc.networkRules)) {
        throw new Error('execpolicy "networkRules" must be an array')
      }
      execPolicyRules = Array.isArray(rawPolicyDoc.rules) ? rawPolicyDoc.rules : []
      execPolicyNetworkRules = Array.isArray(rawPolicyDoc.networkRules) ? rawPolicyDoc.networkRules : []
      if (execPolicyRules.length > 0 || execPolicyNetworkRules.length > 0) {
        sources.push(execPolicyFile)
      }
    } catch (error) {
      errors.push(`${execPolicyFile}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const mergedServers: Record<string, LoadedMcpServerConfig> = {
    ...settingsServers,
    ...localServers,
  }
  const mcpServerNames = Object.keys(mergedServers).sort()
  const hasMcpServers = mcpServerNames.length > 0

  const hookRuleCount =
    countHookRulesInSection(settingsHooks)
    + countHookRulesInSection(localHooks)
    + countHookRulesInSection(standaloneHooks)
  const hasHooks = hookRuleCount > 0

  const execPolicyTotalRuleCount = execPolicyRules.length + execPolicyNetworkRules.length
  const execPolicyAllowRuleCount =
    execPolicyRules.filter(rule => isPlainObject(rule) && rule.decision === 'allow').length
    + execPolicyNetworkRules.filter(rule => isPlainObject(rule) && rule.decision === 'allow').length
  const hasExecPolicy = execPolicyTotalRuleCount > 0

  const pureMcpDigest = projectMcpDigest(mergedServers)

  if (errors.length > 0 || (!hasMcpServers && !hasHooks && !hasExecPolicy)) {
    return {
      digest: null,
      projectMcpDigest: errors.length > 0 ? null : pureMcpDigest,
      hasMcpServers,
      hasHooks,
      hasExecPolicy,
      sources,
      errors,
      summary: {
        mcpServerNames,
        hookRuleCount,
        execPolicyAllowRuleCount,
        execPolicyTotalRuleCount,
      },
    }
  }

  const canonicalPayload = {
    version: 1,
    mcpServers: {
      settings: settingsServers,
      settingsLocal: localServers,
    },
    hooks: {
      ...(countHookRulesInSection(settingsHooks) > 0 ? { settings: settingsHooks } : {}),
      ...(countHookRulesInSection(localHooks) > 0 ? { settingsLocal: localHooks } : {}),
      ...(countHookRulesInSection(standaloneHooks) > 0 ? { hooksFile: standaloneHooks } : {}),
    },
    execPolicy: hasExecPolicy
      ? {
          rules: execPolicyRules,
          networkRules: execPolicyNetworkRules,
        }
      : undefined,
  }

  const digest = createHash('sha256').update(canonicalJson(canonicalPayload)).digest('hex')

  return {
    digest,
    projectMcpDigest: pureMcpDigest,
    hasMcpServers,
    hasHooks,
    hasExecPolicy,
    sources,
    errors,
    summary: {
      mcpServerNames,
      hookRuleCount,
      execPolicyAllowRuleCount,
      execPolicyTotalRuleCount,
    },
  }
}

/**
 * Live cryptographic verification against current disk bytes:
 * Returns `true` ONLY when the workspace defines executable bundle configuration,
 * has zero parse/schema errors across all 4 project execution config files,
 * and its live canonical SHA-256 bundle digest equals `trustedDigest`.
 */
export function isProjectExecutionTrusted(
  workspacePath: string,
  trustedDigest: string | null | undefined,
): boolean {
  if (!workspacePath || typeof trustedDigest !== 'string' || !trustedDigest.trim()) {
    return false
  }
  const bundle = computeProjectExecutionTrustDigest(workspacePath)
  if (bundle.errors.length > 0 || bundle.digest === null) {
    return false
  }
  return bundle.digest === trustedDigest
}

/** Any change to a project server (command, arguments, URL, environment, OAuth endpoints, enablement) needs fresh trust. */
export function projectMcpDigest(servers: Record<string, McpSettingsServerInput>): string | null {
  if (Object.keys(servers).length === 0) return null
  return createHash('sha256').update(canonicalJson(sanitizeServersMap(servers))).digest('hex')
}

/**
 * Profile servers always load. Servers from `<workspace>/.fluxagent/settings.json` (and
 * `settings.local.json`) come with the repository and start processes, so they are merged
 * only when the user trusted the exact repository execution configuration.
 *
 * Security invariant: if the repository ALSO defines `hooks` or `execPolicy` (or local MCP
 * overrides), `trustedProjectDigest` MUST match the unified `bundle.digest` so a stale
 * MCP-only trust digest never implicitly trusts newly injected hooks or execPolicy rules.
 */
export function loadMcpSettings(workspacePath: string, trustedProjectDigest: string | null | undefined): McpSettingsLoad {
  const errors: string[] = []
  const global = readServers(getActiveProfilePaths().globalMcpSettingsPath, errors)

  const resolvedWorkspace = resolve(workspacePath)
  const settingsServers = readServers(projectSettingsPath(resolvedWorkspace), errors)
  const localServers = readServers(projectLocalSettingsPath(resolvedWorkspace), errors)
  const project: Record<string, LoadedMcpServerConfig> = {
    ...settingsServers,
    ...localServers,
  }

  const bundle = computeProjectExecutionTrustDigest(resolvedWorkspace)
  for (const err of bundle.errors) {
    if (!errors.includes(err)) errors.push(err)
  }

  const hasLocalServers = Object.keys(localServers).length > 0
  const pureMcpDigest = projectMcpDigest(project)
  const requiresUnifiedBundleDigest = bundle.hasHooks || bundle.hasExecPolicy || hasLocalServers

  const projectDigest = !bundle.hasMcpServers
    ? null
    : requiresUnifiedBundleDigest
      ? bundle.digest
      : pureMcpDigest

  let trusted = false
  if (
    bundle.errors.length === 0
    && bundle.hasMcpServers
    && typeof trustedProjectDigest === 'string'
    && trustedProjectDigest.trim().length > 0
  ) {
    if (requiresUnifiedBundleDigest) {
      trusted = bundle.digest !== null && trustedProjectDigest === bundle.digest
    } else {
      trusted =
        (bundle.digest !== null && trustedProjectDigest === bundle.digest)
        || (pureMcpDigest !== null && trustedProjectDigest === pureMcpDigest)
    }
  }

  return {
    mcpServers: trusted ? { ...global, ...project } : { ...global },
    untrustedProjectServers: trusted ? [] : Object.entries(project).map(([name, config]) => {
      const oauth = sanitizeMcpOAuthConfig(config.oauth)
      return {
        name,
        ...(config.command ? { command: config.command } : {}),
        ...(config.args?.length ? { args: [...config.args] } : {}),
        ...(config.url ? { url: config.url } : {}),
        ...(config.cwd ? { cwd: config.cwd } : {}),
        ...(config.env && Object.keys(config.env).length ? { envKeys: Object.keys(config.env).sort() } : {}),
        ...(config.httpHeaders && Object.keys(config.httpHeaders).length ? { httpHeaderKeys: Object.keys(config.httpHeaders).sort() } : {}),
        ...(oauth ? { oauth } : {}),
      }
    }),
    projectDigest,
    executionTrustDigest: bundle.digest,
    trustBundle: bundle,
    errors,
  }
}

function writeSanitizedMcpSettingsFile(settingsPath: string, settings: McpSettingsInput): Record<string, LoadedMcpServerConfig> {
  mkdirSync(dirname(settingsPath), { recursive: true })
  let existing: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf-8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>
      }
    } catch {
      existing = {}
    }
  }
  const sanitizedServers = sanitizeServersMap(settings.mcpServers)
  const next = { ...existing, mcpServers: sanitizedServers }
  const temporaryPath = `${settingsPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 })
  renameSync(temporaryPath, settingsPath)
  return sanitizedServers
}

/**
 * Writes the project's servers and returns the canonical execution bundle digest
 * (or null when no project execution config remains), which the caller records as trusted.
 */
export function saveProjectMcpSettings(workspacePath: string, settings: McpSettingsInput): string | null {
  writeSanitizedMcpSettingsFile(projectSettingsPath(workspacePath), settings)
  return computeProjectExecutionTrustDigest(workspacePath).digest
}

/** Writes user-level MCP servers under the active profile settings file, preserving non-secret OAuth metadata. */
export function saveUserMcpSettings(settings: McpSettingsInput): void {
  writeSanitizedMcpSettingsFile(getActiveProfilePaths().globalMcpSettingsPath, settings)
}
