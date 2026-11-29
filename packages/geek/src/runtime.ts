import type { AgentRuntime } from '@fluxos/agent-runtime/runtime/agentRuntime'
import { createRedkitServer, detectHostSecurityBinaries, REDKIT_SERVER_NAME } from './arsenalServer'
import { GEEK_TOOL_NAMES } from './geekPrompt'
import { GEEK_SCRIPTS, type TacticalScriptEntry } from './scripts/catalog'
import { GEEK_SKILL_SPECS, loadGeekSkills, type GeekSkillSpec } from './skills/catalog'

export interface GeekArsenalSummary {
  codename: string
  kernelModule: string
  tools: readonly string[]
  scripts: readonly TacticalScriptEntry[]
  skills: readonly GeekSkillSpec[]
  hostBinaries: { available: string[]; missing: string[] }
}

/**
 * Mounts the `@fluxos/geek` kernel capabilities onto an active `AgentRuntime`:
 * - Registers the in-process `redkit` system MCP server (8 security & diagnostic tools)
 * - Registers all 8 `/sec-*` `SKILL.md` playbooks in `SkillRuntime` and syncs `AgentEngine`
 */
export function mountGeekRuntime(runtime: AgentRuntime, workspacePath: string): void {
  runtime.mcpClient.registerLocalServer(createRedkitServer(workspacePath))
  const geekSkills = loadGeekSkills()
  runtime.skillRuntime.registerSkills(geekSkills)
  runtime.engine.setEnabledSkills(
    runtime.skillRuntime.getAll().map(skill => ({
      id: skill.id,
      name: skill.name,
      command: skill.command,
      description: skill.description,
      systemPrompt: skill.systemPrompt,
      capabilities: (skill as { capabilities?: { can?: string[]; cannot?: string[] } }).capabilities,
      principles: (skill as { principles?: string[] }).principles,
    })),
  )
}

export function isGeekRuntimeMounted(runtime: AgentRuntime): boolean {
  return runtime.mcpClient.getConnection(REDKIT_SERVER_NAME)?.status === 'connected'
}

export function getGeekArsenalSummary(): GeekArsenalSummary {
  return {
    codename: 'RED CHAT // GEEK KERNEL',
    kernelModule: '@fluxos/geek',
    tools: GEEK_TOOL_NAMES,
    scripts: GEEK_SCRIPTS,
    skills: GEEK_SKILL_SPECS,
    hostBinaries: detectHostSecurityBinaries(),
  }
}
