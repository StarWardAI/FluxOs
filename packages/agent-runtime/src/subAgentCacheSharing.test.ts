import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SYSTEM_STATIC_BOUNDARY, splitSystemStaticBoundary } from '@fluxos/models'
import { NodeToolExecutor } from '@fluxos/tools/nodeToolExecutor'
import { buildSystemPrompt } from './systemPrompt'
import { createAgentRuntime, type AgentRuntime } from './runtime/agentRuntime'
import { AgentContextCoordinator } from './runtime/agentContextCoordinator'
import { DefaultAgentStateProvider } from './runtime/stateProvider'
import { AgentEngine } from './agentEngine'

const tempDirs: string[] = []
const runtimes: AgentRuntime[] = []
const engines: AgentEngine[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const rt of runtimes.splice(0)) await rt.destroy()
  for (const eng of engines.splice(0)) eng.destroy()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('SYSTEM_STATIC_BOUNDARY, Zero-Break Subagent Prefix Forking & Cache-Aware Compaction (SPEC-02 & SPEC-04 §2.4)', () => {
  it('places SYSTEM_STATIC_BOUNDARY between universal static rules and dynamic workspace/profile sections', () => {
    const promptA = buildSystemPrompt('vibe', {
      workspacePath: '/workspace/alpha',
      workspaceName: 'alpha',
      profileSystemPrompt: '<profile>user A</profile>',
    })
    const promptB = buildSystemPrompt('vibe', {
      workspacePath: '/workspace/beta',
      workspaceName: 'beta',
      profileSystemPrompt: '<profile>user B</profile>',
    })

    expect(promptA).toContain(SYSTEM_STATIC_BOUNDARY)
    const [staticA, dynamicA] = splitSystemStaticBoundary(promptA)
    const [staticB, dynamicB] = splitSystemStaticBoundary(promptB)

    // Static prefix is 100% byte-identical across different workspaces & profiles
    expect(staticA).toBe(staticB)
    expect(staticA).toContain('<identity>')
    expect(staticA).toContain('<contracts>')
    expect(dynamicA).toContain('/workspace/alpha')
    expect(dynamicB).toContain('/workspace/beta')
  })

  it('keeps child system prompt and resident tools byte-identical to parent while enforcing child permissions at runtime', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'flux-cache-fork-')))
    tempDirs.push(root)
    writeFileSync(join(root, 'notes.md'), '# Architecture\nCache-aligned prefix.\n')

    const runtime = createAgentRuntime({
      workspacePath: root,
      workspaceName: 'cache-fork-test',
      conversationId: 'parent-conv',
      connectMcp: false,
      approvalPolicy: 'full',
      surfaceSystemPrompt: '<surface>Desktop Host</surface>',
      config: {
        provider: 'anthropic',
        apiKey: 'fixture-key',
        baseUrl: 'http://anthropic.fixture/v1',
        model: 'claude-sonnet-4-6',
        contextWindow: 200_000,
        maxTokens: 4096,
        gitEnabled: false,
      },
    })
    runtimes.push(runtime)

    const parentBodies: Array<Record<string, unknown>> = []
    const childBodies: Array<Record<string, unknown>> = []
    let parentTurn = 0
    let childTurn = 0

    vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(async (_url, headers, body, onLine) => {
      const parsed = JSON.parse(body) as Record<string, unknown>
      const isParent = headers['x-fluxagent-conversation-id'] === 'parent-conv'
      const emit = (payload: unknown) => onLine(`data: ${JSON.stringify(payload)}`)

      if (isParent) {
        parentBodies.push(parsed)
        parentTurn += 1
        if (parentTurn === 1) {
          emit({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'p-spawn', name: 'spawn_agent', input: {} },
          })
          emit({
            type: 'content_block_delta',
            index: 0,
            delta: {
              type: 'input_json_delta',
              partial_json: JSON.stringify({
                name: 'cache-reader',
                agent_type: 'worker',
                capability_mode: 'read_only',
                objective: 'Inspect notes.md without mutating anything',
                fork_context: true,
              }),
            },
          })
          emit({ type: 'content_block_stop', index: 0 })
          emit({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } })
          emit({ type: 'message_stop' })
          return { success: true, data: '' }
        }
        if (parentTurn === 2) {
          emit({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'p-wait', name: 'call_tool', input: {} },
          })
          emit({
            type: 'content_block_delta',
            index: 0,
            delta: {
              type: 'input_json_delta',
              partial_json: JSON.stringify({
                name: 'wait_agents',
                arguments_json: JSON.stringify({ mode: 'all', include_results: true, timeout_ms: 5000 }),
              }),
            },
          })
          emit({ type: 'content_block_stop', index: 0 })
          emit({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } })
          emit({ type: 'message_stop' })
          return { success: true, data: '' }
        }
        emit({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Parent finished with child findings.' } })
        emit({ type: 'message_stop' })
        return { success: true, data: '' }
      }

      // Child requests
      childBodies.push(parsed)
      childTurn += 1
      if (childTurn === 1) {
        // Attempt nested spawn_agent (must be rejected by permission check even though schema is preserved!)
        emit({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'c-nested-spawn', name: 'spawn_agent', input: {} },
        })
        emit({
          type: 'content_block_delta',
          index: 0,
          delta: {
            type: 'input_json_delta',
            partial_json: JSON.stringify({
              name: 'illegal-grandchild',
              agent_type: 'worker',
              objective: 'Should be blocked',
            }),
          },
        })
        emit({ type: 'content_block_stop', index: 0 })
        emit({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } })
        emit({ type: 'message_stop' })
        return { success: true, data: '' }
      }
      emit({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Nested spawn blocked as expected; notes inspected.' } })
      emit({ type: 'message_stop' })
      return { success: true, data: '' }
    })

    await runtime.engine.run('Delegate inspection of notes.md to a read-only child with forked context.')

    expect(parentBodies.length).toBeGreaterThanOrEqual(1)
    expect(childBodies.length).toBeGreaterThanOrEqual(2)

    const parentFirst = parentBodies[0]!
    const childFirst = childBodies[0]!

    // 1. Byte-identical system blocks and tools array for 100% provider KV-cache sharing
    expect(JSON.stringify(childFirst.system)).toBe(JSON.stringify(parentFirst.system))
    expect(JSON.stringify(childFirst.tools)).toBe(JSON.stringify(parentFirst.tools))

    // 2. Role & identity directive injected into child user message, NOT system prompt
    expect(JSON.stringify(childFirst.system)).not.toContain('cache-reader')
    const childMessages = childFirst.messages as Array<{ role: string; content: unknown }>
    const allTextContent = childMessages.map(m => typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map((b: any) => `${b.text ?? ''}${b.content ?? ''}`).join('\n')
        : '').join('\n')
    expect(allTextContent).toContain('<subagent_directive name="cache-reader" role="worker">')
    // 3. fork_context=true seeded parent's initial user message into child's prefix
    expect(allTextContent).toContain('Delegate inspection of notes.md')
    // 4. Child nested spawn_agent was blocked with permission error
    const round2Messages = JSON.stringify(childBodies[1]!.messages)
    expect(round2Messages).toContain('"is_error":true')
    expect(round2Messages).toContain('permission')
  })

  it('respects provider-specific cache TTLs (5m Anthropic vs 30m OpenAI/DeepSeek) and 85% high-water micro-compaction', async () => {
    let now = 1_000_000
    const stateProvider = new DefaultAgentStateProvider()
    const coordinator = new AgentContextCoordinator(stateProvider, { now: () => now })
    coordinator.recordModelResponseTimestamp(now)

    // At +6 minutes: Anthropic 5m default TTL is cold, while OpenAI/DeepSeek 30m TTL is still warm!
    expect(coordinator.shouldColdCachePrune(now + 4 * 60_000, { provider: 'anthropic' })).toBe(false)
    expect(coordinator.shouldColdCachePrune(now + 6 * 60_000, { provider: 'anthropic' })).toBe(true)
    expect(coordinator.shouldColdCachePrune(now + 6 * 60_000, { provider: 'anthropic', cacheTtl: '1h' })).toBe(false)
    expect(coordinator.shouldColdCachePrune(now + 6 * 60_000, { provider: 'openai' })).toBe(false)
    expect(coordinator.shouldColdCachePrune(now + 6 * 60_000, { provider: 'deepseek' })).toBe(false)
    expect(coordinator.shouldColdCachePrune(now + 31 * 60_000, { provider: 'deepseek' })).toBe(true)

    // Verify 85% high-water micro-compaction on AgentEngine while cache is still warm:
    // Build an engine with a small 24k contextWindow so 8 tool turns exceed 85% of autoCompactThreshold
    // or verify warm cache < 85% keeps all 8 tool turns intact while cold cache prunes turns 1..2 and keeps last 6!
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'flux-micro-compact-')))
    tempDirs.push(root)
    const executor = new NodeToolExecutor(root)
    const provider = new DefaultAgentStateProvider(
      {
        provider: 'anthropic',
        apiKey: 'fixture',
        baseUrl: 'http://anthropic.fixture/v1',
        model: 'claude-sonnet-4-6',
        contextWindow: 200_000,
        maxTokens: 4096,
        modelCapabilities: { supportedEndpoints: ['/messages'] },
      },
      root,
    )
    const engine = new AgentEngine({ mode: 'vibe', approvalPolicy: 'full', gitEnabled: false, workspacePath: root }, executor, provider)
    engines.push(engine)

    const historicalTurns = []
    historicalTurns.push({ id: 'u-init', role: 'user' as const, content: 'Read 8 files', timestamp: 1 })
    for (let i = 1; i <= 8; i += 1) {
      historicalTurns.push({
        id: `a-${i}`,
        role: 'assistant' as const,
        content: '',
        timestamp: i * 2,
        toolCalls: [{ id: `tc-${i}`, name: 'search_content', arguments: { pattern: `token_${i}` } }],
      })
      historicalTurns.push({
        id: `tr-${i}`,
        role: 'tool_result' as const,
        content: '',
        timestamp: i * 2 + 1,
        toolResults: [{ toolCallId: `tc-${i}`, name: 'search_content', output: `MATCH_${i}_` + 'Z'.repeat(900), isError: false }],
      })
    }
    historicalTurns.push({ id: 'a-done', role: 'assistant' as const, content: 'All 8 searched.', timestamp: 100 })
    historicalTurns.push({ id: 'u-next', role: 'user' as const, content: 'Follow up question', timestamp: 101 })
    engine.restoreFromTurns(historicalTurns)

    const internal = engine as unknown as {
      contextCoordinator: AgentContextCoordinator
      prepareModelSurfaceForRequest: (cfg: any, model: any, preserved?: string) => any[]
    }

    // 1. Warm cache (only 30s elapsed on Anthropic): all 8 tool results remain 100% intact!
    internal.contextCoordinator.recordModelResponseTimestamp(Date.now() - 30_000)
    const warmProjected = internal.prepareModelSurfaceForRequest(provider.getActiveConfig(), provider.getActiveModel())
    const warmToolOutputs = warmProjected.filter(t => t.role === 'tool_result').map(t => t.toolResults[0].output as string)
    expect(warmToolOutputs).toHaveLength(8)
    expect(warmToolOutputs[0]).toContain('MATCH_1_')
    expect(warmToolOutputs[1]).toContain('MATCH_2_')

    // 2. Cold cache (6m elapsed > 5m Anthropic TTL): oldest 2 tool turns pruned, newest 6 preserved!
    internal.contextCoordinator.recordModelResponseTimestamp(Date.now() - 6 * 60_000)
    const coldProjected = internal.prepareModelSurfaceForRequest(provider.getActiveConfig(), provider.getActiveModel())
    const coldToolOutputs = coldProjected.filter(t => t.role === 'tool_result').map(t => t.toolResults[0].output as string)
    expect(coldToolOutputs).toHaveLength(8)
    expect(coldToolOutputs[0]).toContain('result omitted from model context')
    expect(coldToolOutputs[1]).toContain('result omitted from model context')
    for (let idx = 2; idx < 8; idx += 1) {
      expect(coldToolOutputs[idx]).toContain(`MATCH_${idx + 1}_`)
    }
  })

  it('keeps tools[] 100% unchanged after tool_search by default (zero KV-cache break) while call_tool invokes discovered tools, and supports promoteDiscoveredToolsToTopLevel opt-in', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'flux-tool-promote-')))
    tempDirs.push(root)
    writeFileSync(join(root, 'a.ts'), 'export const value = 1\n')
    const bodies: Array<{ tools: Array<{ function?: { name: string } }>; prompt_cache_key?: string }> = []
    const realExecutor = new NodeToolExecutor(root)
    vi.spyOn(realExecutor, 'streamMessage').mockImplementation(async (_url: string, _headers: Record<string, string>, body: string, onLine: (l: string) => void) => {
      bodies.push(JSON.parse(body))
      onLine(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}`)
      onLine('data: [DONE]')
      return { success: true, data: '' }
    })
    const provider = new DefaultAgentStateProvider(
      {
        provider: 'openai',
        apiKey: 'fixture',
        baseUrl: 'http://openai.fixture/v1',
        model: 'gpt-4o',
        contextWindow: 128_000,
        maxTokens: 4096,
        modelCapabilities: { supportedEndpoints: ['/chat/completions'] },
      },
      root,
    )

    // 1. Default (promoteDiscoveredToolsToTopLevel = false): zero-cache-break invariant
    const defaultEngine = new AgentEngine({ mode: 'vibe', approvalPolicy: 'full', gitEnabled: false, workspacePath: root }, realExecutor, provider)
    engines.push(defaultEngine)
    defaultEngine.restoreFromTurns([{ id: 'u1', role: 'user', content: 'Discover deferred tools without breaking KV cache', timestamp: 1 }])

    const defaultInternal = defaultEngine as unknown as {
      callModel: () => Promise<any>
      executeToolCalls: (calls: any[]) => Promise<any[]>
      abortController: AbortController
    }
    defaultInternal.abortController = new AbortController()

    await defaultInternal.callModel()
    const beforeDefault = bodies[0]!
    const beforeNames = beforeDefault.tools.map(t => t.function!.name)
    expect(beforeNames).not.toContain('git_commit')
    expect(beforeNames).not.toContain('repo_map')

    const [searchDefault] = await defaultInternal.executeToolCalls([{
      id: 'ts-default',
      name: 'tool_search',
      arguments: { query: 'select:git_commit,repo_map' },
    }])
    expect(searchDefault.isError).toBe(false)
    expect(defaultEngine.getPromotedToolNames()).toEqual([])

    await defaultInternal.callModel()
    const afterDefault = bodies[1]!
    expect(JSON.stringify(afterDefault.tools)).toBe(JSON.stringify(beforeDefault.tools))
    expect(afterDefault.prompt_cache_key).toBe(beforeDefault.prompt_cache_key)

    // Invoke discovered deferred tool through structured call_tool({ name, arguments })
    const [invokedDeferred] = await defaultInternal.executeToolCalls([{
      id: 'ct-repo-map',
      name: 'call_tool',
      arguments: { name: 'repo_map', arguments: { path: '.' } },
    }])
    expect(invokedDeferred.isError).toBe(false)
    expect(invokedDeferred.name).toBe('repo_map')

    // 2. Explicit opt-in (promoteDiscoveredToolsToTopLevel: true): appends discovered tools after resident prefix
    const optInEngine = new AgentEngine(
      { mode: 'vibe', approvalPolicy: 'full', gitEnabled: false, workspacePath: root, promoteDiscoveredToolsToTopLevel: true } as any,
      realExecutor,
      provider,
    )
    engines.push(optInEngine)
    optInEngine.restoreFromTurns([{ id: 'u1', role: 'user', content: 'Promote git tools explicitly', timestamp: 1 }])

    const optInInternal = optInEngine as unknown as {
      callModel: () => Promise<any>
      executeSingleTool: (call: any) => Promise<any>
      abortController: AbortController
    }
    optInInternal.abortController = new AbortController()

    await optInInternal.callModel()
    const beforeOptIn = bodies[2]!

    const searchOptIn = await optInInternal.executeSingleTool({
      id: 'ts-optin',
      name: 'tool_search',
      arguments: { query: 'select:git_commit,code_navigation' },
    })
    expect(searchOptIn.isError).toBe(false)
    expect(optInEngine.getPromotedToolNames()).toEqual(['git_commit', 'code_navigation'])

    await optInInternal.callModel()
    const afterOptIn = bodies[3]!
    const afterOptInNames = afterOptIn.tools.map(t => t.function!.name)
    expect(afterOptInNames.slice(0, beforeNames.length)).toEqual(beforeNames)
    expect(afterOptInNames.slice(beforeNames.length)).toEqual(['git_commit', 'code_navigation'])
    expect(afterOptIn.prompt_cache_key).toBe(beforeOptIn.prompt_cache_key)
  })
})
