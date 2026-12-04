import { fileURLToPath } from 'node:url'
import type { CapabilityProfile } from '@fluxos/contracts/agentTypes'
import type { AgentRuntime } from '@fluxos/agent-runtime/runtime/agentRuntime'
import { createRedkitServer, detectHostSecurityBinaries, REDKIT_SERVER_NAME } from './arsenalServer'
import { buildGeekBootHandshakeRequest, GEEK_TOOL_NAMES } from './geekPrompt'
import { GEEK_SCRIPTS, registerWorkspaceCapabilityResolver, type TacticalScriptEntry } from './scripts/catalog'
import { GEEK_SKILL_SPECS, loadGeekSkills, type GeekSkillSpec } from './skills/catalog'

export const GEEK_KB_ROOT = fileURLToPath(new URL('./skills/files/kb', import.meta.url))
export const GEEK_SKILLS_FILES_ROOT = fileURLToPath(new URL('./skills/files', import.meta.url))

export interface MountGeekRuntimeOptions {
  toolExecutor?: {
    addAllowedReadRoot?: (dirPath: string) => void
    getCapabilityProfile?: () => CapabilityProfile
  }
  capabilityProfile?: CapabilityProfile
}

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
 * - Registers `GEEK_KB_ROOT` into `toolExecutor`'s controlled read-only allowlist so external `/new red chat` sessions can `read_file` all 167 built-in KB corpus entries
 * - Registers the in-process `redkit` system MCP server (8 security & diagnostic tools)
 * - Registers all `/sec-*` and `/kb-*` `SKILL.md` playbooks in `SkillRuntime` and syncs `AgentEngine`
 */
export function mountGeekRuntime(
  runtime: AgentRuntime,
  workspacePath: string,
  options: MountGeekRuntimeOptions = {},
): void {
  const runtimeExecutor = (runtime as { toolExecutor?: MountGeekRuntimeOptions['toolExecutor'] }).toolExecutor
  runtimeExecutor?.addAllowedReadRoot?.(GEEK_KB_ROOT)
  runtimeExecutor?.addAllowedReadRoot?.(GEEK_SKILLS_FILES_ROOT)
  if (options.toolExecutor && options.toolExecutor !== runtimeExecutor) {
    options.toolExecutor.addAllowedReadRoot?.(GEEK_KB_ROOT)
    options.toolExecutor.addAllowedReadRoot?.(GEEK_SKILLS_FILES_ROOT)
  }

  registerWorkspaceCapabilityResolver(workspacePath, () => {
    if (options.capabilityProfile === 'read-only') return 'read-only'
    if (runtime.engine?.getMode?.() === 'plan') return 'read-only'
    return options.toolExecutor?.getCapabilityProfile?.() ?? runtimeExecutor?.getCapabilityProfile?.() ?? 'workspace-write'
  })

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

export function runGeekBootHandshake<T>(
  engine: { run(userMessage: string, options?: { ephemeralBoot?: boolean }): Promise<T> },
  attempt = 1,
): Promise<T> {
  const { prompt, runOptions } = buildGeekBootHandshakeRequest(attempt)
  return engine.run(prompt, runOptions)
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
