import { NodeToolExecutor } from '@fluxos/tools/nodeToolExecutor'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentRuntime } from './runtime/agentRuntime'
import { registerAgent } from './subAgentRegistry'
import type { ToolResultData } from '@fluxos/contracts/toolResultData'

function registerTestAgent(id: string): void {
  registerAgent({
    id,
    label: id,
    description: 'Background subagent lifecycle fixture',
    systemPrompt: 'Complete the requested read-only task and return a concise result.',
    maxTurns: 2,
    maxParallel: 2,
    thinking: 'disabled',
  })
}

async function waitForStatus(getStatus: () => string | undefined, expected: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (getStatus() === expected) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`Timed out waiting for subagent status ${expected}; received ${getStatus()}`)
}

describe('AgentEngine background subagent tools', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('offers the built-in research agent without project definitions', async () => {
    const workspacePath = mkdtempSync(path.join(tmpdir(), 'fluxagent-agent-engine-empty-'))
    const runtime = createAgentRuntime({
      workspacePath,
      workspaceName: 'empty-agent-test',
      conversationId: 'conversation-empty',
      connectMcp: false,
      config: {
        provider: 'custom',
        apiKey: 'test',
        baseUrl: 'http://example.test',
        model: 'test-model',
        contextWindow: 100_000,
        maxTokens: 4096,
      },
    })

    try {
      const disabledTools = (runtime.engine as unknown as {
        modelDisabledToolNames: () => string[]
      }).modelDisabledToolNames()
      expect(disabledTools).not.toContain('spawn_agent')
      expect(runtime.engine.getAgentDefinitions()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'research' })]))
      expect(disabledTools).not.toContain('list_agents')
      expect(disabledTools).not.toContain('read_agent')
      expect(disabledTools).not.toContain('cancel_agent')
    } finally {
      await runtime.destroy()
      rmSync(workspacePath, { recursive: true, force: true })
    }
  })

  it('returns an agent ID immediately, then exposes the persisted result', async () => {
    const workspacePath = mkdtempSync(path.join(tmpdir(), 'fluxagent-agent-engine-bg-'))
    registerTestAgent('background_test_agent')
    const runtime = createAgentRuntime({
      workspacePath,
      workspaceName: 'background-agent-test',
      conversationId: 'conversation-bg',
      approvalPolicy: 'full',
      connectMcp: false,
      config: {
        provider: 'custom',
        apiKey: 'test',
        baseUrl: 'http://example.test',
        model: 'test-model',
        contextWindow: 100_000,
        maxTokens: 4096,
      },
    })
    const dispatchToolRaw = (runtime.engine as unknown as {
      dispatchTool: (name: string, args: Record<string, unknown>) => Promise<string | { output: string; data?: ToolResultData }>
    }).dispatchTool.bind(runtime.engine)
    let childOrdinal = 0
    const dispatchTool = (name: string, args: Record<string, unknown>) => dispatchToolRaw(name, name === 'spawn_agent' ? { name: 'Test child ' + ++childOrdinal, ...args } : args)
    let resolveFetch!: (response: Response) => void
    const events: Array<{ type: string }> = []
    const unsubscribe = runtime.engine.subscribe(event => events.push(event))
    globalThis.fetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      resolveFetch = resolve
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('Aborted')
        error.name = 'AbortError'
        reject(error)
      }, { once: true })
    })) as unknown as typeof fetch

    vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, _headers, body, onLine) => {
      const input = JSON.parse(body)
      if (input.tool_choice?.function?.name === 'set_response_mode') {
        onLine('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'mode', type: 'function', function: { name: 'set_response_mode', arguments: '{"mode":"task"}' } }] }, finish_reason: 'tool_calls' }] }))
      } else {
        const response = await new Promise<Response>(resolve => { resolveFetch = resolve })
        const data = await response.json() as { choices: Array<{ message: { content: string } }> }
        onLine('data: ' + JSON.stringify({ choices: [{ delta: { content: data.choices[0]!.message.content }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 10 } }))
      }
      onLine('data: [DONE]')
      return { success: true, data: '' }
    })

    try {
      const launchResult = await dispatchTool('spawn_agent', {
        agent_type: 'background_test_agent',
        objective: 'Find the runtime entry point',
      })
      if (typeof launchResult !== 'string') throw new Error('Expected a subagent launch receipt')
      const agentId = launchResult.match(/Agent ID: ([\w-]+)/)?.[1]

      expect(agentId).toBeTruthy()
      expect(runtime.subAgentTaskManager.listTasks().find(task => task.agentSessionId === agentId)?.runtimeTask.status).toBe('running')
      expect(JSON.parse(String(await dispatchTool('list_agents', {})))).toEqual(expect.arrayContaining([expect.objectContaining({ agentId, state: 'running' })]))

      await vi.waitFor(() => expect(resolveFetch).toBeTypeOf('function'), { timeout: 2_500 })
      resolveFetch(new Response(JSON.stringify({
        choices: [{ message: { content: 'The runtime starts in agentRuntime.ts.' }, finish_reason: 'stop' }],
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The runtime starts in agentRuntime.ts.' }] }],
      }), { status: 200 }))
      await waitForStatus(() => runtime.subAgentTaskManager.listTasks().find(task => task.agentSessionId === agentId)?.runtimeTask.status, 'completed')

      const result = await dispatchTool('read_agent', { agent_id: agentId })
      expect(JSON.parse(String(result)).agent.lastOutcome).toBe('completed')
      expect(result).toContain('The runtime starts in agentRuntime.ts.')
      expect(events.some(event => event.type === 'subagent:progress')).toBe(true)
    } finally {
      unsubscribe()
      await runtime.destroy()
      rmSync(workspacePath, { recursive: true, force: true })
    }
  })

  it('cancels a running agent by ID', async () => {
    const workspacePath = mkdtempSync(path.join(tmpdir(), 'fluxagent-agent-engine-cancel-'))
    registerTestAgent('cancel_test_agent')
    const runtime = createAgentRuntime({
      workspacePath,
      workspaceName: 'cancel-agent-test',
      conversationId: 'conversation-cancel',
      approvalPolicy: 'full',
      connectMcp: false,
      config: {
        provider: 'custom',
        apiKey: 'test',
        baseUrl: 'http://example.test',
        model: 'test-model',
        contextWindow: 100_000,
        maxTokens: 4096,
      },
    })
    const dispatchToolRaw = (runtime.engine as unknown as {
      dispatchTool: (name: string, args: Record<string, unknown>) => Promise<string>
    }).dispatchTool.bind(runtime.engine)
    let childOrdinal = 0
    const dispatchTool = (name: string, args: Record<string, unknown>) => dispatchToolRaw(name, name === 'spawn_agent' ? { name: 'Test child ' + ++childOrdinal, ...args } : args)
    globalThis.fetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('Aborted')
        error.name = 'AbortError'
        reject(error)
      }, { once: true })
    })) as unknown as typeof fetch

    try {
      const launchResult = await dispatchTool('spawn_agent', {
        agent_type: 'cancel_test_agent',
        objective: 'Review cancellation behavior',
      })
      const agentId = launchResult.match(/Agent ID: ([\w-]+)/)?.[1]
      expect(agentId).toBeTruthy()

      expect(await dispatchTool('cancel_agent', { agent_id: agentId })).toContain('is stopped')
      await waitForStatus(() => runtime.subAgentTaskManager.listTasks().find(task => task.agentSessionId === agentId)?.runtimeTask.status, 'stopped')
      expect(JSON.parse(String(await dispatchTool('read_agent', { agent_id: agentId }))).agent.lastOutcome).toBe('interrupted')
    } finally {
      await runtime.destroy()
      rmSync(workspacePath, { recursive: true, force: true })
    }
  })

  it('waits for a running subagent with a timeout snapshot and supports detach', async () => {
    const workspacePath = mkdtempSync(path.join(tmpdir(), 'fluxagent-agent-engine-wait-'))
    registerTestAgent('wait_test_agent')
    const runtime = createAgentRuntime({
      workspacePath,
      workspaceName: 'wait-agent-test',
      conversationId: 'conversation-wait',
      approvalPolicy: 'full',
      connectMcp: false,
      config: { provider: 'custom', apiKey: 'test', baseUrl: 'http://example.test', model: 'test-model', contextWindow: 100_000, maxTokens: 4096 },
    })
    const dispatchToolRaw = (runtime.engine as unknown as {
      dispatchTool: (name: string, args: Record<string, unknown>) => Promise<string | { output: string }>
    }).dispatchTool.bind(runtime.engine)
    let childOrdinal = 0
    const dispatchTool = (name: string, args: Record<string, unknown>) => dispatchToolRaw(name, name === 'spawn_agent' ? { name: 'Test child ' + ++childOrdinal, ...args } : args)
    globalThis.fetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true })
    })) as unknown as typeof fetch

    try {
      const launch = await dispatchTool('spawn_agent', {
        agent_type: 'wait_test_agent',
        objective: 'Wait for completion',
      })
      const agentId = String(launch).match(/Agent ID: ([\w-]+)/)?.[1] || ''
      expect(agentId).not.toBe('')

      runtime.engine.setSubAgentBudget({ maxParallelPerSession: 1, maxPerRun: 1 })
      await expect(dispatchTool('spawn_agent', { agent_type: 'wait_test_agent', objective: 'Blocked child' }))
        .rejects.toThrow('concurrency limit')

      const wait = await dispatchTool('wait_agents', {
        agent_ids: [agentId],
        mode: 'all',
        timeout_ms: 10,
        include_results: true,
      })
      expect(String(wait)).toContain('timedOut=true')
      expect(String(wait)).toContain('status: still_running')

      const detached = await dispatchTool('detach_agent', { agent_id: agentId })
      expect(String(detached)).toContain('detached')
      expect(runtime.subAgentTaskManager.getRequiredUnfinished('conversation-wait', runtime.engine.getWorkExecutionSnapshot().currentRunId || undefined)).toHaveLength(0)

      const cancel = await dispatchTool('cancel_agent', { agent_id: agentId })
      expect(String(cancel)).toContain('is stopped')
    } finally {
      await runtime.destroy()
      rmSync(workspacePath, { recursive: true, force: true })
    }
  })

})
