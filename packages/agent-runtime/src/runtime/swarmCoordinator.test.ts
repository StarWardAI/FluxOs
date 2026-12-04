import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeToolExecutor } from '@fluxos/tools/nodeToolExecutor'
import type * as SwarmContractTypes from '../../../contracts/src/swarmTypes'
import { createAgentRuntime, type AgentRuntime } from './agentRuntime'
import {
  DEFAULT_SWARM_LEASE_DURATION_MS,
  SwarmCoordinator,
  executeSwarmRun,
  type ExecuteSwarmRunOptions,
  type SwarmRunSummary,
  type SwarmWorkerHost,
  type SwarmWorkerSpawnRequest,
  type SwarmWorkerSpawnResult,
} from './swarmCoordinator'
import {
  SwarmTaskBoard,
  type ClaimSwarmTaskOptions,
  type CreateSwarmTaskInput,
  type SwarmArtifactReceipt,
  type SwarmPeerMessage,
  type SwarmTask,
  type SwarmTaskStatus,
  type SwarmWave,
} from './swarmTaskBoard'

describe('SwarmCoordinator & executeSwarmRun (SPEC-11)', () => {
  it('executes a diamond DAG across topological waves, auto-promotes >=2 writers to worktree isolation, and injects <upstream_receipts>', async () => {
    const board = new SwarmTaskBoard()
    await board.createTasksBatch([
      {
        id: 'schema',
        title: 'Define user schema',
        description: 'Author packages/contracts/user.ts',
        role: 'worker',
        mode: 'workspace-write',
      },
      {
        id: 'auth',
        title: 'Implement auth guard',
        description: 'Author packages/auth/guard.ts',
        role: 'worker',
        mode: 'workspace-write',
      },
      {
        id: 'audit',
        title: 'Inspect existing routes',
        description: 'Scan route handlers',
        role: 'explorer',
        mode: 'read-only',
      },
      {
        id: 'api',
        title: 'Wire REST API',
        description: 'Connect schema and auth into /v1/users',
        blockedBy: ['schema', 'auth', 'audit'],
        role: 'worker',
        mode: 'workspace-write',
      },
      {
        id: 'e2e',
        title: 'Verify end-to-end suite',
        description: 'Run API integration verification',
        blockedBy: ['api'],
        role: 'explorer',
        mode: 'read-only',
      },
    ])

    const spawnedByTask = new Map<string, SwarmWorkerSpawnRequest>()
    const executionWaveOrder: string[][] = []
    let activeCount = 0
    let currentWaveNames: string[] = []

    const host: SwarmWorkerHost = {
      async spawnWorker(request) {
        if (activeCount === 0) {
          currentWaveNames = []
          executionWaveOrder.push(currentWaveNames)
        }
        activeCount += 1
        currentWaveNames.push(request.name)
        spawnedByTask.set(request.name, request)

        await new Promise(resolve => setTimeout(resolve, 15))
        activeCount -= 1

        if (request.name === 'worker-schema') {
          await board.sendSiblingMessage({
            fromAgentId: 'worker-schema',
            toName: '*',
            content: 'UserRecord uses readonly id: string',
          })
          await board.sendSiblingMessage({
            fromAgentId: 'worker-schema',
            toName: 'worker-api',
            content: 'Import validateUserInput from user.ts',
          })
          return {
            ok: true,
            finalText: 'Defined UserRecord & validateUserInput',
            changedFiles: ['packages/contracts/user.ts'],
            verificationStatus: 'verified',
            worktreeBranch: 'worktree/worker-schema',
            worktreePath: '/tmp/wt-schema',
            headSha: '111aaaa',
          }
        }

        if (request.name === 'worker-auth') {
          return {
            ok: true,
            finalText: 'Implemented bearer token guard',
            changedFiles: ['packages/auth/guard.ts'],
            verificationStatus: 'verified',
            worktreeBranch: 'worktree/worker-auth',
            worktreePath: '/tmp/wt-auth',
            headSha: '222bbbb',
          }
        }

        if (request.name === 'worker-audit') {
          return {
            ok: true,
            finalText: 'Confirmed /v1 router mount point',
            changedFiles: [],
            verificationStatus: 'verified',
          }
        }

        if (request.name === 'worker-api') {
          return {
            ok: true,
            finalText: 'Mounted /v1/users endpoint',
            changedFiles: ['packages/api/users.ts'],
            verificationStatus: 'verified',
            headSha: '333cccc',
          }
        }

        return {
          ok: true,
          finalText: 'All 12 E2E assertions passed',
          changedFiles: [],
          verificationStatus: 'verified',
        }
      },
    }

    const coordinator = new SwarmCoordinator(board, host, { maxParallelWorkers: 4 })
    const summary = await coordinator.run()

    expect(summary.wavesExecuted).toBe(3)
    expect(summary.completedIds).toEqual(['schema', 'auth', 'audit', 'api', 'e2e'])
    expect(summary.failedIds).toEqual([])
    expect(summary.blockedIds).toEqual([])
    expect(executionWaveOrder).toEqual([
      ['worker-schema', 'worker-auth', 'worker-audit'],
      ['worker-api'],
      ['worker-e2e'],
    ])

    // Wave 1 had 2 concurrent writers ('schema', 'auth') + 1 reader ('audit'):
    // Writers must auto-promote to 'worktree', reader stays 'shared'.
    expect(spawnedByTask.get('worker-schema')?.isolation).toBe('worktree')
    expect(spawnedByTask.get('worker-auth')?.isolation).toBe('worktree')
    expect(spawnedByTask.get('worker-audit')?.isolation).toBe('shared')

    // Wave 2 had only 1 writer ('api') and caller didn't request worktree -> 'shared' zero-copy!
    expect(spawnedByTask.get('worker-api')?.isolation).toBe('shared')
    expect(spawnedByTask.get('worker-e2e')?.isolation).toBe('shared')

    // Root tasks without prior messages have clean descriptions
    expect(spawnedByTask.get('worker-schema')?.objective).toBe('Author packages/contracts/user.ts')

    // Downstream 'api' received <upstream_receipts> from all 3 parents + broadcast & targeted peer mail
    const apiObjective = spawnedByTask.get('worker-api')!.objective
    expect(apiObjective.startsWith('<upstream_receipts>')).toBe(true)
    expect(apiObjective).toContain('task_id="schema" status="verified"')
    expect(apiObjective).toContain('worktree_branch: worktree/worker-schema')
    expect(apiObjective).toContain('head_sha: 111aaaa')
    expect(apiObjective).toContain('task_id="auth" status="verified"')
    expect(apiObjective).toContain('packages/auth/guard.ts')
    expect(apiObjective).toContain('UserRecord uses readonly id: string')
    expect(apiObjective).toContain('Import validateUserInput from user.ts')
    expect(apiObjective.endsWith('Connect schema and auth into /v1/users')).toBe(true)

    // Summary includes all structured receipts
    expect(summary.receipts.schema?.headSha).toBe('111aaaa')
    expect(summary.receipts.api?.changedFiles).toEqual(['packages/api/users.ts'])
  })

  it('cascades upstream failures to blocked across transitive dependents while completing independent branches', async () => {
    const board = new SwarmTaskBoard()
    await board.createTasksBatch([
      { id: 'db', title: 'Migrate DB', mode: 'workspace-write' },
      { id: 'cache', title: 'Setup Redis cache', mode: 'workspace-write' },
      { id: 'repo', title: 'Build DB repository', blockedBy: ['db'], mode: 'workspace-write' },
      { id: 'service', title: 'Build domain service', blockedBy: ['repo', 'cache'], mode: 'workspace-write' },
      { id: 'cache-bench', title: 'Benchmark Redis cache', blockedBy: ['cache'], mode: 'read-only' },
    ])

    const executedWorkers: string[] = []
    const host: SwarmWorkerHost = {
      async spawnWorker(req) {
        executedWorkers.push(req.name)
        if (req.name === 'worker-db') {
          return {
            ok: false,
            finalText: '',
            error: 'Migration syntax error at line 42',
            verificationStatus: 'failed',
          }
        }
        return {
          ok: true,
          finalText: `Finished ${req.name}`,
          changedFiles: [`${req.name}.ts`],
          verificationStatus: 'verified',
        }
      },
    }

    const summary = await executeSwarmRun(board, host)

    // 'db' failed -> 'repo' and 'service' transitioned to 'blocked' and were NEVER spawned!
    // Independent branch 'cache' -> 'cache-bench' still ran and completed!
    expect(executedWorkers).toContain('worker-db')
    expect(executedWorkers).toContain('worker-cache')
    expect(executedWorkers).toContain('worker-cache-bench')
    expect(executedWorkers).not.toContain('worker-repo')
    expect(executedWorkers).not.toContain('worker-service')

    expect(summary.completedIds).toEqual(['cache', 'cache-bench'])
    expect(summary.failedIds).toEqual(['db'])
    expect(summary.blockedIds).toEqual(['repo', 'service'])
    expect(summary.receipts.db?.verificationStatus).toBe('failed')
    expect(board.getTask('repo')?.status).toBe('blocked')
    expect(board.getTask('service')?.status).toBe('blocked')
  })

  it('renews active task leases on a heartbeat timer (leaseDurationMs / 3) and reclaims pre-existing expired zombies', async () => {
    const board = new SwarmTaskBoard()
    await board.createTasksBatch([
      { id: 'zombie-parent', title: 'Stalled prior task', description: 'Recover from zombie worker', mode: 'workspace-write' },
      { id: 'slow-child', title: 'Long-running child', description: 'Needs lease heartbeats', blockedBy: ['zombie-parent'], mode: 'read-only' },
    ])

    // Simulate a crashed worker that claimed 'zombie-parent' with an already-expired lease
    const staleClaim = await board.claimNextReadyTask('dead-worker', {
      leaseDurationMs: 20,
      now: Date.now() - 500,
    })
    expect(staleClaim?.id).toBe('zombie-parent')
    expect(staleClaim?.attemptCount).toBe(1)

    const renewSpy = vi.spyOn(board, 'renewTaskLease')
    const seenWorkerNames: string[] = []

    const host: SwarmWorkerHost = {
      async spawnWorker(req) {
        seenWorkerNames.push(req.name)
        if (req.name.startsWith('worker-slow-child')) {
          // Run for ~95ms while leaseDurationMs is 45ms (heartbeat every 15ms)
          await new Promise(resolve => setTimeout(resolve, 95))
        }
        return {
          ok: true,
          finalText: `Done ${req.name}`,
          verificationStatus: 'verified',
        }
      },
    }

    const summary = await executeSwarmRun(board, host, { leaseDurationMs: 45 })

    expect(summary.completedIds).toEqual(['zombie-parent', 'slow-child'])
    // Reclaimed zombie ran as retry #1 ('worker-zombie-parent-r1') with attemptCount = 2
    expect(seenWorkerNames).toEqual(['worker-zombie-parent-r1', 'worker-slow-child'])
    expect(board.getTask('zombie-parent')?.attemptCount).toBe(2)
    // Heartbeat renewed slow-child's lease multiple times during its 95ms execution
    expect(renewSpy.mock.calls.filter(call => call[0] === 'slow-child').length).toBeGreaterThanOrEqual(2)
  })

  it('honors AbortSignal cancellation cleanly without leaking timers', async () => {
    const board = new SwarmTaskBoard()
    await board.createTasksBatch([
      { id: 'step-1', title: 'First wave', mode: 'read-only' },
      { id: 'step-2', title: 'Second wave', blockedBy: ['step-1'], mode: 'read-only' },
    ])

    const controller = new AbortController()
    const spawned: string[] = []

    const host: SwarmWorkerHost = {
      async spawnWorker(req) {
        spawned.push(req.name)
        controller.abort()
        return {
          ok: true,
          finalText: 'Completed step-1 right as abort fired',
          verificationStatus: 'verified',
        }
      },
    }

    const summary = await executeSwarmRun(board, host, { signal: controller.signal })

    expect(spawned).toEqual(['worker-step-1'])
    expect(summary.aborted).toBe(true)
    expect(summary.completedIds).toEqual(['step-1'])
    expect(board.getTask('step-2')?.status).toBe('pending')
  })

  it('honors explicit worktree isolation for single writers, settles thrown host errors as failed, and matches @fluxos/contracts/swarmTypes', async () => {
    // Bidirectional contract parity assertions with packages/contracts/src/swarmTypes.ts
    expectTypeOf<SwarmTaskStatus>().toEqualTypeOf<SwarmContractTypes.SwarmTaskStatus>()
    expectTypeOf<SwarmArtifactReceipt>().toEqualTypeOf<SwarmContractTypes.SwarmArtifactReceipt>()
    expectTypeOf<SwarmTask>().toEqualTypeOf<SwarmContractTypes.SwarmTask>()
    expectTypeOf<CreateSwarmTaskInput>().toEqualTypeOf<SwarmContractTypes.CreateSwarmTaskInput>()
    expectTypeOf<SwarmPeerMessage>().toEqualTypeOf<SwarmContractTypes.SwarmPeerMessage>()
    expectTypeOf<SwarmWave>().toEqualTypeOf<SwarmContractTypes.SwarmWave>()
    expectTypeOf<ClaimSwarmTaskOptions>().toEqualTypeOf<SwarmContractTypes.ClaimSwarmTaskOptions>()
    expectTypeOf<SwarmWorkerSpawnRequest>().toEqualTypeOf<SwarmContractTypes.SwarmWorkerSpawnRequest>()
    expectTypeOf<SwarmWorkerSpawnResult>().toEqualTypeOf<SwarmContractTypes.SwarmWorkerSpawnResult>()
    expectTypeOf<SwarmWorkerHost>().toEqualTypeOf<SwarmContractTypes.SwarmWorkerHost>()
    expectTypeOf<ExecuteSwarmRunOptions>().toEqualTypeOf<SwarmContractTypes.ExecuteSwarmRunOptions>()
    expectTypeOf<SwarmRunSummary>().toEqualTypeOf<SwarmContractTypes.SwarmRunSummary>()

    const board = new SwarmTaskBoard()
    await board.createTasksBatch([
      {
        id: 'isolated-solo',
        title: 'Solo writer requesting worktree',
        mode: 'workspace-write',
        isolation: 'worktree',
      },
      {
        id: 'crash-writer',
        title: 'Throws unhandled error',
        blockedBy: ['isolated-solo'],
        mode: 'workspace-write',
      },
      {
        id: 'after-crash',
        title: 'Should become blocked',
        blockedBy: ['crash-writer'],
        mode: 'read-only',
      },
    ])

    const isolations = new Map<string, string>()
    const host: SwarmWorkerHost = {
      async spawnWorker(req) {
        isolations.set(req.name, req.isolation)
        if (req.name === 'worker-crash-writer') {
          throw new Error('Worker process crashed unexpectedly')
        }
        return {
          ok: true,
          finalText: 'Completed isolated solo writer',
          changedFiles: ['solo.ts'],
          verificationStatus: 'verified',
        }
      },
    }

    const summary = await executeSwarmRun(board, host)

    expect(isolations.get('worker-isolated-solo')).toBe('worktree')
    expect(isolations.get('worker-crash-writer')).toBe('shared')
    expect(summary.completedIds).toEqual(['isolated-solo'])
    expect(summary.failedIds).toEqual(['crash-writer'])
    expect(summary.blockedIds).toEqual(['after-crash'])
    expect(board.getTask('crash-writer')?.error).toContain('Worker process crashed unexpectedly')
  })
})

describe('AgentOrchestrator SwarmCoordinator auto_execute & formatBoardBriefing wiring (SPEC-18)', () => {
  const tempDirs: string[] = []
  const runtimes: AgentRuntime[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const rt of runtimes.splice(0)) await rt.destroy()
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function initGitRepo(): string {
    const repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'flux-spec18-swarm-')))
    tempDirs.push(repo)
    execFileSync('git', ['init', '-q'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 'Spec18Swarm'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 'spec18@example.com'], { cwd: repo })
    writeFileSync(join(repo, 'shared.ts'), 'export const owner = "parent"\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: repo })
    return repo
  }

  it('wires swarm_plan({ auto_execute: true }) to createTasksBatch + SwarmCoordinator with multi-writer worktree promotion, upstream receipts, lease renewal, and swarm_status briefing', async () => {
    expect(DEFAULT_SWARM_LEASE_DURATION_MS).toBe(5 * 60_000)

    const repo = initGitRepo()
    const storageRoot = mkdtempSync(join(tmpdir(), 'flux-spec18-rt-'))
    tempDirs.push(storageRoot)

    const runtime = createAgentRuntime({
      workspacePath: repo,
      workspaceName: 'spec18-repo',
      runtimeStoragePath: storageRoot,
      conversationId: 'spec18-parent',
      connectMcp: false,
      approvalPolicy: 'full',
      config: {
        provider: 'deepseek',
        apiKey: 'fixture',
        baseUrl: 'http://deepseek.fixture/v1',
        model: 'deepseek-v5-pro',
        contextWindow: 128_000,
        maxTokens: 4096,
        gitEnabled: false,
      },
    })
    runtimes.push(runtime)

    const engine = runtime.engine as any
    engine.workExecution.startRun('spec18-run', 'Execute multi-wave swarm plan', Date.now())
    const orchestrator = engine.orchestration
    const board: SwarmTaskBoard = orchestrator.getSwarmTaskBoard()
    const createBatchSpy = vi.spyOn(board, 'createTasksBatch')
    const renewSpy = vi.spyOn(board, 'renewTaskLease')

    const callCounts = new Map<string, number>()
    let integratorPrompt = ''

    vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, headers, body, onLine) => {
      const convId = headers['x-fluxagent-conversation-id'] || 'unknown'
      const count = (callCounts.get(convId) || 0) + 1
      callCounts.set(convId, count)
      const req = JSON.parse(body) as { messages: unknown[] }
      const serialized = JSON.stringify(req.messages)

      let delta: Record<string, unknown>
      if (serialized.includes('SWARM_WRITER_ALPHA')) {
        delta = count === 1
          ? { tool_calls: [{ index: 0, id: 'ra', type: 'function', function: { name: 'read_file', arguments: '{"path":"shared.ts"}' } }] }
          : count === 2
            ? { tool_calls: [{ index: 0, id: 'ea', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'shared.ts', old_content: 'owner = "parent"', new_content: 'owner = "alpha"' }) } }] }
            : { content: 'Alpha completed isolated worktree edit.' }
      } else if (serialized.includes('SWARM_WRITER_BETA')) {
        if (count === 1) {
          // Hold long enough for 45ms lease heartbeat (every 15ms) to renew at least twice
          await new Promise(resolve => setTimeout(resolve, 60))
        }
        delta = count === 1
          ? { tool_calls: [{ index: 0, id: 'rb', type: 'function', function: { name: 'read_file', arguments: '{"path":"shared.ts"}' } }] }
          : count === 2
            ? { tool_calls: [{ index: 0, id: 'eb', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'shared.ts', old_content: 'owner = "parent"', new_content: 'owner = "beta"' }) } }] }
            : { content: 'Beta completed isolated worktree edit.' }
      } else if (serialized.includes('SWARM_READER_SCOUT')) {
        delta = count === 1
          ? { tool_calls: [{ index: 0, id: 'rs', type: 'function', function: { name: 'read_file', arguments: '{"path":"shared.ts"}' } }] }
          : { content: 'Scout verified baseline exports.' }
      } else {
        integratorPrompt = serialized
        delta = { content: 'Integrator reviewed upstream worktree receipts.' }
      }

      const hasTools = 'tool_calls' in delta
      onLine(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: hasTools ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}`)
      onLine('data: [DONE]')
      return { success: true, data: '' }
    })

    const planRes = await orchestrator.dispatchSwarmTool(
      'swarm_plan',
      {
        auto_execute: true,
        lease_duration_ms: 45,
        tasks: [
          {
            id: 'alpha',
            title: 'Edit shared.ts for alpha',
            description: 'SWARM_WRITER_ALPHA update shared.ts',
            role: 'worker',
            mode: 'workspace-write',
          },
          {
            id: 'beta',
            title: 'Edit shared.ts for beta',
            description: 'SWARM_WRITER_BETA update shared.ts',
            role: 'worker',
            mode: 'workspace-write',
          },
          {
            id: 'scout',
            title: 'Audit shared.ts',
            description: 'SWARM_READER_SCOUT inspect shared.ts',
            role: 'explorer',
            mode: 'read-only',
          },
          {
            id: 'integrate',
            title: 'Integrate upstream branches',
            description: 'SWARM_INTEGRATOR combine alpha and beta receipts',
            blocked_by: ['alpha', 'beta', 'scout'],
            role: 'worker',
            mode: 'read-only',
          },
        ],
      },
      'spec18-parent',
    )

    expect(planRes.isError).toBe(false)
    expect(createBatchSpy).toHaveBeenCalledTimes(1)

    const payload = JSON.parse(planRes.output) as {
      autoExecuted: boolean
      summary: SwarmRunSummary
      tasks: SwarmTask[]
      briefing: string
    }
    expect(payload.autoExecuted).toBe(true)
    expect(payload.summary.wavesExecuted).toBe(2)
    expect(payload.summary.completedIds).toEqual(['alpha', 'beta', 'scout', 'integrate'])
    expect(payload.summary.failedIds).toEqual([])
    expect(payload.summary.blockedIds).toEqual([])

    // Wave 1 had 2 concurrent writers -> auto-promoted to isolated Git worktrees without touching parent workspace
    expect(readFileSync(join(repo, 'shared.ts'), 'utf8')).toBe('export const owner = "parent"\n')
    const alphaReceipt = payload.summary.receipts.alpha!
    const betaReceipt = payload.summary.receipts.beta!
    expect(alphaReceipt.changedFiles).toContain('shared.ts')
    expect(betaReceipt.changedFiles).toContain('shared.ts')
    expect(alphaReceipt.worktreePath).toBeTruthy()
    expect(betaReceipt.worktreePath).toBeTruthy()
    expect(alphaReceipt.worktreePath).not.toBe(betaReceipt.worktreePath)
    expect(readFileSync(join(alphaReceipt.worktreePath!, 'shared.ts'), 'utf8')).toBe('export const owner = "alpha"\n')
    expect(readFileSync(join(betaReceipt.worktreePath!, 'shared.ts'), 'utf8')).toBe('export const owner = "beta"\n')
    tempDirs.push(alphaReceipt.worktreePath!, betaReceipt.worktreePath!)

    // Wave 2 integrator received <upstream_receipts> containing worktree branch, path, sha, and changed_files
    expect(integratorPrompt).toContain('<upstream_receipts>')
    expect(integratorPrompt).toContain('task_id=\\"alpha\\"')
    expect(integratorPrompt).toContain('task_id=\\"beta\\"')
    expect(integratorPrompt).toContain('changed_files: shared.ts')
    expect(integratorPrompt).toContain(`worktree_branch: ${alphaReceipt.worktreeBranch}`)

    // Heartbeat renewed beta's lease during its execution
    expect(renewSpy.mock.calls.some(call => call[0] === 'beta')).toBe(true)
    // Real flux/worktree-* branches and addressable commit SHAs were preserved on conflict
    expect(alphaReceipt.worktreeBranch).toMatch(/^flux\/worktree-/)
    expect(betaReceipt.worktreeBranch).toMatch(/^flux\/worktree-/)
    expect(alphaReceipt.headSha).toMatch(/^[0-9a-f]{40}$/)
    // Swarm-managed tasks do not enqueue duplicate <subagent_completions> for the parent run
    expect(runtime.subAgentTaskManager.listPendingCompletions('spec18-parent', 'spec18-run')).toEqual([])
    expect(runtime.subAgentTaskManager.listPendingCompletions()).toEqual([])

    // swarm_status includes bounded formatBoardBriefing() <swarm_board> digest
    const statusRes = await orchestrator.dispatchSwarmTool('swarm_status', {}, 'spec18-parent')
    expect(statusRes.isError).toBe(false)
    const statusJson = JSON.parse(statusRes.output) as { briefing: string; counts: Record<string, number> }
    expect(statusJson.counts).toMatchObject({ total: 4, completed: 4, failed: 0, blocked: 0 })
    expect(statusJson.briefing).toContain('<swarm_board>')
    expect(statusJson.briefing).toContain('completed=4')
    expect(statusJson.briefing).toContain('w0[alpha,beta,scout] -> w1[integrate]')
    expect(statusJson.briefing.length).toBeLessThanOrEqual(4_000)
  }, 20_000)

  it('auto-integrates non-conflicting Wave 0 worktree files into repoRoot before Wave 1 starts, propagates AbortSignal to stopTask, and clears observedSwarmRecipients on board swap (SPEC-24)', { timeout: 20_000 }, async () => {
    const repo = initGitRepo()
    const storageRoot = mkdtempSync(join(tmpdir(), 'flux-spec24-rt-'))
    tempDirs.push(storageRoot)

    const runtime = createAgentRuntime({
      workspacePath: repo,
      workspaceName: 'spec24-repo',
      runtimeStoragePath: storageRoot,
      conversationId: 'spec24-parent',
      connectMcp: false,
      approvalPolicy: 'full',
      config: {
        provider: 'deepseek',
        apiKey: 'fixture',
        baseUrl: 'http://deepseek.fixture/v1',
        model: 'deepseek-v5-pro',
        contextWindow: 128_000,
        maxTokens: 4096,
        gitEnabled: false,
      },
    })
    runtimes.push(runtime)

    const engine = runtime.engine as any
    engine.workExecution.startRun('spec24-run', 'Wave integration and cancellation', Date.now())
    const orchestrator = engine.orchestration

    // Verify setSwarmTaskBoard clears observedSwarmRecipients
    await orchestrator.dispatchSwarmTool(
      'swarm_message',
      { from: 'agent-a', to: 'custom-recipient', content: 'old-board-msg' },
      'spec24-parent',
    )
    const freshBoard = new SwarmTaskBoard()
    orchestrator.setSwarmTaskBoard(freshBoard)
    expect((orchestrator as any).observedSwarmRecipients.size).toBe(0)

    const callCounts = new Map<string, number>()
    let wave1ObservedAlpha = ''
    let wave1ObservedBeta = ''

    vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, headers, body, onLine) => {
      const convId = headers['x-fluxagent-conversation-id'] || 'unknown'
      const count = (callCounts.get(convId) || 0) + 1
      callCounts.set(convId, count)
      const req = JSON.parse(body) as { messages: Array<{ role: string; content?: string }> }
      const serialized = JSON.stringify(req.messages)

      let delta: Record<string, unknown>
      if (serialized.includes('WAVE0_CREATE_ALPHA')) {
        delta = count === 1
          ? { tool_calls: [{ index: 0, id: 'wa', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'alpha.ts', content: 'export const alphaVal = 11\n' }) } }] }
          : { content: 'Created alpha.ts in Wave 0 worktree.' }
      } else if (serialized.includes('WAVE0_CREATE_BETA')) {
        delta = count === 1
          ? { tool_calls: [{ index: 0, id: 'wb', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'beta.ts', content: 'export const betaVal = 22\n' }) } }] }
          : { content: 'Created beta.ts in Wave 0 worktree.' }
      } else {
        // Wave 1 downstream task reads both alpha.ts and beta.ts directly from main workspace!
        if (count === 1) {
          delta = {
            tool_calls: [
              { index: 0, id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"alpha.ts"}' } },
              { index: 1, id: 'r2', type: 'function', function: { name: 'read_file', arguments: '{"path":"beta.ts"}' } },
            ],
          }
        } else if (count === 2) {
          wave1ObservedAlpha = serialized
          wave1ObservedBeta = serialized
          delta = {
            tool_calls: [{
              index: 0,
              id: 'wc',
              type: 'function',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'combined.ts', content: 'export const total = 33\n' }) },
            }],
          }
        } else {
          delta = { content: 'Combined Wave 0 outputs into combined.ts.' }
        }
      }

      const hasTools = 'tool_calls' in delta
      onLine(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: hasTools ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 15, completion_tokens: 10 } })}`)
      onLine('data: [DONE]')
      return { success: true, data: '' }
    })

    const planRes = await orchestrator.dispatchSwarmTool(
      'swarm_plan',
      {
        auto_execute: true,
        tasks: [
          { id: 'w0-alpha', title: 'Author alpha.ts', description: 'WAVE0_CREATE_ALPHA', role: 'worker', mode: 'workspace-write' },
          { id: 'w0-beta', title: 'Author beta.ts', description: 'WAVE0_CREATE_BETA', role: 'worker', mode: 'workspace-write' },
          {
            id: 'w1-combine',
            title: 'Combine alpha and beta',
            description: 'WAVE1_COMBINE',
            blocked_by: ['w0-alpha', 'w0-beta'],
            role: 'worker',
            mode: 'workspace-write',
          },
        ],
      },
      'spec24-parent',
    )
    expect(planRes.isError).toBe(false)
    expect(readFileSync(join(repo, 'alpha.ts'), 'utf8')).toBe('export const alphaVal = 11\n')
    expect(readFileSync(join(repo, 'beta.ts'), 'utf8')).toBe('export const betaVal = 22\n')
    expect(readFileSync(join(repo, 'combined.ts'), 'utf8')).toBe('export const total = 33\n')
    expect(wave1ObservedAlpha).toContain('alphaVal = 11')
    expect(wave1ObservedBeta).toContain('betaVal = 22')
    expect(runtime.subAgentTaskManager.listPendingCompletions('spec24-parent', 'spec24-run')).toEqual([])

    // Verify AbortSignal cancellation stops active background child tasks immediately
    const cancelBoard = new SwarmTaskBoard()
    orchestrator.setSwarmTaskBoard(cancelBoard)
    const stopSpy = vi.spyOn(runtime.subAgentTaskManager, 'stopTask')
    let notifyWorkerRunning!: () => void
    const workerRunning = new Promise<void>(resolve => { notifyWorkerRunning = resolve })

    vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, _headers, _body, _onLine, options) => {
      notifyWorkerRunning()
      return new Promise(resolve => {
        if (options?.signal?.aborted) {
          resolve({ success: false, error: 'Aborted' })
          return
        }
        options?.signal?.addEventListener('abort', () => resolve({ success: false, error: 'Aborted' }), { once: true })
      })
    })

    const abortController = new AbortController()
    const runningPlanPromise = orchestrator.dispatchSwarmTool(
      'swarm_plan',
      {
        auto_execute: true,
        tasks: [{ id: 'hang-worker', title: 'Long running worker', description: 'HANG', role: 'explorer', mode: 'read-only' }],
      },
      'spec24-parent',
      abortController.signal,
    )

    await workerRunning
    abortController.abort()
    const cancelledRes = await runningPlanPromise
    expect(cancelledRes.isError).toBe(false)
    expect(JSON.parse(cancelledRes.output).summary.aborted).toBe(true)
    expect(stopSpy).toHaveBeenCalledWith(expect.any(String), 'Swarm execution cancelled')
  })
})
