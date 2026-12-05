import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'fs'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import type { SubAgentDefinition, SubAgentThinking } from '@fluxos/contracts/subAgentTypes'
import { getActiveProfilePaths } from '@fluxos/platform/profilePaths'

// ── Frontmatter 解析 ──────────────────────────────────────────────

interface AgentFrontmatter {
  name?: string
  description?: string
  tools?: string[]
  maxTurns?: number
  maxParallel?: number
  temperature?: number
  thinking?: SubAgentThinking
  color?: string
  skills?: string[]           // 关联的 skill IDs
  maxOutputTokens?: number
  requestTimeoutMs?: number
  requiredToolCalls?: Record<string, number>
}

function parseFrontmatter(content: string): { meta: AgentFrontmatter; body: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/)
  if (!match) return { meta: {}, body: content }

  const yamlBlock = match[1]
  const body = match[2]
  const meta: AgentFrontmatter = {}

  let currentKey: string | null = null
  let currentArray: string[] | null = null

  for (const rawLine of yamlBlock.split('\n')) {
    const line = rawLine.replace(/\r$/, '')

    // 数组续行（以 - 开头，且当前有活跃的数组 key）
    if (currentArray && line.match(/^\s*-\s+/)) {
      const val = line.replace(/^\s*-\s+/, '').trim().replace(/^["']|["']$/g, '')
      if (val) currentArray.push(val)
      continue
    }

    // 新的 key: value
    const kv = line.match(/^(\w+):\s*(.*)$/)
    if (!kv) continue

    // 切换 key 时，保存之前的数组
    if (currentArray && currentKey) {
      ;(meta as any)[currentKey] = currentArray
      currentArray = null
      currentKey = null
    }

    const [, key, rawValue] = kv
    const value = rawValue.trim()

    // 数组类型字段
    if (key === 'tools' || key === 'skills') {
      if (value.startsWith('[')) {
        // 内联数组 [a, b, c]
        try {
          ;(meta as any)[key] = JSON.parse(value)
        } catch {
          ;(meta as any)[key] = value.replace(/[[\]]/g, '').split(',').map(s => s.trim()).filter(Boolean)
        }
      } else if (value === '') {
        // 多行数组，后续行以 - 开头
        currentKey = key
        currentArray = []
      } else {
        ;(meta as any)[key] = [value]
      }
      continue
    }

    // 数值类型
    if (key === 'maxTurns' || key === 'maxParallel' || key === 'temperature' || key === 'maxOutputTokens' || key === 'requestTimeoutMs') {
      const num = Number(value)
      if (!isNaN(num)) (meta as any)[key] = num
      continue
    }

    if (key === 'requiredToolCalls') {
      try {
        const parsed = JSON.parse(value)
        if (parsed && !Array.isArray(parsed) && typeof parsed === 'object') meta.requiredToolCalls = parsed
      } catch {}
      continue
    }

    // 字符串类型
    ;(meta as any)[key] = value.replace(/^["']|["']$/g, '')
  }

  // 保存最后一个数组
  if (currentArray && currentKey) {
    ;(meta as any)[currentKey] = currentArray
  }

  return { meta, body }
}

// ── Agent 加载 ────────────────────────────────────────────────────

export interface LoadedAgent extends SubAgentDefinition {
  source: 'project' | 'user' | 'builtin'
  filePath?: string
  rawContent?: string
  color?: string
  skills?: string[]
}

export interface AgentLoadDiagnostic {
  filePath: string
  error: string
}

export interface LoadAgentsOptions {
  /** Optional user-global agents directory (defaults to `<activeProfile.configRoot>/agents`, e.g. `~/.fluxagent/agents`). Set `false` to skip global loading. */
  userAgentsDir?: string | false
  /** Optional diagnostic callback invoked when an individual `.md` file fails parsing/validation and is skipped. */
  onDiagnostic?: (diagnostic: AgentLoadDiagnostic) => void
}

const VALID_THINKING: Set<SubAgentThinking> = new Set(['disabled', 'high', 'max'])

export const DEFAULT_SUB_AGENT_MAX_TURNS = 16
export const SUB_AGENT_MAX_TURNS = { min: 1, max: 50 }
export const SUB_AGENT_MAX_PARALLEL = { min: 1, max: 16 }
export const SUB_AGENT_MAX_OUTPUT_TOKENS = { min: 256, max: 128_000 }
export const SUB_AGENT_REQUEST_TIMEOUT_MS = { min: 1_000, max: 600_000 }
export const SUB_AGENT_REQUIRED_TOOL_CALLS = { minItems: 1, maxItems: 16, minCount: 1, maxCount: 50 }

export const DEFAULT_SUB_AGENT_TOOL_NAMES = new Set([
  'search_content',
  'search_files',
  'read_file',
  'list_directory',
  'web_search',
  'web_fetch',
  'read_web_source',
])

const BUILTIN_TOOL_IDENTIFIER_RE = /^[a-z][a-z0-9_]*$/
const MCP_NAME_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

export function isValidSubAgentToolName(toolName: string): boolean {
  const trimmed = toolName.trim()
  if (!trimmed || trimmed.length > 160) return false
  if (trimmed.includes('__')) {
    const sepIdx = trimmed.indexOf('__')
    if (sepIdx <= 0) return false
    const serverName = trimmed.slice(0, sepIdx)
    const memberName = trimmed.slice(sepIdx + 2)
    if (!memberName || serverName.includes('__') || memberName.includes('__')) return false
    return MCP_NAME_SEGMENT_RE.test(serverName) && MCP_NAME_SEGMENT_RE.test(memberName)
  }
  return BUILTIN_TOOL_IDENTIFIER_RE.test(trimmed)
}

export interface SubAgentConfigInput {
  maxTurns?: number
  maxParallel?: number
  maxOutputTokens?: number
  requestTimeoutMs?: number
  requiredToolCalls?: Record<string, unknown>
  allowedTools?: string[]
}

export interface NormalizedSubAgentConfig {
  maxTurns: number
  maxParallel: number
  maxOutputTokens?: number
  requestTimeoutMs?: number
  requiredToolCalls?: Record<string, number>
  allowedTools?: string[]
}

function assertIntegerRange(value: unknown, range: { min: number; max: number }, label: string): number {
  if (typeof value !== 'number' || Number.isInteger(value) === false || value < range.min || value > range.max) {
    throw new Error(label + ' must be an integer between ' + range.min + ' and ' + range.max)
  }
  return value
}

export function normalizeSubAgentConfig(input: SubAgentConfigInput, label = 'Subagent'): NormalizedSubAgentConfig {
  const maxTurns = assertIntegerRange(input.maxTurns ?? DEFAULT_SUB_AGENT_MAX_TURNS, SUB_AGENT_MAX_TURNS, label + ' maxTurns')
  const maxParallel = assertIntegerRange(input.maxParallel ?? 4, SUB_AGENT_MAX_PARALLEL, label + ' maxParallel')
  const maxOutputTokens = input.maxOutputTokens === undefined
    ? undefined
    : assertIntegerRange(input.maxOutputTokens, SUB_AGENT_MAX_OUTPUT_TOKENS, label + ' maxOutputTokens')
  const requestTimeoutMs = input.requestTimeoutMs === undefined
    ? undefined
    : assertIntegerRange(input.requestTimeoutMs, SUB_AGENT_REQUEST_TIMEOUT_MS, label + ' requestTimeoutMs')
  const allowedTools = input.allowedTools === undefined ? undefined : [...new Set(input.allowedTools.map(tool => String(tool).trim()).filter(Boolean))]
  if (allowedTools) {
    const invalidTools = allowedTools.filter(tool => !isValidSubAgentToolName(tool))
    if (invalidTools.length > 0) {
      throw new Error(label + ' allowedTools contains invalid or unknown tool(s): ' + invalidTools.join(', '))
    }
  }
  const requiredToolCalls: Record<string, number> = {}
  if (input.requiredToolCalls !== undefined) {
    const entries = Object.entries(input.requiredToolCalls)
    if (entries.length < SUB_AGENT_REQUIRED_TOOL_CALLS.minItems || entries.length > SUB_AGENT_REQUIRED_TOOL_CALLS.maxItems) {
      throw new Error(label + ' requiredToolCalls must contain between ' + SUB_AGENT_REQUIRED_TOOL_CALLS.minItems + ' and ' + SUB_AGENT_REQUIRED_TOOL_CALLS.maxItems + ' entries')
    }
    for (const [tool, count] of entries) {
      const normalizedTool = String(tool).trim()
      if (normalizedTool.length === 0 || !isValidSubAgentToolName(normalizedTool)) {
        throw new Error(label + ' requiredToolCalls references an invalid or unknown tool: ' + normalizedTool)
      }
      if (typeof count !== 'number' || Number.isInteger(count) === false || count < SUB_AGENT_REQUIRED_TOOL_CALLS.minCount || count > SUB_AGENT_REQUIRED_TOOL_CALLS.maxCount) {
        throw new Error(label + ' requiredToolCalls count for ' + normalizedTool + ' is invalid')
      }
      if (allowedTools && allowedTools.includes(normalizedTool) === false) {
        throw new Error(label + ' requiredToolCalls references a tool not present in allowedTools: ' + normalizedTool)
      }
      requiredToolCalls[normalizedTool] = count
    }
  }
  return {
    maxTurns,
    maxParallel,
    maxOutputTokens,
    requestTimeoutMs,
    requiredToolCalls: Object.keys(requiredToolCalls).length > 0 ? requiredToolCalls : undefined,
    allowedTools,
  }
}


function mapToDefinition(
  meta: AgentFrontmatter,
  body: string,
  source: 'project' | 'user' | 'builtin',
  filePath?: string,
): LoadedAgent {
  const name = typeof meta.name === 'string' ? meta.name.trim() : ''
  const description = typeof meta.description === 'string' ? meta.description.trim() : ''
  if (name.length === 0 || description.length === 0) {
    throw new Error((filePath || 'Agent definition') + ' must define name and description')
  }
  const config = normalizeSubAgentConfig({
    maxTurns: meta.maxTurns,
    maxParallel: meta.maxParallel,
    maxOutputTokens: meta.maxOutputTokens,
    requestTimeoutMs: meta.requestTimeoutMs,
    requiredToolCalls: meta.requiredToolCalls,
    allowedTools: meta.tools,
  }, 'Agent ' + name)
  const thinking = meta.thinking && VALID_THINKING.has(meta.thinking) ? meta.thinking : 'disabled'
  return {
    id: name,
    label: name.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
    description,
    systemPrompt: body.trim(),
    allowedTools: config.allowedTools,
    maxTurns: config.maxTurns,
    maxParallel: config.maxParallel,
    maxOutputTokens: config.maxOutputTokens,
    requestTimeoutMs: config.requestTimeoutMs,
    requiredToolCalls: config.requiredToolCalls,
    temperature: typeof meta.temperature === 'number' && Number.isFinite(meta.temperature) ? meta.temperature : 0,
    thinking,
    source,
    filePath,
    color: meta.color,
    skills: meta.skills,
  }
}

function loadAgentFromFile(filePath: string, source: 'project' | 'user' | 'builtin'): LoadedAgent {
  const raw = readFileSync(filePath, 'utf-8')
  const { meta, body } = parseFrontmatter(raw)
  return { ...mapToDefinition(meta, body, source, filePath), rawContent: raw }
}

let lastAgentLoadDiagnostics: AgentLoadDiagnostic[] = []

export function getLastAgentLoadDiagnostics(): AgentLoadDiagnostic[] {
  return [...lastAgentLoadDiagnostics]
}

function scanAgentsDirectory(
  agentsDir: string,
  containmentRoot: string,
  source: 'project' | 'user',
  emitDiagnostic: (diagnostic: AgentLoadDiagnostic) => void,
): LoadedAgent[] {
  if (!agentsDir || existsSync(agentsDir) === false) return []

  let rootReal: string
  let agentsReal: string
  let entries: string[]
  try {
    rootReal = realpathSync(resolve(containmentRoot))
    const dirStat = lstatSync(agentsDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return []
    agentsReal = realpathSync(agentsDir)
    const relDir = relative(rootReal, agentsReal)
    if (relDir !== '' && (relDir === '..' || relDir.startsWith(`..${sep}`) || isAbsolute(relDir))) {
      return []
    }
    entries = readdirSync(agentsReal).slice().sort()
  } catch {
    return []
  }

  const agents: LoadedAgent[] = []
  for (const entry of entries) {
    if (entry.endsWith('.md') === false) continue
    const fullPath = join(agentsReal, entry)
    let realFile: string
    try {
      const st = lstatSync(fullPath)
      if (st.isSymbolicLink() || st.isFile() === false || st.size > 512 * 1024) continue
      realFile = realpathSync(fullPath)
      const relFile = relative(rootReal, realFile)
      if (relFile === '..' || relFile.startsWith(`..${sep}`) || isAbsolute(relFile)) continue
    } catch {
      continue
    }
    try {
      agents.push(loadAgentFromFile(realFile, source))
    } catch (error) {
      emitDiagnostic({
        filePath: realFile,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return agents
}

/**
 * Loads custom agent definitions from trusted user-level (`~/.fluxagent/agents/`)
 * and project-level (`.fluxagent/agents/`).
 * Precedence: trusted user-level > project-level (a project agent never overwrites
 * a user-level agent of the same ID).
 * Individual `.md` parse or validation failures emit a diagnostic and are skipped.
 */
export function loadAgentsFromDir(
  workspacePath: string,
  options?: LoadAgentsOptions | string,
): LoadedAgent[] {
  const resolvedOptions: LoadAgentsOptions = typeof options === 'string'
    ? { userAgentsDir: options }
    : options ?? {}
  const diagnostics: AgentLoadDiagnostic[] = []
  const emitDiagnostic = (diagnostic: AgentLoadDiagnostic) => {
    diagnostics.push(diagnostic)
    resolvedOptions.onDiagnostic?.(diagnostic)
  }

  const userAgentsDir = resolvedOptions.userAgentsDir === false
    ? undefined
    : typeof resolvedOptions.userAgentsDir === 'string'
      ? resolvedOptions.userAgentsDir
      : join(getActiveProfilePaths().configRoot, 'agents')

  const projectAgentsDir = workspacePath ? join(workspacePath, '.fluxagent', 'agents') : ''

  let samePhysicalDir = false
  if (userAgentsDir && projectAgentsDir && existsSync(userAgentsDir) && existsSync(projectAgentsDir)) {
    try {
      samePhysicalDir = realpathSync(resolve(userAgentsDir)) === realpathSync(resolve(projectAgentsDir))
    } catch {
      samePhysicalDir = false
    }
  }

  const byId = new Map<string, LoadedAgent>()
  if (userAgentsDir) {
    for (const userAgent of scanAgentsDirectory(userAgentsDir, userAgentsDir, 'user', emitDiagnostic)) {
      if (!byId.has(userAgent.id)) {
        byId.set(userAgent.id, userAgent)
      }
    }
  }
  if (workspacePath && !samePhysicalDir) {
    for (const projectAgent of scanAgentsDirectory(projectAgentsDir, workspacePath, 'project', emitDiagnostic)) {
      if (!byId.has(projectAgent.id)) {
        byId.set(projectAgent.id, projectAgent)
      }
    }
  }

  lastAgentLoadDiagnostics = diagnostics
  return [...byId.values()]
}

const AGENT_SOURCE_PRIORITY: Record<LoadedAgent['source'], number> = {
  builtin: 3,
  user: 2,
  project: 1,
}

/**
 * Merges builtin and dynamically loaded agent definitions.
 * Precedence: builtin > trusted user-level > project-level.
 * A project-supplied agent never overwrites a builtin or user-level agent of the same ID.
 */
export function mergeAgentDefinitions(
  builtin: LoadedAgent[],
  dynamic: LoadedAgent[],
): Map<string, LoadedAgent> {
  const map = new Map<string, LoadedAgent>()

  const insertWithPrecedence = (def: LoadedAgent) => {
    const existing = map.get(def.id)
    if (!existing || AGENT_SOURCE_PRIORITY[def.source] > AGENT_SOURCE_PRIORITY[existing.source]) {
      map.set(def.id, def)
    }
  }

  for (const def of builtin) {
    insertWithPrecedence(def)
  }

  for (const def of dynamic) {
    insertWithPrecedence(def)
  }

  return map
}
