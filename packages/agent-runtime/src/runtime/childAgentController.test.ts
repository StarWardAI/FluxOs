import { registerAgent } from '../subAgentRegistry'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentRuntime, type AgentRuntime } from './agentRuntime'
import { NodeToolExecutor } from '@fluxos/tools/nodeToolExecutor'
import { childCapabilityProfile, normalizeChildName } from '@fluxos/contracts/childAgentTypes'

const runtimes: AgentRuntime[] = [], workspaces: string[] = []
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.destroy()))
  vi.restoreAllMocks()
  for (const path of workspaces.splice(0)) rmSync(path, { force: true, recursive: true })
})
function fixture(path = mkdtempSync(join(tmpdir(), 'tf-child-session-'))) {
  if (!workspaces.includes(path)) workspaces.push(path)
  const runtime = createAgentRuntime({ workspacePath: path, workspaceName: 'fixture', conversationId: 'root-session', connectMcp: false, approvalPolicy: 'full',
    config: { provider: 'custom', apiKey: 'fixture', baseUrl: 'http://example.test', model: 'test-model', contextWindow: 100000, maxTokens: 4096, gitEnabled: false, reasoning: { enabled: true, effort: 'high' } } })
  runtimes.push(runtime)
  const engine = runtime.engine as any
  engine.workExecution.startRun('parent-run', 'Verify child behavior', Date.now())
  return { runtime, engine, path }
}
function streamModel(reply: (input: any) => { text?: string; tools?: Array<{ name: string; args: object }> }) {
  return vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, _headers, body, onLine) => {
    const input = JSON.parse(body)
    const result = input.tool_choice?.function?.name === 'set_response_mode'
      ? { tools: [{ name: 'set_response_mode', args: { mode: 'task' } }] } : reply(input)
    const delta = result.tools ? { tool_calls: result.tools.map((tool, index) => ({ index, id: 'tc-' + Math.random(), type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) } })) } : { content: result.text }
    onLine('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: result.tools ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 10 } }))
    onLine('data: [DONE]')
    return { success: true, data: '' }
  })
}
async function spawn(f: ReturnType<typeof fixture>, name: string, mode: 'full' | 'read_only', objective = 'Do the task') {
  const receipt = await f.engine.dispatchTool('spawn_agent', { name, agent_type: 'worker', capability_mode: mode, objective })
  const id = String(receipt).match(/Agent ID: ([\w-]+)/)![1]
  await f.engine.dispatchTool('wait_agents', { agent_ids: [id], mode: 'all', timeout_ms: 3000 })
  return id
}

describe('named shared-runtime children', () => {
  it('admits only one of concurrent different-name launches and releases capacity after settlement', async () => {
    const f = fixture()
    f.engine.setSubAgentBudget({ maxParallelPerSession: 1 })
    streamModel(() => ({ text: 'done' }))
    const receipts = await Promise.allSettled(['first', 'second', 'third'].map(name =>
      f.engine.dispatchTool('spawn_agent', { name, agent_type: 'worker', capability_mode: 'read_only', objective: 'Read only fixture' })))
    const admitted = receipts.filter(receipt => receipt.status === 'fulfilled')
    expect(admitted).toHaveLength(1)
    expect(receipts.filter(receipt => receipt.status === 'rejected' && String(receipt.reason).includes('subagent_parallel_budget'))).toHaveLength(2)
    const id = String((admitted[0] as PromiseFulfilledResult<unknown>).value).match(/Agent ID: ([\w-]+)/)![1]
    await f.engine.dispatchTool('wait_agents', { agent_ids: [id], mode: 'all', timeout_ms: 3000 })
    expect(await spawn(f, 'fourth', 'read_only')).toMatch(/^agent-/)
  })

  it('returns admission after a synchronous task-start failure', async () => {
    const f = fixture()
    f.engine.setSubAgentBudget({ maxParallelPerSession: 1 })
    streamModel(() => ({ text: 'done' }))
    vi.spyOn(f.engine.subAgentTaskManager, 'startTask').mockImplementationOnce(() => { throw new Error('fixture start failure') })
    await expect(f.engine.dispatchTool('spawn_agent', { name: 'retry-name', agent_type: 'worker', capability_mode: 'read_only', objective: 'Fixture' })).rejects.toThrow('fixture start failure')
    expect(await spawn(f, 'retry-name', 'read_only')).toMatch(/^agent-/)
  })
  it.each([
    { maxRequestsPerRun: 1, maxTokensPerRun: 0 },
    { maxRequestsPerRun: 0, maxTokensPerRun: 40 },
  ])('stops an already-running child at the existing run request/token budget %j', async budget => {
    const f = fixture()
    f.engine.setSubAgentBudget(budget)
    writeFileSync(join(f.path, 'budget.txt'), 'test')
    const transport = streamModel(() => ({ tools: [{ name: 'read_file', args: { path: 'budget.txt' } }] }))
    const id = await spawn(f, '有界', 'read_only')
    expect(transport).toHaveBeenCalledTimes(1)
    expect(f.engine.getChildAgentController().get(id, 'root-session').lastOutcome).toBe('failed')
  })

  it('blocks a transport retry before a second HTTP request consumes the child request budget', async () => {
    const f = fixture()
    f.engine.setSubAgentBudget({ maxRequestsPerRun: 1, maxTokensPerRun: 0 })
    const http = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('busy', { status: 503 }))
    const id = await spawn(f, '止重试', 'read_only')
    expect(http).toHaveBeenCalledTimes(1)
    expect(f.engine.getChildAgentController().get(id, 'root-session').lastOutcome).toBe('failed')
  })

  it('applies the same guard to compaction retries before another HTTP request', async () => {
    const f = fixture()
    let requests = 0
    const remove = f.runtime.engine.subscribe(event => {
      if (event.type === 'model:request' && event.request.status === 'running') requests++
    })
    f.runtime.engine.setModelRequestGuard(() => { if (requests > 1) throw new Error('request budget exceeded') })
    const http = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('busy', { status: 503 }))
    try {
      await expect(f.engine.sendCompactionAttempt('summary', 'openai_chat', f.runtime.stateProvider.getActiveConfig(),
        'http://fixture.invalid', {}, '{}', {})).rejects.toThrow('request budget exceeded')
      expect(http).toHaveBeenCalledTimes(1)
    } finally { remove() }
  })

  it('keeps names independent of roles and intersects authority', () => {
    expect(normalizeChildName(' 星河 ')).toBe('星河')
    expect(() => normalizeChildName('bad\nname')).toThrow()
    expect(childCapabilityProfile('full', 'read-only')).toBe('read-only')
    expect(childCapabilityProfile('read_only', 'danger-full-access')).toBe('read-only')
  })

  it('uses the full engine to write a real file and preserves transcript, name, color and follow-up identity', async () => {
    const f = fixture()
    streamModel(input => {
      const messages = JSON.stringify(input.messages)
      if (messages.includes('FOLLOW_UP')) {
        expect(messages).toContain('File written and verified')
        return { text: 'Follow-up used my previous result.' }
      }
      if (input.messages.some((m: any) => m.role === 'tool' && m.content?.includes('COMMAND_VERIFIED'))) return { text: 'File written and verified' }
      if (input.messages.some((m: any) => m.role === 'tool' && m.content?.includes('written'))) return { tools: [{ name: 'run_command', args: { command: 'test -s child-output.txt && echo COMMAND_VERIFIED', display_kind: 'check', display_title: '验证子代理产物' } }] }
      return { tools: [{ name: 'write_file', args: { path: 'child-output.txt', content: 'REAL_CHILD_WRITE' } }] }
    })
    const id = await spawn(f, '星河', 'full')
    expect(readFileSync(join(f.path, 'child-output.txt'), 'utf8')).toBe('REAL_CHILD_WRITE')
    const controller = f.engine.getChildAgentController()
    const detail = controller.read(id, 'root-session', 0, 100)
    expect(detail.agent).toMatchObject({ name: '星河', roleId: 'worker', roleLabel: 'Worker', mode: 'full', state: 'idle', lastOutcome: 'completed', reasoning: { enabled: true, effort: 'high' } })
    expect(detail.items.some((item: any) => item.kind === 'tool_result' && item.toolResult.name === 'write_file')).toBe(true)
    const followup = f.engine.followupChildAgent(id, 'FOLLOW_UP')
    const executionId = followup.match(/Execution ID: ([\w-]+)/)![1]
    expect(executionId).not.toBe(id)
    await f.runtime.subAgentTaskManager.waitForTasks({ agentIds: [executionId], mode: 'all', timeoutMs: 3000 })
    const next = controller.get(id, 'root-session')
    expect(next.name).toBe('星河'); expect(next.color).toBe(detail.agent.color)
    expect(next.finalText).toContain('Follow-up')
    expect(f.runtime.subAgentTaskManager.listPendingCompletions('root-session', 'parent-run')).toHaveLength(2)
    await f.runtime.destroy()
    const restored = fixture(f.path)
    expect(restored.engine.getChildAgentController().read(id, 'root-session', 0, 100).agent).toMatchObject({ name: '星河', color: next.color, state: 'idle' })
    expect(() => restored.engine.getChildAgentController().read(id, 'another-session')).toThrow('not found')
  })

  it('preserves parent wire tool prefix for cache sharing while rejecting writes at execution in read-only mode', async () => {
    const f = fixture()
    const write = vi.spyOn(NodeToolExecutor.prototype, 'writeFile')
    let calls = 0
    streamModel(input => {
      expect(input.tools.some((tool: any) => tool.function?.name === 'write_file')).toBe(true)
      if (++calls === 1) return { tools: [{ name: 'write_file', args: { path: 'forbidden.txt', content: 'no' } }] }
      expect(JSON.stringify(input.messages)).toContain('read-only')
      return { text: 'Read-only mode correctly rejected the requested write.' }
    })
    const id = await spawn(f, '观澜', 'read_only')
    expect(write).not.toHaveBeenCalled()
    const detail = f.engine.getChildAgentController().read(id, 'root-session', 0, 100)
    expect(detail.agent.effectiveCapabilityProfile).toBe('read-only')
    expect(detail.items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'tool_result', toolResult: expect.objectContaining({ isError: true, errorKind: 'permission' }) })]))
  })

  it('routes child approval to the exact session and resumes the waiting execution', async () => {
    const f = fixture()
    f.engine.setApprovalPolicy('ask')
    streamModel(input => input.messages.some((message: any) => message.role === 'tool' && message.content?.includes('written'))
      ? { text: 'Approved write finished.' } : { tools: [{ name: 'write_file', args: { path: 'approved.txt', content: 'approved' } }] })
    const receipt = await f.engine.dispatchTool('spawn_agent', { name: '问津', agent_type: 'worker', capability_mode: 'full', objective: 'Write after approval' })
    const id = receipt.match(/Agent ID: ([\w-]+)/)![1]
    const controller = f.engine.getChildAgentController()
    await vi.waitFor(() => expect(controller.get(id, 'root-session').pendingRequests).toHaveLength(1))
    const request = controller.get(id, 'root-session').pendingRequests[0]
    expect(() => controller.respond(id, 'wrong-session', request.id, 'allow-once')).toThrow()
    expect(controller.respond(id, 'root-session', request.id, 'allow-once')).toBe(true)
    await f.engine.dispatchTool('wait_agents', { agent_ids: [id], mode: 'all', timeout_ms: 3000 })
    expect(readFileSync(join(f.path, 'approved.txt'), 'utf8')).toBe('approved')
  })

  it('interrupts an active child without destroying its identity and continues it later', async () => {
    const f = fixture()
    let requestStarted!: () => void
    const started = new Promise<void>(resolve => { requestStarted = resolve })
    const mock = vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, _headers, body, onLine, options) => {
      const request = JSON.parse(body)
      if (request.tool_choice?.function?.name === 'set_response_mode') {
        onLine('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'mode', type: 'function', function: { name: 'set_response_mode', arguments: '{"mode":"task"}' } }] }, finish_reason: 'tool_calls' }] }))
        onLine('data: [DONE]'); return { success: true, data: '' }
      }
      requestStarted()
      return new Promise(resolve => options?.signal?.addEventListener('abort', () => resolve({ success: false, error: 'Aborted' }), { once: true }))
    })
    const receipt = await f.engine.dispatchTool('spawn_agent', { name: '停云', agent_type: 'research', capability_mode: 'read_only', objective: 'Wait for interruption' })
    const id = receipt.match(/Agent ID: ([\w-]+)/)![1]
    await started
    f.engine.getChildAgentController().interrupt(id, 'root-session')
    await f.engine.dispatchTool('wait_agents', { agent_ids: [id], mode: 'all', timeout_ms: 3000 })
    expect(f.engine.getChildAgentController().get(id, 'root-session')).toMatchObject({ name: '停云', state: 'idle', lastOutcome: 'interrupted' })
    mock.mockRestore(); streamModel(() => ({ text: 'Continued after interruption.' }))
    const followup = f.engine.followupChildAgent(id, 'Continue now')
    const execution = followup.match(/Execution ID: ([\w-]+)/)![1]
    await f.runtime.subAgentTaskManager.waitForTasks({ agentIds: [execution], mode: 'all', timeoutMs: 3000 })
    expect(f.engine.getChildAgentController().get(id, 'root-session').finalText).toContain('Continued')
  })

  it('borrows MCP tools while enforcing read-only calls and owning child-specific system connections', async () => {
    const f = fixture()
    const writes = vi.fn(async () => 'MCP_WRITE')
    f.runtime.mcpClient.registerLocalServer({ name: 'fixture', tools: [
      { name: 'read', description: 'Read data', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true },
        hostPolicy: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, resources: [{ kind: 'external', access: 'read', scope: 'external' }] } },
      { name: 'write', description: 'Write data', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
    ], handler: async name => name === 'write' ? writes() : 'MCP_READ' })
    let round = 0
    streamModel(input => {
      const text = JSON.stringify(input.messages)
      if (text.includes('MCP_READ')) return { text: 'Read succeeded through inherited MCP.' }
      if (++round === 1) return { tools: [{ name: 'fixture__write', args: {} }] }
      return { tools: [{ name: 'fixture__read', args: {} }] }
    })
    const id = await spawn(f, '知微', 'read_only')
    expect(writes).not.toHaveBeenCalled()
    expect(f.engine.getChildAgentController().get(id, 'root-session').finalText).toContain('Read succeeded')
    await f.engine.getChildAgentController().close(id, 'root-session')
    expect(f.runtime.mcpClient.getConnection('fixture')?.status).toBe('connected')
  })

  it('rejects duplicate names without starting another child and keeps a closed session readable', async () => {
    const f = fixture(); streamModel(() => ({ text: 'done' }))
    const id = await spawn(f, '砺石', 'full')
    await expect(spawn(f, '砺石', 'full')).rejects.toThrow('name')
    await f.engine.getChildAgentController().close(id, 'root-session')
    expect(f.engine.getChildAgentController().read(id, 'root-session').agent.state).toBe('closed')
    expect(() => f.engine.followupChildAgent(id, 'more')).toThrow('closed')
  })
  it('rejects unnamed production delegation instead of silently using the old execution loop', async () => {
    const f = fixture()
    const fetch = vi.spyOn(globalThis, 'fetch')
    await expect(f.engine.dispatchTool('spawn_agent', { agent_type: 'worker', objective: 'No identity' })).rejects.toThrow('name')
    expect(f.runtime.subAgentTaskManager.listTasks()).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('resolves the stable identity to the latest execution for detach, read, wait and retry', async () => {
    const f = fixture(); streamModel(() => ({ text: 'finished' }))
    const id = await spawn(f, '恒星', 'full')
    const firstExecution = f.engine.getChildAgentController().get(id, 'root-session').executionId
    expect(firstExecution).not.toBe(id)
    const followup = f.engine.followupChildAgent(id, 'second execution')
    const execution = followup.match(/Execution ID: ([a-zA-Z0-9_-]+)/)![1]
    await f.runtime.subAgentTaskManager.waitForTasks({ agentIds: [execution], mode: 'all', timeoutMs: 3000 })
    await f.engine.dispatchTool('detach_agent', { agent_id: id })
    expect(f.runtime.subAgentTaskManager.getTask(execution)?.joinPolicy).toBe('detached')
    expect(f.runtime.subAgentTaskManager.getTask(firstExecution)?.joinPolicy).toBe('required')
    const waited = await f.engine.dispatchTool('wait_agents', { agent_ids: [id], include_results: true })
    expect(waited).toContain('finished')
    expect(waited).toContain('- agentId: ' + id)
    expect(waited).toContain('executionId: ' + execution)
    const read = await f.engine.dispatchTool('read_agent', { agent_id: execution })
    expect(JSON.parse(String(read)).agent.agentId).toBe(id)
    expect(JSON.parse(String(read)).agent.executionId).toBe(execution)
    const retry = f.engine.retrySubAgentTask(id)
    await f.runtime.subAgentTaskManager.waitForTasks({ agentIds: [retry.id], mode: 'all', timeoutMs: 3000 })
    const controller = f.engine.getChildAgentController()
    expect(controller.list('root-session')).toHaveLength(1)
    expect(controller.get(id, 'root-session').executionId).toBe(retry.id)
    expect(f.runtime.subAgentTaskManager.getTask(retry.id)?.retryOf).toBe(execution)
  })

  it('fences duplicate concurrent launches before a child record exists', async () => {
    const f = fixture(); streamModel(() => ({ text: 'done' }))
    const launches = await Promise.allSettled([1, 2].map(() => f.engine.dispatchTool('spawn_agent', { name: '同名', agent_type: 'worker', objective: 'Run once' })))
    expect(launches.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(f.runtime.subAgentTaskManager.listTasks()).toHaveLength(1)
  })

  it('closes admission synchronously and shares shutdown without reopening the child', async () => {
    const f = fixture(); streamModel(() => ({ text: 'done' }))
    const id = await spawn(f, '暮云', 'full')
    const controller = f.engine.getChildAgentController()
    const close = controller.close(id, 'root-session')
    expect(controller.close(id, 'root-session')).toBe(close)
    expect(() => f.engine.followupChildAgent(id, 'cannot reopen')).toThrow('closed')
    await close
    expect(controller.get(id, 'root-session').state).toBe('closed')
    const shutdown = controller.destroy()
    expect(controller.destroy()).toBe(shutdown)
    await shutdown
  })

  it('narrows reused child permissions when the parent authority is reduced', async () => {
    const f = fixture(); streamModel(() => ({ text: 'first run complete' }))
    const id = await spawn(f, '守界', 'full')
    f.engine.updateRuntimeConfiguration({ capabilityProfile: 'read-only' })
    vi.restoreAllMocks()
    const write = vi.spyOn(NodeToolExecutor.prototype, 'writeFile')
    let rounds = 0
    streamModel(input => {
      expect(input.tools.some((tool: any) => tool.function?.name === 'write_file')).toBe(false)
      if (++rounds === 1) return { tools: [{ name: 'write_file', args: { path: 'forbidden-followup.txt', content: 'no' } }] }
      return { text: 'continued with reduced permissions' }
    })
    const followup = f.engine.followupChildAgent(id, 'Work with reduced authority')
    const execution = followup.match(/Execution ID: ([a-zA-Z0-9_-]+)/)![1]
    await f.runtime.subAgentTaskManager.waitForTasks({ agentIds: [execution], mode: 'all', timeoutMs: 3000 })
    expect(write).not.toHaveBeenCalled()
    expect(f.engine.getChildAgentController().get(id, 'root-session').effectiveCapabilityProfile).toBe('read-only')
  })
  it('enforces custom role output and tool-round budgets in the shared engine', async () => {
    const f = fixture()
    writeFileSync(join(f.path, 'budget-source.txt'), 'source')
    registerAgent({ id: 'bounded_role_fixture', label: 'Bounded', description: 'Bounded role', systemPrompt: 'Read once', maxTurns: 1, maxParallel: 1, maxOutputTokens: 256 })
    let workingRequests = 0
    streamModel(input => {
      workingRequests++
      expect(input.max_tokens ?? input.max_completion_tokens).toBe(256)
      return { tools: [{ name: 'read_file', args: { path: 'budget-source.txt' } }] }
    })
    const receipt = await f.engine.dispatchTool('spawn_agent', { name: '有界', agent_type: 'bounded_role_fixture', objective: 'Read source' })
    const id = String(receipt).match(/Agent ID: ([a-zA-Z0-9_-]+)/)![1]
    await f.engine.dispatchTool('wait_agents', { agent_ids: [id], timeout_ms: 3000 })
    const child = f.engine.getChildAgentController().get(id, 'root-session')
    expect(workingRequests).toBe(1)
    expect(child.lastOutcome).toBe('partial')
    expect(child.finalText).toContain('Stopped after 1 tool rounds')
  })
  it('does not widen a parent tool-round limit when a child role allows more rounds', async () => {
    const f = fixture()
    f.engine.updateRuntimeConfiguration({ maxToolRounds: 1 })
    writeFileSync(join(f.path, 'source.txt'), 'source')
    registerAgent({ id: 'parent_limit_fixture', label: 'Parent bounded', description: 'Parent bounded', systemPrompt: 'Read', maxTurns: 3, maxParallel: 3 })
    let requests = 0
    streamModel(() => { requests++; return { tools: [{ name: 'read_file', args: { path: 'source.txt' } }] } })
    const receipt = await f.engine.dispatchTool('spawn_agent', { name: '守界', agent_type: 'parent_limit_fixture', objective: 'Read' })
    const id = String(receipt).match(/Agent ID: ([a-zA-Z0-9_-]+)/)![1]
    await f.engine.dispatchTool('wait_agents', { agent_ids: [id], timeout_ms: 3000 })
    expect(requests).toBe(1)
    expect(f.engine.getChildAgentController().get(id, 'root-session').finalText).toContain('Stopped after 1 tool rounds')
  })
  it('rejects a completed-looking answer when role evidence requirements are unmet', async () => {
    const f = fixture(); streamModel(() => ({ text: 'An unverified claim' }))
    registerAgent({ id: 'evidence_role_fixture', label: 'Evidence', description: 'Evidence role', systemPrompt: 'Verify sources', maxTurns: 4, maxParallel: 1, requiredToolCalls: { read_file: 1 } })
    const receipt = await f.engine.dispatchTool('spawn_agent', { name: '求证', agent_type: 'evidence_role_fixture', objective: 'Verify before reporting' })
    const id = String(receipt).match(/Agent ID: ([a-zA-Z0-9_-]+)/)![1]
    await f.engine.dispatchTool('wait_agents', { agent_ids: [id], timeout_ms: 3000 })
    const child = f.engine.getChildAgentController().get(id, 'root-session')
    expect(child.lastOutcome).toBe('partial')
    expect(child.error).toContain('read_file (0/1)')
    expect(f.runtime.subAgentTaskManager.getTask(child.executionId)?.runtimeTask.status).toBe('failed')
  })

  it('aborts a stalled shared-runtime model request at the role deadline', async () => {
    const f = fixture()
    registerAgent({ id: 'deadline_role_fixture', label: 'Deadline', description: 'Deadline role', systemPrompt: 'Finish in time', maxTurns: 4, maxParallel: 1, requestTimeoutMs: 15 })
    vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, _headers, _body, _onLine, options) =>
      new Promise(resolve => {
        if (options?.signal?.aborted) resolve({ success: false, error: 'Aborted' })
        else options?.signal?.addEventListener('abort', () => resolve({ success: false, error: 'Aborted' }), { once: true })
      }))
    const receipt = await f.engine.dispatchTool('spawn_agent', { name: '时限', agent_type: 'deadline_role_fixture', objective: 'Do not hang' })
    const id = String(receipt).match(/Agent ID: ([a-zA-Z0-9_-]+)/)![1]
    await f.engine.dispatchTool('wait_agents', { agent_ids: [id], timeout_ms: 3000 })
    const child = f.engine.getChildAgentController().get(id, 'root-session')
    expect(child).toMatchObject({ state: 'idle', lastOutcome: 'failed' })
    expect(child.error).toContain('model request timed out after 15ms')
    expect(f.runtime.subAgentTaskManager.getTask(child.executionId)?.runtimeTask.status).toBe('failed')
  })

  it('runs a child worker in an isolated Git worktree without mutating the parent workspace', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'tf-child-wt-'))
    workspaces.push(repo)
    execFileSync('git', ['init', '-q'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 'fixture@example.com'], { cwd: repo })
    writeFileSync(join(repo, 'shared.ts'), 'export const base = 1\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo })

    const f = fixture(repo)
    let callNum = 0
    streamModel(() => {
      callNum += 1
      return callNum === 1
        ? { tools: [{ name: 'write_file', args: { path: 'isolated.ts', content: 'export const isolated = 42\n' } }] }
        : { text: 'Implemented in isolated worktree.' }
    })

    const receipt = await f.engine.dispatchTool('spawn_agent', {
      name: '分支工兵',
      agent_type: 'worker',
      capability_mode: 'full',
      isolation: 'worktree',
      objective: 'Add isolated.ts',
    })
    expect(String(receipt)).toContain('[isolated Git worktree]')
    const id = String(receipt).match(/Agent ID: ([a-zA-Z0-9_-]+)/)![1]
    const waitOutput = String(await f.engine.dispatchTool('wait_agents', { agent_ids: [id], timeout_ms: 5000 }))

    const child = f.engine.getChildAgentController().get(id, 'root-session')
    expect(child.isolation).toBe('worktree')
    expect(child.worktreePath).toBeTruthy()
    expect(existsSync(join(repo, 'isolated.ts'))).toBe(false)
    expect(readFileSync(join(child.worktreePath!, 'isolated.ts'), 'utf8')).toBe('export const isolated = 42\n')
    expect(child.finalText).toContain('<worktree_isolation')
    expect(child.finalText).toContain('<subagent_receipt')
    expect(child.finalText).toContain('isolated.ts')
    expect(child.receipt).toMatchObject({
      changedFiles: ['isolated.ts'],
      verificationStatus: 'none',
      worktree: {
        branchName: expect.stringMatching(/^flux\/worktree-/),
        worktreePath: child.worktreePath,
        clean: false,
      },
    })
    expect(
      execFileSync('git', ['rev-parse', '--verify', `refs/heads/${child.receipt!.worktree!.branchName}`], {
        cwd: repo,
        encoding: 'utf8',
      }).trim(),
    ).toMatch(/^[0-9a-f]{40}$/)
    expect(waitOutput).toContain('verificationStatus: none')
    expect(waitOutput).toContain('changedFiles: isolated.ts')
    expect(waitOutput).toContain(`worktreeBranch: ${child.receipt!.worktree!.branchName}`)
    expect(waitOutput).toContain(`worktreePath: ${child.worktreePath}`)
    // Cleanup dirty test worktree at end of test
    workspaces.push(child.worktreePath!)
  })

  it('recreates resident child runtime and preserves turn history when followup_agent runs after a clean worktree was deleted (SPEC-24)', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'tf-child-wt-followup-'))
    workspaces.push(repo)
    execFileSync('git', ['init', '-q'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 'fixture@example.com'], { cwd: repo })
    writeFileSync(join(repo, 'shared.ts'), 'export const seed = 7\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo })

    const f = fixture(repo)
    let round = 0
    streamModel(input => {
      round += 1
      const serialized = JSON.stringify(input.messages)
      if (round === 1) {
        return { tools: [{ name: 'read_file', args: { path: 'shared.ts' } }] }
      }
      if (round === 2) {
        expect(serialized).toContain('seed = 7')
        return { text: 'ROUND_ONE_CLEAN_INSPECTION_DONE' }
      }
      if (round === 3) {
        // Must have restored Round 1 transcript turns onto the recreated runtime
        expect(serialized).toContain('ROUND_ONE_CLEAN_INSPECTION_DONE')
        return { tools: [{ name: 'read_file', args: { path: 'shared.ts' } }] }
      }
      if (round === 4) {
        expect(serialized).not.toContain('ENOENT')
        expect(serialized).toContain('seed = 7')
        return { tools: [{ name: 'write_file', args: { path: 'followup-created.ts', content: 'export const ok = true\n' } }] }
      }
      return { text: 'ROUND_TWO_FOLLOWUP_WRITE_DONE' }
    })

    const spawnOut = await f.engine.dispatchTool('spawn_agent', {
      name: '复用了无痕分支',
      agent_type: 'worker',
      capability_mode: 'full',
      isolation: 'worktree',
      objective: 'Inspect shared.ts without editing',
    })
    const id = String(spawnOut).match(/Agent ID: ([a-zA-Z0-9_-]+)/)![1]
    await f.engine.dispatchTool('wait_agents', { agent_ids: [id], timeout_ms: 5000 })

    const controller = f.engine.getChildAgentController()
    const afterRound1 = controller.get(id, 'root-session')
    // Clean worktree was physically removed after Round 1 while runtime remained resident
    expect(afterRound1.worktreePath).toBeUndefined()
    expect(controller.isResident(id)).toBe(true)

    const followupOut = f.engine.followupChildAgent(id, 'Now read shared.ts and create followup-created.ts')
    const execId = followupOut.match(/Execution ID: ([a-zA-Z0-9_-]+)/)![1]
    await f.runtime.subAgentTaskManager.waitForTasks({ agentIds: [execId], mode: 'all', timeoutMs: 5000 })

    const afterRound2 = controller.get(id, 'root-session')
    expect(afterRound2.lastOutcome).toBe('completed')
    expect(afterRound2.finalText).toContain('ROUND_TWO_FOLLOWUP_WRITE_DONE')
    expect(afterRound2.worktreePath).toBeTruthy()
    expect(readFileSync(join(afterRound2.worktreePath!, 'followup-created.ts'), 'utf8')).toBe('export const ok = true\n')
    workspaces.push(afterRound2.worktreePath!)
  })

  it('counts reasoningTokens in subAgentBudget enforcement', async () => {
    const f = fixture()
    // prompt=10 + completion=10 = 20 (< 50), plus reasoning_tokens=40 -> total 60 >= 50 budget!
    f.engine.setSubAgentBudget({ maxTokensPerRun: 50, maxRequestsPerRun: 0 })
    writeFileSync(join(f.path, 'r.txt'), 'hello')
    const spy = vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, _headers, _body, onLine) => {
      onLine(
        'data: ' + JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{ index: 0, id: 'tc-r', type: 'function', function: { name: 'read_file', arguments: '{"path":"r.txt"}' } }],
            },
            finish_reason: 'tool_calls',
          }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 10,
            completion_tokens_details: { reasoning_tokens: 40 },
          },
        }),
      )
      onLine('data: [DONE]')
      return { success: true, data: '' }
    })
    const id = await spawn(f, '推理预算', 'read_only')
    expect(spy).toHaveBeenCalledTimes(1)
    expect(f.engine.getChildAgentController().get(id, 'root-session').lastOutcome).toBe('failed')
  })

  it('populates SubAgentHandoffReceipt from FactLedger with verified and stale_after_edit states', async () => {
    const f = fixture()
    let step = 0
    streamModel(() => {
      step += 1
      if (step === 1) {
        // Trigger a non-existent file read dead-end first
        return { tools: [{ name: 'read_file', args: { path: 'missing-file.ts' } }] }
      }
      if (step === 2) {
        return { tools: [{ name: 'write_file', args: { path: 'feature.ts', content: 'export const ok = true\n' } }] }
      }
      if (step === 3) {
        return {
          tools: [{
            name: 'run_command',
            args: { command: 'node -e "process.exit(0)" # vitest', display_kind: 'check', display_title: 'Run vitest check' },
          }],
        }
      }
      if (step === 4) {
        return { text: 'Implemented feature.ts and verified.' }
      }
      // Follow-up mutates feature.ts without re-running tests -> stale_after_edit
      if (step === 5) {
        return { tools: [{ name: 'read_file', args: { path: 'feature.ts' } }] }
      }
      if (step === 6) {
        return {
          tools: [{
            name: 'edit_file',
            args: { path: 'feature.ts', old_content: 'ok = true', new_content: 'ok = false' },
          }],
        }
      }
      return { text: 'Updated feature.ts without re-running tests.' }
    })

    const id = await spawn(f, '核验工兵', 'full', 'Implement feature.ts and verify')
    const controller = f.engine.getChildAgentController()
    const firstSnap = controller.get(id, 'root-session')
    const firstTask = f.runtime.subAgentTaskManager.getTask(firstSnap.executionId)
    const firstResult = firstTask?.result as { receipt?: any; finalText?: string }

    expect(firstResult?.receipt).toMatchObject({
      changedFiles: ['feature.ts'],
      verificationStatus: 'verified',
    })
    expect(firstResult?.receipt?.verificationSummary).toContain('vitest')
    expect(firstResult?.receipt?.deadEndsCount).toBeGreaterThanOrEqual(1)
    expect(firstSnap.finalText).toContain('<subagent_receipt status="completed" verified="verified" changed_files="feature.ts"')

    // Follow-up edits feature.ts without re-verifying -> receipt reports stale_after_edit
    const followup = f.engine.followupChildAgent(id, 'Flip ok to false')
    const execId = followup.match(/Execution ID: ([\w-]+)/)![1]
    await f.runtime.subAgentTaskManager.waitForTasks({ agentIds: [execId], mode: 'all', timeoutMs: 3000 })
    const secondSnap = controller.get(id, 'root-session')
    expect(secondSnap.receipt).toMatchObject({
      changedFiles: ['feature.ts'],
      verificationStatus: 'stale_after_edit',
    })
    expect(secondSnap.finalText).toContain('verified="stale_after_edit"')
  })

  it('defaults reviewer to read_only without receipt noise, inherits parentModel without catalog, and routes verifier via discovered catalog', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'tf-openai-routing-'))
    workspaces.push(ws)
    writeFileSync(join(ws, 'target.ts'), 'export const value = 1\n')
    const runtime = createAgentRuntime({
      workspacePath: ws,
      workspaceName: 'openai-routing',
      conversationId: 'openai-root',
      connectMcp: false,
      approvalPolicy: 'full',
      config: {
        provider: 'openai',
        apiKey: 'fixture',
        baseUrl: 'http://openai.fixture/v1',
        model: 'gpt-6.2-astra',
        contextWindow: 128_000,
        maxTokens: 4096,
        gitEnabled: false,
      },
    })
    runtimes.push(runtime)
    const engine = runtime.engine as any
    engine.workExecution.startRun('openai-run', 'Review and verify target.ts', Date.now())

    const observedModels = new Map<string, string>()
    const callCounts = new Map<string, number>()
    vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, headers, body, onLine) => {
      const convId = headers['x-fluxagent-conversation-id'] || 'unknown'
      const req = JSON.parse(body) as { model: string }
      observedModels.set(convId, req.model)
      const round = (callCounts.get(convId) || 0) + 1
      callCounts.set(convId, round)
      const delta = round === 1
        ? { tool_calls: [{ index: 0, id: 'r-' + round, type: 'function', function: { name: 'read_file', arguments: '{"path":"target.ts"}' } }] }
        : { content: 'target.ts:1 reviewed cleanly with zero defects.' }
      const hasTools = 'tool_calls' in delta
      onLine(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: hasTools ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}`)
      onLine('data: [DONE]')
      return { success: true, data: '' }
    })

    const reviewerSpawn = await engine.dispatchTool('spawn_agent', {
      name: '审阅官',
      agent_type: 'reviewer',
      objective: 'Review target.ts',
    })
    const reviewerId = String(reviewerSpawn).match(/Agent ID: ([\w-]+)/)![1]
    await engine.dispatchTool('wait_agents', { agent_ids: [reviewerId], mode: 'all', timeout_ms: 5000 })

    runtime.engine.setAvailableModelPresets(['gpt-6.2-astra', 'gpt-6.2-astra-mini', 'gpt-5-mini'])
    const verifierSpawn = await engine.dispatchTool('spawn_agent', {
      name: '快检员',
      agent_type: 'verifier',
      objective: 'Check target.ts',
    })
    const verifierId = String(verifierSpawn).match(/Agent ID: ([\w-]+)/)![1]
    await engine.dispatchTool('wait_agents', { agent_ids: [verifierId], mode: 'all', timeout_ms: 5000 })

    const controller = runtime.engine.getChildAgentController()!
    const reviewerSnap = controller.get(reviewerId, 'openai-root')
    expect(reviewerSnap.mode).toBe('read_only')
    expect(reviewerSnap.effectiveCapabilityProfile).toBe('read-only')
    expect(reviewerSnap.receipt).toMatchObject({ changedFiles: [], verificationStatus: 'none' })
    expect(reviewerSnap.finalText).not.toContain('<subagent_receipt')
    expect(observedModels.get(reviewerId)).toBe('gpt-6.2-astra')
    expect(observedModels.get(verifierId)).toBe('gpt-6.2-astra-mini')
  })

  it('executes swarm_plan, swarm_claim, swarm_message, swarm_status, and swarm_complete through AgentOrchestrator.dispatchSwarmTool', async () => {
    const f = fixture()
    const orchestrator = f.engine.orchestration

    // Cycle rejection leaves board untouched
    const badPlan = await orchestrator.dispatchSwarmTool('swarm_plan', {
      tasks: [
        { id: 'a', title: 'Task A', blocked_by: ['b'] },
        { id: 'b', title: 'Task B', blocked_by: ['a'] },
      ],
    }, 'root-session')
    expect(badPlan.isError).toBe(true)
    expect(badPlan.errorKind).toBe('validation')

    // Valid DAG plan
    const planned = await orchestrator.dispatchSwarmTool('swarm_plan', {
      tasks: [
        { id: 'schema', title: 'Define contract schema', mode: 'workspace-write', role: 'worker' },
        { id: 'review', title: 'Review schema', blocked_by: ['schema'], mode: 'read-only', role: 'reviewer' },
        { id: 'verify', title: 'Verify build', blocked_by: ['schema'], mode: 'read-only', role: 'verifier' },
      ],
    }, 'root-session')
    expect(planned.isError).toBe(false)
    const plannedData = JSON.parse(planned.output)
    expect(plannedData.readyTaskIds).toEqual(['schema'])

    // Claim root task; downstream remains blocked
    const firstClaim = await orchestrator.dispatchSwarmTool('swarm_claim', { agent_id: 'worker-1' }, 'root-session')
    expect(firstClaim.isError).toBe(false)
    expect(JSON.parse(firstClaim.output)).toMatchObject({
      claimed: true,
      task: { id: 'schema', status: 'in_progress', ownerAgentId: 'worker-1' },
    })
    const blockedClaim = await orchestrator.dispatchSwarmTool('swarm_claim', { agent_id: 'reviewer-1' }, 'root-session')
    expect(JSON.parse(blockedClaim.output).claimed).toBe(false)

    // Post sibling message and inspect via swarm_status
    const msgRes = await orchestrator.dispatchSwarmTool('swarm_message', {
      from: 'worker-1',
      to: 'reviewer-1',
      content: 'Schema updated in subAgentTypes.ts',
    }, 'root-session')
    expect(msgRes.isError).toBe(false)

    const statusBefore = JSON.parse((await orchestrator.dispatchSwarmTool('swarm_status', {}, 'root-session')).output)
    expect(statusBefore.counts).toMatchObject({ total: 3, in_progress: 1, pending: 2, ready: 0 })
    expect(statusBefore.peerMessages).toHaveLength(1)
    expect(statusBefore.peerMessages[0].content).toContain('subAgentTypes.ts')

    // Complete root task -> unblocks review & verify
    const completed = await orchestrator.dispatchSwarmTool('swarm_complete', {
      task_id: 'schema',
      agent_id: 'worker-1',
      artifacts: ['packages/contracts/src/subAgentTypes.ts'],
      summary: 'Added SubAgentHandoffReceipt',
    }, 'root-session')
    expect(completed.isError).toBe(false)
    expect(JSON.parse(completed.output)).toMatchObject({
      summary: 'Added SubAgentHandoffReceipt',
      task: { id: 'schema', status: 'completed', artifacts: ['packages/contracts/src/subAgentTypes.ts'] },
    })

    const statusAfter = JSON.parse((await orchestrator.dispatchSwarmTool('swarm_status', { agent_id: 'reviewer-1' }, 'root-session')).output)
    expect(statusAfter.readyTaskIds).toEqual(['review', 'verify'])
    expect(statusAfter.peerMessages).toHaveLength(1)

    // Claim and mark 'verify' failed with error
    await orchestrator.dispatchSwarmTool('swarm_claim', { agent_id: 'reviewer-1' }, 'root-session')
    await orchestrator.dispatchSwarmTool('swarm_claim', { agent_id: 'verifier-1' }, 'root-session')
    const failedVerify = await orchestrator.dispatchSwarmTool('swarm_complete', {
      task_id: 'verify',
      agent_id: 'verifier-1',
      status: 'failed',
      error: 'Typecheck failed on line 42',
    }, 'root-session')
    expect(failedVerify.isError).toBe(false)
    expect(JSON.parse(failedVerify.output).task).toMatchObject({
      id: 'verify',
      status: 'failed',
      error: 'Typecheck failed on line 42',
    })
  })
})
