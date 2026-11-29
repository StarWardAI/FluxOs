import { describe, expect, it } from 'vitest'
import { parseTextToolCalls, stripTextToolCallMarkup } from './toolCallMarkup'

describe('text tool call markup', () => {
  it('parses plain XML-ish tool calls emitted as assistant text', () => {
    const parsed = parseTextToolCalls(`<tool_calls>
<invoke name="get_codemap">
<parameter name="depth" string="false">2</parameter>
</invoke>
<invoke name="list_directory">
<parameter name="path">.</parameter>
</invoke>
</tool_calls>`)

    expect(parsed.cleanedText).toBe('')
    expect(parsed.toolCalls).toHaveLength(2)
    expect(parsed.toolCalls[0]?.name).toBe('get_codemap')
    expect(parsed.toolCalls[0]?.arguments).toEqual({ depth: 2 })
    expect(parsed.toolCalls[1]?.name).toBe('list_directory')
    expect(parsed.toolCalls[1]?.arguments).toEqual({ path: '.' })
  })

  it('parses DeepSeek DSML text tool calls', () => {
    const parsed = parseTextToolCalls(`<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="read_file">
<｜｜DSML｜｜parameter name="path">README.md</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`)

    expect(parsed.toolCalls).toHaveLength(1)
    expect(parsed.cleanedText).toBe('')
    expect(parsed.toolCalls[0]?.name).toBe('read_file')
    expect(parsed.toolCalls[0]?.arguments).toEqual({ path: 'README.md' })
  })

  it('hides leaked internal runtime context blocks from display', () => {
    const text = `visible reply
<runtime_context>
internal strategy that should never render
</runtime_context>
done`

    expect(stripTextToolCallMarkup(text)).toBe('visible reply\n\ndone')
  })

  it('hides incomplete markup from the streaming display', () => {
    expect(stripTextToolCallMarkup('好的。\n<tool_calls>\n<invoke', { stripIncomplete: true })).toBe('好的。')
  })

  it.each([
    '</｜｜DSML｜｜parameter>\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜calls>',
    '</ | | DSML | | parameter>\n</ | | DSML | | invoke>\n</ | | DSML | | tool_calls>',
    '</｜｜DSML｜｜para',
  ])('filters orphan DSML closing markup %j from streaming and final text', fragment => {
    const text = `已完成检查。${fragment}`
    expect(stripTextToolCallMarkup(text, { stripIncomplete: true })).toBe('已完成检查。')
    expect(parseTextToolCalls(text)).toEqual({
      toolCalls: [], cleanedText: '已完成检查。', containsToolMarkup: true,
    })
  })

  it('preserves text following an orphan tag and unrelated mentions of DSML', () => {
    const text = 'DSML 状态</｜｜DSML｜｜calls>已经更新。'
    expect(stripTextToolCallMarkup(text)).toBe('DSML 状态已经更新。')
    expect(parseTextToolCalls('普通 DSML 说明。').containsToolMarkup).toBe(false)
  })

  it('preserves string="true" JSON-like text, blocks prototype pollution, supports ASCII DSML, and strips nested hidden tags', () => {
    const parsed = parseTextToolCalls(`<invoke name="write_file">
<parameter name="content" string="true">{"raw":true}</parameter>
<parameter name="__proto__">{"polluted":true}</parameter>
</invoke>
<||DSML||invoke name="read_file">
<||DSML||parameter name="path">src/index.ts</||DSML||parameter>
</||DSML||invoke>`)

    expect(parsed.toolCalls).toHaveLength(2)
    expect(parsed.toolCalls[0]?.id).not.toBe(parsed.toolCalls[1]?.id)
    expect(parsed.toolCalls[0]?.arguments).toEqual({ content: '{"raw":true}' })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(parsed.toolCalls[1]).toMatchObject({ name: 'read_file', arguments: { path: 'src/index.ts' } })

    const nested = 'before <ru<runtime_context>inner</runtime_context>ntime_context>leaked</runtime_context> after'
    expect(stripTextToolCallMarkup(nested)).toBe('before  after')
  })
})
