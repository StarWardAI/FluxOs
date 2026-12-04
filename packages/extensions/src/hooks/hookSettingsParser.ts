import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  HOOK_EVENT_NAMES,
  isHookEventName,
  type CallbackHookHandlerConfig,
  type HookEventName,
  type HookFailurePolicy,
  type HookHandlerConfig,
  type HookMatcherRule,
  type HookSecurityWarning,
  type HookSourceScope,
} from '@fluxos/contracts/hookTypes'
import { getActiveProfilePaths } from '@fluxos/platform/profilePaths'
import { isPlainObject } from './hookMatcher'

function parseFailurePolicy(raw: unknown): HookFailurePolicy | undefined {
  if (raw === 'continue' || raw === 'block') return raw
  return undefined
}

export function parseHandlerFromJson(
  raw: unknown,
  sourcePath: string,
  warnings: HookSecurityWarning[],
  event: HookEventName,
): HookHandlerConfig | null {
  if (!isPlainObject(raw)) {
    warnings.push({
      code: 'INVALID_HOOK_CONFIG',
      message: `Hook handler entry in ${sourcePath} must be an object`,
      sourcePath,
      event,
    })
    return null
  }
  const onFailure = parseFailurePolicy(raw.onFailure)
  const ifFilter = typeof raw.if === 'string' && raw.if.trim() ? raw.if.trim() : undefined
  const once = typeof raw.once === 'boolean' ? raw.once : undefined

  if (raw.type === 'command' && typeof raw.command === 'string' && raw.command.trim()) {
    const env = isPlainObject(raw.env)
      ? Object.fromEntries(
          Object.entries(raw.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
        )
      : undefined
    let args: string[] | undefined
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || raw.args.some(item => typeof item !== 'string')) {
        warnings.push({
          code: 'INVALID_HOOK_CONFIG',
          message: `Command hook "args" in ${sourcePath} must be an array of strings`,
          sourcePath,
          event,
        })
        return null
      }
      args = [...raw.args]
    }
    return {
      type: 'command',
      command: raw.command,
      ...(args !== undefined ? { args } : {}),
      ...(typeof raw.shell === 'string' && raw.shell.trim() ? { shell: raw.shell.trim() } : {}),
      ...(typeof raw.cwd === 'string' && raw.cwd.trim() ? { cwd: raw.cwd.trim() } : {}),
      ...(env ? { env } : {}),
      ...(ifFilter ? { if: ifFilter } : {}),
      ...(once !== undefined ? { once } : {}),
      ...(typeof raw.async === 'boolean' ? { async: raw.async } : {}),
      ...(typeof raw.asyncRewake === 'boolean' ? { asyncRewake: raw.asyncRewake } : {}),
      ...(onFailure ? { onFailure } : {}),
      ...(typeof raw.timeoutMs === 'number' ? { timeoutMs: raw.timeoutMs } : {}),
      ...(typeof raw.sandboxed === 'boolean' ? { sandboxed: raw.sandboxed } : {}),
    }
  }

  if (raw.type === 'http' && typeof raw.url === 'string' && raw.url.trim()) {
    const headers = isPlainObject(raw.headers)
      ? Object.fromEntries(
          Object.entries(raw.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
        )
      : undefined
    const allowedEnvVars = Array.isArray(raw.allowedEnvVars)
      ? raw.allowedEnvVars.filter((item): item is string => typeof item === 'string')
      : undefined
    return {
      type: 'http',
      url: raw.url.trim(),
      ...(headers ? { headers } : {}),
      ...(allowedEnvVars ? { allowedEnvVars } : {}),
      ...(ifFilter ? { if: ifFilter } : {}),
      ...(once !== undefined ? { once } : {}),
      ...(onFailure ? { onFailure } : {}),
      ...(typeof raw.allowLoopback === 'boolean' ? { allowLoopback: raw.allowLoopback } : {}),
      ...(typeof raw.timeoutMs === 'number' ? { timeoutMs: raw.timeoutMs } : {}),
    }
  }

  if (raw.type === 'flux_script') {
    const code = typeof raw.code === 'string' && raw.code.trim() ? raw.code : undefined
    const scriptPath = typeof raw.scriptPath === 'string' && raw.scriptPath.trim() ? raw.scriptPath.trim() : undefined
    if (!code && !scriptPath) {
      warnings.push({
        code: 'INVALID_HOOK_CONFIG',
        message: `flux_script hook handler in ${sourcePath} requires non-empty "code" or "scriptPath"`,
        sourcePath,
        event,
      })
      return null
    }
    return {
      type: 'flux_script',
      ...(code ? { code } : {}),
      ...(scriptPath ? { scriptPath } : {}),
      ...(ifFilter ? { if: ifFilter } : {}),
      ...(once !== undefined ? { once } : {}),
      ...(onFailure ? { onFailure } : {}),
      ...(typeof raw.timeoutMs === 'number' ? { timeoutMs: raw.timeoutMs } : {}),
    }
  }

  warnings.push({
    code: 'INVALID_HOOK_CONFIG',
    message: `Unsupported or malformed hook handler in ${sourcePath} for event ${event}`,
    sourcePath,
    event,
  })
  return null
}

export interface ParseHooksSettingsOptions {
  allowTopLevelEventMap?: boolean
  pluginId?: string
  pluginRoot?: string
}

export function parseHooksSettingsDocument(
  rawDocument: unknown,
  source: HookSourceScope,
  sourcePath: string,
  warnings: HookSecurityWarning[] = [],
  options: ParseHooksSettingsOptions = {},
): HookMatcherRule[] {
  let rawHooks: unknown
  if (Array.isArray(rawDocument) && options.allowTopLevelEventMap) {
    rawHooks = rawDocument
  } else if (isPlainObject(rawDocument)) {
    if (rawDocument.hooks !== undefined) {
      rawHooks = rawDocument.hooks
    } else if (options.allowTopLevelEventMap) {
      const eventKeys = Object.keys(rawDocument).filter(key => isHookEventName(key))
      if (eventKeys.length === 0) return []
      rawHooks = Object.fromEntries(eventKeys.map(key => [key, rawDocument[key]]))
    } else {
      return []
    }
  } else {
    return []
  }

  const ruleMeta = {
    source,
    sourcePath,
    ...(options.pluginId ? { pluginId: options.pluginId } : {}),
    ...(options.pluginRoot ? { pluginRoot: options.pluginRoot } : {}),
  }

  const rules: HookMatcherRule[] = []

  if (Array.isArray(rawHooks)) {
    for (const item of rawHooks) {
      if (!isPlainObject(item) || !isHookEventName(item.event)) {
        warnings.push({
          code: 'INVALID_HOOK_CONFIG',
          message: `Invalid hook rule entry in ${sourcePath}`,
          sourcePath,
        })
        continue
      }
      const rawHandlers = Array.isArray(item.handlers)
        ? item.handlers
        : Array.isArray(item.hooks)
          ? item.hooks
          : []
      const handlers = rawHandlers
        .map(handler =>
          isPlainObject(handler) && handler.type === 'callback' && typeof handler.callback === 'function'
            ? (handler as unknown as CallbackHookHandlerConfig)
            : parseHandlerFromJson(handler, sourcePath, warnings, item.event as HookEventName),
        )
        .filter((handler): handler is HookHandlerConfig => handler !== null)
      if (handlers.length > 0) {
        rules.push({
          ...(typeof item.id === 'string' ? { id: item.id } : {}),
          event: item.event,
          ...(typeof item.matcher === 'string' ? { matcher: item.matcher } : {}),
          handlers,
          ...ruleMeta,
        })
      }
    }
    return rules
  }

  if (!isPlainObject(rawHooks)) {
    warnings.push({
      code: 'INVALID_HOOK_CONFIG',
      message: `"hooks" in ${sourcePath} must be an object or array`,
      sourcePath,
    })
    return []
  }

  for (const [eventKey, eventValue] of Object.entries(rawHooks)) {
    if (!isHookEventName(eventKey)) {
      if (options.allowTopLevelEventMap && source === 'plugin') {
        continue
      }
      warnings.push({
        code: 'INVALID_HOOK_CONFIG',
        message: `Unknown hook event "${eventKey}" in ${sourcePath}; expected one of ${HOOK_EVENT_NAMES.join(', ')}`,
        sourcePath,
      })
      continue
    }
    if (typeof eventValue === 'string' && eventValue.trim()) {
      rules.push({
        event: eventKey,
        handlers: [{
          type: 'command',
          command: eventValue.trim(),
        }],
        ...ruleMeta,
      })
      continue
    }
    if (!Array.isArray(eventValue)) {
      warnings.push({
        code: 'INVALID_HOOK_CONFIG',
        message: `Hook event "${eventKey}" in ${sourcePath} must map to an array of matcher rules`,
        sourcePath,
        event: eventKey,
      })
      continue
    }
    for (const group of eventValue) {
      if (!isPlainObject(group)) continue
      const candidateList = Array.isArray(group.handlers)
        ? group.handlers
        : Array.isArray(group.hooks)
          ? group.hooks
          : typeof group.type === 'string'
            ? [group]
            : []
      const handlers = candidateList
        .map(handler =>
          isPlainObject(handler) && handler.type === 'callback' && typeof handler.callback === 'function'
            ? (handler as unknown as CallbackHookHandlerConfig)
            : parseHandlerFromJson(handler, sourcePath, warnings, eventKey),
        )
        .filter((handler): handler is HookHandlerConfig => handler !== null)
      if (handlers.length > 0) {
        rules.push({
          ...(typeof group.id === 'string' ? { id: group.id } : {}),
          event: eventKey,
          ...(typeof group.matcher === 'string' ? { matcher: group.matcher } : {}),
          handlers,
          ...ruleMeta,
        })
      }
    }
  }

  return rules
}

export function loadHooksJsonFile(
  filePath: string,
  onWarning: (warning: HookSecurityWarning) => void,
): unknown | undefined {
  if (!existsSync(filePath)) return undefined
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    onWarning({
      code: 'INVALID_HOOK_CONFIG',
      message: `Failed to parse hooks settings at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      sourcePath: filePath,
    })
    return undefined
  }
}

export interface LoadConfiguredHookSourcesOptions {
  workspacePath?: string
  workspaceTrusted: boolean
  explicitGlobalSettingsPath?: string | null
  explicitGlobalHooksPath?: string | null
  explicitProjectSettingsPath?: string | null
  explicitProjectHooksPath?: string | null
  onWarning: (warning: HookSecurityWarning) => void
}

export function loadConfiguredHookSources(options: LoadConfiguredHookSourcesOptions): {
  configuredRules: HookMatcherRule[]
  skippedUntrustedProjectRules: HookMatcherRule[]
} {
  const configuredRules: HookMatcherRule[] = []
  const skippedUntrustedProjectRules: HookMatcherRule[] = []
  const {
    workspacePath,
    workspaceTrusted,
    explicitGlobalSettingsPath,
    explicitGlobalHooksPath,
    explicitProjectSettingsPath,
    explicitProjectHooksPath,
    onWarning,
  } = options

  const profilePaths = getActiveProfilePaths()
  const userSettingsPath = explicitGlobalSettingsPath === null
    ? undefined
    : (explicitGlobalSettingsPath ?? profilePaths.globalMcpSettingsPath)

  const userHooksPath = explicitGlobalHooksPath === null
    ? undefined
    : explicitGlobalHooksPath !== undefined
      ? explicitGlobalHooksPath
      : explicitGlobalSettingsPath === null
        ? undefined
        : explicitGlobalSettingsPath !== undefined
          ? join(dirname(explicitGlobalSettingsPath), 'hooks.json')
          : join(profilePaths.configRoot, 'hooks.json')

  if (userSettingsPath) {
    const globalDoc = loadHooksJsonFile(userSettingsPath, onWarning)
    if (globalDoc !== undefined) {
      const loadWarnings: HookSecurityWarning[] = []
      const globalRules = parseHooksSettingsDocument(globalDoc, 'user', userSettingsPath, loadWarnings)
      for (const warning of loadWarnings) onWarning(warning)
      configuredRules.push(...globalRules)
    }
  }

  if (userHooksPath && userHooksPath !== userSettingsPath) {
    const globalHooksDoc = loadHooksJsonFile(userHooksPath, onWarning)
    if (globalHooksDoc !== undefined) {
      const loadWarnings: HookSecurityWarning[] = []
      const globalHooksRules = parseHooksSettingsDocument(
        globalHooksDoc,
        'user',
        userHooksPath,
        loadWarnings,
        { allowTopLevelEventMap: true },
      )
      for (const warning of loadWarnings) onWarning(warning)
      configuredRules.push(...globalHooksRules)
    }
  }

  const projectSources: Array<{ path: string; allowTopLevelEventMap: boolean }> = []
  if (explicitProjectSettingsPath !== null) {
    if (explicitProjectSettingsPath !== undefined) {
      projectSources.push({ path: explicitProjectSettingsPath, allowTopLevelEventMap: false })
    } else if (workspacePath) {
      projectSources.push(
        { path: join(workspacePath, '.fluxagent', 'settings.json'), allowTopLevelEventMap: false },
        { path: join(workspacePath, '.fluxagent', 'settings.local.json'), allowTopLevelEventMap: false },
      )
    }
  }

  if (explicitProjectHooksPath !== null) {
    if (explicitProjectHooksPath !== undefined) {
      projectSources.push({ path: explicitProjectHooksPath, allowTopLevelEventMap: true })
    } else if (explicitProjectSettingsPath === undefined && workspacePath) {
      projectSources.push({
        path: join(workspacePath, '.fluxagent', 'hooks.json'),
        allowTopLevelEventMap: true,
      })
    }
  }

  for (const sourceEntry of projectSources) {
    const projectDoc = loadHooksJsonFile(sourceEntry.path, onWarning)
    if (projectDoc === undefined) continue
    const loadWarnings: HookSecurityWarning[] = []
    const projectRules = parseHooksSettingsDocument(
      projectDoc,
      'project',
      sourceEntry.path,
      loadWarnings,
      { allowTopLevelEventMap: sourceEntry.allowTopLevelEventMap },
    )
    for (const warning of loadWarnings) onWarning(warning)

    if (projectRules.length > 0) {
      if (workspaceTrusted) {
        configuredRules.push(...projectRules)
      } else {
        skippedUntrustedProjectRules.push(...projectRules)
        onWarning({
          code: 'UNTRUSTED_WORKSPACE_HOOKS_SKIPPED',
          message: `Skipped ${projectRules.length} project lifecycle hook rule(s) in untrusted workspace settings: ${sourceEntry.path}`,
          sourcePath: sourceEntry.path,
        })
      }
    }
  }

  return { configuredRules, skippedUntrustedProjectRules }
}

export function parsePluginHookSource(
  pluginId: string,
  pluginRoot: string,
  rawHooks: unknown,
  onWarning: (warning: HookSecurityWarning) => void,
): HookMatcherRule[] {
  const resolvedRoot = resolve(pluginRoot)
  const sourcePath = join(resolvedRoot, 'plugin.json')
  const loadWarnings: HookSecurityWarning[] = []

  let parsedRules: HookMatcherRule[] = []
  if (typeof rawHooks === 'string' && rawHooks.trim()) {
    const hooksFilePath = resolve(resolvedRoot, rawHooks.trim())
    const fileDoc = loadHooksJsonFile(hooksFilePath, onWarning)
    if (fileDoc !== undefined) {
      parsedRules = parseHooksSettingsDocument(
        fileDoc,
        'plugin',
        hooksFilePath,
        loadWarnings,
        {
          allowTopLevelEventMap: true,
          pluginId,
          pluginRoot: resolvedRoot,
        },
      )
    }
  } else if (rawHooks !== undefined && rawHooks !== null) {
    parsedRules = parseHooksSettingsDocument(
      rawHooks,
      'plugin',
      sourcePath,
      loadWarnings,
      {
        allowTopLevelEventMap: true,
        pluginId,
        pluginRoot: resolvedRoot,
      },
    )
  }

  for (const warning of loadWarnings) onWarning(warning)
  return parsedRules
}
