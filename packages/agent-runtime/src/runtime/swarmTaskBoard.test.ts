import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeToolExecutor } from '@fluxos/tools/nodeToolExecutor'
import { createAgentRuntime, type AgentRuntime } from './agentRuntime'
import { MAX_RESIDENT_IDLE_CHILDREN } from './childAgentController'
import { getSubAgentDefinition, loadDynamicAgents, resolveSubAgentModel } from '../subAgentRegistry'
import {
  DEFAULT_SWARM_LEASE_DURATION_MS,
  MAX_SWARM_BOARD_BRIEFING_CHARS,
  SwarmTaskBoard,
} from './swarmTaskBoard'

const tempDirs: string[] = []
const runtimes: AgentRuntime[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const rt of runtimes.splice(0)) await rt.destroy()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function initGitRepo(): string {
  const repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'flux-swarm-wt-')))
  tempDirs.push(repo)
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'SwarmTest'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'swarm@example.com'], { cwd: repo })
  writeFileSync(join(repo, 'shared.ts'), 'export const owner = "parent"\n')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: repo })
  return repo
}

describe('SwarmTaskBoard, Heterogeneous Model Routing, Worktree Isolation & Child LRU Residency', () => {
  it('enforces DAG blockedBy readiness, rejects dependency cycles, and guarantees single-winner atomic task claiming', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flux-swarm-board-'))
    tempDirs.push(dir)
    const storagePath = join(dir, 'board.json')
    const board = new SwarmTaskBoard({ storagePath, maxPeerMessages: 3 })

    board.addTasks([
      { id: 'schema', title: 'Define schema' },
      { id: 'auth', title: 'Build auth middleware' },
      { id: 'api', title: 'Wire API endpoints', blockedBy: ['schema', 'auth'] },
      { id: 'e2e', title: 'Run E2E verification', blockedBy: ['api'] },
    ])

    // Self-dependency and cycles are rejected without corrupting existing tasks
    expect(() => board.addTask({ id: 'self', title: 'Self', blockedBy: ['self'] })).toThrow(/cannot depend on itself/)
    expect(() =>
      board.addTasks([
        { id: 'cycle-a', title: 'Cycle A', blockedBy: ['cycle-b'] },
        { id: 'cycle-b', title: 'Cycle B', blockedBy: ['cycle-a'] },
      ]),
    ).toThrow(/cycle/i)
    expect(board.listTasks().map(t => t.id)).toEqual(['schema', 'auth', 'api', 'e2e'])

    // 8 workers concurrently race to claim the 2 ready root tasks
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, idx) => board.claimNextReadyTask(`worker-${idx}`)),
    )
    const winners = claims.filter((item): item is NonNullable<typeof item> => item !== null)
    expect(winners).toHaveLength(2)
    expect(new Set(winners.map(w => w.id))).toEqual(new Set(['schema', 'auth']))
    expect(new Set(winners.map(w => w.ownerAgentId)).size).toBe(2)

    // Completing only 'schema' leaves 'api' blocked by 'auth'
    const schemaWinner = winners.find(w => w.id === 'schema')!
    const authWinner = winners.find(w => w.id === 'auth')!
    await board.completeTask('schema', schemaWinner.ownerAgentId!, ['packages/contracts/schema.ts'])
    expect(await board.claimNextReadyTask('worker-next')).toBeNull()

    // Completing 'auth' unblocks 'api'
    await board.completeTask('auth', authWinner.ownerAgentId!, ['packages/auth/middleware.ts'])
    const apiClaim = await board.claimNextReadyTask('worker-api')
    expect(apiClaim?.id).toBe('api')

    // Reloading from disk preserves state and enforces bounded peer messages
    const reloaded = new SwarmTaskBoard({ storagePath, maxPeerMessages: 3 })
    expect(reloaded.getTask('api')?.status).toBe('in_progress')
    await reloaded.sendSiblingMessage({ fromAgentId: 'a1', toName: 'reviewer', content: 'msg 1' })
    await reloaded.sendSiblingMessage({ fromAgentId: 'a1', toName: 'reviewer', content: 'msg 2' })
    await reloaded.sendSiblingMessage({ fromAgentId: 'a2', toName: 'reviewer', content: 'msg 3' })
    await expect(
      reloaded.sendSiblingMessage({ fromAgentId: 'a2', toName: 'reviewer', content: 'msg 4 overflow' }),
    ).rejects.toThrow(/limit/)
    expect(reloaded.listPeerMessagesFor('reviewer')).toHaveLength(3)
  })

  it('routes explorer via configured subAgentModels while inheriting parentModel by default', () => {
    const explorer = getSubAgentDefinition('explorer')!
    const worker = getSubAgentDefinition('worker')!
    expect(explorer.modelTier).toBe('fast')

    // Without subAgentModels override, inherits parentModel safely
    expect(
      resolveSubAgentModel({
        definition: explorer,
        parentProvider: 'openai',
        parentModel: 'gpt-6.2-astra',
      }),
    ).toEqual({ model: 'gpt-6.2-astra', tier: 'fast', inheritedParentModel: true })

    // With configured subAgentModels.fast, explorer uses configured model while worker inherits parent
    expect(
      resolveSubAgentModel({
        definition: explorer,
        parentProvider: 'deepseek',
        parentModel: 'deepseek-v5-pro',
        subAgentModels: { fast: 'deepseek-v5-flash' },
        availablePresets: ['deepseek-v5-pro', 'deepseek-v5-flash'],
      }),
    ).toEqual({ model: 'deepseek-v5-flash', tier: 'fast', inheritedParentModel: false })

    expect(
      resolveSubAgentModel({
        definition: worker,
        parentProvider: 'deepseek',
        parentModel: 'deepseek-v5-pro',
        subAgentModels: { fast: 'deepseek-v5-flash' },
        availablePresets: ['deepseek-v5-pro', 'deepseek-v5-flash'],
      }),
    ).toEqual({ model: 'deepseek-v5-pro', tier: 'inherit', inheritedParentModel: true })

    // Without subAgentModels, availablePresets alone does not guess model tiers from token names
    expect(
      resolveSubAgentModel({
        definition: explorer,
        parentProvider: 'anthropic',
        parentModel: 'claude-opus-5-5',
        availablePresets: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'],
      }),
    ).toEqual({ model: 'claude-opus-5-5', tier: 'fast', inheritedParentModel: true })

    // Dynamic .fluxagent/agents/*.md frontmatter model_tier parsing
    const ws = mkdtempSync(join(tmpdir(), 'flux-agent-fm-'))
    tempDirs.push(ws)
    mkdirSync(join(ws, '.fluxagent', 'agents'), { recursive: true })
    writeFileSync(
      join(ws, '.fluxagent', 'agents', 'fast-linter.md'),
      '---\nname: fast-linter\ndescription: Quick lint check\nmodel_tier: fast\n---\nInspect lint issues quickly.\n',
    )
    const registry = loadDynamicAgents(ws)
    expect(registry.get('fast-linter')?.modelTier).toBe('fast')
  })

  it('isolates 2 concurrent worktree subagents editing the same file and auto-removes clean worktrees', { timeout: 20_000 }, async () => {
    const repo = initGitRepo()
    const runtime = createAgentRuntime({
      workspacePath: repo,
      workspaceName: 'swarm-repo',
      runtimeStoragePath: mkdtempSync(join(tmpdir(), 'flux-swarm-rt-')),
      conversationId: 'swarm-parent',
      connectMcp: false,
      approvalPolicy: 'full',
      config: {
        provider: 'deepseek',
        apiKey: 'fixture',
        baseUrl: 'http://deepseek.fixture/v1',
        model: 'deepseek-v5-pro',
        subAgentModels: { fast: 'deepseek-v5-flash' },
        contextWindow: 128_000,
        maxTokens: 4096,
        gitEnabled: false,
      },
    })
    runtimes.push(runtime)
    runtime.engine.setAvailableModelPresets(['deepseek-v5-pro', 'deepseek-v5-flash'])
    ;(runtime.engine as any).workExecution.startRun('swarm-run', 'Parallel worktrees', Date.now())

    const observedModelsByConv = new Map<string, string>()
    const callCounts = new Map<string, number>()

    vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, headers, body, onLine) => {
      const convId = headers['x-fluxagent-conversation-id'] || 'unknown'
      const req = JSON.parse(body) as { model: string; messages: unknown[] }
      observedModelsByConv.set(convId, req.model)
      const count = (callCounts.get(convId) || 0) + 1
      callCounts.set(convId, count)

      const msgText = JSON.stringify(req.messages)
      let delta: Record<string, unknown>
      if (msgText.includes('WORKER_ALPHA')) {
        delta = count === 1
          ? { tool_calls: [{ index: 0, id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"shared.ts"}' } }] }
          : count === 2
            ? { tool_calls: [{ index: 0, id: 'e1', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'shared.ts', old_content: 'owner = "parent"', new_content: 'owner = "alpha"' }) } }] }
            : { content: 'Alpha finished isolated edit.' }
      } else if (msgText.includes('WORKER_BETA')) {
        delta = count === 1
          ? { tool_calls: [{ index: 0, id: 'r2', type: 'function', function: { name: 'read_file', arguments: '{"path":"shared.ts"}' } }] }
          : count === 2
            ? { tool_calls: [{ index: 0, id: 'e2', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'shared.ts', old_content: 'owner = "parent"', new_content: 'owner = "beta"' }) } }] }
            : { content: 'Beta finished isolated edit.' }
      } else {
        // Explorer read-only clean worktree
        delta = count === 1
          ? { tool_calls: [{ index: 0, id: 're', type: 'function', function: { name: 'read_file', arguments: '{"path":"shared.ts"}' } }] }
          : { content: 'Explorer inspected shared.ts cleanly.' }
      }
      const hasTools = 'tool_calls' in delta
      onLine(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: hasTools ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}`)
      onLine('data: [DONE]')
      return { success: true, data: '' }
    })

    const engine = runtime.engine as any
    const [rAlpha, rBeta, rExplorer] = await Promise.all([
      engine.dispatchTool('spawn_agent', { name: 'alpha', agent_type: 'worker', isolation: 'worktree', objective: 'WORKER_ALPHA edit shared.ts' }),
      engine.dispatchTool('spawn_agent', { name: 'beta', agent_type: 'worker', isolation: 'worktree', objective: 'WORKER_BETA edit shared.ts' }),
      engine.dispatchTool('spawn_agent', { name: 'scout', agent_type: 'explorer', isolation: 'worktree', objective: 'CLEAN_EXPLORER inspect shared.ts' }),
    ])

    const idAlpha = String(rAlpha).match(/Agent ID: ([\w-]+)/)![1]!
    const idBeta = String(rBeta).match(/Agent ID: ([\w-]+)/)![1]!
    const idScout = String(rExplorer).match(/Agent ID: ([\w-]+)/)![1]!

    // Capture scout's initial worktreePath before completion auto-cleans it
    const controller = runtime.engine.getChildAgentController()!
    await engine.dispatchTool('wait_agents', { agent_ids: [idAlpha, idBeta, idScout], mode: 'all', timeout_ms: 10_000 })

    // Configured subAgentModels routing: workers inherited deepseek-v5-pro; explorer selected configured deepseek-v5-flash
    expect(observedModelsByConv.get(idAlpha)).toBe('deepseek-v5-pro')
    expect(observedModelsByConv.get(idBeta)).toBe('deepseek-v5-pro')
    expect(observedModelsByConv.get(idScout)).toBe('deepseek-v5-flash')

    // Parent workspace shared.ts is completely untouched, while Alpha & Beta each have isolated edits
    expect(readFileSync(join(repo, 'shared.ts'), 'utf8')).toBe('export const owner = "parent"\n')
    const snapAlpha = controller.get(idAlpha, 'swarm-parent')
    const snapBeta = controller.get(idBeta, 'swarm-parent')
    const snapScout = controller.get(idScout, 'swarm-parent')

    expect(snapAlpha.worktreePath).toBeTruthy()
    expect(snapBeta.worktreePath).toBeTruthy()
    expect(snapAlpha.worktreePath).not.toBe(snapBeta.worktreePath)
    expect(readFileSync(join(snapAlpha.worktreePath!, 'shared.ts'), 'utf8')).toBe('export const owner = "alpha"\n')
    expect(readFileSync(join(snapBeta.worktreePath!, 'shared.ts'), 'utf8')).toBe('export const owner = "beta"\n')
    expect(snapAlpha.finalText).toContain('<worktree_isolation')
    expect(snapBeta.finalText).toContain('<worktree_isolation')

    // Clean explorer worktree was automatically removed on completion!
    expect(snapScout.worktreePath).toBeUndefined()

    tempDirs.push(snapAlpha.worktreePath!, snapBeta.worktreePath!)
  })

  it('evicts oldest idle child runtimes beyond MAX_RESIDENT_IDLE_CHILDREN=4 and transparently rehydrates on followup_agent', async () => {
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'flux-lru-children-')))
    tempDirs.push(ws)
    const runtime = createAgentRuntime({
      workspacePath: ws,
      workspaceName: 'lru-test',
      conversationId: 'lru-root',
      connectMcp: false,
      approvalPolicy: 'full',
      config: {
        provider: 'custom',
        apiKey: 'fixture',
        baseUrl: 'http://fixture.invalid/v1',
        model: 'test-model',
        contextWindow: 100_000,
        maxTokens: 4096,
        gitEnabled: false,
      },
    })
    runtimes.push(runtime)
    const engine = runtime.engine as any
    engine.workExecution.startRun('lru-run', 'Spawn 6 sequential children', Date.now())
    engine.setSubAgentBudget({ maxTotalPerRun: 20, maxParallelPerSession: 6 })

    const followupPrompts: string[] = []
    vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, _headers, body, onLine) => {
      const req = JSON.parse(body) as { messages: Array<{ role: string; content: string }> }
      const serialized = JSON.stringify(req.messages)
      if (serialized.includes('REHYDRATE_CHECK')) {
        followupPrompts.push(serialized)
      }
      const reply = serialized.includes('REHYDRATE_CHECK')
        ? 'Rehydrated child-1 remembers SECRET_TOKEN_1.'
        : serialized.includes('child-1')
          ? 'Initial run of child-1 produced SECRET_TOKEN_1.'
          : 'Completed child task.'
      onLine(`data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }], usage: { prompt_tokens: 15, completion_tokens: 8 } })}`)
      onLine('data: [DONE]')
      return { success: true, data: '' }
    })

    const childIds: string[] = []
    for (let i = 1; i <= 6; i += 1) {
      const receipt = await engine.dispatchTool('spawn_agent', {
        name: `child-${i}`,
        agent_type: 'worker',
        capability_mode: 'read_only',
        objective: `Task for child-${i}`,
      })
      const id = String(receipt).match(/Agent ID: ([\w-]+)/)![1]!
      await engine.dispatchTool('wait_agents', { agent_ids: [id], mode: 'all', timeout_ms: 5_000 })
      childIds.push(id)
    }

    const controller = runtime.engine.getChildAgentController()!
    expect(controller.getResidentChildCount()).toBe(MAX_RESIDENT_IDLE_CHILDREN)
    // Oldest two (child-1, child-2) were evicted from live memory; newest four (child-3..6) remain resident
    expect(controller.isResident(childIds[0]!)).toBe(false)
    expect(controller.isResident(childIds[1]!)).toBe(false)
    expect(controller.isResident(childIds[5]!)).toBe(true)

    // read_agent still reads evicted child-1's transcript seamlessly
    const readDetail = JSON.parse(String(await engine.dispatchTool('read_agent', { agent_id: childIds[0]! })))
    expect(readDetail.agent.name).toBe('child-1')

    // followup_agent transparently rehydrates child-1 with its Turn 1 history and re-evicts oldest idle!
    const followupReceipt = engine.followupChildAgent(childIds[0]!, 'REHYDRATE_CHECK: confirm previous token')
    const execId = followupReceipt.match(/Execution ID: ([\w-]+)/)![1]!
    await runtime.subAgentTaskManager.waitForTasks({ agentIds: [execId], mode: 'all', timeoutMs: 5_000 })

    expect(followupPrompts).toHaveLength(1)
    expect(followupPrompts[0]).toContain('SECRET_TOKEN_1')
    expect(controller.get(childIds[0]!, 'lru-root').finalText).toContain('Rehydrated child-1 remembers SECRET_TOKEN_1')
    expect(controller.getResidentChildCount()).toBeLessThanOrEqual(MAX_RESIDENT_IDLE_CHILDREN)
  })
})

describe('SwarmTaskBoard Deterministic DAG, Leases, Waves & Cursor Mailbox', () => {
  it('atomically commits createTasksBatch DAGs, computes deterministic topological waves, and rejects cycles with zero partial commits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flux-swarm-spec11-'))
    tempDirs.push(dir)
    const storagePath = join(dir, 'board.json')
    const board = new SwarmTaskBoard({ storagePath })

    const created = await board.createTasksBatch([
      { id: 'types', title: 'Author wire types', role: 'worker', mode: 'workspace-write' },
      { id: 'audit', title: 'Audit call sites', role: 'explorer', mode: 'read-only' },
      { id: 'board', title: 'Upgrade board', blockedBy: ['types'], role: 'worker', mode: 'workspace-write' },
      { id: 'coord', title: 'Build coordinator', blockedBy: ['types', 'audit'], role: 'worker', mode: 'workspace-write' },
      { id: 'verify', title: 'Verify all suites', blockedBy: ['board', 'coord'], role: 'explorer', mode: 'read-only' },
    ])

    expect(created).toHaveLength(5)
    expect(created.every(t => t.attemptCount === 0 && t.status === 'pending')).toBe(true)
    expect(board.computeTopologicalWaves()).toEqual([
      { index: 0, taskIds: ['types', 'audit'] },
      { index: 1, taskIds: ['board', 'coord'] },
      { index: 2, taskIds: ['verify'] },
    ])

    // 3-node cycle in batch rejects atomically without adding valid tasks from the same batch
    await expect(
      board.createTasksBatch([
        { id: 'valid-orphan', title: 'Should roll back on cycle' },
        { id: 'c1', title: 'Cycle 1', blockedBy: ['c3'] },
        { id: 'c2', title: 'Cycle 2', blockedBy: ['c1'] },
        { id: 'c3', title: 'Cycle 3', blockedBy: ['c2'] },
      ]),
    ).rejects.toThrow(/cycle/i)
    expect(board.getTask('valid-orphan')).toBeUndefined()
    expect(board.listTasks()).toHaveLength(5)

    // Duplicate IDs and unknown dependencies also reject atomically
    await expect(
      board.createTasksBatch([
        { id: 'dup', title: 'First' },
        { id: 'dup', title: 'Second' },
      ]),
    ).rejects.toThrow(/duplicate/i)
    await expect(
      board.createTasksBatch([
        { id: 'ok-1', title: 'Valid sibling' },
        { id: 'missing-ref', title: 'Broken ref', blockedBy: ['nonexistent-task'] },
      ]),
    ).rejects.toThrow(/unknown dependency/i)
    expect(board.getTask('ok-1')).toBeUndefined()
  })

  it('enforces lease TTLs, supports renewTaskLease, reclaims zombie tasks up to maxReclaims=2, and fails + blocks dependents on 3rd expiry', async () => {
    const board = new SwarmTaskBoard()
    await board.createTasksBatch([
      { id: 'flaky-root', title: 'Zombie prone task', mode: 'workspace-write' },
      { id: 'downstream', title: 'Depends on flaky-root', blockedBy: ['flaky-root'], mode: 'read-only' },
    ])

    // Claim #1 (attemptCount = 1) at t = 1,000 with 5,000ms lease -> expires at 6,000
    const claim1 = await board.claimNextReadyTask('worker-1', { leaseDurationMs: 5_000, now: 1_000 })
    expect(claim1?.id).toBe('flaky-root')
    expect(claim1?.attemptCount).toBe(1)
    expect(claim1?.leaseExpiresAt).toBe(6_000)

    // Before expiry (t = 5,500), another worker cannot steal it
    expect(await board.claimNextReadyTask('worker-2', { leaseDurationMs: 5_000, now: 5_500 })).toBeNull()

    // Active owner renews lease at t = 5,500 -> extended to 10,500; non-owner renewal is rejected
    const renewed = await board.renewTaskLease('flaky-root', 'worker-1', 5_000, 5_500)
    expect(renewed.leaseExpiresAt).toBe(10_500)
    await expect(board.renewTaskLease('flaky-root', 'intruder', 5_000, 5_600)).rejects.toThrow(/owned by/)

    // Still active at t = 9,000 thanks to lease renewal!
    expect(await board.claimNextReadyTask('worker-2', { leaseDurationMs: 5_000, now: 9_000 })).toBeNull()

    // Expiry #1 at t = 10,500 -> Reclaim #1 -> Claim #2 by worker-2 (attemptCount = 2)
    const claim2 = await board.claimNextReadyTask('worker-2', { leaseDurationMs: 5_000, now: 10_500 })
    expect(claim2?.id).toBe('flaky-root')
    expect(claim2?.ownerAgentId).toBe('worker-2')
    expect(claim2?.attemptCount).toBe(2)
    expect(claim2?.leaseExpiresAt).toBe(15_500)

    // Stale worker-1 is strictly rejected from completing or renewing after reclamation
    await expect(board.completeTask('flaky-root', 'worker-1')).rejects.toThrow(/owned by "worker-2"/)

    // Expiry #2 at t = 16,000 -> Reclaim #2 -> Claim #3 by worker-3 (attemptCount = 3)
    const claim3 = await board.claimNextReadyTask('worker-3', { leaseDurationMs: 5_000, now: 16_000 })
    expect(claim3?.id).toBe('flaky-root')
    expect(claim3?.ownerAgentId).toBe('worker-3')
    expect(claim3?.attemptCount).toBe(3)
    expect(claim3?.leaseExpiresAt).toBe(21_000)

    // Expiry #3 at t = 21,500 -> maxReclaims (2) exhausted! Marks flaky-root 'failed' and cascades 'blocked' to downstream!
    const claim4 = await board.claimNextReadyTask('worker-4', { leaseDurationMs: 5_000, now: 21_500 })
    expect(claim4).toBeNull()
    expect(board.getTask('flaky-root')?.status).toBe('failed')
    expect(board.getTask('flaky-root')?.error).toMatch(/timed out|maximum reclaims/i)
    expect(board.getTask('downstream')?.status).toBe('blocked')
    expect(board.getTask('downstream')?.error).toContain('flaky-root')
  })

  it('cascades multi-hop upstream failures to blocked and persists SwarmArtifactReceipts across disk reloads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flux-swarm-cascade-'))
    tempDirs.push(dir)
    const storagePath = join(dir, 'board.json')
    const board = new SwarmTaskBoard({ storagePath })

    await board.createTasksBatch([
      { id: 'a', title: 'Root A' },
      { id: 'b', title: 'Mid B', blockedBy: ['a'] },
      { id: 'c', title: 'Leaf C', blockedBy: ['b'] },
      { id: 'independent', title: 'Independent D' },
    ])

    const aClaim = await board.claimNextReadyTask('w-a')
    expect(aClaim?.id).toBe('a')
    await board.failTask('a', 'w-a', 'Compilation failed', {
      summary: 'Type error in module A',
      changedFiles: ['src/a.ts'],
      verificationStatus: 'failed',
    })

    // Both 'b' (direct) and 'c' (transitive) cascaded to 'blocked', while 'independent' remains claimable
    expect(board.getTask('b')?.status).toBe('blocked')
    expect(board.getTask('c')?.status).toBe('blocked')
    expect(board.getTask('independent')?.status).toBe('pending')

    const dClaim = await board.claimNextReadyTask('w-d')
    expect(dClaim?.id).toBe('independent')
    await board.completeTask('independent', 'w-d', [], {
      summary: 'Implemented module D cleanly',
      changedFiles: ['src/d.ts'],
      verificationStatus: 'verified',
      worktreeBranch: 'worktree/w-d',
      headSha: 'deadbeef',
    })

    const reloaded = new SwarmTaskBoard({ storagePath })
    expect(reloaded.getTask('b')?.status).toBe('blocked')
    expect(reloaded.getTask('c')?.status).toBe('blocked')
    expect(reloaded.getTask('independent')?.receipt).toEqual({
      summary: 'Implemented module D cleanly',
      changedFiles: ['src/d.ts'],
      verificationStatus: 'verified',
      worktreeBranch: 'worktree/w-d',
      headSha: 'deadbeef',
    })
  })

  it('provides non-destructive cursor-safe drainPeerMessages and bounded <=4000-char <swarm_board> briefings', async () => {
    const board = new SwarmTaskBoard({ maxPeerMessages: 64 })
    const m1 = await board.sendSiblingMessage({ fromAgentId: 'w1', toName: 'worker-api', content: 'Targeted API note 1' })
    const m2 = await board.sendSiblingMessage({ fromAgentId: 'w1', toName: '*', content: 'Broadcast schema frozen' })
    await board.sendSiblingMessage({ fromAgentId: 'w2', toName: 'worker-ui', content: 'UI-only note' })
    const m4 = await board.sendSiblingMessage({ fromAgentId: 'w3', toName: 'worker-api', content: 'Targeted API note 2' })

    // Initial drain gets targeted + broadcast without deleting underlying mailbox
    const firstDrain = board.drainPeerMessages('worker-api')
    expect(firstDrain.map(m => m.id)).toEqual([m1.id, m2.id, m4.id])
    // Repeating without cursor returns the exact same messages (crash-safe!)
    expect(board.drainPeerMessages('worker-api').map(m => m.id)).toEqual([m1.id, m2.id, m4.id])

    // Cursor after m2 returns only m4; cursor after m4 returns []
    expect(board.drainPeerMessages('worker-api', m2.id).map(m => m.id)).toEqual([m4.id])
    expect(board.drainPeerMessages('worker-api', m4.id)).toEqual([])

    // Populate many verbose tasks to verify <= 4,000 char hard cap on formatBoardBriefing
    await board.createTasksBatch(
      Array.from({ length: 85 }, (_, idx) => ({
        id: `verbose-task-${idx}`,
        title: `Verbose task title number ${idx} with detailed subsystem responsibility notes`,
        description: 'Long description '.repeat(20),
        blockedBy: idx > 0 ? [`verbose-task-${idx - 1}`] : [],
        mode: 'workspace-write' as const,
      })),
    )

    const briefing = board.formatBoardBriefing('worker-api')
    expect(briefing.startsWith('<swarm_board recipient="worker-api">')).toBe(true)
    expect(briefing.endsWith('</swarm_board>')).toBe(true)
    expect(briefing.length).toBeLessThanOrEqual(MAX_SWARM_BOARD_BRIEFING_CHARS)
    // Deterministic across repeated calls
    expect(board.formatBoardBriefing('worker-api')).toBe(briefing)
  })

  it('defaults claimNextReadyTask lease TTL to 5 minutes (DEFAULT_SWARM_LEASE_DURATION_MS) and supports numeric shorthand', async () => {
    expect(DEFAULT_SWARM_LEASE_DURATION_MS).toBe(5 * 60_000)
    const board = new SwarmTaskBoard()
    await board.createTasksBatch([
      { id: 't-default', title: 'Uses default 5m lease' },
      { id: 't-numeric', title: 'Uses numeric lease argument' },
    ])

    const baseNow = Date.now()
    const c1 = await board.claimNextReadyTask('worker-default', { now: baseNow })
    expect(c1?.id).toBe('t-default')
    expect(c1?.leaseExpiresAt).toBe(baseNow + 5 * 60_000)

    const beforeAssign = Date.now()
    const c2 = await board.claimNextReadyTask('worker-numeric', 12_000)
    const afterAssign = Date.now()
    expect(c2?.id).toBe('t-numeric')
    expect(c2?.leaseExpiresAt).toBeGreaterThanOrEqual(beforeAssign + 12_000)
    expect(c2?.leaseExpiresAt).toBeLessThanOrEqual(afterAssign + 12_000)

    // Complete t-numeric so only t-default's 5-minute lease expiry is tested next
    await board.completeTask('t-numeric', 'worker-numeric')

    // Reclaim triggers automatically once 5-minute default lease expires
    const reclaimed = await board.claimNextReadyTask('worker-recovery', { now: baseNow + 5 * 60_000 + 1 })
    expect(reclaimed?.id).toBe('t-default')
    expect(reclaimed?.ownerAgentId).toBe('worker-recovery')
    expect(reclaimed?.attemptCount).toBe(2)
  })

  it('guards fork_context=true by locking onto parent model when explicitModel is omitted and dropping forkedTurns when explicitModel differs', async () => {
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'flux-fork-guard-')))
    tempDirs.push(ws)
    writeFileSync(join(ws, 'target.ts'), 'export const v = 1\n')

    const runtime = createAgentRuntime({
      workspacePath: ws,
      workspaceName: 'fork-guard-ws',
      conversationId: 'parent-fork-guard',
      connectMcp: false,
      approvalPolicy: 'full',
      config: {
        provider: 'deepseek',
        apiKey: 'fixture',
        baseUrl: 'http://deepseek.fixture/v1',
        model: 'deepseek-v5-pro',
        subAgentModels: { fast: 'deepseek-v5-flash' },
        contextWindow: 128_000,
        maxTokens: 4096,
        gitEnabled: false,
      },
    })
    runtimes.push(runtime)
    runtime.engine.setAvailableModelPresets(['deepseek-v5-pro', 'deepseek-v5-flash'])
    const engine = runtime.engine as any
    engine.workExecution.startRun('fork-guard-run', 'Verify fork_context cache guard', Date.now())
    engine.restoreFromTurns(
      [
        {
          id: 'p-u1',
          role: 'user',
          content: 'PARENT_WARM_PREFIX_TOKEN_991: inspect target.ts architecture',
          timestamp: Date.now() - 200,
        },
        {
          id: 'p-a1',
          role: 'assistant',
          content: 'I will delegate inspection with warm cache reuse.',
          timestamp: Date.now() - 100,
        },
      ],
      { emitRunState: false, emitRuntimeEvents: false },
    )

    const observedRequests = new Map<string, { model: string; serializedMessages: string }>()
    vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, headers, body, onLine) => {
      const convId = headers['x-fluxagent-conversation-id'] || 'unknown'
      const parsed = JSON.parse(body) as { model: string; messages: unknown[] }
      observedRequests.set(convId, {
        model: parsed.model,
        serializedMessages: JSON.stringify(parsed.messages),
      })
      onLine(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Inspection complete.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 25, completion_tokens: 6 } })}`)
      onLine('data: [DONE]')
      return { success: true, data: '' }
    })

    // 1. Explorer (fast tier) spawned WITH fork_context=true and NO explicit model -> MUST lock to parent 'deepseek-v5-pro' and include forkedTurns!
    const rForkSame = await engine.dispatchTool('spawn_agent', {
      name: 'fork-explorer-cached',
      agent_type: 'explorer',
      fork_context: true,
      objective: 'Analyze target.ts with warm parent KV cache',
    })
    const idForkSame = String(rForkSame).match(/Agent ID: ([\w-]+)/)![1]!

    // 2. Explorer spawned WITH fork_context=true AND explicit heterogeneous model 'deepseek-v5-flash' -> MUST honor explicit model and OMIT forkedTurns!
    const rForkCross = await engine.dispatchTool('spawn_agent', {
      name: 'fork-explorer-cross',
      agent_type: 'explorer',
      fork_context: true,
      model: 'deepseek-v5-flash',
      objective: 'Analyze target.ts on explicit flash model',
    })
    const idForkCross = String(rForkCross).match(/Agent ID: ([\w-]+)/)![1]!

    await engine.dispatchTool('wait_agents', {
      agent_ids: [idForkSame, idForkCross],
      mode: 'all',
      timeout_ms: 10_000,
    })

    expect(observedRequests.get(idForkSame)?.model).toBe('deepseek-v5-pro')
    expect(observedRequests.get(idForkSame)?.serializedMessages).toContain('PARENT_WARM_PREFIX_TOKEN_991')

    expect(observedRequests.get(idForkCross)?.model).toBe('deepseek-v5-flash')
    expect(observedRequests.get(idForkCross)?.serializedMessages).not.toContain('PARENT_WARM_PREFIX_TOKEN_991')
  })
})
