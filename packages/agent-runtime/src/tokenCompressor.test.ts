import { describe, it, expect } from 'vitest'
import { compressToolResult, truncateHeadTailUtf16 } from './tokenCompressor'

describe('tokenCompressor (50/50 Head+Tail UTF-16 truncation)', () => {
  it('skips small outputs and outputs already within maxChars', () => {
    const r = compressToolResult('read_file', 'short content')
    expect(r.method).toBe('skipped')
    expect(r.compressed).toBe('short content')

    const medium = 'line\n'.repeat(300)
    const withinBudget = compressToolResult('run_command', medium, { maxChars: medium.length + 100 })
    expect(withinBudget.method).toBe('skipped')
    expect(withinBudget.compressed).toBe(medium)
  })

  it('preserves 50% head and 50% tail of read_file output without destructive middle keyword sampling', () => {
    const body = [
      ...Array.from({ length: 30 }, (_, i) => `header line ${i}`),
      ...Array.from({ length: 120 }, (_, i) => `middle python def item_${i}(): pass`),
      ...Array.from({ length: 30 }, (_, i) => `tail line ${i}`),
    ].join('\n')
    const r = compressToolResult('read_file', body, { maxChars: 1200 })
    expect(r.method).toBe('span_fold')
    expect(r.compressed.length).toBeLessThanOrEqual(1200)
    expect(r.compressed).toContain('header line 0')
    expect(r.compressed).toContain('header line 10')
    expect(r.compressed).toContain('tail line 29')
    expect(r.compressed).toMatch(/\[\.\.\. omitted \d+ chars \(\d+ lines\) \.\.\.\]/)
  })

  it('truncates oversized search_content output via clean 50/50 head+tail without regex re-parsing', () => {
    const hits = Array.from({ length: 60 }, (_, i) => `src/foo/bar${i % 5}.ts:${10 + i}: match content ${i}`).join('\n')
    const res = compressToolResult('search_content', hits, { maxChars: 1000 })
    expect(res.method).toBe('line_prune')
    expect(res.compressed.length).toBeLessThanOrEqual(1000)
    expect(res.compressed).toContain('src/foo/bar0.ts:10: match content 0')
    expect(res.compressed).toContain('src/foo/bar4.ts:69: match content 59')
    expect(res.compressed).not.toContain('<search_summary>')
  })

  it('keeps head compilation header and tail pytest/cargo summary 100% intact for non-JS outputs', () => {
    const lines: string[] = [
      '============================= test session starts ==============================',
      'platform darwin -- Python 3.12.4, pytest-8.3.2',
      'collected 380 items',
      ...Array.from({ length: 360 }, (_, i) => `tests/core/test_mod_${i}.py ....                                         [${Math.floor((i / 360) * 100)}%]`),
      '=================================== FAILURES ===================================',
      '___________________________ test_critical_invariant ____________________________',
      '    def test_critical_invariant():',
      '>       assert compute_delta() == 0',
      'E       AssertionError: assert 42 == 0',
      '=========================== short test summary info ============================',
      'FAILED tests/core/test_mod_200.py::test_critical_invariant - AssertionError',
      '[exit code: 1]',
    ]
    const fullLog = lines.join('\n')
    const r = compressToolResult('run_command', fullLog, { maxChars: 2400 })
    expect(r.method).toBe('line_prune')
    expect(r.compressed.length).toBeLessThanOrEqual(2400)
    expect(r.compressed).toContain('============================= test session starts ==============================')
    expect(r.compressed).toContain('E       AssertionError: assert 42 == 0')
    expect(r.compressed).toContain('FAILED tests/core/test_mod_200.py::test_critical_invariant - AssertionError')
    expect(r.compressed).toContain('[exit code: 1]')
    expect(r.compressed).toMatch(/\[\.\.\. omitted \d+ chars \(\d+ lines\) \.\.\.\]/)
  })

  it('never produces lone UTF-16 surrogates when slicing emoji and CJK boundaries', () => {
    const emojiStream = '🚀🧪中文测试🙂🔥'.repeat(500)
    for (const budget of [90, 121, 255, 513, 1025]) {
      const res = truncateHeadTailUtf16(emojiStream, budget)
      expect(res.truncated).toBe(true)
      expect(res.text.length).toBeLessThanOrEqual(budget)
      for (let i = 0; i < res.text.length; i += 1) {
        const code = res.text.charCodeAt(i)
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = res.text.charCodeAt(i + 1)
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true)
          i += 1
        } else {
          expect(code >= 0xdc00 && code <= 0xdfff).toBe(false)
        }
      }
    }
  })
})
