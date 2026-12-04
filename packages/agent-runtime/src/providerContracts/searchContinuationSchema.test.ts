import { describe, expect, it } from 'vitest'
import { validateToolArgs, getToolsForMode } from '@fluxos/tools/toolRegistry'
import { toolsToAnthropicFormat, toolsToOpenAIFormat } from '@fluxos/models/toolSchemas'

describe('search cursor schema contracts', () => {
  it('exposes cursor on search_files wire schemas and slim RL-native parameters on search_content wire schemas', () => {
    const anthropicFiles = (toolsToAnthropicFormat(getToolsForMode('plan')) as any[]).find(tool => tool.name === 'search_files').input_schema
    const openaiFiles = (toolsToOpenAIFormat(getToolsForMode('plan'), { strict: false }) as any[]).find(tool => tool.function.name === 'search_files').function.parameters
    const strictFiles = (toolsToOpenAIFormat(getToolsForMode('plan'), { strict: true }) as any[]).find(tool => tool.function.name === 'search_files').function.parameters
    for (const schema of [anthropicFiles, openaiFiles]) expect(schema.properties.cursor).toMatchObject({ type: 'string', minLength: 1 })
    expect(strictFiles.properties.cursor.anyOf).toContainEqual(expect.objectContaining({ type: 'string', minLength: 1 }))
    expect(strictFiles.properties.cursor.anyOf).toContainEqual({ type: 'null' })

    const anthropicContent = (toolsToAnthropicFormat(getToolsForMode('plan')) as any[]).find(tool => tool.name === 'search_content').input_schema
    const openaiContent = (toolsToOpenAIFormat(getToolsForMode('plan'), { strict: false }) as any[]).find(tool => tool.function.name === 'search_content').function.parameters
    for (const schema of [anthropicContent, openaiContent]) {
      expect(Object.keys(schema.properties)).toEqual([
        'pattern', 'path', 'glob', 'output_mode', 'case_sensitive', 'context_lines', 'fixed_strings', 'max_results',
      ])
      expect(schema.properties.cursor).toBeUndefined()
    }
  })

  it.each(['search_files', 'search_content'])('validates internal continuation cursor and bounds for %s', name => {
    expect(validateToolArgs(name, { pattern: 'needle', cursor: 'opaque', offset: null, head_limit: 100 }).valid).toBe(true)
    for (const args of [{ cursor: 'opaque', offset: 0 }, { cursor: '' }, { head_limit: 0 }, { head_limit: 501 }, { offset: -1 }, { offset: 1.5 }]) {
      expect(validateToolArgs(name, { pattern: 'needle', ...args }).valid).toBe(false)
    }
  })
})
