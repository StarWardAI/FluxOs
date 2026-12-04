import { existsSync, readFileSync } from 'node:fs'
import type { ModelCapabilities } from '@fluxos/contracts/modelConfigTypes'
import type { SubAgentDefinition } from '@fluxos/contracts/subAgentTypes'
import { loadAgentsFromDir, type LoadedAgent } from '@fluxos/extensions/agents/loader'
import type { SkillRuntime } from '@fluxos/extensions/skills/runtime'
import type { LoadedSkill } from '@fluxos/extensions/skills/loader'
import { compareModelVersion, parseModelIdentity } from '@fluxos/models/modelFamily'

export type SubAgentModelTier = 'inherit' | 'fast' | 'balanced' | 'deep'

declare module '@fluxos/contracts/subAgentTypes' {
  interface SubAgentDefinition {
    modelTier?: SubAgentModelTier
    model?: string
  }
}

export interface SubAgentCatalogModel {
  model: string
  capabilities?: ModelCapabilities
  contextWindow?: number
  maxTokens?: number
  maxOutputTokens?: number
}

export interface ResolveSubAgentModelInput {
  definition: SubAgentDefinition
  parentProvider: string
  parentModel: string
  explicitModel?: string
  explicitModelTier?: SubAgentModelTier
  /** User/profile configured role or tier model overrides (e.g. { explorer: '...', fast: '...' }). */
  subAgentModels?: Readonly<Record<string, string>>
  /** Live discovered models on the active connection. Never fabricated from hardcoded IDs. */
  availablePresets?: ReadonlyArray<string | SubAgentCatalogModel>
}

export interface ResolvedSubAgentModel {
  model: string
  tier: SubAgentModelTier
  inheritedParentModel: boolean
  capabilities?: ModelCapabilities
  contextWindow?: number
  maxTokens?: number
  maxOutputTokens?: number
}

const VALID_MODEL_TIERS = new Set<SubAgentModelTier>(['inherit', 'fast', 'balanced', 'deep'])

function parseFrontmatterModelMetadata(rawContent?: string): { modelTier?: SubAgentModelTier; model?: string } {
  if (!rawContent) return {}
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(rawContent)
  if (!fmMatch) return {}
  const out: { modelTier?: SubAgentModelTier; model?: string } = {}
  for (const line of fmMatch[1]!.split(/\r?\n/)) {
    const kv = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.+)$/.exec(line.trim())
    if (!kv) continue
    const key = kv[1]!
    const val = kv[2]!.trim().replace(/^['"]|['"]$/g, '')
    if ((key === 'modelTier' || key === 'model_tier') && VALID_MODEL_TIERS.has(val as SubAgentModelTier)) {
      out.modelTier = val as SubAgentModelTier
    } else if (key === 'model' && val) {
      out.model = val
    }
  }
  return out
}

function normalizeCatalogPresets(
  presets?: ReadonlyArray<string | SubAgentCatalogModel>,
): SubAgentCatalogModel[] {
  if (!presets?.length) return []
  const seen = new Set<string>()
  const normalized: SubAgentCatalogModel[] = []
  for (const item of presets) {
    const entry: SubAgentCatalogModel = typeof item === 'string'
      ? { model: item.trim() }
      : {
          model: String(item.model || '').trim(),
          capabilities: item.capabilities,
          contextWindow: item.contextWindow,
          maxTokens: item.maxTokens,
          maxOutputTokens: item.maxOutputTokens,
        }
    if (!entry.model) continue
    const key = entry.model.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    normalized.push(entry)
  }
  return normalized
}

function withCatalogMetadata(
  model: string,
  tier: SubAgentModelTier,
  parentModel: string,
  catalog: readonly SubAgentCatalogModel[],
): ResolvedSubAgentModel {
  const inheritedParentModel = model === parentModel
  const matched = !inheritedParentModel
    ? catalog.find(item => item.model.toLowerCase() === model.toLowerCase())
    : undefined
  return {
    model,
    tier,
    inheritedParentModel,
    ...(matched?.capabilities !== undefined ? { capabilities: matched.capabilities } : {}),
    ...(matched?.contextWindow !== undefined ? { contextWindow: matched.contextWindow } : {}),
    ...(matched?.maxTokens !== undefined ? { maxTokens: matched.maxTokens } : {}),
    ...(matched?.maxOutputTokens !== undefined ? { maxOutputTokens: matched.maxOutputTokens } : {}),
  }
}

function pickConfiguredSubAgentModel(
  subAgentModels: Readonly<Record<string, string>> | undefined,
  roleId: string,
  tier: SubAgentModelTier,
): string | undefined {
  if (!subAgentModels) return undefined
  const directRole = subAgentModels[roleId]?.trim()
  if (directRole && directRole.toLowerCase() !== 'inherit') return directRole
  const lowerRole = roleId.toLowerCase()
  for (const [key, value] of Object.entries(subAgentModels)) {
    if (key.trim().toLowerCase() === lowerRole) {
      const trimmed = value?.trim()
      if (trimmed && trimmed.toLowerCase() !== 'inherit') return trimmed
    }
  }
  if (tier !== 'inherit') {
    const byTier = subAgentModels[tier]?.trim()
    if (byTier && byTier.toLowerCase() !== 'inherit') return byTier
  }
  return undefined
}

function selectCatalogSiblingForTier(
  parentModel: string,
  tier: 'fast' | 'balanced',
  catalog: readonly SubAgentCatalogModel[],
): SubAgentCatalogModel | undefined {
  if (catalog.length === 0) return undefined
  const parent = parseModelIdentity(parentModel)
  if (!parent.slug) return undefined

  // Already on a lightweight model -> preserve parent KV-cache prefix.
  if (tier === 'fast' && parent.tierClass === 'fast') return undefined
  // Balanced downshift only applies when parent is explicitly a heavy/flagship tier (e.g. opus/pro/ultra/max).
  if (tier === 'balanced' && parent.tierClass !== 'heavy') return undefined

  const parentVariantSet = new Set(parent.variantTokens)
  const parentHasReasoner = parent.tokens.includes('reasoner')

  let best: { candidate: SubAgentCatalogModel; score: number } | undefined

  for (const candidate of catalog) {
    if (candidate.capabilities?.tools === false) continue
    const cand = parseModelIdentity(candidate.model)
    if (!cand.slug || cand.isNonAgentUtility) continue
    if (cand.namespace !== parent.namespace) continue
    if (cand.family !== parent.family) continue
    if (candidate.model.toLowerCase() === parentModel.toLowerCase()) continue

    // Strict generation guard: never downgrade a modern generation (e.g. 6.2) to an older generation (e.g. 5.x / 4.x).
    if (parent.version.length > 0) {
      if (cand.version.length === 0) continue
      if (cand.version[0] !== parent.version[0]) continue
      if (compareModelVersion(cand.version, parent.version) < 0) continue
    }

    const isReasonerChatPair = tier === 'fast'
      && parent.family === 'deepseek'
      && parentHasReasoner
      && cand.tokens.includes('chat')
    const matchesTargetTier = tier === 'fast'
      ? (cand.tierClass === 'fast' || isReasonerChatPair)
      : cand.tierClass === 'balanced'
    if (!matchesTargetTier) continue

    let score = 0
    // Prefer exact variant stem overlap (e.g. `gpt-6.2-astra` -> `gpt-6.2-astra-mini` over `gpt-6.2-mini`).
    for (const token of cand.variantTokens) {
      if (parentVariantSet.has(token)) score += 20
    }
    if (parent.version.length > 0 && compareModelVersion(cand.version, parent.version) === 0) {
      score += 12
    } else if (cand.version.length > 0) {
      score += cand.version[0]! * 2 + (cand.version[1] ?? 0)
    }
    // Prefer standard fast siblings (`mini`/`flash`/`haiku`/`lite`/`air`/`turbo`) slightly ahead of `nano` when both exist.
    if (tier === 'fast') {
      score += cand.tokens.includes('nano') ? 4 : 8
    } else {
      score += 8
    }

    if (!best || score > best.score) {
      best = { candidate, score }
    }
  }

  return best?.candidate
}

/**
 * Zero-hardcoded-ID subagent model resolver (`SPEC-12`).
 *
 * Resolution order:
 * 1. Explicit `spawn_agent({ model })` or `.fluxagent/agents/<id>.md` frontmatter `model`.
 * 2. User/profile configured `subAgentModels` role or tier pointer (`explorer`, `fast`, `balanced`, `deep`).
 * 3. Live discovered `availablePresets` sibling on the active connection matching the same
 *    namespace, vendor family, and `>=` numeric generation (never downgrading across generations
 *    and never inventing unverified model strings).
 * 4. Default inheritance of `parentModel` (`inheritedParentModel: true`), preserving 100%
 *    parent KV-cache prefix reuse while adapting role `thinking` effort.
 */
export function resolveSubAgentModel(input: ResolveSubAgentModelInput): ResolvedSubAgentModel {
  const parentModel = input.parentModel.trim()
  const catalog = normalizeCatalogPresets(input.availablePresets)
  const explicitModel = input.explicitModel?.trim() || input.definition.model?.trim()
  const tier: SubAgentModelTier = input.explicitModelTier && VALID_MODEL_TIERS.has(input.explicitModelTier)
    ? input.explicitModelTier
    : input.definition.modelTier && VALID_MODEL_TIERS.has(input.definition.modelTier)
      ? input.definition.modelTier
      : 'inherit'

  if (explicitModel) {
    return withCatalogMetadata(explicitModel, tier, parentModel, catalog)
  }

  const configuredModel = pickConfiguredSubAgentModel(input.subAgentModels, input.definition.id, tier)
  if (configuredModel) {
    return withCatalogMetadata(configuredModel, tier, parentModel, catalog)
  }

  if (tier === 'inherit' || tier === 'deep' || !parentModel) {
    return { model: parentModel, tier, inheritedParentModel: true }
  }

  const sibling = selectCatalogSiblingForTier(parentModel, tier, catalog)
  if (sibling) {
    return withCatalogMetadata(sibling.model, tier, parentModel, catalog)
  }

  return { model: parentModel, tier, inheritedParentModel: true }
}

/** Workspace-scoped role discovery. No model requests or tool execution. */
const builtinResearchAgent: LoadedAgent = {
  id: 'research', label: 'Researcher', source: 'builtin',
  description: 'Investigate a focused question using primary evidence and report uncertainty.',
  systemPrompt: 'Research the exact requested subject. Use primary sources and preserve its exact name. Read source text before making factual claims. Missing text in a truncated result, failed retrieval or a 404 does not prove nonexistence. Use source pagination to inspect omitted content. Return findings, sources and remaining uncertainty. Use the current environment date. Do not substitute a similarly named subject.',
  maxTurns: 16, maxParallel: 4, maxOutputTokens: 4096,
}
const registeredAgents = new Map<string, LoadedAgent>([
  ['research', builtinResearchAgent],
  ['default', { ...builtinResearchAgent, id: 'default', label: 'General Assistant', description: 'Handle a delegated task with the inherited runtime and tools.', systemPrompt: 'Complete the delegated objective using the available tools. Verify the result and return an accurate handoff.' }],
  ['worker', { ...builtinResearchAgent, id: 'worker', label: 'Worker', description: 'Implement and verify a focused change.', systemPrompt: 'Own the delegated implementation. Inspect existing work, make scoped changes, run appropriate checks and return files changed, verification and unresolved work. Coordinate shared resources.' }],
  ['explorer', {
    ...builtinResearchAgent,
    id: 'explorer',
    label: 'Explorer',
    description: 'Trace code paths and collect evidence.',
    systemPrompt: 'Investigate the delegated code question. Cite source paths and exact behavior; preserve uncertainty and return a concise map of findings.',
    modelTier: 'fast',
    thinking: 'disabled',
  }],
  ['reviewer', {
    ...builtinResearchAgent,
    id: 'reviewer',
    label: 'Reviewer',
    description: 'Review code and diffs for concrete bugs, security risks, and regressions with exact line citations.',
    systemPrompt: 'Audit the requested files or changes for concrete bugs, security vulnerabilities, concurrency hazards, and behavioral regressions. Read source context before making any claim. Cite exact file paths and 1-based line numbers for every finding, state severity and reproduction reasoning, and never pad output with unverified speculation or style nitpicks.',
    allowedTools: ['read_file', 'search_content', 'search_files', 'list_directory', 'code_navigation', 'repo_map'],
    modelTier: 'balanced',
    thinking: 'high',
  }],
  ['verifier', {
    ...builtinResearchAgent,
    id: 'verifier',
    label: 'Verifier',
    description: 'Execute targeted build, typecheck, and test commands and report exact exit codes and failure locations.',
    systemPrompt: 'Run targeted build, typecheck, and test commands for the delegated scope without modifying source files. Report exact commands executed, exit codes, pass/fail counts, and precise file:line failure locations.',
    allowedTools: ['run_command', 'read_terminal', 'read_tool_result', 'discover_tests', 'read_file', 'search_content', 'search_files', 'list_directory', 'code_navigation'],
    modelTier: 'fast',
    thinking: 'disabled',
  }],
])

export const BUILTIN_AGENT_IDS: ReadonlySet<string> = new Set(['research', 'default', 'worker', 'explorer', 'reviewer', 'verifier'])

export class SubAgentRegistry {
  private workspaceAgents = new Map<string, LoadedAgent>()

  reload(workspacePath: string): void {
    this.workspaceAgents = new Map(
      loadAgentsFromDir(workspacePath)
        .filter(agent => !BUILTIN_AGENT_IDS.has(agent.id))
        .map(agent => {
          const sourceText = agent.rawContent
            ?? (agent.filePath && existsSync(agent.filePath) ? readFileSync(agent.filePath, 'utf8') : undefined)
          const parsed = parseFrontmatterModelMetadata(sourceText)
          const enriched: LoadedAgent = {
            ...agent,
            ...(parsed.modelTier && !agent.modelTier ? { modelTier: parsed.modelTier } : {}),
            ...(parsed.model && !agent.model ? { model: parsed.model } : {}),
          }
          return [enriched.id, enriched]
        }),
    )
  }

  get(type: string): SubAgentDefinition | undefined {
    if (BUILTIN_AGENT_IDS.has(type)) return registeredAgents.get(type)
    return this.workspaceAgents.get(type) ?? registeredAgents.get(type)
  }

  definitions(): SubAgentDefinition[] {
    return [...new Map([...registeredAgents, ...this.workspaceAgents]).values()]
  }
}
/**
 * 从 .fluxagent/agents/ 加载独立的工作区注册表。
 */
export function loadDynamicAgents(workspacePath: string): SubAgentRegistry {
  const registry = new SubAgentRegistry()
  registry.reload(workspacePath)
  return registry
}
export function registerAgent(def: SubAgentDefinition, skillRuntime?: SkillRuntime): void {
  const loaded = def as LoadedAgent
  registeredAgents.set(def.id, loaded)

  // 自动注册代理关联的 skills
  if (loaded.skills && loaded.skills.length > 0 && skillRuntime) {
    const agentSkills: LoadedSkill[] = loaded.skills.map(skillId => ({
      id: skillId,
      name: skillId,
      command: `/${skillId}`,
      description: `Skill registered by agent: ${def.id}`,
      category: 'custom' as const,
      systemPrompt: '',
      source: 'system' as const,
      filePath: `[agent:${def.id}]`,
      rawContent: '',
    }))
    skillRuntime.registerSkills(agentSkills)
  }
}

/**
 * 获取单个代理定义。
 */
export function getSubAgentDefinition(type: string, registry?: SubAgentRegistry): SubAgentDefinition | undefined {
  return registry ? registry.get(type) : registeredAgents.get(type)
}

/**
 * 获取所有已注册和工作区代理定义，工作区定义优先。
 */
export function getAllAgentDefinitions(registry?: SubAgentRegistry): SubAgentDefinition[] {
  return registry ? registry.definitions() : [...registeredAgents.values()]
}

/**
 * 获取所有可用的 agent type ID 列表
 */
export function getAvailableAgentTypes(registry?: SubAgentRegistry): string[] {
  return getAllAgentDefinitions(registry).map(d => d.id)
}

/**
 * 将所有动态代理关联的 skills 同步到 SkillRuntime
 * 在 SkillRuntime 初始化后调用一次即可
 */
export function syncAgentSkills(skillRuntime: SkillRuntime, definitions = getAllAgentDefinitions()): void {
  for (const definition of definitions) {
    const agent = definition as LoadedAgent
    const loaded = agent as LoadedAgent
    if (!loaded.skills || loaded.skills.length === 0) continue

    const agentSkills: LoadedSkill[] = loaded.skills.map(skillId => ({
      id: skillId,
      name: skillId,
      command: `/${skillId}`,
      description: `Skill registered by agent: ${agent.id}`,
      category: 'custom' as const,
      systemPrompt: '',
      source: 'system' as const,
      filePath: `[agent:${agent.id}]`,
      rawContent: '',
    }))
    skillRuntime.registerSkills(agentSkills)
  }
}
