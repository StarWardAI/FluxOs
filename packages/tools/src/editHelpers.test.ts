import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it, expect } from 'vitest'
import {
  applyEdit,
  applyEditWithStage,
  computeEditMissHint,
  findClosestWorkspaceFile,
  preserveQuoteStyle,
  stripLineNumberPrefix,
} from './editHelpers'
import {
  diagnoseEditedFiles,
  formatPostEditDiagnosticsBlock,
} from './postEditDiagnostics'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('stripLineNumberPrefix', () => {
  it.each([undefined, null, 0, false, {}])('rejects non-string input %j rather than converting it to a deletion', value => {
    expect(() => stripLineNumberPrefix(value as unknown as string)).toThrow(TypeError)
  })

  it('returns empty string unchanged', () => {
    expect(stripLineNumberPrefix('')).toBe('')
  })

  it('returns input unchanged when no line-number prefix is present', () => {
    const raw = 'function foo() {\n  return 1\n}'
    expect(stripLineNumberPrefix(raw)).toBe(raw)
  })

  it('strips both compact ASCII L12: prefixes and legacy arrow prefixes seamlessly', () => {
    const asciiInput = 'L42: function foo() {\nL43:   return 1\nL44: }'
    expect(stripLineNumberPrefix(asciiInput)).toBe('function foo() {\n  return 1\n}')

    const asciiBlankLine = 'L1: a\nL2: \nL3: c'
    expect(stripLineNumberPrefix(asciiBlankLine)).toBe('a\n\nc')

    const arrowInput = '    42\u2192function foo() {\n    43\u2192  return 1\n    44\u2192}'
    expect(stripLineNumberPrefix(arrowInput)).toBe('function foo() {\n  return 1\n}')
  })

  it('handles single-line input for both L1: and legacy arrow formats', () => {
    expect(stripLineNumberPrefix('L1: const x = 1')).toBe('const x = 1')
    expect(stripLineNumberPrefix('   1\u2192hello')).toBe('hello')
  })

  it('preserves indentation that is part of the actual content', () => {
    expect(stripLineNumberPrefix('L42:   indented line')).toBe('  indented line')
    expect(stripLineNumberPrefix('    42\u2192  indented line')).toBe('  indented line')
  })

  it('returns input unchanged when only some lines have the prefix', () => {
    const input = '    42\u2192function f() {\nconst arrow = "\u2192"\n    44\u2192}'
    expect(stripLineNumberPrefix(input)).toBe(input)
  })

  it('preserves empty lines inside an otherwise-prefixed block', () => {
    const input = '    1\u2192a\n\n    3\u2192c'
    expect(stripLineNumberPrefix(input)).toBe('a\n\nc')
  })

  it('does not strip arrows or object-literal numeric keys in source code', () => {
    const arrowSrc = 'type Arrow = "\u2192"\nconst x = 1'
    expect(stripLineNumberPrefix(arrowSrc)).toBe(arrowSrc)

    const objLiteral = '  1: "one",\n  2: "two",'
    expect(stripLineNumberPrefix(objLiteral)).toBe(objLiteral)
  })
})

describe('applyEdit & 8-stage progressive cascade', () => {
  it.each([undefined, null, 0, false, {}])('rejects invalid new content %j', value => {
    expect(applyEdit('hello', 'hello', value as unknown as string, false, 'a.ts')).toEqual({ error: expect.stringContaining('new_string must be a string') })
  })

  it('Stage 1 (exact): replaces a unique occurrence and reports 1 replacement', () => {
    const result = applyEditWithStage('hello world', 'world', 'there', false, 'a.ts')
    expect(result).toEqual({ content: 'hello there', replacements: 1, stage: 'exact' })
    expect(applyEdit('hello world', 'world', 'there', false, 'a.ts')).toEqual({ content: 'hello there', replacements: 1 })
  })

  it.each(['$&', '$$', '$`', "$'", '$1', '$<name>'])('preserves replacement marker %s literally', marker => {
    const replacement = `before ${marker} after`
    expect(applyEdit('prefix TARGET suffix', 'TARGET', replacement, false, 'source.js'))
      .toEqual({ content: `prefix ${replacement} suffix`, replacements: 1 })
    expect(applyEdit('prefix TARGET suffix', 'TARGET', replacement, true, 'source.js'))
      .toEqual({ content: `prefix ${replacement} suffix`, replacements: 1 })
  })

  it('preserves regex replacement source when moving a Markdown escaping operation', () => {
    const before = String.raw`    .replaceAll('\n', '&#10;').replace(/[\\` + '`' + String.raw`*_]/g, '\\$&');`
    const after = String.raw`    .replace(/[\\` + '`' + String.raw`*_]/g, '\\$&').replaceAll('\n', '&#10;');`
    const result = applyEdit(`function escape(value) {\n${before}\n}`, before, after, false, 'format.mjs')
    expect(result).toEqual({ content: `function escape(value) {\n${after}\n}`, replacements: 1 })
  })

  it('errors on empty old_string, identical old/new, missing match, and overlapping multi-matches', () => {
    expect(applyEdit('hello', '', 'x', false, 'a.ts')).toEqual({ error: expect.stringContaining('cannot be empty') })
    expect(applyEdit('hello', 'hello', 'hello', false, 'a.ts')).toEqual({ error: expect.stringContaining('identical') })
    expect(applyEdit('hello', 'goodbye', 'x', false, 'a.ts')).toEqual({ error: expect.stringContaining('not found') })
    expect(applyEdit('foo bar foo', 'foo', 'baz', false, 'a.ts')).toEqual({ error: expect.stringContaining('2 occurrences') })
    expect(applyEdit('aaa', 'aa', 'b', false, 'a.ts')).toEqual({ error: expect.stringContaining('2 occurrences') })
  })

  it('supports replace_all=true for exact matches and rejects fuzzy matches when replace_all=true', () => {
    expect(applyEdit('foo bar foo baz foo', 'foo', 'X', true, 'a.ts')).toEqual({ content: 'X bar X baz X', replacements: 3 })
    expect(applyEdit('only foo here', 'foo', 'bar', true, 'a.ts')).toEqual({ content: 'only bar here', replacements: 1 })
    expect('error' in applyEdit('no match', 'foo', 'bar', true, 'a.ts')).toBe(true)

    // Fuzzy stages (e.g. quote_normalized / block_anchor) must NOT run when replace_all=true
    const curlySrc = 'const a = “hello”\nconst b = “hello”\n'
    expect('error' in applyEdit(curlySrc, 'const a = "hello"', 'const a = "hi"', true, 'a.ts')).toBe(true)
  })

  it('Stage 2 (line_number_prefix_stripped): strips L12: / 12: / 12→ directly inside applyEdit', () => {
    const src = 'const x = 1\nconst y = 2\n'
    const res1 = applyEditWithStage(src, 'L1: const x = 1', 'const x = 42', false, 'a.ts')
    expect(res1).toEqual({
      content: 'const x = 42\nconst y = 2\n',
      replacements: 1,
      stage: 'line_number_prefix_stripped',
    })

    const res2 = applyEditWithStage(src, '   1\u2192const x = 1\n   2\u2192const y = 2', 'const x = 10\nconst y = 20', false, 'a.ts')
    expect(res2).toEqual({
      content: 'const x = 10\nconst y = 20\n',
      replacements: 1,
      stage: 'line_number_prefix_stripped',
    })

    const res3 = applyEditWithStage(src, '1: const x = 1\n2: const y = 2', 'const x = 7\nconst y = 8', false, 'a.ts')
    expect(res3).toEqual({
      content: 'const x = 7\nconst y = 8\n',
      replacements: 1,
      stage: 'line_number_prefix_stripped',
    })
  })

  it('Stage 3 (crlf_normalized): matches LF old_content against CRLF source and preserves CRLF line endings', () => {
    const crlfSrc = 'function demo() {\r\n  const x = 1\r\n  return x\r\n}\r\n'
    const res = applyEditWithStage(
      crlfSrc,
      '  const x = 1\n  return x',
      '  const x = 99\n  return x * 2',
      false,
      'demo.ts',
    )
    expect(res).toEqual({
      content: 'function demo() {\r\n  const x = 99\r\n  return x * 2\r\n}\r\n',
      replacements: 1,
      stage: 'crlf_normalized',
    })
  })

  it('Stage 4 (quote_normalized): matches smart quotes/dashes/NBSP, preserves curly quotes in prose, and keeps ASCII quotes in code', () => {
    const proseSrc = 'Title:\u00A0“FluxAgent — Next–Gen’s Kernel”\n'
    const proseRes = applyEditWithStage(
      proseSrc,
      'Title: "FluxAgent - Next-Gen\'s Kernel"',
      'Title: "FluxAgent - It\'s v2"',
      false,
      'README.md',
    )
    expect(proseRes).toEqual({
      content: 'Title: “FluxAgent - It’s v2”\n',
      replacements: 1,
      stage: 'quote_normalized',
    })

    const codeSrc = '// “FluxAgent — Next–Gen’s Kernel”\nconst title = "v1"\n'
    const codeRes = applyEditWithStage(
      codeSrc,
      '// "FluxAgent - Next-Gen\'s Kernel"\nconst title = "v1"',
      '// "FluxAgent - It\'s v2"\nconst title = "v2"',
      false,
      'title.ts',
    )
    expect(codeRes).toEqual({
      content: '// "FluxAgent - It\'s v2"\nconst title = "v2"\n',
      replacements: 1,
      stage: 'quote_normalized',
    })

    expect(
      preserveQuoteStyle('const msg = ‘hello’', "const msg = 'hello'", "const msg = 'world'"),
    ).toBe('const msg = ‘world’')
    expect(
      preserveQuoteStyle('const msg = ‘hello’', "const msg = 'hello'", "const msg = 'world'", 'msg.ts'),
    ).toBe("const msg = 'world'")
  })

  it('Stage 5 (escape_normalized): unescapes over-escaped \\n, \\t, and \\" sequences when unique', () => {
    const src = 'function greet() {\n\treturn "hello"\n}\n'
    const res = applyEditWithStage(
      src,
      'function greet() {\\n\\treturn \\"hello\\"\\n}',
      'function greet() {\\n\\treturn \\"flux\\"\\n}',
      false,
      'greet.ts',
    )
    expect(res).toEqual({
      content: 'function greet() {\n\treturn "flux"\n}\n',
      replacements: 1,
      stage: 'escape_normalized',
    })
  })

  it('Stage 6 (line_trimmed): matches lines with trailing whitespace while preserving trailing newline', () => {
    const src = 'export function calc() {   \n  const val = 10\t  \n  return val\n}\n'
    const res = applyEditWithStage(
      src,
      'export function calc() {\n  const val = 10\n  return val',
      'export function calc() {\n  const val = 20\n  return val * 2',
      false,
      'calc.ts',
    )
    expect(res).toEqual({
      content: 'export function calc() {\n  const val = 20\n  return val * 2\n}\n',
      replacements: 1,
      stage: 'line_trimmed',
    })
  })

  it('Stage 7 (indentation_flexible): auto-reindents new_content and rejects ambiguous shifted blocks', () => {
    const src = [
      'class Engine {',
      '  run() {',
      '    if (this.ready) {',
      '      this.stepOne()',
      '      this.stepTwo()',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n')

    const res = applyEditWithStage(
      src,
      '  if (this.ready) {\n    this.stepOne()\n    this.stepTwo()\n  }',
      '  if (this.ready && !this.paused) {\n    this.stepOne()\n    this.stepTwo()\n    this.flush()\n  }',
      false,
      'engine.ts',
    )
    expect(res).toEqual({
      content: [
        'class Engine {',
        '  run() {',
        '    if (this.ready && !this.paused) {',
        '      this.stepOne()',
        '      this.stepTwo()',
        '      this.flush()',
        '    }',
        '  }',
        '}',
        '',
      ].join('\n'),
      replacements: 1,
      stage: 'indentation_flexible',
    })

    const dupSrc = [
      'function a() {',
      '    if (ok) {',
      '      return 1',
      '    }',
      '}',
      'function b() {',
      '      if (ok) {',
      '        return 1',
      '      }',
      '}',
    ].join('\n')
    const dupRes = applyEdit(dupSrc, '  if (ok) {\n    return 1\n  }', '  if (ok) {\n    return 2\n  }', false, 'dup.ts')
    expect('error' in dupRes && dupRes.error).toMatch(/2 indentation-shifted occurrences/)
  })

  it('Stage 8 (block_anchor): matches exact first/last anchors with middle similarity >= 0.8 and rejects ambiguity or replace_all=true', () => {
    const src = [
      'export function computeBudget(tokens: number, reserve: number): number {',
      '  // Ensure non-negative effective budget window',
      '  const clamped = Math.max(0, tokens - reserve)',
      '  return Math.floor(clamped * 0.85)',
      '}',
      '',
    ].join('\n')

    // Model has a slight typo in the middle comment ("budget" -> "limit") while anchors match & middle similarity > 0.85
    const oldSnippet = [
      'export function computeBudget(tokens: number, reserve: number): number {',
      '  // Ensure non-negative effective limit window',
      '  const clamped = Math.max(0, tokens - reserve)',
      '  return Math.floor(clamped * 0.85)',
      '}',
    ].join('\n')

    const newSnippet = [
      'export function computeBudget(tokens: number, reserve: number): number {',
      '  const clamped = Math.max(0, tokens - reserve)',
      '  return Math.floor(clamped * 0.9)',
      '}',
    ].join('\n')

    // Disabled when replace_all=true
    expect('error' in applyEditWithStage(src, oldSnippet, newSnippet, true, 'budget.ts')).toBe(true)

    // Succeeds via block_anchor when replace_all=false
    const res = applyEditWithStage(src, oldSnippet, newSnippet, false, 'budget.ts')
    expect(res).toEqual({
      content: `${newSnippet}\n`,
      replacements: 1,
      stage: 'block_anchor',
    })

    // Ambiguous block_anchor matches across two identical blocks are rejected cleanly
    const ambiguousSrc = `${src}\n${src}`
    const ambigRes = applyEditWithStage(ambiguousSrc, oldSnippet, newSnippet, false, 'budget.ts')
    expect('error' in ambigRes && ambigRes.error).toMatch(/2 ambiguous block-anchor occurrences/)
  })

  it('emits L1: numbered closest-match lines and already-applied hints on miss', () => {
    const src = [
      'import { read } from "fs"',
      '',
      'export function computeScore(items: number[]) {',
      '  let total = 0',
      '  for (const item of items) {',
      '    total += item * 2',
      '  }',
      '  return total',
      '}',
    ].join('\n')

    const missed = applyEdit(
      src,
      'export function computeScore(items: number[]) {\n  let accumulator = -99999\n  for (const item of items) {',
      'export function computeScore(items: number[]) {\n  let total = 1\n  for (const item of items) {',
      false,
      'score.ts',
    )
    expect('error' in missed).toBe(true)
    if ('error' in missed) {
      expect(missed.error).toContain('Closest match in score.ts')
      expect(missed.error).toContain('L3: export function computeScore(items: number[]) {')
      expect(missed.error).toContain('L4:   let total = 0')
    }

    const alreadyAppliedHint = computeEditMissHint(
      src,
      '  let total = -1',
      '  for (const item of items) {\n    total += item * 2\n  }',
      'score.ts',
    )
    expect(alreadyAppliedHint).toContain('already present in score.ts')
  })
})

describe('findClosestWorkspaceFile typo suggestions', () => {
  it('finds sibling Levenshtein <= 3 matches, extension stem matches, and nested exact-basename matches', () => {
    const root = mkdtempSync(join(tmpdir(), 'fluxos-typo-hint-'))
    tempRoots.push(root)
    mkdirSync(join(root, 'src', 'components'), { recursive: true })
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(root, 'src', 'toolRegistry.ts'), 'export {}\n')
    writeFileSync(join(root, 'src', 'components', 'UserProfileCard.tsx'), 'export {}\n')
    writeFileSync(join(root, 'node_modules', 'pkg', 'ignoredTarget.ts'), 'export {}\n')

    // Typo (Levenshtein distance 2)
    expect(findClosestWorkspaceFile(root, 'src/toolRegstry.ts')).toBe('src/toolRegistry.ts')
    // Wrong extension (same stem)
    expect(findClosestWorkspaceFile(root, 'src/components/UserProfileCard.ts')).toBe('src/components/UserProfileCard.tsx')
    // Wrong directory (exact basename in nested folder)
    expect(findClosestWorkspaceFile(root, 'UserProfileCard.tsx')).toBe('src/components/UserProfileCard.tsx')
    // Skips node_modules and distant names
    expect(findClosestWorkspaceFile(root, 'ignoredTarget.ts')).toBeUndefined()
    expect(findClosestWorkspaceFile(root, 'completelyUnrelatedFilename.py')).toBeUndefined()
  })
})

describe('postEditDiagnostics', () => {
  it('returns empty diagnostics for valid TypeScript, TSX, JSONC tsconfig, and Python', async () => {
    const diags = await diagnoseEditedFiles([
      { path: 'src/ok.ts', content: 'export const x: number = 42\n' },
      { path: 'src/View.tsx', content: 'export const View = () => <div className="hi">ok</div>\n' },
      { path: 'tsconfig.json', content: '{\n  // comment allowed in tsconfig\n  "compilerOptions": { "strict": true, }\n}\n' },
      { path: 'script.py', content: 'def add(a: int, b: int) -> int:\n    return a + b\n' },
    ])
    expect(diags).toEqual([])
    expect(formatPostEditDiagnosticsBlock(diags)).toBe('')
  })

  it('detects syntax errors in TypeScript, strict JSON, and Python immediately', async () => {
    const diags = await diagnoseEditedFiles([
      { path: 'src/broken.ts', content: 'export function broken(a: number {\n  return a\n}\n' },
      { path: 'package.json', content: '{ "name": "demo", }\n' },
      { path: 'bad.py', content: 'def broken(\n    return 1\n' },
    ])
    expect(diags.some(d => d.path === 'src/broken.ts' && d.line === 1)).toBe(true)
    expect(diags.some(d => d.path === 'package.json' && d.code === 'JSON')).toBe(true)
    const formatted = formatPostEditDiagnosticsBlock(diags)
    expect(formatted).toContain('<post_edit_diagnostics>')
    expect(formatted).toContain('src/broken.ts:1:')
  })

  it('accepts comments and trailing commas across generalized JSONC config files', async () => {
    const jsoncBody = '{\n  // comment allowed\n  "enabled": true,\n}\n'
    const diags = await diagnoseEditedFiles([
      { path: 'tsconfig.build.json', content: jsoncBody },
      { path: 'packages/app/jsconfig.app.json', content: jsoncBody },
      { path: '.prettierrc.json', content: jsoncBody },
      { path: '.vscode/settings.json', content: jsoncBody },
      { path: '.vscode/launch.json', content: jsoncBody },
      { path: '.vscode/tasks.json', content: jsoncBody },
      { path: '.devcontainer/devcontainer.json', content: jsoncBody },
      { path: 'config/app.json5', content: jsoncBody },
    ])
    expect(diags).toEqual([])
  })
})
