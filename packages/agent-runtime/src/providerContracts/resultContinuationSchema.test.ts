import { describe, expect, it } from 'vitest'
import { getToolByName, validateToolArgs, getToolsForMode } from '@fluxos/tools/toolRegistry'
import { toolsToAnthropicFormat, toolsToOpenAIFormat } from '@fluxos/models/toolSchemas'

describe('continuation schema and access boundaries', () => {
  it.each([
    { byte_offset: 0, offset: 1 }, { byte_offset: 0, limit: 1 }, { byte_limit: 100 },
    { byte_offset: 1 }, { byte_offset: -1 }, { byte_offset: 0.5 }, { byte_offset: 0, byte_limit: 32769 },
  ])('rejects ambiguous or unbounded byte reads %j', args => {
    expect(validateToolArgs('read_file', { path: 'file', ...args }).valid).toBe(false)
  })
  it('accepts strict nullable omission and continuation versions', () => {
    expect(validateToolArgs('read_file', { path: 'file', offset: null, limit: null, byte_offset: 0, byte_limit: null, source_version: null }).valid).toBe(true)
    expect(validateToolArgs('read_file', { path: 'file', byte_offset: 4, source_version: 'a'.repeat(64) }).valid).toBe(true)
    expect(validateToolArgs('read_tool_result', { source_id: 'id', offset: 0, limit: 16000 }).valid).toBe(true)
    expect(validateToolArgs('read_tool_result', { source_id: 'id', limit: 16001 }).valid).toBe(false)
  })
  it('exposes slim read_file wire schema, deferred read_tool_result, and resident read_terminal/wait_agents metadata', () => {
    const anthropic = toolsToAnthropicFormat(getToolsForMode('plan')) as any[]
    const openai = toolsToOpenAIFormat(getToolsForMode('plan'), { strict: true }) as any[]
    const readFileAnthropic = anthropic.find(tool => tool.name === 'read_file').input_schema
    const readFileOpenAI = openai.find(tool => tool.function.name === 'read_file').function.parameters
    expect(Object.keys(readFileAnthropic.properties)).toEqual(['path', 'offset', 'limit'])
    expect(readFileOpenAI.required).toEqual(['path', 'offset', 'limit'])
    expect(readFileOpenAI.properties.offset.anyOf).toContainEqual({ type: 'null' })

    expect(getToolByName('read_file')).toMatchObject({ isReadOnly: true, access: { source: 'builtin', exposure: 'resident' } })
    expect(getToolByName('read_tool_result')).toMatchObject({ isReadOnly: true, access: { source: 'builtin', exposure: 'deferred' } })
    expect(getToolByName('read_terminal')).toMatchObject({ isReadOnly: true, access: { source: 'builtin', exposure: 'resident' } })
    expect(getToolByName('wait_agents')).toMatchObject({ isReadOnly: true, access: { source: 'builtin', exposure: 'resident' } })

    for (const name of ['read_file', 'read_tool_result', 'read_terminal', 'wait_agents']) {
      expect(anthropic.some(tool => tool.name === name)).toBe(true)
      expect(openai.some(tool => tool.function.name === name)).toBe(true)
    }
  })
})
