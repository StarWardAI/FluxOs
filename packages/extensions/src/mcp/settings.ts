import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { McpServerConfig, McpSettings } from './types'
import { getActiveProfilePaths } from '@fluxos/platform/profilePaths'

/** A project-defined server that was not started because the project settings are not trusted. */
export interface UntrustedMcpServer {
  name: string
  command?: string
  args?: string[]
  url?: string
  cwd?: string
  envKeys?: string[]
  httpHeaderKeys?: string[]
}

export interface McpSettingsLoad extends McpSettings {
  untrustedProjectServers: UntrustedMcpServer[]
  /** Digest of the project's server definitions; null when the project defines none. */
  projectDigest: string | null
  /** Unreadable or malformed settings files. Their servers are not loaded. */
  errors: string[]
}

function projectSettingsPath(workspacePath: string): string {
  return join(workspacePath, '.fluxagent', 'settings.json')
}

function readServers(path: string, errors: string[]): Record<string, McpServerConfig> {
  if (!existsSync(path)) return {}
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as { mcpServers?: unknown }
    if (raw.mcpServers === undefined) return {}
    if (!raw.mcpServers || typeof raw.mcpServers !== 'object' || Array.isArray(raw.mcpServers)) throw new Error('mcpServers must be an object')
    return raw.mcpServers as Record<string, McpServerConfig>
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

/** Any change to a project server (command, arguments, URL, environment, enablement) needs fresh trust. */
export function projectMcpDigest(servers: Record<string, McpServerConfig>): string | null {
  if (Object.keys(servers).length === 0) return null
  return createHash('sha256').update(canonicalJson(servers)).digest('hex')
}

/**
 * Profile servers always load. Servers from `<workspace>/.fluxagent/settings.json` come with the
 * repository and start processes, so they are merged only when the user trusted this exact content.
 */
export function loadMcpSettings(workspacePath: string, trustedProjectDigest: string | null): McpSettingsLoad {
  const errors: string[] = []
  const global = readServers(getActiveProfilePaths().globalMcpSettingsPath, errors)
  const project = readServers(projectSettingsPath(workspacePath), errors)
  const projectDigest = projectMcpDigest(project)
  const trusted = projectDigest !== null && projectDigest === trustedProjectDigest
  return {
    mcpServers: trusted ? { ...global, ...project } : { ...global },
    untrustedProjectServers: trusted ? [] : Object.entries(project).map(([name, config]) => ({
      name,
      ...(config.command ? { command: config.command } : {}),
      ...(config.args?.length ? { args: [...config.args] } : {}),
      ...(config.url ? { url: config.url } : {}),
      ...(config.cwd ? { cwd: config.cwd } : {}),
      ...(config.env && Object.keys(config.env).length ? { envKeys: Object.keys(config.env).sort() } : {}),
      ...(config.httpHeaders && Object.keys(config.httpHeaders).length ? { httpHeaderKeys: Object.keys(config.httpHeaders).sort() } : {}),
    })),
    projectDigest,
    errors,
  }
}

/** Writes the project's servers and returns their digest, which the caller records as trusted. */
export function saveProjectMcpSettings(workspacePath: string, settings: McpSettings): string | null {
  const settingsDirectory = join(workspacePath, '.fluxagent')
  const settingsPath = projectSettingsPath(workspacePath)
  mkdirSync(settingsDirectory, { recursive: true })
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
  const sanitizedServers = Object.fromEntries(
    Object.entries(settings.mcpServers).map(([name, serverConfig]) => {
      const { oauth: _oauth, ...persisted } = serverConfig
      return [name, persisted]
    }),
  )
  const next = { ...existing, mcpServers: sanitizedServers }
  const temporaryPath = `${settingsPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 })
  renameSync(temporaryPath, settingsPath)
  return projectMcpDigest(sanitizedServers)
}
