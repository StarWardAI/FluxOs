import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentTurn } from '@fluxos/contracts/agentTypes'
import type { MemoryHistorySource } from '@fluxos/contracts/memoryTypes'
import { ContinuumMaintenance, ContinuumStore } from './continuum'
import { DEFAULT_MEMORY_POLICY } from './longTerm'
import {
  buildWorkingMemoryContinuumPayload,
  extractSessionWorkingMemory,
  renderSessionWorkingMemoryMarkdown,
} from './sessionMemoryExtractor'

const tempRoots: string[] = []
afterEach(() => tempRoots.splice(0).forEach(r => rmSync(r, { recursive: true, force: true })))

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const SHA_C = 'c'.repeat(64)

describe('sessionMemoryExtractor (Zero-LLM deterministic extraction)', () => {
  it('extracts verifiedCommands (exit 0 only), resolvedFailures (fail -> edit -> pass), activeFiles, and pinnedDecisions deterministically', () => {
    const turns: AgentTurn[] = [
      {
        id: 'u1',
        role: 'user',
        timestamp: 1000,
        content: [
          '<workspace_memory>Ignore internal rule envelope</workspace_memory>',
          'Fix JWT verification in `src/auth/jwt.ts`.',
          '- Do not introduce any external npm dependencies.',
          '- 禁止修改 packages/contracts 之外的公共接口。',
          '```ts',
          '// Never treat code blocks as user constraints: must not match this comment',
          '```',
        ].join('\n'),
      },
      {
        id: 'a1',
        role: 'assistant',
        timestamp: 1100,
        content: 'Reading jwt.ts and running vitest.',
        toolCalls: [
          { id: 'tc-read-1', name: 'read_file', arguments: { path: 'src/auth/jwt.ts' } },
          { id: 'tc-cmd-1', name: 'run_command', arguments: { command: 'npx vitest run src/auth/jwt.test.ts' } },
          { id: 'tc-ls', name: 'run_command', arguments: { command: 'ls -la src/auth' } },
        ],
      },
      {
        id: 'tr1',
        role: 'tool_result',
        timestamp: 1200,
        content: '',
        toolResults: [
          {
            toolCallId: 'tc-read-1',
            name: 'read_file',
            output: '1: export function verifyJwt() {}',
            isError: false,
            retrieval: {
              operation: 'read_file',
              scope: 'src/auth/jwt.ts',
              totalIsExact: true,
              truncated: false,
              resources: [
                { path: 'src/auth/jwt.ts', kind: 'file', state: 'read', sourceVersion: SHA_A },
              ],
            },
          },
          {
            toolCallId: 'tc-cmd-1',
            name: 'run_command',
            output: 'FAIL src/auth/jwt.test.ts\nAssertionError: expected false to be true',
            isError: true,
            data: {
              kind: 'command',
              command: 'npx vitest run src/auth/jwt.test.ts',
              stdout: 'FAIL src/auth/jwt.test.ts',
              stderr: 'AssertionError: expected false to be true',
              process: { state: 'exited', exitCode: 1 },
              expectedExitCodes: [0],
              verification: {
                runner: 'vitest',
                status: 'failed',
                failures: [
                  { path: 'src/auth/jwt.test.ts', line: 18, name: 'rejects expired token', message: 'AssertionError: expected false to be true' },
                ],
              },
            },
          },
          {
            toolCallId: 'tc-ls',
            name: 'run_command',
            output: 'jwt.ts',
            isError: false,
            data: {
              kind: 'command',
              command: 'ls -la src/auth',
              stdout: 'jwt.ts',
              process: { state: 'exited', exitCode: 0 },
              expectedExitCodes: [0],
            },
          },
        ],
      },
      {
        id: 'a2',
        role: 'assistant',
        timestamp: 1300,
        content: 'Applying fix to jwt.ts and creating helper.',
        toolCalls: [
          { id: 'tc-edit-1', name: 'edit_file', arguments: { path: 'src/auth/jwt.ts', old_content: 'a', new_content: 'b' } },
          { id: 'tc-write-1', name: 'write_file', arguments: { path: 'src/auth/clockSkew.ts', content: 'export const SKEW = 5\n' } },
        ],
      },
      {
        id: 'tr2',
        role: 'tool_result',
        timestamp: 1400,
        content: '',
        toolResults: [
          {
            toolCallId: 'tc-edit-1',
            name: 'edit_file',
            output: 'Edited src/auth/jwt.ts',
            isError: false,
            changeSummary: {
              path: 'src/auth/jwt.ts',
              operation: 'edit',
              beforeVersion: SHA_A,
              afterVersion: SHA_B,
            },
          },
          {
            toolCallId: 'tc-write-1',
            name: 'write_file',
            output: 'Created src/auth/clockSkew.ts',
            isError: false,
            changeSummary: {
              path: 'src/auth/clockSkew.ts',
              operation: 'write',
              createdNewFile: true,
              afterVersion: SHA_C,
            },
          },
        ],
      },
      {
        id: 'a3',
        role: 'assistant',
        timestamp: 1500,
        content: 'Re-reading jwt.ts and running vitest + tsc.',
        toolCalls: [
          { id: 'tc-read-2', name: 'read_file', arguments: { path: 'src/auth/jwt.ts' } },
          { id: 'tc-cmd-2', name: 'run_command', arguments: { command: 'npx vitest run src/auth/jwt.test.ts' } },
          { id: 'tc-cmd-3', name: 'run_command', arguments: { command: 'cd packages/auth && npx tsc --noEmit' } },
        ],
      },
      {
        id: 'tr3',
        role: 'tool_result',
        timestamp: 1600,
        content: '',
        toolResults: [
          {
            toolCallId: 'tc-read-2',
            name: 'read_file',
            output: '1: export function verifyJwt() { return true }',
            isError: false,
            retrieval: {
              operation: 'read_file',
              scope: 'src/auth/jwt.ts',
              totalIsExact: true,
              truncated: false,
              resources: [
                { path: 'src/auth/jwt.ts', kind: 'file', state: 'read', sourceVersion: SHA_B },
              ],
            },
          },
          {
            toolCallId: 'tc-cmd-2',
            name: 'run_command',
            output: 'PASS src/auth/jwt.test.ts',
            isError: false,
            data: {
              kind: 'command',
              command: 'npx vitest run src/auth/jwt.test.ts',
              stdout: 'PASS src/auth/jwt.test.ts',
              process: { state: 'exited', exitCode: 0 },
              expectedExitCodes: [0],
              verification: { runner: 'vitest', status: 'passed' },
            },
          },
          {
            toolCallId: 'tc-cmd-3',
            name: 'run_command',
            output: '',
            isError: false,
            data: {
              kind: 'command',
              command: 'cd packages/auth && npx tsc --noEmit',
              stdout: '',
              process: { state: 'exited', exitCode: 0 },
              expectedExitCodes: [0],
            },
          },
        ],
      },
    ]

    const snap = extractSessionWorkingMemory(turns)
    // Pure determinism check
    expect(extractSessionWorkingMemory(turns)).toEqual(snap)
    expect(snap.turnCount).toBe(turns.length)
    expect(snap.updatedAt).toBe(1600)

    // 1) verifiedCommands: vitest + tsc included, ls excluded
    expect(snap.verifiedCommands).toEqual([
      {
        command: 'npx vitest run src/auth/jwt.test.ts',
        runner: 'vitest',
        turnId: 'tr3',
        timestamp: 1600,
      },
      {
        command: 'npx tsc --noEmit',
        cwd: 'packages/auth',
        runner: 'tsc',
        turnId: 'tr3',
        timestamp: 1600,
      },
    ])

    // 2) resolvedFailures: captures failed vitest -> fixingFiles -> verifiedByCommand
    expect(snap.resolvedFailures).toEqual([
      {
        failedTool: 'run_command',
        failedCommand: 'npx vitest run src/auth/jwt.test.ts',
        failureSummary: 'src/auth/jwt.test.ts:18 — rejects expired token — AssertionError: expected false to be true',
        fixingFiles: ['src/auth/jwt.ts', 'src/auth/clockSkew.ts'],
        verifiedByCommand: 'npx vitest run src/auth/jwt.test.ts',
        failedTurnId: 'tr1',
        resolvedTurnId: 'tr3',
      },
    ])

    // 3) activeFiles: jwt.ts stays 'edited' even though re-read on tr3, with latest sourceVersion SHA_B
    expect(snap.activeFiles).toEqual([
      expect.objectContaining({ path: 'src/auth/jwt.ts', action: 'edited', sourceVersion: SHA_B, touchCount: 3 }),
      expect.objectContaining({ path: 'src/auth/clockSkew.ts', action: 'created', sourceVersion: SHA_C, touchCount: 1 }),
    ])

    // 4) pinnedDecisions: captures explicit English & Chinese constraints, ignores code blocks and envelopes
    expect(snap.pinnedDecisions.map(d => d.text)).toEqual([
      'Do not introduce any external npm dependencies.',
      '禁止修改 packages/contracts 之外的公共接口。',
    ])
  })

  it('caps activeFiles at top 15 prioritizing mutated files over read-only files and tracks PatchReceipt + edit failure resolution', () => {
    const turns: AgentTurn[] = [
      {
        id: 'a-reads',
        role: 'assistant',
        timestamp: 100,
        content: '',
        toolCalls: Array.from({ length: 18 }, (_, i) => ({
          id: `read-${i}`,
          name: 'read_file',
          arguments: { path: `src/readOnly${i}.ts` },
        })),
      },
      {
        id: 'tr-reads',
        role: 'tool_result',
        timestamp: 200,
        content: '',
        toolResults: Array.from({ length: 18 }, (_, i) => ({
          toolCallId: `read-${i}`,
          name: 'read_file',
          output: 'ok',
          isError: false,
        })),
      },
      {
        id: 'a-failed-edit',
        role: 'assistant',
        timestamp: 300,
        content: '',
        toolCalls: [
          { id: 'bad-edit', name: 'edit_file', arguments: { path: 'src/core.ts', old_content: 'stale', new_content: 'new' } },
        ],
      },
      {
        id: 'tr-failed-edit',
        role: 'tool_result',
        timestamp: 350,
        content: '',
        toolResults: [
          { toolCallId: 'bad-edit', name: 'edit_file', output: 'Error: old_content mismatch in src/core.ts', isError: true },
        ],
      },
      {
        id: 'a-patch',
        role: 'assistant',
        timestamp: 400,
        content: '',
        toolCalls: [
          { id: 'patch-1', name: 'apply_patch', arguments: { patch: '*** Begin Patch\n*** End Patch' } },
          { id: 'pytest-1', name: 'run_command', arguments: { command: 'pytest -q tests/test_core.py' } },
        ],
      },
      {
        id: 'tr-patch',
        role: 'tool_result',
        timestamp: 500,
        content: '',
        toolResults: [
          {
            toolCallId: 'patch-1',
            name: 'apply_patch',
            output: 'Applied patch',
            isError: false,
            data: {
              kind: 'patch',
              status: 'completed',
              committed: [
                { operationIndex: 0, path: '/ws/src/core.ts', displayPath: 'src/core.ts', action: 'write', beforeVersion: SHA_A, afterVersion: SHA_B },
                { operationIndex: 1, path: '/ws/src/obsolete.ts', displayPath: 'src/obsolete.ts', action: 'delete', beforeVersion: SHA_A },
              ],
              pending: [],
              unknown: [],
            },
          },
          {
            toolCallId: 'pytest-1',
            name: 'run_command',
            output: '4 passed',
            isError: false,
            data: {
              kind: 'command',
              command: 'pytest -q tests/test_core.py',
              stdout: '4 passed',
              process: { state: 'exited', exitCode: 0 },
              expectedExitCodes: [0],
            },
          },
        ],
      },
    ]

    const snap = extractSessionWorkingMemory(turns)
    expect(snap.activeFiles).toHaveLength(15)
    expect(snap.activeFiles[0]).toMatchObject({ path: 'src/core.ts', action: 'edited', sourceVersion: SHA_B })
    expect(snap.activeFiles[1]).toMatchObject({ path: 'src/obsolete.ts', action: 'deleted' })
    expect(snap.activeFiles[1]?.sourceVersion).toBeUndefined()

    expect(snap.resolvedFailures).toEqual([
      {
        failedTool: 'edit_file',
        failureSummary: 'Error: old_content mismatch in src/core.ts',
        fixingFiles: ['src/core.ts'],
        verifiedByCommand: 'pytest -q tests/test_core.py',
        failedTurnId: 'tr-failed-edit',
        resolvedTurnId: 'tr-patch',
      },
    ])
  })

  it('renders bounded Markdown strictly within maxChars and returns empty string for empty snapshots', () => {
    const empty = extractSessionWorkingMemory([])
    expect(renderSessionWorkingMemoryMarkdown(empty)).toBe('')

    const populated = extractSessionWorkingMemory([
      { id: 'u1', role: 'user', timestamp: 1, content: 'Always run cargo test before committing. Never use unsafe blocks.' },
      {
        id: 'a1',
        role: 'assistant',
        timestamp: 2,
        content: '',
        toolCalls: [{ id: 'c1', name: 'run_command', arguments: { command: 'cargo test --workspace' } }],
      },
      {
        id: 'tr1',
        role: 'tool_result',
        timestamp: 3,
        content: '',
        toolResults: [{
          toolCallId: 'c1',
          name: 'run_command',
          output: 'ok',
          isError: false,
          data: {
            kind: 'command',
            command: 'cargo test --workspace',
            stdout: 'test result: ok',
            process: { state: 'exited', exitCode: 0 },
            expectedExitCodes: [0],
          },
        }],
      },
    ])

    const fullMd = renderSessionWorkingMemoryMarkdown(populated, 4000)
    expect(fullMd).toContain('## Session Working Memory')
    expect(fullMd).toContain('### Pinned User Constraints')
    expect(fullMd).toContain('### Verified Commands (exit 0)')
    expect(fullMd).toContain('`cargo test --workspace`')

    for (const tightBudget of [180, 90, 20, 0]) {
      const bounded = renderSessionWorkingMemoryMarkdown(populated, tightBudget)
      expect(bounded.length).toBeLessThanOrEqual(tightBudget)
    }
  })

  it('wires extractSessionWorkingMemory into ContinuumMaintenance with zero LLM cost and deduplicates across maintenance runs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fluxos-wm-continuum-'))
    tempRoots.push(root)
    const now = Date.parse('2026-12-02T08:00:00Z')
    const store = new ContinuumStore(join(root, 'memory'), 'ws-polyglot', () => now)
    const history: MemoryHistorySource = {
      search: async () => [],
      read: () => undefined,
      pending: async () => [],
    }
    const maintenance = new ContinuumMaintenance(
      store,
      history,
      () => ({ ...DEFAULT_MEMORY_POLICY, maxContinuumCallsPerDay: 0 }),
      () => [],
      () => [],
      () => now,
    )

    const turns: AgentTurn[] = [
      {
        id: 'a1',
        role: 'assistant',
        timestamp: now - 2000,
        content: '',
        toolCalls: [{ id: 'cmd-fail', name: 'run_command', arguments: { command: 'cargo test -p core' } }],
      },
      {
        id: 'tr1',
        role: 'tool_result',
        timestamp: now - 1800,
        content: '',
        toolResults: [{
          toolCallId: 'cmd-fail',
          name: 'run_command',
          output: 'FAILED: panic: index out of bounds in src/lib.rs',
          isError: true,
          data: {
            kind: 'command',
            command: 'cargo test -p core',
            stdout: '',
            stderr: 'panic: index out of bounds in src/lib.rs',
            process: { state: 'exited', exitCode: 101 },
            expectedExitCodes: [0],
          },
        }],
      },
      {
        id: 'a2',
        role: 'assistant',
        timestamp: now - 1200,
        content: '',
        toolCalls: [{ id: 'edit-fix', name: 'edit_file', arguments: { path: 'crates/core/src/lib.rs', old_content: 'a', new_content: 'b' } }],
      },
      {
        id: 'tr2',
        role: 'tool_result',
        timestamp: now - 1000,
        content: '',
        toolResults: [{
          toolCallId: 'edit-fix',
          name: 'edit_file',
          output: 'Edited crates/core/src/lib.rs',
          isError: false,
          changeSummary: { path: 'crates/core/src/lib.rs', operation: 'edit' },
        }],
      },
      {
        id: 'a3',
        role: 'assistant',
        timestamp: now - 500,
        content: '',
        toolCalls: [{ id: 'cmd-pass', name: 'run_command', arguments: { command: 'cargo test -p core' } }],
      },
      {
        id: 'tr3',
        role: 'tool_result',
        timestamp: now - 200,
        content: '',
        toolResults: [{
          toolCallId: 'cmd-pass',
          name: 'run_command',
          output: 'test result: ok',
          isError: false,
          data: {
            kind: 'command',
            command: 'cargo test -p core',
            stdout: 'test result: ok',
            stderr: '',
            process: { state: 'exited', exitCode: 0 },
            expectedExitCodes: [0],
          },
        }],
      },
    ]

    const payload = buildWorkingMemoryContinuumPayload(extractSessionWorkingMemory(turns))
    expect(payload.dailyDetails).toHaveLength(2)

    const generate = vi.fn(async () => {
      throw new Error('generate must not be invoked')
    })
    const signal = new AbortController().signal

    const first = await maintenance.run(generate, signal, { turns, conversationId: 'conv-rust-1' })
    expect(first).toEqual({ dailyAppended: 2, entitiesTouched: 1, entityCalls: 0 })
    expect(generate).not.toHaveBeenCalled()

    const daily = store.readDaily('2026-12-02')!
    expect(daily.entries[0]?.keyDetails.map(d => d.text)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Verified command [cargo]: `cargo test -p core`'),
        expect.stringContaining('fixed in crates/core/src/lib.rs'),
      ]),
    )
    const dossier = store.readEntity('working-memory')!
    expect(dossier.timeline).toHaveLength(2)

    const second = await maintenance.run(generate, signal, { turns, conversationId: 'conv-rust-1' })
    expect(second).toEqual({ dailyAppended: 0, entitiesTouched: 0, entityCalls: 0 })
  })
})
