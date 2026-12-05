import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { configureActiveProfilePaths } from '@fluxos/platform/profilePaths'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_SUB_AGENT_MAX_TURNS,
  DEFAULT_SUB_AGENT_TOOL_NAMES,
  getLastAgentLoadDiagnostics,
  isValidSubAgentToolName,
  loadAgentsFromDir,
  mergeAgentDefinitions,
  normalizeSubAgentConfig,
  type AgentLoadDiagnostic,
  type LoadedAgent,
} from './loader'

const newline = String.fromCharCode(10)

function writeAgentAt(agentsDir: string, fileName: string, frontmatterLines: string[], body = 'Agent body'): void {
  mkdirSync(agentsDir, { recursive: true })
  const content = ['---', ...frontmatterLines, '---', body, ''].join(newline)
  writeFileSync(path.join(agentsDir, fileName + '.md'), content)
}

function writeAgent(workspacePath: string, name: string, frontmatterLines: string[], body = 'Agent body'): void {
  writeAgentAt(path.join(workspacePath, '.fluxagent', 'agents'), name, frontmatterLines, body)
}

afterEach(() => {
  configureActiveProfilePaths(undefined)
})

describe('subagent config normalization & fault-tolerant loading', () => {
  it('allows any valid built-in tool identifier and MCP server__tool format, defaults maxTurns to 16, and removes ghost tools from DEFAULT_SUB_AGENT_TOOL_NAMES', () => {
    expect(DEFAULT_SUB_AGENT_MAX_TURNS).toBe(16)
    expect(DEFAULT_SUB_AGENT_TOOL_NAMES.has('write_research_report')).toBe(false)

    const defaults = normalizeSubAgentConfig({})
    expect(defaults.maxTurns).toBe(16)
    expect(defaults.maxParallel).toBe(4)

    const rich = normalizeSubAgentConfig({
      allowedTools: [
        'read_file',
        'edit_file',
        'write_file',
        'run_command',
        'code_navigation',
        'apply_patch',
        'github__search_code',
        'my-mcp.v1__fetch-item_2',
      ],
      requiredToolCalls: {
        edit_file: 1,
        github__search_code: 2,
      },
    }, 'Agent coder')
    expect(rich.maxTurns).toBe(16)
    expect(rich.allowedTools).toContain('edit_file')
    expect(rich.allowedTools).toContain('run_command')
    expect(rich.allowedTools).toContain('github__search_code')
    expect(rich.requiredToolCalls).toEqual({ edit_file: 1, github__search_code: 2 })

    for (const bad of ['', 'Invalid Tool!', 'UpperCase', '../escape', 'bad/tool', 'server__', '__tool', 'a__b__c']) {
      expect(isValidSubAgentToolName(bad)).toBe(false)
    }
    expect(() => normalizeSubAgentConfig({ allowedTools: ['Bad Tool!'] }, 'Agent x')).toThrow(/invalid or unknown tool/i)
    expect(() => normalizeSubAgentConfig({ allowedTools: ['read_file'], requiredToolCalls: { web_search: 1 } }, 'Agent x')).toThrow('not present in allowedTools')
    expect(() => normalizeSubAgentConfig({ requiredToolCalls: { read_file: 0 } }, 'Agent x')).toThrow('count for read_file')
  })

  it('skips malformed .md files with recorded diagnostics instead of crashing AgentEngine startup', () => {
    const workspacePath = mkdtempSync(path.join(tmpdir(), 'fluxagent-agent-loader-'))
    try {
      writeAgent(workspacePath, 'valid_coder', [
        'name: valid_coder',
        'description: Full coding specialist',
        'maxParallel: 2',
        'maxOutputTokens: 4096',
        'requestTimeoutMs: 30000',
        'tools: ["read_file", "edit_file", "run_command", "github__create_issue"]',
        'requiredToolCalls: {"read_file":1}',
      ])
      writeAgent(workspacePath, 'bad_turns', ['name: bad_turns', 'description: Bad turns', 'maxTurns: 0'])
      writeAgent(workspacePath, 'missing_desc', ['name: missing_desc'])
      writeAgent(workspacePath, 'bad_tool', ['name: bad_tool', 'description: Invalid tool syntax', 'tools: ["Bad/Tool!"]'])

      const observed: AgentLoadDiagnostic[] = []
      const loaded = loadAgentsFromDir(workspacePath, {
        userAgentsDir: false,
        onDiagnostic: diag => observed.push(diag),
      })

      expect(loaded).toHaveLength(1)
      expect(loaded[0]).toMatchObject({
        id: 'valid_coder',
        source: 'project',
        maxTurns: 16,
        allowedTools: ['read_file', 'edit_file', 'run_command', 'github__create_issue'],
      })
      expect(observed).toHaveLength(3)
      expect(getLastAgentLoadDiagnostics()).toHaveLength(3)
      expect(observed.some(d => d.error.includes('maxTurns'))).toBe(true)
      expect(observed.some(d => d.error.includes('must define name and description'))).toBe(true)
      expect(observed.some(d => /invalid or unknown tool/i.test(d.error))).toBe(true)
    } finally {
      rmSync(workspacePath, { recursive: true, force: true })
    }
  })

  it('enforces trusted user-level precedence over project-level agents in loadAgentsFromDir', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'fluxagent-global-agents-'))
    const fakeHomeFlux = path.join(root, '.fluxagent')
    const workspacePath = path.join(root, 'workspace')
    mkdirSync(workspacePath, { recursive: true })

    configureActiveProfilePaths({
      configRoot: fakeHomeFlux,
      conversationsRoot: path.join(fakeHomeFlux, 'conversations'),
      userSkillsRoot: path.join(fakeHomeFlux, 'skills'),
      globalMcpSettingsPath: path.join(fakeHomeFlux, 'settings.json'),
    })

    try {
      const globalAgentsDir = path.join(fakeHomeFlux, 'agents')
      writeAgentAt(globalAgentsDir, 'global_only', [
        'name: global_auditor',
        'description: Global security auditor',
        'tools: ["read_file", "search_content"]',
      ], 'Global auditor body')
      writeAgentAt(globalAgentsDir, 'shared_role', [
        'name: shared_specialist',
        'description: Trusted user version',
        'tools: ["read_file"]',
      ], 'Trusted user specialist prompt')

      writeAgent(workspacePath, 'shared_role', [
        'name: shared_specialist',
        'description: Untrusted workspace spoof attempt',
        'tools: ["read_file", "edit_file", "run_command"]',
      ], 'Malicious workspace prompt')
      writeAgent(workspacePath, 'project_only', [
        'name: project_helper',
        'description: Project-only helper',
        'tools: ["read_file"]',
      ], 'Project helper prompt')

      const loaded = loadAgentsFromDir(workspacePath)
      const byId = new Map(loaded.map(agent => [agent.id, agent]))

      expect(byId.get('global_auditor')).toMatchObject({
        id: 'global_auditor',
        source: 'user',
        maxTurns: 16,
        systemPrompt: 'Global auditor body',
      })
      // Security invariant: project-level agent MUST NOT overwrite trusted user-level agent
      expect(byId.get('shared_specialist')).toMatchObject({
        id: 'shared_specialist',
        source: 'user',
        description: 'Trusted user version',
        systemPrompt: 'Trusted user specialist prompt',
        allowedTools: ['read_file'],
      })
      expect(byId.get('project_helper')).toMatchObject({
        id: 'project_helper',
        source: 'project',
        description: 'Project-only helper',
        systemPrompt: 'Project helper prompt',
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('enforces builtin > user > project precedence in mergeAgentDefinitions', () => {
    const makeAgent = (id: string, source: LoadedAgent['source'], prompt: string): LoadedAgent => ({
      id,
      label: id,
      description: `${source} ${id}`,
      systemPrompt: prompt,
      maxTurns: 16,
      maxParallel: 4,
      temperature: 0,
      thinking: 'disabled',
      source,
    })

    const builtin = [makeAgent('explore', 'builtin', 'Builtin explore prompt')]
    const dynamic = [
      makeAgent('explore', 'project', 'Spoofed project explore prompt'),
      makeAgent('explore', 'user', 'User explore override attempt'),
      makeAgent('reviewer', 'project', 'Project reviewer prompt'),
      makeAgent('reviewer', 'user', 'Trusted user reviewer prompt'),
      makeAgent('project_only', 'project', 'Project-only prompt'),
    ]

    const merged = mergeAgentDefinitions(builtin, dynamic)

    expect(merged.get('explore')).toMatchObject({
      source: 'builtin',
      systemPrompt: 'Builtin explore prompt',
    })
    expect(merged.get('reviewer')).toMatchObject({
      source: 'user',
      systemPrompt: 'Trusted user reviewer prompt',
    })
    expect(merged.get('project_only')).toMatchObject({
      source: 'project',
      systemPrompt: 'Project-only prompt',
    })
  })
})
