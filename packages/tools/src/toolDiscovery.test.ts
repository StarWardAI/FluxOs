import { describe, expect, it } from 'vitest'
import type { ToolCall } from '@fluxos/contracts/agentTypes'
import { decodeDeferredToolCall } from './toolDiscovery'
import { getAllTools, getResidentToolsForMode, getToolByName, getToolsForMode, isResidentToolName, validateToolArgs } from './toolRegistry'
import { toolsToAnthropicFormat, toolsToOpenAIFormat } from '../../models/src/toolSchemas'

const residentNames = [
  'apply_patch',
  'ask_user',
  'call_tool',
  'edit_file',
  'list_directory',
  'read_file',
  'read_terminal',
  'run_command',
  'search_content',
  'search_files',
  'spawn_agent',
  'tool_search',
  'use_skill',
  'wait_agents',
  'write_file',
]
const wrapper = (args: unknown): ToolCall => ({ id: 'call-1', name: 'call_tool', arguments: args as Record<string, unknown> })

describe('resident request schemas', () => {
  it('keeps a deterministic UTF-16 sorted core and the full catalog available for lookup', () => {
    expect(getResidentToolsForMode('vibe').map(tool => tool.name)).toEqual(residentNames)
    expect(getAllTools().filter(tool => tool.access.exposure === 'resident').map(tool => tool.name).sort()).toEqual(residentNames)
    for (const tool of getAllTools()) expect(isResidentToolName(tool.name)).toBe(tool.access.exposure === 'resident')
    expect(isResidentToolName('read_tool_result')).toBe(false)
    expect(isResidentToolName('future_tool')).toBe(false)
    expect(getToolByName('read_tool_result')?.access.exposure).toBe('deferred')
    expect(getToolByName('git_commit')?.access.exposure).toBe('deferred')
    expect(getToolByName('read_file_full')).toBeUndefined()
    expect(getToolByName('create_task')).toBeUndefined()
    expect(getToolsForMode('vibe').some(tool => tool.name === 'git_commit')).toBe(true)
  })

  it('defaults to mode-invariant resident schemas across vibe and plan for KV-cache stability while supporting filterByModeCapabilities', () => {
    const vibe = getResidentToolsForMode('vibe')
    const planDefault = getResidentToolsForMode('plan')
    expect(planDefault).toEqual(vibe)
    expect(JSON.stringify(toolsToOpenAIFormat(planDefault))).toBe(JSON.stringify(toolsToOpenAIFormat(vibe)))

    const planFiltered = getResidentToolsForMode('plan', { filterByModeCapabilities: true })
    expect(planFiltered.every(tool => tool.isReadOnly)).toBe(true)
    expect(planFiltered.some(tool => tool.name === 'call_tool')).toBe(true)
    expect(planFiltered.some(tool => tool.name === 'read_terminal')).toBe(true)
    expect(planFiltered.some(tool => tool.name === 'wait_agents')).toBe(true)
    expect(planFiltered.some(tool => tool.name === 'write_file')).toBe(false)
    expect(planFiltered.some(tool => tool.name === 'spawn_agent')).toBe(false)

    expect(getResidentToolsForMode('vibe', { disabledTools: ['edit_file', 'git_commit'] })).toEqual(
      vibe.filter(tool => tool.name !== 'edit_file'),
    )
  })

  it.each([
    ['OpenAI non-strict', (tools: ReturnType<typeof getAllTools>) => toolsToOpenAIFormat(tools, { strict: false })],
    ['OpenAI strict', (tools: ReturnType<typeof getAllTools>) => toolsToOpenAIFormat(tools, { strict: true })],
    ['Anthropic', toolsToAnthropicFormat],
  ] as const)('reduces %s serialized schema bytes by well over half vs full catalog', (_name, convert) => {
    const full = Buffer.byteLength(JSON.stringify(convert(getAllTools())))
    const resident = Buffer.byteLength(JSON.stringify(convert(getResidentToolsForMode('vibe'))))
    expect(resident).toBeLessThan(full / 2)
  })

  it('requires a focused search and bounds its schema count', () => {
    expect(getToolByName('tool_search')?.parameters.find(parameter => parameter.name === 'limit')?.default).toBe(5)
    expect(validateToolArgs('tool_search', { query: 'git commit' }).valid).toBe(true)
    for (const query of ['', '  ', '\n']) expect(validateToolArgs('tool_search', { query }).valid).toBe(false)
    for (const limit of [0, 9, 1.5, NaN]) expect(validateToolArgs('tool_search', { query: 'git', limit }).valid).toBe(false)
    for (const limit of [1, 5, 8]) expect(validateToolArgs('tool_search', { query: 'git', limit }).valid).toBe(true)
  })
})

describe('deferred invocation decoding', () => {
  it('unwraps both structured object arguments and legacy arguments_json envelopes', () => {
    const objectCall = wrapper({ name: 'git_commit', arguments: { message: 'fix', paths: ['a.ts'] } })
    objectCall.operationIdentity = { sessionId: 'session', turnId: 'turn', callId: objectCall.id }
    const decodedObject = decodeDeferredToolCall(objectCall)
    expect(decodedObject).toEqual({
      ...objectCall,
      name: 'git_commit',
      arguments: { message: 'fix', paths: ['a.ts'] },
      modelInvocation: { name: 'call_tool', arguments: objectCall.arguments },
    })
    expect(validateToolArgs('call_tool', objectCall.arguments).valid).toBe(true)

    const jsonCall = wrapper({ name: 'git_commit', arguments_json: '{ "message" : "fix", "paths": ["a.ts"] }' })
    jsonCall.operationIdentity = { sessionId: 'session', turnId: 'turn', callId: jsonCall.id }
    const decodedJson = decodeDeferredToolCall(jsonCall)
    expect(decodedJson).toEqual({
      ...jsonCall,
      name: 'git_commit',
      arguments: { message: 'fix', paths: ['a.ts'] },
      modelInvocation: { name: 'call_tool', arguments: jsonCall.arguments },
    })
    expect(jsonCall.name).toBe('call_tool')
    expect(decodedJson.operationIdentity).toBe(jsonCall.operationIdentity)
    expect(validateToolArgs('call_tool', jsonCall.arguments).valid).toBe(true)
  })

  it('does not authorize unknown names or validate a target schema', () => {
    const decoded = decodeDeferredToolCall(wrapper({ name: 'catalog__future', arguments: { unexpected: true } }))
    expect(decoded.name).toBe('catalog__future')
    expect(decoded.arguments).toEqual({ unexpected: true })
    const direct: ToolCall = { id: 'direct', name: 'read_file', arguments: { path: 'a' } }
    expect(decodeDeferredToolCall(direct)).toBe(direct)
    expect(decodeDeferredToolCall(decoded)).toBe(decoded)
  })

  it('retains already captured wire metadata', () => {
    const call = wrapper({ name: 'git_status', arguments: {} })
    call.modelInvocation = { name: 'call_tool', arguments: { name: 'git_status', arguments: {} } }
    expect(decodeDeferredToolCall(call).modelInvocation).toBe(call.modelInvocation)
  })

  it.each([
    null, [], {}, { name: '', arguments: {} }, { name: ' ', arguments: {} },
    { name: ' git_status ', arguments: {} }, { name: 1, arguments: {} },
    { name: 'call_tool', arguments: {} }, { name: 'tool_search', arguments: {} },
    { name: 'git_status', arguments: {}, extra: true },
    { name: 'git_status', arguments: null }, { name: 'git_status', arguments: [] }, { name: 'git_status', arguments: 'text' },
    { name: 'git_status', arguments_json: {} }, { name: 'git_status', arguments_json: '' },
    ...['{', 'null', '[]', '1', 'true', '"text"'].map(arguments_json => ({ name: 'git_status', arguments_json })),
  ])('rejects malformed or nested envelopes without mutation: %j', args => {
    const call = wrapper(args)
    expect(() => decodeDeferredToolCall(call)).toThrow('call_tool')
    expect(call.arguments).toBe(args)
    if (args && typeof args === 'object' && !Array.isArray(args)) expect(validateToolArgs('call_tool', args).valid).toBe(false)
  })
})
