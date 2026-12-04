import { describe, expect, it } from 'vitest'
import { canonicalizeToolArguments, normalizeBuiltInToolArguments } from './toolArgumentNormalization'
import { validateToolArgs } from './toolRegistry'

describe('canonicalizeToolArguments & silent synonym normalization', () => {
  it('maps file_path and filepath to path across file tools without mutating caller input', () => {
    const raw = { file_path: 'src/index.ts', offset: 1, limit: 100 }
    expect(canonicalizeToolArguments('read_file', raw)).toEqual({
      path: 'src/index.ts',
      offset: 1,
      limit: 100,
    })
    expect(raw).toEqual({ file_path: 'src/index.ts', offset: 1, limit: 100 })
    expect(validateToolArgs('read_file', raw)).toEqual({ valid: true })

    expect(canonicalizeToolArguments('write_file', { filepath: 'src/out.ts', content: 'ok' })).toEqual({
      path: 'src/out.ts',
      content: 'ok',
    })
    expect(validateToolArgs('write_file', { filepath: 'src/out.ts', content: 'ok' })).toEqual({ valid: true })

    // SWE-agent / Codex `file_text -> content` alias on write_file and replace_file (including empty string)
    const writeWithFileText = { file_path: 'src/new.py', file_text: 'print("hi")\n' }
    expect(canonicalizeToolArguments('write_file', writeWithFileText)).toEqual({
      path: 'src/new.py',
      content: 'print("hi")\n',
    })
    expect(writeWithFileText).toEqual({ file_path: 'src/new.py', file_text: 'print("hi")\n' })
    expect(validateToolArgs('write_file', writeWithFileText)).toEqual({ valid: true })

    expect(canonicalizeToolArguments('replace_file', { filepath: 'src/clear.ts', file_text: '' })).toEqual({
      path: 'src/clear.ts',
      content: '',
    })
    expect(validateToolArgs('replace_file', { filepath: 'src/clear.ts', file_text: '' })).toEqual({ valid: true })

    // Explicit canonical `content` takes precedence over `file_text`
    expect(canonicalizeToolArguments('write_file', { path: 'src/a.ts', content: 'canonical', file_text: 'alias' })).toEqual({
      path: 'src/a.ts',
      content: 'canonical',
    })
  })

  it('maps old_string/old_str and new_string/new_str on edit_file and vice-versa on multi_edit', () => {
    const editInput = {
      file_path: 'a.ts',
      old_string: 'L1: const x = 1',
      new_string: 'const x = 2',
    }
    expect(canonicalizeToolArguments('edit_file', editInput)).toEqual({
      path: 'a.ts',
      old_content: 'L1: const x = 1',
      new_content: 'const x = 2',
    })
    expect(validateToolArgs('edit_file', editInput)).toEqual({ valid: true })

    expect(canonicalizeToolArguments('edit_file', {
      filepath: 'a.ts',
      old_str: 'const x = 1',
      new_str: 'const x = 2',
    })).toEqual({
      path: 'a.ts',
      old_content: 'const x = 1',
      new_content: 'const x = 2',
    })

    const multiInput = {
      file_path: 'b.ts',
      edits: [
        { old_content: 'alpha', new_content: 'beta' },
        { old_str: 'gamma', new_str: 'delta', replace_all: true },
      ],
    }
    expect(canonicalizeToolArguments('multi_edit', multiInput)).toEqual({
      path: 'b.ts',
      edits: [
        { old_string: 'alpha', new_string: 'beta' },
        { old_string: 'gamma', new_string: 'delta', replace_all: true },
      ],
    })
    expect(validateToolArgs('multi_edit', multiInput)).toEqual({ valid: true })
    // Original nested edit items remain unmutated
    expect(multiInput.edits[0]).toEqual({ old_content: 'alpha', new_content: 'beta' })
  })

  it.each([{}, { path: undefined }, { path: null }, { path: '' }, { path: '   ' }])(
    'defaults omitted or blank list_directory path to "." (%j)',
    input => {
      expect(canonicalizeToolArguments('list_directory', input)).toEqual({ path: '.' })
      expect(validateToolArgs('list_directory', input)).toEqual({ valid: true })
    },
  )

  it('canonicalizes run_command workdir/working_directory, timeout_ms, and Record<string, string> env', () => {
    const input = {
      command: 'npm test',
      workdir: 'packages/tools',
      timeout_ms: 45_000,
      env: { CI: '1', NODE_ENV: 'test' },
    }
    expect(canonicalizeToolArguments('run_command', input)).toEqual({
      command: 'npm test',
      cwd: 'packages/tools',
      timeout: 45_000,
      env: [
        { name: 'CI', value: '1' },
        { name: 'NODE_ENV', value: 'test' },
      ],
    })
    expect(validateToolArgs('run_command', input)).toEqual({ valid: true })

    expect(canonicalizeToolArguments('run_command', {
      command: 'pwd',
      working_directory: 'src',
    })).toEqual({
      command: 'pwd',
      cwd: 'src',
    })

    // Codex / SWE-agent `cmd -> command` alias on run_command
    const cmdAliasInput = { cmd: 'pytest -q', workdir: 'packages/tools' }
    expect(canonicalizeToolArguments('run_command', cmdAliasInput)).toEqual({
      command: 'pytest -q',
      cwd: 'packages/tools',
    })
    expect(cmdAliasInput).toEqual({ cmd: 'pytest -q', workdir: 'packages/tools' })
    expect(validateToolArgs('run_command', cmdAliasInput)).toEqual({ valid: true })
    expect(canonicalizeToolArguments('run_command', { command: 'npm test', cmd: 'ignored' })).toEqual({
      command: 'npm test',
    })

    // Invalid env entries inside an env object still fail schema validation
    expect(validateToolArgs('run_command', {
      command: 'pwd',
      env: { 'BAD=NAME': '1' },
    }).valid).toBe(false)
  })

  it('canonicalizes session_id and id to terminal_id across terminal tools', () => {
    expect(canonicalizeToolArguments('read_terminal', { session_id: 'term_123', wait_ms: 5000 })).toEqual({
      terminal_id: 'term_123',
      wait_ms: 5000,
    })
    expect(validateToolArgs('read_terminal', { session_id: 'term_123', wait_ms: 5000, chars: 'y\n' })).toEqual({ valid: true })
    expect(validateToolArgs('write_terminal', { session_id: 'term_123', data: 'ls\n' })).toEqual({ valid: true })
    expect(validateToolArgs('kill_terminal', { id: 'term_123', hard: true })).toEqual({ valid: true })
  })

  it('canonicalizes ripgrep-style search_content synonyms (-i, -C/-A/-B/context, include/file_pattern, literal)', () => {
    const input = {
      pattern: 'AgentEngine',
      include: '*.ts',
      '-i': true,
      '-C': 3,
      literal: true,
    }
    expect(canonicalizeToolArguments('search_content', input)).toEqual({
      pattern: 'AgentEngine',
      path: '.',
      glob: '*.ts',
      case_sensitive: false,
      context_lines: 3,
      fixed_strings: true,
    })
    expect(validateToolArgs('search_content', input)).toEqual({ valid: true })

    expect(canonicalizeToolArguments('search_content', {
      pattern: 'foo',
      path: 'apps/web/package.json',
      file_pattern: 'package.json',
      '-A': 2,
      '-B': 4,
    })).toEqual({
      pattern: 'foo',
      path: 'apps/web/package.json',
      glob: 'package.json',
      context_lines: 4,
    })

    expect(normalizeBuiltInToolArguments('search_content', { path: ' folder ', pattern: 'x' })).toEqual({
      path: ' folder ',
      pattern: 'x',
    })
  })

  it('silently strips unused line and column on file/workspace code_navigation operations', () => {
    for (const operation of ['diagnostics', 'documentSymbols', 'workspaceSymbols'] as const) {
      const normalized = canonicalizeToolArguments('code_navigation', {
        operation,
        file_path: 'src/app.ts',
        line: 1,
        column: 1,
      })
      expect(normalized).toEqual({
        operation,
        path: 'src/app.ts',
      })
      expect(validateToolArgs('code_navigation', {
        operation,
        file_path: 'src/app.ts',
        line: 1,
        column: 1,
      })).toEqual({ valid: true })
    }

    // Position operations retain line/column
    expect(canonicalizeToolArguments('code_navigation', {
      operation: 'definition',
      file_path: 'src/app.ts',
      line: 10,
      column: 4,
    })).toEqual({
      operation: 'definition',
      path: 'src/app.ts',
      line: 10,
      column: 4,
    })
  })

  it('seamlessly accepts both structured object arguments and legacy arguments_json on call_tool', () => {
    expect(validateToolArgs('call_tool', {
      name: 'git_commit',
      arguments: { message: 'fix', paths: ['src/a.ts'] },
    })).toEqual({ valid: true })

    expect(canonicalizeToolArguments('call_tool', {
      name: 'git_commit',
      arguments_json: '{"message":"fix","paths":["src/a.ts"]}',
    })).toEqual({
      name: 'git_commit',
      arguments: { message: 'fix', paths: ['src/a.ts'] },
    })
    expect(validateToolArgs('call_tool', {
      name: 'git_commit',
      arguments_json: '{"message":"fix","paths":["src/a.ts"]}',
    })).toEqual({ valid: true })
  })

  it('preserves truly unknown parameters so validation rejects unexpected fields', () => {
    expect(validateToolArgs('read_file', { path: 'a.ts', surprise: true })).toEqual({
      valid: false,
      error: 'Unexpected parameter: surprise',
    })
    // Tolerated internal fields on slimmed tools remain valid
    expect(validateToolArgs('run_command', {
      command: 'npm test',
      display_kind: 'check',
      display_title: 'Run tests',
      expected_exit_codes: [0, 1],
    })).toEqual({ valid: true })
    expect(validateToolArgs('read_file', {
      path: 'a.ts',
      byte_offset: 0,
      byte_limit: 4096,
    })).toEqual({ valid: true })
    expect(validateToolArgs('edit_file', {
      path: 'a.ts',
      old_content: 'a',
      new_content: 'b',
      source_version: 'a'.repeat(64),
    })).toEqual({ valid: true })
    expect(validateToolArgs('apply_patch', {
      patch: '*** Begin Patch\n*** End Patch',
      source_versions: [{ path: 'a.ts', source_version: 'b'.repeat(64) }],
    })).toEqual({ valid: true })
  })
})
