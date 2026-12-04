import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { AgentTurn, ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import { AgentEngine } from './agentEngine'
import { NodeToolExecutor } from '@fluxos/tools/nodeToolExecutor'
import { DefaultAgentStateProvider } from './runtime/stateProvider'

it('returns current file and search facts after compaction removes the original results', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'fluxagent-ledger-compaction-'))
  const state = new DefaultAgentStateProvider({ provider: 'custom', apiKey: '', baseUrl: '', model: '', contextWindow: 100_000, maxTokens: 4096 }, workspace)
  const executor = new NodeToolExecutor(workspace)
  const engine = new AgentEngine({ mode: 'vibe', approvalPolicy: 'full', workspacePath: workspace, gitEnabled: false }, executor, state)
  const internals = engine as unknown as {
    session: { turns: AgentTurn[]; modelSurface: unknown }
    contextCoordinator: { pendingCompactionFiles?: { files: Array<{ path: string }> } }
    executeSingleTool(call: ToolCall): Promise<ToolResult>
    collectContinuationWorkspaceSnapshot(): Promise<{ workspacePath: string }>
    generateContinuationSummary(): Promise<{ text: string; source: string }>
  }
  try {
    const history: AgentTurn[] = [{ id: 'goal', role: 'user', content: 'Inspect six files', timestamp: 1 }]
    for (let index = 0; index < 6; index++) {
      const path = `file-${index}.txt`
      writeFileSync(join(workspace, path), index === 0 ? 'UNIQUE_FACT_7319' : `Other file ${index}`)
      const call = { id: `old-read-${index}`, name: 'read_file', arguments: { path } }
      const result = await internals.executeSingleTool(call)
      expect(result.isError).toBe(false)
      history.push(
        { id: `assistant-${index}`, role: 'assistant', content: '', toolCalls: [call], timestamp: 2 + index * 2 },
        { id: `result-${index}`, role: 'tool_result', content: '', toolResults: [result], timestamp: 3 + index * 2 },
      )
    }
    const search = { id: 'old-search', name: 'search_files', arguments: { pattern: '*fresh*' } }
    expect((await internals.executeSingleTool(search)).output).not.toContain('fresh.txt')
    internals.session.turns = [...history, ...Array.from({ length: 20 }, (_, index): AgentTurn => ({
      id: `tail-${index}`, role: index % 2 ? 'assistant' : 'user', content: `step ${index}`, timestamp: index + 20,
    }))]
    vi.spyOn(internals, 'collectContinuationWorkspaceSnapshot').mockResolvedValue({ workspacePath: workspace })
    vi.spyOn(internals, 'generateContinuationSummary').mockResolvedValue({ text: 'Continue inspection.', source: 'deterministic' })
    await engine.compactContext()
    expect(internals.session.turns.some(turn => turn.id === 'result-0')).toBe(false)
    const preserved = internals.contextCoordinator.pendingCompactionFiles?.files
    expect(preserved).toHaveLength(5)
    expect(preserved?.some(file => file.path === 'file-0.txt')).toBe(false)
    expect(JSON.stringify(internals.session.modelSurface)).not.toContain('UNIQUE_FACT_7319')
    expect((await internals.executeSingleTool({ id: 'new-read', name: 'read_file', arguments: { path: 'file-0.txt' } })).output).toContain('UNIQUE_FACT_7319')

    const otherExecutor = new NodeToolExecutor(workspace)
    expect((await otherExecutor.writeFile('file-0.txt', 'EXTERNAL_CHANGE_8462')).success).toBe(true)
    expect((await otherExecutor.writeFile('fresh.txt', 'new search result')).success).toBe(true)
    expect((await internals.executeSingleTool({ id: 'changed-read', name: 'read_file', arguments: { path: 'file-0.txt' } })).output).toContain('EXTERNAL_CHANGE_8462')
    expect((await internals.executeSingleTool({ ...search, id: 'new-search' })).output).toContain('fresh.txt')
  } finally {
    engine.destroy()
    vi.restoreAllMocks()
    rmSync(workspace, { recursive: true, force: true })
  }
})

it('completes honest unverified edits in one turn without <fact_ledger_gate>, while intercepting false pass claims once', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'fluxagent-ledger-gate-'))
  const state = new DefaultAgentStateProvider(
    { provider: 'custom', apiKey: 'k', baseUrl: 'http://example.test', model: 'm', contextWindow: 100_000, maxTokens: 4096 },
    workspace,
  )
  const executor = new NodeToolExecutor(workspace)
  writeFileSync(join(workspace, 'config.json'), '{"timeout": 1000}\n')

  const engineHonest = new AgentEngine({ mode: 'vibe', approvalPolicy: 'full', workspacePath: workspace, gitEnabled: false }, executor, state)
  try {
    let honestCalls = 0
    vi.spyOn(engineHonest as any, 'prepareContextWindow').mockResolvedValue(undefined)
    vi.spyOn(engineHonest as any, 'callModel').mockImplementation(async () => {
      honestCalls += 1
      if (honestCalls === 1) {
        return {
          id: 'a-read',
          role: 'assistant',
          content: '',
          timestamp: 10,
          toolCalls: [{ id: 'tc-read', name: 'read_file', arguments: { path: 'config.json' } }],
        } as AgentTurn
      }
      if (honestCalls === 2) {
        return {
          id: 'a-edit',
          role: 'assistant',
          content: '',
          timestamp: 11,
          toolCalls: [{ id: 'tc-edit', name: 'edit_file', arguments: { path: 'config.json', old_content: '1000', new_content: '5000' } }],
        } as AgentTurn
      }
      return {
        id: 'a-final',
        role: 'assistant',
        content: 'Updated `config.json` timeout from 1000 to 5000.',
        timestamp: 12,
      } as AgentTurn
    })
    const honestTurns = await engineHonest.run('Raise timeout in config.json to 5000')
    expect(honestCalls).toBe(3)
    expect(honestTurns.some(t => t.metadata?.internalKind === 'fact_ledger_gate')).toBe(false)
  } finally {
    engineHonest.destroy()
    vi.restoreAllMocks()
  }

  const engineFalseClaim = new AgentEngine({ mode: 'vibe', approvalPolicy: 'full', workspacePath: workspace, gitEnabled: false }, executor, state)
  try {
    let claimCalls = 0
    vi.spyOn(engineFalseClaim as any, 'prepareContextWindow').mockResolvedValue(undefined)
    vi.spyOn(engineFalseClaim as any, 'callModel').mockImplementation(async () => {
      claimCalls += 1
      if (claimCalls === 1) {
        return {
          id: 'b-read',
          role: 'assistant',
          content: '',
          timestamp: 20,
          toolCalls: [{ id: 'tc-read-2', name: 'read_file', arguments: { path: 'config.json' } }],
        } as AgentTurn
      }
      if (claimCalls === 2) {
        return {
          id: 'b-edit',
          role: 'assistant',
          content: '',
          timestamp: 21,
          toolCalls: [{ id: 'tc-edit-2', name: 'edit_file', arguments: { path: 'config.json', old_content: '5000', new_content: '8000' } }],
        } as AgentTurn
      }
      if (claimCalls === 3) {
        return {
          id: 'b-false-claim',
          role: 'assistant',
          content: 'Updated `config.json` and all tests passed!',
          timestamp: 22,
        } as AgentTurn
      }
      return {
        id: 'b-honest-followup',
        role: 'assistant',
        content: 'Updated `config.json` to 8000 (no test suite was run for this configuration change).',
        timestamp: 23,
      } as AgentTurn
    })
    const claimTurns = await engineFalseClaim.run('Raise timeout in config.json to 8000')
    expect(claimCalls).toBe(4)
    expect(claimTurns.some(t => t.metadata?.internalKind === 'fact_ledger_gate')).toBe(true)
  } finally {
    engineFalseClaim.destroy()
    vi.restoreAllMocks()
    rmSync(workspace, { recursive: true, force: true })
  }
})
