import { describe, it, expect } from 'vitest'
import { compressToolResult, truncateHeadTailUtf16 } from './tokenCompressor'

describe('tokenCompressor (SPEC-20 50/50 Head+Tail & Dual-Format Search Aggregation)', () => {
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

  it('aggregates search_content in both path:line: text and retrievalResults path:line\\ntext formats', () => {
    const inlineHits = Array.from({ length: 50 }, (_, i) => `src/foo/bar${i % 5}.ts:${10 + i}: match content ${i}`).join('\n')
    const inlineRes = compressToolResult('search_content', inlineHits)
    expect(inlineRes.method).toBe('search_aggregate')
    expect(inlineRes.compressed).toContain('<search_summary>50 matches across 5 files</search_summary>')
    expect(inlineRes.compressed).toMatch(/more matches in src\/foo\/bar0\.ts/)

    const multilineHits = [
      'Scope: .; query: "AssertionError"; mode: content',
      'Returned 40 of 40 matching lines/blocks.',
      ...Array.from({ length: 40 }, (_, i) => `tests/test_suite_${i % 4}.py:${100 + i}\n    assert result == expected_${i}  # AssertionError`),
      'More captured results available. Keep query, scope, mode and filters unchanged.',
    ].join('\n')
    const multiRes = compressToolResult('search_content', multilineHits)
    expect(multiRes.method).toBe('search_aggregate')
    expect(multiRes.compressed).toContain('<search_summary>40 matches across 4 files</search_summary>')
    expect(multiRes.compressed).toContain('tests/test_suite_0.py:100\n    assert result == expected_0  # AssertionError')
    expect(multiRes.compressed).toContain('… 7 more matches in tests/test_suite_0.py')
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
    const emojiStream = '🚀🧪中文测试🙂🔥'.repeat(500) // single long line with surrogate pairs
    for (const budget of [90, 121, 255, 513, 1025]) {
      const res = truncateHeadTailUtf16(emojiStream, budget)
      expect(res.truncated).toBe(true)
      expect(res.text.length).toBeLessThanOrEqual(budget)
      // Verify zero lone high or low surrogates anywhere in output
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
