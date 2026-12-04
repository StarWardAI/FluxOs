import { describe, expect, it } from 'vitest'
import { applyPatchHunks, MAX_APPLY_PATCH_CHARS, parseApplyPatch } from './applyPatch'

describe('apply patch parser & 4-pass progressive fuzzy matcher', () => {
  it('parses add, update, delete, and move operations', () => {
    const operations = parseApplyPatch(`*** Begin Patch
*** Add File: nested/new.txt
+created
*** Update File: old.txt
*** Move to: renamed.txt
@@
-old
+new
*** Delete File: remove.txt
*** End Patch`)

    expect(operations).toEqual([
      { kind: 'add', path: 'nested/new.txt', content: 'created\n' },
      {
        kind: 'update',
        path: 'old.txt',
        moveTo: 'renamed.txt',
        hunks: [{ header: '@@', lines: ['-old', '+new'] }],
      },
      { kind: 'delete', path: 'remove.txt' },
    ])
  })

  it('leniently strips outer heredoc wrappers (<<EOF, <<\'EOF\', <<"EOF", cat <<\'EOF\')', () => {
    const inner = `*** Begin Patch
*** Update File: src/hello.ts
@@
-const x = 1
+const x = 2
*** End Patch`

    for (const wrapped of [
      `<<EOF\n${inner}\nEOF`,
      `<<'EOF'\n${inner}\nEOF\n`,
      `<<"EOF"\n${inner}\nEOF`,
      `cat <<'PATCH'\n${inner}\nPATCH`,
    ]) {
      const parsed = parseApplyPatch(wrapped)
      expect(parsed).toEqual([
        {
          kind: 'update',
          path: 'src/hello.ts',
          hunks: [{ header: '@@', lines: ['-const x = 1', '+const x = 2'] }],
        },
      ])
    }
  })

  it('rejects malformed or ambiguous patches', () => {
    expect(() => parseApplyPatch('*** Begin Patch\n*** End Patch')).toThrow('no file operations')
    expect(() => parseApplyPatch('*** Begin Patch\n*** Update File: a.txt\n@@\n old\n*** End Patch')).toThrow('addition or deletion')
    expect(() => applyPatchHunks('same\nsame\nsame\n', [{ header: '@@', lines: [' same', '-same', '+new'] }], 'a.txt')).toThrow('ambiguous')
  })

  it('applies exact multi-hunk updates and preserves a trailing newline', () => {
    const result = applyPatchHunks('line1\nline2\nline3\nline4\n', [
      { header: '@@', lines: ['-line2', '+changed2'] },
      { header: '@@', lines: ['-line4', '+changed4'] },
    ], 'sample.txt')

    expect(result).toBe('line1\nchanged2\nline3\nchanged4\n')
  })

  it('uses an explicit hunk location for insert-only updates', () => {
    const result = applyPatchHunks('a\nb\n', [{ header: '@@ -2,0 +2,1 @@', lines: ['+inserted'] }], 'sample.txt')
    expect(result).toBe('a\ninserted\nb\n')
  })

  it('parses CRLF patch syntax while new files use explicit LF lines', () => {
    expect(parseApplyPatch('*** Begin Patch\r\n*** Add File: a.txt\r\n+one\r\n+two\r\n*** End Patch')[0]).toMatchObject({ content: 'one\ntwo\n' })
  })

  it('bounds patch input before parsing', () => {
    expect(() => parseApplyPatch(`*** Begin Patch\n${'x'.repeat(MAX_APPLY_PATCH_CHARS)}\n*** End Patch`)).toThrow('character limit')
  })

  it('prefers Pass 1 exact match before falling back to fuzzy passes', () => {
    const source = [
      '  const target = 1',
      'const target = 1',
      '',
    ].join('\n')
    // Exact match is line 2 ('const target = 1'), even though line 1 matches under Pass 3 trim()
    const result = applyPatchHunks(source, [
      { header: '@@', lines: ['-const target = 1', '+const target = 2'] },
    ], 'prefer-exact.ts')
    expect(result).toBe('  const target = 1\nconst target = 2\n')
  })

  it('matches via Pass 2 (trimEnd), Pass 3 (trim), and Pass 4 (Unicode punctuation normalization)', () => {
    // Pass 2: trailing whitespace on context and target lines
    const pass2Source = 'function alpha() {   \n  return 1   \n}\n'
    const pass2Out = applyPatchHunks(pass2Source, [
      { header: '@@', lines: [' function alpha() {', '-  return 1', '+  return 2', ' }'] },
    ], 'pass2.ts')
    expect(pass2Out).toBe('function alpha() {   \n  return 2\n}\n')

    // Pass 3: leading whitespace mismatch auto-reindents '+' lines by the uniform delta (+4 spaces)
    const pass3Source = '    if (ready) {\n      runTask()\n    }\n'
    const pass3Out = applyPatchHunks(pass3Source, [
      { header: '@@', lines: [' if (ready) {', '-  runTask()', '+  runFastTask()', ' }'] },
    ], 'pass3.ts')
    expect(pass3Out).toBe('    if (ready) {\n      runFastTask()\n    }\n')

    // Pass 4: smart quotes, typographic apostrophes, em/en/minus dashes, and NBSP
    const pass4Source = 'const label =\u00A0“ flux’s — fast–mode − v1 ”\n'
    const pass4Out = applyPatchHunks(pass4Source, [
      {
        header: '@@',
        lines: [
          '-const label = " flux\'s - fast-mode - v1 "',
          '+const label = "flux-v2"',
        ],
      },
    ], 'pass4.ts')
    expect(pass4Out).toBe('const label = "flux-v2"\n')
  })

  it('auto-reindents added lines on Pass 3/4 uniform space shifts while clamping negative deltas, preserving blank lines, and skipping mixed/tab indents', () => {
    // 1. Positive delta (+4 spaces) with nested blocks and an empty '+' line
    const nestedSource = [
      'class Worker {',
      '    execute() {',
      '        const oldVal = 1',
      '        return oldVal',
      '    }',
      '}',
      '',
    ].join('\n')
    const nestedOut = applyPatchHunks(nestedSource, [
      {
        header: '@@',
        lines: [
          ' execute() {',
          '-    const oldVal = 1',
          '-    return oldVal',
          '+    if (this.enabled) {',
          '+        return 42',
          '+    }',
          '+',
          '+    return 0',
          ' }',
        ],
      },
    ], 'nested.ts')
    expect(nestedOut).toBe([
      'class Worker {',
      '    execute() {',
      '        if (this.enabled) {',
      '            return 42',
      '        }',
      '',
      '        return 0',
      '    }',
      '}',
      '',
    ].join('\n'))

    // 2. Negative delta (-4 spaces) clamped at >= 0 leading spaces
    const outdentedSource = '  if (ok) {\n    stepOne()\n  }\n'
    const outdentedOut = applyPatchHunks(outdentedSource, [
      {
        header: '@@',
        lines: [
          '       if (ok) {',
          '-        stepOne()',
          '+        stepTwo()',
          '+  topLevelComment()',
          '       }',
        ],
      },
    ], 'outdented.ts')
    expect(outdentedOut).toBe('  if (ok) {\n    stepTwo()\ntopLevelComment()\n  }\n')

    // 3. Pass 4 (Unicode punctuation + shifted indentation) also reindents '+' lines
    const pass4Shifted = '    const title = “Flux — Engine”\n'
    const pass4ShiftedOut = applyPatchHunks(pass4Shifted, [
      {
        header: '@@',
        lines: [
          '-  const title = "Flux - Engine"',
          '+  const title = "Flux - Kernel"',
          '+  const ready = true',
        ],
      },
    ], 'pass4-shifted.ts')
    expect(pass4ShiftedOut).toBe('    const title = "Flux - Kernel"\n    const ready = true\n')

    // 4. Non-uniform delta across context lines or tab indentation does NOT shift '+' lines
    const nonUniformSource = '    if (ok) {\n  weirdBody()\n    }\n'
    const nonUniformOut = applyPatchHunks(nonUniformSource, [
      {
        header: '@@',
        lines: [' if (ok) {', '-  weirdBody()', '+  keptVerbatim()', ' }'],
      },
    ], 'non-uniform.ts')
    expect(nonUniformOut).toBe('    if (ok) {\n  keptVerbatim()\n    }\n')

    const tabSource = '\t\tif (ok) {\n\t\t\trunTab()\n\t\t}\n'
    const tabOut = applyPatchHunks(tabSource, [
      {
        header: '@@',
        lines: [' if (ok) {', '-  runTab()', '+  keptAsIs()', ' }'],
      },
    ], 'tabs.ts')
    expect(tabOut).toBe('\t\tif (ok) {\n  keptAsIs()\n\t\t}\n')
  })

  it('enforces strict ambiguity guard with candidate line numbers across all 4 passes', () => {
    // Pass 2 ambiguity (lines 2 and 6)
    const pass2Dup = [
      'headerA',
      '  value = 1   ',
      'footerA',
      '---',
      'headerB',
      '  value = 1\t',
      'footerB',
    ].join('\n')
    expect(() =>
      applyPatchHunks(pass2Dup, [{ header: '@@', lines: ['-  value = 1', '+  value = 2'] }], 'dup2.ts'),
    ).toThrow(/ambiguous.*lines 2, 6/)

    // Pass 3 ambiguity (lines 1 and 4)
    const pass3Dup = [
      '  doWork()',
      'middle',
      'other',
      '      doWork()',
    ].join('\n')
    expect(() =>
      applyPatchHunks(pass3Dup, [{ header: '@@', lines: ['-doWork()', '+doBetter()'] }], 'dup3.ts'),
    ).toThrow(/ambiguous.*lines 1, 4/)

    // Pass 4 ambiguity (lines 1 and 3)
    const pass4Dup = [
      'const msg = “hello — world”',
      'const sep = true',
      'const msg =\u00A0“hello – world”',
    ].join('\n')
    expect(() =>
      applyPatchHunks(pass4Dup, [{ header: '@@', lines: ['-const msg = "hello - world"', '+const msg = "ok"'] }], 'dup4.ts'),
    ).toThrow(/ambiguous.*lines 1, 3/)
  })

  it('preserves dominant CRLF line endings when splicing updated hunks', () => {
    const crlfOriginal = 'import { a } from "./a"\r\nexport const oldVal = 1   \r\nexport const tail = true\r\n'
    const updated = applyPatchHunks(crlfOriginal, [
      {
        header: '@@',
        lines: [
          ' import { a } from "./a"',
          '-export const oldVal = 1',
          '+export const newVal = 2',
          '+export const extra = 3',
          ' export const tail = true',
        ],
      },
    ], 'crlf.ts')

    expect(updated).toBe(
      'import { a } from "./a"\r\nexport const newVal = 2\r\nexport const extra = 3\r\nexport const tail = true\r\n',
    )

    // Dominant CRLF even if first line accidentally had LF
    const mixedMostlyCrlf = 'line1\nline2\r\nline3\r\nline4\r\n'
    const mixedUpdated = applyPatchHunks(mixedMostlyCrlf, [
      { header: '@@', lines: ['-line2', '+replaced2a', '+replaced2b'] },
    ], 'mixed.ts')
      expect(mixedUpdated).toBe('line1\nreplaced2a\r\nreplaced2b\r\nline3\r\nline4\r\n')
    })

    it('auto-reindents pure-Tab indented files (Go, Makefile, Tab C/TS) across Pass 3/4 and anchor hunks while clamping negative deltas', () => {
      // 1. Positive pure-Tab shift (+2 tabs) in Go with nested block + blank '+' line
      const goSource = [
        'package server',
        '',
        'func (s *Server) Handle() error {',
        '\t\tif s.ready {',
        '\t\t\treturn s.serveOld()',
        '\t\t}',
        '\t\treturn nil',
        '}',
        '',
      ].join('\n')
      const goOut = applyPatchHunks(goSource, [
        {
          header: '@@',
          lines: [
            ' if s.ready {',
            '-\treturn s.serveOld()',
            '+\tif s.fast {',
            '+\t\treturn s.serveFast()',
            '+\t}',
            '+',
            '+\treturn s.serveFallback()',
            ' }',
          ],
        },
      ], 'server.go')
      expect(goOut).toBe([
        'package server',
        '',
        'func (s *Server) Handle() error {',
        '\t\tif s.ready {',
        '\t\t\tif s.fast {',
        '\t\t\t\treturn s.serveFast()',
        '\t\t\t}',
        '',
        '\t\t\treturn s.serveFallback()',
        '\t\t}',
        '\t\treturn nil',
        '}',
        '',
      ].join('\n'))

      // 2. Makefile recipe pure-Tab shift (0-tab patch onto 1-tab recipe line)
      const makefileSource = 'build:\n\tgo build ./cmd/flux\n'
      const makefileOut = applyPatchHunks(makefileSource, [
        {
          header: '@@',
          lines: [
            '-go build ./cmd/flux',
            '+go vet ./...',
            '+go build -trimpath ./cmd/flux',
          ],
        },
      ], 'Makefile')
      expect(makefileOut).toBe('build:\n\tgo vet ./...\n\tgo build -trimpath ./cmd/flux\n')

      // 3. Negative pure-Tab delta (-2 tabs) clamped cleanly at >= 0 tabs + Pass 4 Unicode normalization
      const cTabSource = '\tconst char* title = “Flux — C”;\n'
      const cTabOut = applyPatchHunks(cTabSource, [
        {
          header: '@@',
          lines: [
            '-\t\t\tconst char* title = "Flux - C";',
            '+\t\t\tconst char* title = "Flux - Native";',
            '+\t/* top-level clamped */',
          ],
        },
      ], 'main.c')
      expect(cTabOut).toBe('\tconst char* title = "Flux - Native";\n/* top-level clamped */\n')

      // 4. Anchor fallback with pure-Tab indentation
      const tabTsSource = 'class Engine {\n\t\trun() {\n\t\t\treturn 1\n\t\t}\n}\n'
      const tabAnchorOut = applyPatchHunks(tabTsSource, [
        {
          header: '@@ \trun() {',
          lines: [
            '-\t\treturn 1',
            '+\t\treturn 2',
          ],
        },
      ], 'engine.ts')
      expect(tabAnchorOut).toBe('class Engine {\n\t\trun() {\n\t\t\treturn 2\n\t\t}\n}\n')
    })
})
