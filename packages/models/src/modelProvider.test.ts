import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentTool } from '@fluxos/contracts/agentTypes'
import { getToolByName } from '../../tools/src/toolRegistry'
import type { ModelProtocol } from './modelProtocol'
import { SYSTEM_STATIC_BOUNDARY, clearLearnedMaxOutputTokens, getLearnedMaxOutputTokens, type CompletedStreamToolCall } from './index'
import {
  clearEndpointCapabilityCache,
  exchangeModelRequest,
  getModelProviderAdapter,
  type ModelRequestInput,
} from './modelProvider'
import { externalToolSchema, toolsToOpenAIFormat } from './toolSchemas'

const protocols: ModelProtocol[] = ['anthropic_messages', 'openai_chat', 'openai_responses']
function fixture(): ModelRequestInput {
  return { config: { provider: 'custom', apiKey: 'fixture-key', baseUrl: 'http://fixture.invalid', defaultModel: 'unlisted-fixture-model' },
    model: null, settings: { temperature: 0.3 }, systemPrompt: 'system',
    messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'task' }],
    tools: [], externalTools: [], traceHeaders: { 'x-fixture-trace': 'one' }, promptCacheKey: () => 'fixture-cache' }
}

function fixtureTool(): AgentTool {
  return {
    name: 'write_record',
    access: { source: 'builtin', exposure: 'resident', output: 'ToolResult', resources: [{ kind: 'filesystem', access: 'write', scope: 'workspace' }] },
    description: 'Write a record', category: 'write',
    isReadOnly: false, isDestructive: false, isConcurrencySafe: true,
    parameters: [
      { name: 'path', type: 'string', description: 'Destination', required: true },
      { name: 'mode', type: 'string', description: 'Mode', required: false, enum: ['append', 'replace'] },
    ],
  }
}

describe('independent model provider adapters', () => {
  afterEach(() => {
    clearLearnedMaxOutputTokens()
    clearEndpointCapabilityCache()
  })

  it.each(protocols)('%s prepares an unlisted provider model without runtime services', protocol => {
    const input = fixture(), before = JSON.stringify(input)
    const request = getModelProviderAdapter(protocol).prepare(input)
    expect(request.body.model).toBe('unlisted-fixture-model')
    expect(request.headers['x-fixture-trace']).toBe('one')
    expect(JSON.stringify(input)).toBe(before)
    expect(request.body.tools).toBeUndefined()
    expect(request.body.tool_choice).toBeUndefined()
  })

  it.each(protocols)('%s preserves external schemas and host visibility', protocol => {
    const input = fixture()
    const schema = { type: 'object', properties: { record: { type: 'object', additionalProperties: { type: 'string' } } }, required: ['record'] }
    input.externalTools = [{ name: 'mcp__fixture__write', description: 'fixture', inputSchema: schema, parameters: [] } as unknown as AgentTool]
    input.config.provider = 'openai'
    const request = getModelProviderAdapter(protocol).prepare(input)
    const tools = request.body.tools as any[]
    expect(tools).toHaveLength(1)
    expect(protocol === 'anthropic_messages' ? tools[0].input_schema : protocol === 'openai_chat' ? tools[0].function.parameters : tools[0].parameters).toEqual(schema)
    expect(protocol === 'openai_chat' ? tools[0].function.strict : tools[0].strict).toBeUndefined()
    expect(JSON.stringify(schema)).not.toContain('cache_control')
  })

  it.each(protocols)('%s applies the protocol schema contract and explicit tool capability', protocol => {
    const input = fixture()
    input.tools = [fixtureTool()]
    const request = getModelProviderAdapter(protocol).prepare(input)
    const tools = request.body.tools as any[]
    expect(tools).toHaveLength(1)
    if (protocol === 'anthropic_messages') {
      expect(tools[0].input_schema.required).toEqual(['path'])
      expect(tools[0].input_schema).not.toHaveProperty('strict')
    } else if (protocol === 'openai_chat') {
      expect(tools[0].function.parameters.required).toEqual(['path'])
      expect(tools[0].function.strict).toBeUndefined()
    } else {
      expect(tools[0].parameters.required).toEqual(['path'])
      expect(tools[0].strict).toBeUndefined()
    }

    input.config.provider = 'openai'
    const strict = getModelProviderAdapter(protocol).prepare(input)
    const strictTool = (strict.body.tools as any[])[0]
    if (protocol === 'anthropic_messages') {
      expect(strictTool.input_schema.required).toEqual(['path'])
    } else if (protocol === 'openai_chat') {
      expect(strictTool.function.strict).toBe(true)
      expect(strictTool.function.parameters.required).toEqual(['path', 'mode'])
    } else {
      expect(strictTool.strict).toBe(true)
      expect(strictTool.parameters.required).toEqual(['path', 'mode'])
    }

    input.config.modelCapabilities = { tools: false }
    expect(getModelProviderAdapter(protocol).prepare(input).body.tools).toBeUndefined()

    input.config.modelCapabilities = { supportedParameters: ['tools'] }
    expect(getModelProviderAdapter(protocol).prepare(input).body.temperature).toBeUndefined()

    input.config.modelCapabilities = { temperatureSupported: false }
    expect(getModelProviderAdapter(protocol).prepare(input).body.temperature).toBeUndefined()
  })

  it.each(protocols)('%s retries a rejected optional field once before any stream bytes', async protocol => {
    const adapter = getModelProviderAdapter(protocol), request = adapter.prepare(fixture())
    const serialize = vi.fn(() => 'fixture')
    request.body.test_sentinel = { toJSON: serialize }
    const bodies: Record<string, unknown>[] = []
    const send = vi.fn(async (_request, serialized) => {
      bodies.push(JSON.parse(serialized))
      return bodies.length === 1 ? { success: false, status: 400, error: 'Unsupported parameter: temperature' } : { success: true, data: '' }
    })
    const exchange = await exchangeModelRequest(adapter, request, { streamId: 42, callbacks: {}, send })
    expect(send).toHaveBeenCalledTimes(2)
    expect(serialize).toHaveBeenCalledTimes(2)
    expect(exchange.serializedBody).toBe(send.mock.calls[1][1])
    expect(bodies[0].temperature).toBe(0.3)
    expect(bodies[1].temperature).toBeUndefined()
    expect(send.mock.calls[0][0].headers['x-fixture-trace']).toBe('one')
  })

  it.each(protocols.flatMap(protocol => ['parser', 'transport', 'cancel'].map(source => ({ protocol, source }))))(
    '$protocol does not renegotiate after $source', async ({ protocol, source }) => {
      const adapter = getModelProviderAdapter(protocol), request = adapter.prepare(fixture()), controller = new AbortController()
      const send = vi.fn(async (_request, _serialized, line) => {
        if (source === 'parser') line('data: malformed-but-received')
        if (source === 'cancel') controller.abort()
        return { success: false, status: 400, error: 'Unsupported parameter: temperature', receivedStreamData: source === 'transport' }
      })
      await exchangeModelRequest(adapter, request, { streamId: 42, callbacks: {}, signal: controller.signal, send })
      expect(send).toHaveBeenCalledTimes(1)
      expect(request.body.temperature).toBe(0.3)
    },
  )

  it('does not send a new attempt when the retry notification observer cancels', async () => {
    const adapter = getModelProviderAdapter('openai_chat'), controller = new AbortController()
    const send = vi.fn(async () => ({ success: false, status: 400, error: 'Unsupported parameter: temperature' }))
    await exchangeModelRequest(adapter, adapter.prepare(fixture()), { streamId: 42, callbacks: {}, signal: controller.signal,
      send, notify: () => controller.abort() })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('bounds parameter negotiation to five total HTTP attempts', async () => {
    const adapter = getModelProviderAdapter('openai_chat'), request = adapter.prepare(fixture())
    request.body.reasoning_effort = 'max'
    const send = vi.fn(async () => ({ success: false, status: 400, error: 'Invalid reasoning_effort value' }))
    await exchangeModelRequest(adapter, request, { streamId: 42, callbacks: {}, send })
    expect(send).toHaveBeenCalledTimes(5)
  })

  it.each(protocols)('%s leaves network/429/500 retry to the host orchestrator', async protocol => {
    for (const status of [undefined, 429, 500]) {
      const adapter = getModelProviderAdapter(protocol)
      const send = vi.fn(async () => ({ success: false, status, retryAfterMs: 200, error: 'fixture failure' }))
      const exchange = await exchangeModelRequest(adapter, adapter.prepare(fixture()), { streamId: 42, callbacks: {}, send })
      expect(send).toHaveBeenCalledTimes(1)
      expect(adapter.complete(exchange).failure?.error).toMatchObject({ protocol, status, retryAfterMs: 200, receivedStreamData: false,
        kind: status ? 'http' : 'network' })
    }
  })

  it.each(protocols)('%s builds a warm summary without mutating the accepted request', protocol => {
    const adapter = getModelProviderAdapter(protocol), input = fixture(), request = adapter.prepare(input)
    const before = structuredClone(request.body)
    const summary = adapter.prepareSummary({ config: input.config, systemPrompt: 'summary instructions', prompt: 'continue', maxTokens: 123, warmPrefix: request.body })
    expect(request.body).toEqual(before)
    expect(summary.body.stream).toBe(false)
    expect(summary.body[protocol === 'openai_responses' ? 'max_output_tokens' : 'max_tokens']).toBe(123)
    const beforeMessages = before[protocol === 'openai_responses' ? 'input' : 'messages'] as Array<{ role?: string }>
    const messages = summary.body[protocol === 'openai_responses' ? 'input' : 'messages'] as unknown[]
    const expectedLen = protocol === 'anthropic_messages' && beforeMessages.at(-1)?.role === 'user'
      ? beforeMessages.length
      : beforeMessages.length + 1
    expect(messages).toHaveLength(expectedLen)
    expect(JSON.stringify(messages.at(-1))).toContain('continue')
    if (protocol === 'openai_chat') expect(summary.body.stream_options).toBeUndefined()
  })

  it('preserves nonstream text, response ID and progressive Anthropic usage', () => {
    const adapter = getModelProviderAdapter('anthropic_messages')
    const response = adapter.readSummary(JSON.stringify({ id: 'summary-id', content: [{ type: 'text', text: 'summary' }],
      usage: { input_tokens: 20, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } }))
    expect(response).toMatchObject({ text: 'summary', responseId: 'summary-id', structured: true })
    expect(response.usage.length).toBe(2)
    expect(response.usage.at(-1)).toMatchObject({ input: 27, output: 3, cached: 5, cacheWrite: 2 })
    expect(adapter.readSummary('plain summary')).toEqual({ text: 'plain summary', structured: false, usage: [] })
  })

  it('splits SYSTEM_STATIC_BOUNDARY into 2 cached Anthropic system blocks with optional 1h TTL fallback and strips marker on OpenAI adapters', async () => {
    const combinedSystem = `Static kernel rules${SYSTEM_STATIC_BOUNDARY}Workspace: /repo`
    const anthropicInput = fixture()
    anthropicInput.config.provider = 'anthropic'
    anthropicInput.systemPrompt = combinedSystem
    anthropicInput.tools = [fixtureTool()]
    anthropicInput.messages = [
      { role: 'system', content: combinedSystem },
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: 'reply 1' },
      { role: 'user', content: 'turn 2' },
    ]
    ;(anthropicInput.settings as Record<string, unknown>).cacheTtl = '1h'

    const anthropicAdapter = getModelProviderAdapter('anthropic_messages')
    const prepared = anthropicAdapter.prepare(anthropicInput)
    expect(prepared.body.system).toEqual([
      { type: 'text', text: 'Static kernel rules', cache_control: { type: 'ephemeral', ttl: '1h' } },
      { type: 'text', text: 'Workspace: /repo', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ])
    expect(prepared.prompt.system).toBe('Static kernel rules\n\nWorkspace: /repo')
    expect(JSON.stringify(prepared.body)).not.toContain('FLUXOS_SYSTEM_STATIC_BOUNDARY')
    // Total cache_control breakpoints across tools + 2 system blocks + messages must stay <= 4
    const cacheControlMatches = JSON.stringify(prepared.body).match(/"cache_control":/g) ?? []
    expect(cacheControlMatches.length).toBeLessThanOrEqual(4)

    // Verify reviseRejectedRequest downgrades ttl: '1h' back to { type: 'ephemeral' } on proxy rejection
    const sentBodies: Array<Record<string, unknown>> = []
    const send = vi.fn(async (_req, serialized) => {
      sentBodies.push(JSON.parse(serialized))
      return sentBodies.length === 1
        ? { success: false, status: 400, error: 'system.0.cache_control.ttl: Extra inputs are not permitted' }
        : { success: true, data: '' }
    })
    await exchangeModelRequest(anthropicAdapter, prepared, { streamId: 7, callbacks: {}, send })
    expect(send).toHaveBeenCalledTimes(2)
    expect(sentBodies[1]?.system).toEqual([
      { type: 'text', text: 'Static kernel rules', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Workspace: /repo', cache_control: { type: 'ephemeral' } },
    ])

    // Non-Anthropic adapters strip SYSTEM_STATIC_BOUNDARY cleanly into \n\n
    for (const nonAnthropic of ['openai_chat', 'openai_responses'] as const) {
      const input = fixture()
      input.systemPrompt = combinedSystem
      input.messages = [{ role: 'system', content: combinedSystem }, { role: 'user', content: 'task' }]
      const req = getModelProviderAdapter(nonAnthropic).prepare(input)
      expect(JSON.stringify(req.body)).not.toContain('FLUXOS_SYSTEM_STATIC_BOUNDARY')
      expect(req.prompt.system).toBe('Static kernel rules\n\nWorkspace: /repo')
    }
  })

  it.each(protocols)('%s delivers onToolCallReady mid-stream and deduplicates across exchangeModelRequest + complete', async protocol => {
    const adapter = getModelProviderAdapter(protocol)
    const request = adapter.prepare(fixture())
    const readyCalls: CompletedStreamToolCall[] = []
    const send = vi.fn(async (_req, _serialized, onLine) => {
      if (protocol === 'anthropic_messages') {
        onLine(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_1', name: 'read_file', input: {} } })}`)
        onLine(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' } })}`)
        onLine(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`)
        expect(readyCalls).toHaveLength(1)
        onLine(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 8 } })}`)
        onLine(`data: ${JSON.stringify({ type: 'message_stop' })}`)
      } else if (protocol === 'openai_responses') {
        onLine(`data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '' } })}`)
        onLine(`data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' } })}`)
        expect(readyCalls).toHaveLength(1)
        onLine(`data: ${JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' }] } })}`)
      } else {
        onLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] } }] })}`)
        onLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_2', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } }] } }] })}`)
        expect(readyCalls).toHaveLength(1)
        onLine(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}`)
        onLine('data: [DONE]')
      }
      return { success: true, data: '' }
    })

    const exchange = await exchangeModelRequest(adapter, request, {
      streamId: 99,
      callbacks: { onToolCallReady: call => readyCalls.push(call) },
      send,
    })
    const completion = adapter.complete(exchange)
    expect(completion.failure).toBeUndefined()
    if (protocol === 'openai_chat') {
      expect(readyCalls).toEqual([
        { index: 0, id: 'call_1', name: 'read_file', argumentsJson: '{"path":"a.ts"}' },
        { index: 1, id: 'call_2', name: 'read_file', argumentsJson: '{"path":"b.ts"}' },
      ])
    } else {
      expect(readyCalls).toEqual([
        { index: 0, id: 'call_1', name: 'read_file', argumentsJson: '{"path":"a.ts"}' },
      ])
    }
  })

  it.each(protocols)('%s clamps out-of-range max_tokens on HTTP 400 instead of deleting the token limit field (SPEC-22)', async protocol => {
    const adapter = getModelProviderAdapter(protocol)
    const input = fixture()
    input.settings.maxTokens = 65_536
    const request = adapter.prepare(input)
    if (protocol === 'anthropic_messages') {
      request.body.thinking = { type: 'enabled', budget_tokens: 32_768 }
    }
    const sentBodies: Array<Record<string, unknown>> = []
    const send = vi.fn(async (_req, serialized) => {
      sentBodies.push(JSON.parse(serialized))
      return sentBodies.length === 1
        ? {
            success: false,
            status: 400,
            error: protocol === 'anthropic_messages'
              ? 'max_tokens: 65536 > 8192'
              : 'Invalid parameter: the valid range of max_tokens is [1, 16384]',
          }
        : { success: true, data: '' }
    })
    await exchangeModelRequest(adapter, request, { streamId: 101, callbacks: {}, send })
    expect(send).toHaveBeenCalledTimes(2)
    const field = protocol === 'openai_responses' ? 'max_output_tokens' : 'max_tokens'
    expect(sentBodies[0]?.[field]).toBe(65_536)
    expect(sentBodies[1]?.[field]).toBe(protocol === 'anthropic_messages' ? 8_192 : 16_384)
    if (protocol === 'anthropic_messages') {
      expect((sentBodies[1]?.thinking as { budget_tokens: number }).budget_tokens).toBeLessThan(8_192)
    }

    // Turn 2 on the same stranger model and endpoint uses the learned ceiling immediately without failing!
    const expectedLearned = protocol === 'anthropic_messages' ? 8_192 : 16_384
    expect(getLearnedMaxOutputTokens(request.url, 'unlisted-fixture-model')).toBe(expectedLearned)
    const turn2Request = adapter.prepare(input)
    expect(turn2Request.body[field]).toBe(expectedLearned)
  })

  it('does not cache transient context-window overflow clamps as permanent model output limits (SPEC-23)', async () => {
    const adapter = getModelProviderAdapter('openai_chat')
    const input = fixture()
    input.config.defaultModel = 'acme-stranger-64k'
    const request = adapter.prepare(input)
    expect(request.body.max_tokens).toBe(65_536)

    const sentBodies: Array<Record<string, unknown>> = []
    const send = vi.fn(async (_req, serialized) => {
      sentBodies.push(JSON.parse(serialized))
      return sentBodies.length === 1
        ? {
            success: false,
            status: 400,
            error: "This model's maximum context length is 65536 tokens. However, you requested 107536 tokens (42000 in the messages, 65536 in the completion).",
          }
        : { success: true, data: '' }
    })
    await exchangeModelRequest(adapter, request, { streamId: 102, callbacks: {}, send })
    expect(send).toHaveBeenCalledTimes(2)
    expect(sentBodies[1]?.max_tokens).toBe(65_536 - 42_000 - 512)
    expect(getLearnedMaxOutputTokens(request.url, 'acme-stranger-64k')).toBeUndefined()
  })

  it.each(protocols)('%s memoizes 400 unsupported optional parameters and proactively strips them on subsequent turns (SPEC-17)', async protocol => {
    const adapter = getModelProviderAdapter(protocol)
    const input = fixture()
    input.config.defaultModel = `memoized-${protocol}-model`

    // Turn 1: hits HTTP 400 for temperature, retries once without temperature
    const turn1Bodies: Array<Record<string, unknown>> = []
    const sendTurn1 = vi.fn(async (_req, serialized) => {
      turn1Bodies.push(JSON.parse(serialized))
      return turn1Bodies.length === 1
        ? { success: false, status: 400, error: 'Unsupported parameter: temperature' }
        : { success: true, data: '' }
    })
    await exchangeModelRequest(adapter, adapter.prepare(input), { streamId: 201, callbacks: {}, send: sendTurn1 })
    expect(sendTurn1).toHaveBeenCalledTimes(2)
    expect(turn1Bodies[0]?.temperature).toBe(0.3)
    expect(turn1Bodies[1]?.temperature).toBeUndefined()

    // Turn 2: fresh prepare() still sets temperature, but exchangeModelRequest strips it before sending!
    const turn2Prepared = adapter.prepare(input)
    expect(turn2Prepared.body.temperature).toBe(0.3)
    const turn2Bodies: Array<Record<string, unknown>> = []
    const sendTurn2 = vi.fn(async (_req, serialized) => {
      turn2Bodies.push(JSON.parse(serialized))
      return { success: true, data: '' }
    })
    await exchangeModelRequest(adapter, turn2Prepared, { streamId: 202, callbacks: {}, send: sendTurn2 })
    expect(sendTurn2).toHaveBeenCalledTimes(1)
    expect(turn2Bodies[0]?.temperature).toBeUndefined()
  })

  it('does not permanently strip valid Anthropic thinking blocks after a single transient thinking.signature error (SPEC-17)', async () => {
    const adapter = getModelProviderAdapter('anthropic_messages')
    const input = fixture()
    input.config.provider = 'anthropic'
    input.config.baseUrl = 'https://api.anthropic.com'
    input.config.defaultModel = 'claude-sonnet-4-6'
    input.messages = [
      { role: 'user', content: 'step 1' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'turn 1 cot', signature: 'sig_turn_1' },
          { type: 'text', text: 'reply 1' },
        ],
      },
      { role: 'user', content: 'step 2' },
    ]

    const sendTurn1 = vi.fn(async (_req, serialized) => {
      return serialized.includes('sig_turn_1')
        ? { success: false, status: 400, error: 'messages.1.content.0: Invalid signature in thinking block' }
        : { success: true, data: '' }
    })
    await exchangeModelRequest(adapter, adapter.prepare(input), { streamId: 203, callbacks: {}, send: sendTurn1 })
    expect(sendTurn1).toHaveBeenCalledTimes(2)

    // Turn 2 with a fresh valid signature must NOT have thinking blocks stripped before send()
    input.messages = [
      { role: 'user', content: 'step 2' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'turn 2 cot', signature: 'sig_turn_2_valid' },
          { type: 'text', text: 'reply 2' },
        ],
      },
      { role: 'user', content: 'step 3' },
    ]
    const turn2Sent: string[] = []
    const sendTurn2 = vi.fn(async (_req, serialized) => {
      turn2Sent.push(serialized)
      return { success: true, data: '' }
    })
    await exchangeModelRequest(adapter, adapter.prepare(input), { streamId: 204, callbacks: {}, send: sendTurn2 })
    expect(sendTurn2).toHaveBeenCalledTimes(1)
    expect(turn2Sent[0]).toContain('sig_turn_2_valid')
  })

  it('preserves array items, enums, and OpenAI strict schema compliance in externalToolSchema for promoted built-in tools (SPEC-17)', () => {
    function assertValidArrayItems(node: unknown, path = 'root'): void {
      if (!node || typeof node !== 'object' || Array.isArray(node)) return
      const schema = node as Record<string, unknown>
      if (schema.type === 'array') {
        expect(schema.items, `${path}.items must exist`).toBeDefined()
        expect(typeof schema.items, `${path}.items must be object`).toBe('object')
        assertValidArrayItems(schema.items, `${path}.items`)
      }
      if (schema.properties && typeof schema.properties === 'object') {
        for (const [key, child] of Object.entries(schema.properties as Record<string, unknown>)) {
          assertValidArrayItems(child, `${path}.properties.${key}`)
        }
      }
      for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
        if (Array.isArray(schema[keyword])) {
          schema[keyword].forEach((variant: unknown, idx: number) => assertValidArrayItems(variant, `${path}.${keyword}[${idx}]`))
        }
      }
    }

    function assertOpenAIStrictSchema(node: unknown, path = 'root'): void {
      if (!node || typeof node !== 'object' || Array.isArray(node)) return
      const schema = node as Record<string, unknown>
      expect(Array.isArray(schema.type), `${path}.type must not be an unexpanded array`).toBe(false)
      if (schema.type === 'array') {
        expect(schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items), `${path}.items must be object`).toBe(true)
        assertOpenAIStrictSchema(schema.items, `${path}.items`)
      }
      if (schema.type === 'object' || schema.properties) {
        expect(schema.additionalProperties, `${path}.additionalProperties must be false`).toBe(false)
        const props = (schema.properties ?? {}) as Record<string, unknown>
        const propKeys = Object.keys(props)
        expect(schema.required, `${path}.required must include all property keys`).toEqual(propKeys)
        for (const [key, child] of Object.entries(props)) {
          assertOpenAIStrictSchema(child, `${path}.properties.${key}`)
        }
      }
      for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
        if (Array.isArray(schema[keyword])) {
          schema[keyword].forEach((variant: unknown, idx: number) => assertOpenAIStrictSchema(variant, `${path}.${keyword}[${idx}]`))
        }
      }
    }

    const multiEdit = getToolByName('multi_edit')!
    const swarmPlan = getToolByName('swarm_plan')!
    const createTasks = getToolByName('create_tasks')!
    const updateTask = getToolByName('update_task')!

    expect(multiEdit).toBeDefined()
    expect(swarmPlan).toBeDefined()
    expect(createTasks).toBeDefined()
    expect(updateTask).toBeDefined()

    for (const tool of [multiEdit, swarmPlan, createTasks]) {
      const relaxed = externalToolSchema(tool)
      expect(relaxed.additionalProperties).toBe(false)
      assertValidArrayItems(relaxed, tool.name)

      const strict = externalToolSchema(tool, { strict: true })
      assertOpenAIStrictSchema(strict, `${tool.name}:strict`)

      const openAIStrictFn = (toolsToOpenAIFormat([tool], { strict: true }) as any[])[0].function
      expect(openAIStrictFn.strict).toBe(true)
      assertOpenAIStrictSchema(openAIStrictFn.parameters, `${tool.name}:openaiStrict`)
    }

    // Specific nested assertions on multi_edit, swarm_plan, create_tasks, and enum preservation on update_task
    expect((externalToolSchema(multiEdit).properties as any).edits.items.properties.old_string).toMatchObject({
      type: 'string',
      minLength: 1,
    })
    expect((externalToolSchema(swarmPlan).properties as any).tasks.items.properties.blocked_by.items).toEqual({
      type: 'string',
    })
    expect((externalToolSchema(swarmPlan).properties as any).tasks.items.properties.mode.enum).toEqual([
      'read-only',
      'workspace-write',
    ])
    expect((externalToolSchema(createTasks).properties as any).tasks.items.properties.priority.enum).toEqual([
      'major',
      'medium',
      'minor',
    ])
    expect((externalToolSchema(updateTask).properties as any).status.enum).toEqual([
      'pending',
      'in_progress',
      'completed',
      'failed',
    ])

    // Promoted externalTools on all 3 wire adapters retain items schemas
    for (const protocol of protocols) {
      const input = fixture()
      input.config.provider = 'openai'
      input.externalTools = [multiEdit, swarmPlan, createTasks, updateTask]
      const prepared = getModelProviderAdapter(protocol).prepare(input)
      const wireTools = prepared.body.tools as any[]
      expect(wireTools).toHaveLength(4)
      for (const wireTool of wireTools) {
        const schema = protocol === 'anthropic_messages'
          ? wireTool.input_schema
          : protocol === 'openai_chat'
            ? wireTool.function.parameters
            : wireTool.parameters
        assertValidArrayItems(schema, `${protocol}:${wireTool.name ?? wireTool.function?.name}`)
      }
    }
  })
})
