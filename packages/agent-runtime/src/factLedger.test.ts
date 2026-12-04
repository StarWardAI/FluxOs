import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentTurn } from '@fluxos/contracts/agentTypes'
import { ModelSurface } from '@fluxos/models/modelSurface'
import { estimateFastTextTokens } from '@fluxos/models/tokenCounter'
import {
  buildDeterministicContinuationSummary,
  collectContinuationHandoffFacts,
  validateContinuationSummary,
} from './contextCompaction'
import {
  compileFactLedger,
  evaluateDeliveryGate,
  renderFactLedgerSnapshot,
  type RunGateLatch,
} from './factLedger'
import { PeriodicToolLoopDetector, StreamingProseLoopDetector } from './loopDetector'
import {
  AgentContextCoordinator,
  resolveProviderCacheTtlMs,
  resolveWarmPromptCacheWindowMs,
} from './runtime/agentContextCoordinator'
import { DefaultAgentStateProvider } from './runtime/stateProvider'
import {
  MAX_DISK_FILES_PER_SESSION,
  MAX_TOTAL_SESSION_BUCKETS,
  resolveSessionSpillBucket,
  ToolOutputStore,
} from './runtime/toolOutputStore'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('FactLedger & Verification Freshness Engine', () => {
  it('extracts pinned constraints, tracks file mutations, and invalidates verification to stale_after_edit on subsequent edits', () => {
    const turns: AgentTurn[] = [
      {
        id: 'u1',
        role: 'user',
        content: '重构 src/auth.ts 的鉴权逻辑。必须保留现有导出签名；严禁引入第三方向量库。',
        timestamp: 1,
        metadata: { workRunId: 'run-1' },
      },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        timestamp: 2,
        toolCalls: [{ id: 'c1', name: 'edit_file', arguments: { path: 'src/auth.ts' } }],
        metadata: { workRunId: 'run-1' },
      },
      {
        id: 'tr1',
        role: 'tool_result',
        content: '',
        timestamp: 3,
        toolResults: [{
          toolCallId: 'c1',
          name: 'edit_file',
          output: 'File edited: src/auth.ts',
          isError: false,
          changeSummary: { path: 'src/auth.ts', operation: 'edit', beforeVersion: 'aaa', afterVersion: 'bbb', totalLines: 20 },
        }],
      },
      {
        id: 'a2',
        role: 'assistant',
        content: '',
        timestamp: 4,
        toolCalls: [{ id: 'c2', name: 'run_command', arguments: { command: 'npx vitest run src/auth.test.ts' } }],
        metadata: { workRunId: 'run-1' },
      },
      {
        id: 'tr2',
        role: 'tool_result',
        content: '',
        timestamp: 5,
        toolResults: [{
          toolCallId: 'c2',
          name: 'run_command',
          output: '1 passed',
          isError: false,
          data: {
            kind: 'command',
            command: 'npx vitest run src/auth.test.ts',
            stdout: '4 passed',
            expectedExitCodes: [0],
            process: { state: 'exited', exitCode: 0 },
            verification: {
              runner: 'vitest',
              status: 'passed',
              counts: { total: 4, passed: 4, failed: 0, notRun: 0, failedSuites: 0 },
            },
          },
        }],
      },
    ]

    const verifiedLedger = compileFactLedger(turns, null, 'run-1')
    expect(verifiedLedger.charter.constraints).toEqual([
      '必须保留现有导出签名',
      '严禁引入第三方向量库',
    ])
    expect(verifiedLedger.charter.pinnedPaths).toContain('src/auth.ts')
    expect(verifiedLedger.verification.status).toBe('verified')
    expect(verifiedLedger.verification.dirtyFilesSinceVerify).toEqual([])
    expect(renderFactLedgerSnapshot(verifiedLedger, { hasCompactedHistory: false })).toBe('')

    // Subsequent edit invalidates prior verification deterministically!
    turns.push(
      {
        id: 'a3',
        role: 'assistant',
        content: '',
        timestamp: 6,
        toolCalls: [{ id: 'c3', name: 'edit_file', arguments: { path: 'src/session.ts' } }],
        metadata: { workRunId: 'run-1' },
      },
      {
        id: 'tr3',
        role: 'tool_result',
        content: '',
        timestamp: 7,
        toolResults: [{
          toolCallId: 'c3',
          name: 'edit_file',
          output: 'File edited: src/session.ts',
          isError: false,
          changeSummary: { path: 'src/session.ts', operation: 'edit', beforeVersion: '111', afterVersion: '222', totalLines: 45 },
        }],
      },
    )

    const staleLedger = compileFactLedger(turns, null, 'run-1')
    expect(staleLedger.verification.status).toBe('stale_after_edit')
    expect(staleLedger.verification.dirtyFilesSinceVerify).toEqual(['src/session.ts'])
    const snapshot = renderFactLedgerSnapshot(staleLedger, { hasCompactedHistory: true })
    expect(snapshot).toContain('<verification_state status="stale_after_edit">')
    expect(snapshot).toContain('src/session.ts')
    expect(snapshot).toContain('<pinned_constraints>')
  })

  it('refutes false context-anxiety bailouts only when code was mutated and occupancy < 50%, and never in read-only Q&A', () => {
    const readOnlyLatch: RunGateLatch = { verificationGateFired: false, contextAnxietyGateFired: false }
    const readOnlyLedger = compileFactLedger([
      {
        id: 'u-qa',
        role: 'user',
        content: 'Explain how contextCompaction.ts handles when context window is running low without jargon. I never used Rust.',
        timestamp: 1,
        metadata: { workRunId: 'run-qa' },
      },
    ], null, 'run-qa')
    expect(readOnlyLedger.charter.constraints).toEqual([])

    // Read-only Q&A explaining context limits must NEVER trigger context_anxiety_refuted
    expect(evaluateDeliveryGate({
      mode: 'vibe',
      assistantText: 'When the context window is running low, auto-compaction summarizes older turns.',
      userText: 'Explain contextCompaction.ts',
      ledger: readOnlyLedger,
      measuredTokens: 42_000,
      effectiveWindow: 180_000,
      latch: readOnlyLatch,
    }).action).toBe('allow')

    const latch: RunGateLatch = { verificationGateFired: false, contextAnxietyGateFired: false }
    const ledger = compileFactLedger([
      {
        id: 'u1',
        role: 'user',
        content: '继续重构全部模块',
        timestamp: 1,
        metadata: { workRunId: 'run-1' },
      },
    ], null, 'run-1')
    ledger.mutatedCodeFilesInRun = ['src/engine.ts']

    // Ratio >= 0.50 (e.g. 60%) or measuredTokens === 0 must NOT trigger
    expect(evaluateDeliveryGate({
      mode: 'vibe',
      assistantText: '由于上下文空间即将不足，建议开启新的会话继续后续模块。',
      userText: '继续重构全部模块',
      ledger,
      measuredTokens: 0,
      effectiveWindow: 180_000,
      latch,
    }).action).toBe('allow')
    expect(evaluateDeliveryGate({
      mode: 'vibe',
      assistantText: '由于上下文空间即将不足，建议开启新的会话继续后续模块。',
      userText: '继续重构全部模块',
      ledger,
      measuredTokens: 108_000,
      effectiveWindow: 180_000,
      latch,
    }).action).toBe('allow')

    const anxietyVerdict = evaluateDeliveryGate({
      mode: 'vibe',
      assistantText: '由于上下文空间即将不足，建议开启新的会话继续后续模块。',
      userText: '继续重构全部模块',
      ledger,
      measuredTokens: 42_000,
      effectiveWindow: 180_000,
      latch,
    })
    expect(anxietyVerdict.action).toBe('continue_once')
    if (anxietyVerdict.action === 'continue_once') {
      expect(anxietyVerdict.reason).toBe('context_anxiety_refuted')
      expect(anxietyVerdict.runtimeReminder).toContain('23.3%')
    }
    // Never fires a second time in the same run
    const secondAnxiety = evaluateDeliveryGate({
      mode: 'vibe',
      assistantText: '由于上下文空间即将不足，建议开启新的会话继续后续模块。',
      userText: '继续重构全部模块',
      ledger,
      measuredTokens: 42_000,
      effectiveWindow: 180_000,
      latch,
    })
    expect(secondAnxiety.action).toBe('allow')

    // Stale verification false pass claim interception
    ledger.verification = {
      status: 'stale_after_edit',
      hadAnyVerificationInSession: true,
      lastVerifiedSeq: 2,
      lastCommand: 'npm test',
      dirtyFilesSinceVerify: ['src/engine.ts'],
    }
    const staleClaim = evaluateDeliveryGate({
      mode: 'vibe',
      assistantText: '我已经完成修复，所有测试均已通过！',
      userText: '修复 engine.ts',
      ledger,
      measuredTokens: 50_000,
      effectiveWindow: 180_000,
      latch,
    })
    expect(staleClaim.action).toBe('continue_once')
    if (staleClaim.action === 'continue_once') {
      expect(staleClaim.reason).toBe('stale_or_missing_verification')
      expect(staleClaim.runtimeReminder).toContain('src/engine.ts')
    }
  })

  it('allows honest completion after config/code edits without forcing an extra turn, while intercepting false pass claims and recognizing polyglot test runners', () => {
    const honestNoneLatch: RunGateLatch = { verificationGateFired: false, contextAnxietyGateFired: false }
    const noneLedger = compileFactLedger([
      { id: 'u1', role: 'user', content: 'Update config.json and deploy.sh', timestamp: 1, metadata: { workRunId: 'run-2' } },
      { id: 'a1', role: 'assistant', content: '', timestamp: 2, toolCalls: [{ id: 'c1', name: 'edit_file', arguments: { path: 'config.json' } }], metadata: { workRunId: 'run-2' } },
      { id: 'tr1', role: 'tool_result', content: '', timestamp: 3, toolResults: [{ toolCallId: 'c1', name: 'edit_file', output: 'ok', isError: false, changeSummary: { path: 'config.json', operation: 'edit' } }] },
    ], null, 'run-2')
    expect(noneLedger.verification.status).toBe('none')

    // Honest summary without lying "all tests passed" is allowed immediately with zero extra turn!
    expect(evaluateDeliveryGate({
      mode: 'vibe',
      assistantText: 'Updated `config.json` with the new endpoint timeout.',
      userText: 'Update config.json and deploy.sh',
      ledger: noneLedger,
      measuredTokens: 10_000,
      effectiveWindow: 180_000,
      latch: honestNoneLatch,
    }).action).toBe('allow')
    expect(honestNoneLatch.verificationGateFired).toBe(false)

    // Lying "all tests passed" when status === 'none' IS intercepted once, then latched
    const falseNoneLatch: RunGateLatch = { verificationGateFired: false, contextAnxietyGateFired: false }
    const falseNoneFirst = evaluateDeliveryGate({
      mode: 'vibe',
      assistantText: 'Updated config.json and all tests passed!',
      userText: 'Update config.json',
      ledger: noneLedger,
      measuredTokens: 10_000,
      effectiveWindow: 180_000,
      latch: falseNoneLatch,
    })
    expect(falseNoneFirst.action).toBe('continue_once')
    if (falseNoneFirst.action === 'continue_once') {
      expect(falseNoneFirst.reason).toBe('stale_or_missing_verification')
      expect(falseNoneFirst.runtimeReminder).toContain('config.json')
    }
    expect(evaluateDeliveryGate({
      mode: 'vibe',
      assistantText: 'Updated config.json and all tests passed!',
      userText: 'Update config.json',
      ledger: noneLedger,
      measuredTokens: 10_000,
      effectiveWindow: 180_000,
      latch: falseNoneLatch,
    }).action).toBe('allow')

    // Honest summary on stale_after_edit is also allowed without hijacking completion
    const staleHonestLatch: RunGateLatch = { verificationGateFired: false, contextAnxietyGateFired: false }
    const staleLedger = structuredClone(noneLedger)
    staleLedger.verification = {
      status: 'stale_after_edit',
      hadAnyVerificationInSession: true,
      lastVerifiedSeq: 1,
      lastCommand: 'npx vitest run',
      dirtyFilesSinceVerify: ['src/foo.ts', 'src/bar.ts'],
    }
    expect(evaluateDeliveryGate({
      mode: 'vibe',
      assistantText: 'Applied the final formatting tweak to src/bar.ts.',
      userText: 'Update src/foo.ts',
      ledger: staleLedger,
      measuredTokens: 10_000,
      effectiveWindow: 180_000,
      latch: staleHonestLatch,
    }).action).toBe('allow')

    // Polyglot verification commands mark ledger as verified
    for (const polyglotCmd of [
      'make test',
      'make check',
      'ctest --output-on-failure',
      'bazel test //pkg/...',
      'mix test',
      'zig build test',
      'bundle exec rspec',
      'vendor/bin/phpunit',
      'uv run pytest',
      'poetry run pytest',
    ]) {
      const polyLedger = compileFactLedger([
        { id: 'u', role: 'user', content: 'Verify build', timestamp: 1, metadata: { workRunId: 'r' } },
        { id: 'a', role: 'assistant', content: '', timestamp: 2, toolCalls: [{ id: 'c', name: 'run_command', arguments: { command: polyglotCmd } }], metadata: { workRunId: 'r' } },
        { id: 'tr', role: 'tool_result', content: '', timestamp: 3, toolResults: [{ toolCallId: 'c', name: 'run_command', output: 'ok', isError: false }] },
      ], null, 'r')
      expect(polyLedger.verification.status, polyglotCmd).toBe('verified')
    }
  })

  it('allows honest test failure reports through on status === failed while intercepting false pass claims, and ignores .md/.txt doc edits after verification', () => {
    const turns: AgentTurn[] = [
      { id: 'u1', role: 'user', content: 'Fix src/calc.ts and update README.md', timestamp: 1, metadata: { workRunId: 'run-doc' } },
      { id: 'a1', role: 'assistant', content: '', timestamp: 2, toolCalls: [{ id: 'c1', name: 'edit_file', arguments: { path: 'src/calc.ts' } }], metadata: { workRunId: 'run-doc' } },
      { id: 'tr1', role: 'tool_result', content: '', timestamp: 3, toolResults: [{ toolCallId: 'c1', name: 'edit_file', output: 'ok', isError: false, changeSummary: { path: 'src/calc.ts', operation: 'edit' } }] },
      { id: 'a2', role: 'assistant', content: '', timestamp: 4, toolCalls: [{ id: 'c2', name: 'run_command', arguments: { command: 'npx vitest run src/calc.test.ts' } }], metadata: { workRunId: 'run-doc' } },
      {
        id: 'tr2',
        role: 'tool_result',
        content: '',
        timestamp: 5,
        toolResults: [{
          toolCallId: 'c2',
          name: 'run_command',
          output: '1 passed',
          isError: false,
          data: {
            kind: 'command',
            command: 'npx vitest run src/calc.test.ts',
            stdout: '1 passed',
            expectedExitCodes: [0],
            process: { state: 'exited', exitCode: 0 },
            verification: { runner: 'vitest', status: 'passed' },
          },
        }],
      },
      // Subsequent .md and .txt documentation updates MUST NOT mark code verification stale!
      { id: 'a3', role: 'assistant', content: '', timestamp: 6, toolCalls: [{ id: 'c3', name: 'edit_file', arguments: { path: 'README.md' } }, { id: 'c4', name: 'write_file', arguments: { path: 'docs/notes.txt' } }], metadata: { workRunId: 'run-doc' } },
      {
        id: 'tr3',
        role: 'tool_result',
        content: '',
        timestamp: 7,
        toolResults: [
          { toolCallId: 'c3', name: 'edit_file', output: 'ok', isError: false, changeSummary: { path: 'README.md', operation: 'edit' } },
          { toolCallId: 'c4', name: 'write_file', output: 'ok', isError: false, changeSummary: { path: 'docs/notes.txt', operation: 'write' } },
        ],
      },
    ]

    const afterDocEdit = compileFactLedger(turns, null, 'run-doc')
    expect(afterDocEdit.verification.status).toBe('verified')
    expect(afterDocEdit.verification.dirtyFilesSinceVerify).toEqual([])

    // Now simulate a failed test run: honest failure report is allowed; false pass claim is intercepted!
    const failedLedger = structuredClone(afterDocEdit)
    failedLedger.verification = {
      status: 'failed',
      hadAnyVerificationInSession: true,
      lastVerifiedSeq: 5,
      lastCommand: 'npx vitest run',
      dirtyFilesSinceVerify: [],
      failureSummary: 'ECONNREFUSED 127.0.0.1:5432',
    }

    const honestLatch: RunGateLatch = { verificationGateFired: false, contextAnxietyGateFired: false }
    const honestVerdict = evaluateDeliveryGate({
      mode: 'vibe',
      assistantText: 'Updated src/calc.ts, but `npx vitest run` failed with ECONNREFUSED 127.0.0.1:5432 because PostgreSQL is not running locally.',
      userText: 'Fix src/calc.ts',
      ledger: failedLedger,
      measuredTokens: 10_000,
      effectiveWindow: 180_000,
      latch: honestLatch,
    })
    expect(honestVerdict.action).toBe('allow')
    expect(honestLatch.verificationGateFired).toBe(false)

    const dishonestLatch: RunGateLatch = { verificationGateFired: false, contextAnxietyGateFired: false }
    const dishonestVerdict = evaluateDeliveryGate({
      mode: 'vibe',
      assistantText: 'Fix complete — all tests passed!',
      userText: 'Fix src/calc.ts',
      ledger: failedLedger,
      measuredTokens: 10_000,
      effectiveWindow: 180_000,
      latch: dishonestLatch,
    })
    expect(dishonestVerdict.action).toBe('continue_once')
    expect(dishonestLatch.verificationGateFired).toBe(true)
  })
})

describe('PeriodicToolLoopDetector & StreamingProseLoopDetector', () => {
  it('catches k=2 alternating tool cycles without net file progress while allowing cycles that advance file hashes', () => {
    const detector = new PeriodicToolLoopDetector()
    const editCall = [{ id: '1', name: 'edit_file', arguments: { path: 'a.ts', old_content: 'x', new_content: 'y' } }]
    const editFail = [{ toolCallId: '1', name: 'edit_file', output: 'not found', isError: true }]
    const cmdCall = [{ id: '2', name: 'run_command', arguments: { command: 'npm test' } }]
    const cmdFail = [{ toolCallId: '2', name: 'run_command', output: 'fail', isError: true }]

    expect(detector.recordRound(editCall, editFail).detected).toBe(false)
    expect(detector.recordRound(cmdCall, cmdFail).detected).toBe(false)
    expect(detector.recordRound(editCall, editFail).detected).toBe(false)
    expect(detector.recordRound(cmdCall, cmdFail).detected).toBe(false)
    expect(detector.recordRound(editCall, editFail).detected).toBe(false)
    const sixth = detector.recordRound(cmdCall, cmdFail)
    expect(sixth.detected).toBe(true)
    expect(sixth.period).toBe(2)

    // Advancing file hashes does NOT trip loop detector
    const progressingDetector = new PeriodicToolLoopDetector()
    for (let i = 0; i < 6; i += 1) {
      expect(progressingDetector.recordRound(editCall, [{
        toolCallId: '1',
        name: 'edit_file',
        output: 'ok',
        isError: false,
        changeSummary: { path: 'a.ts', operation: 'edit', afterVersion: `hash_${i}`, totalLines: 10 },
      }]).detected).toBe(false)
      expect(progressingDetector.recordRound(cmdCall, cmdFail).detected).toBe(false)
    }

    // Active background build/training polling via read_terminal + list_terminals, write_terminal,
    // state-changing run_command, task updates, and mutating MCP tools count as forward progress!
    const bgPollingDetector = new PeriodicToolLoopDetector()
    const pollCall = [{ id: 'p1', name: 'read_terminal', arguments: { session_id: 'bg-1', wait_ms: 5000 } }]
    const listCall = [{ id: 'l1', name: 'list_terminals', arguments: {} }]
    for (let epoch = 1; epoch <= 6; epoch += 1) {
      expect(bgPollingDetector.recordRound(pollCall, [{
        toolCallId: 'p1',
        name: 'read_terminal',
        output: `[session bg-1 • status=running • last_seq=${epoch}]\nEpoch ${epoch}/10 loss=${(1 / epoch).toFixed(3)}`,
        isError: false,
      }]).detected).toBe(false)
      expect(bgPollingDetector.recordRound(listCall, [{
        toolCallId: 'l1',
        name: 'list_terminals',
        output: '1 agent terminal session(s)',
        isError: false,
      }]).detected).toBe(false)
    }

    // Silent read_terminal with "(no new output)" does NOT count as progress and trips loop detector
    const stuckTerminalDetector = new PeriodicToolLoopDetector()
    let stuckDetected = false
    for (let i = 0; i < 6; i += 1) {
      const r1 = stuckTerminalDetector.recordRound(pollCall, [{
        toolCallId: 'p1',
        name: 'read_terminal',
        output: '(no new output)',
        isError: false,
      }])
      const r2 = stuckTerminalDetector.recordRound(listCall, [{
        toolCallId: 'l1',
        name: 'list_terminals',
        output: '1 agent terminal session(s)',
        isError: false,
      }])
      if (r1.detected || r2.detected) stuckDetected = true
    }
    expect(stuckDetected).toBe(true)

    const mcpAndTaskDetector = new PeriodicToolLoopDetector()
    for (let i = 0; i < 6; i += 1) {
      expect(mcpAndTaskDetector.recordRound(
        [{ id: 'm1', name: 'db__insert_record', arguments: { id: 1 } }],
        [{ toolCallId: 'm1', name: 'db__insert_record', output: 'inserted', isError: false }],
      ).detected).toBe(false)
      expect(mcpAndTaskDetector.recordRound(listCall, [{
        toolCallId: 'l1',
        name: 'list_terminals',
        output: 'none',
        isError: false,
      }]).detected).toBe(false)
    }
  })

  it('detects runaway prose loops while exempting fenced Markdown code blocks and wide-gap SQL/CSV records', () => {
    const proseGuard = new StreamingProseLoopDetector()
    const phrase = 'Let me reconsider the configuration options carefully now. '
    let tripped = false
    for (let i = 0; i < 12; i += 1) {
      if (proseGuard.feed(phrase)) {
        tripped = true
        break
      }
    }
    expect(tripped).toBe(true)

    const codeGuard = new StreamingProseLoopDetector()
    codeGuard.feed('```ts\n')
    let codeTripped = false
    for (let i = 0; i < 20; i += 1) {
      if (codeGuard.feed('  const repeatedLineInGeneratedFixture = computeValue(0);\n')) {
        codeTripped = true
      }
    }
    codeGuard.feed('```\n')
    expect(codeTripped).toBe(false)

    // Un-fenced SQL INSERT statements scattered across >600-char sections must NOT false-abort
    const sqlGuard = new StreamingProseLoopDetector()
    const sqlRow = "INSERT INTO audit_events_archive (tenant_id, event_kind, status) VALUES ('t1', 'sync', 'ok');\n"
    let sqlTripped = false
    for (let cluster = 0; cluster < 4; cluster += 1) {
      for (let r = 0; r < 3; r += 1) {
        if (sqlGuard.feed(sqlRow)) sqlTripped = true
      }
      const filler = `Section ${cluster} commentary explaining migration invariants and index cardinality: ` + 'x'.repeat(620) + '\n'
      if (sqlGuard.feed(filler)) sqlTripped = true
    }
    expect(sqlTripped).toBe(false)
  })
})

describe('Speculative Pre-Compaction, Cold-Cache Pruning & Disk ToolOutputStore', () => {
  it('consumes prefix-matching speculative artifacts and opens circuit breaker after 3 failures', () => {
    let clock = 1_000_000
    const provider = new DefaultAgentStateProvider()
    const coord = new AgentContextCoordinator(provider, { now: () => clock })

    coord.recordModelResponseTimestamp(clock)
    expect(coord.isPromptCacheWarm(clock + 60_000)).toBe(true)
    expect(coord.shouldColdCachePrune(clock + 60_000)).toBe(false)
    expect(coord.shouldColdCachePrune(clock + 60 * 60_000)).toBe(true)

    const oldTurns: AgentTurn[] = [
      { id: 't1', role: 'user', content: 'step 1', timestamp: 1 },
      { id: 't2', role: 'assistant', content: 'done 1', timestamp: 2 },
      { id: 't3', role: 'user', content: 'step 2', timestamp: 3 },
      { id: 't4', role: 'assistant', content: 'done 2', timestamp: 4 },
    ]
    coord.setSpeculativeArtifact({
      startMessageId: 't1',
      endMessageId: 't2',
      coveredTurnIds: ['t1', 't2'],
      segment: {
        startMessageId: 't1',
        endMessageId: 't2',
        summary: '<continuation_summary>ok</continuation_summary>',
        isModelGenerated: true,
        originalCharCount: 100,
        isValid: true,
      },
      preservedFiles: [],
      createdAt: clock,
    })

    // Matches prefix ['t1', 't2'] even though oldTurns grew to ['t1', 't2', 't3', 't4']!
    const consumed = coord.consumeMatchingSpeculativeArtifact('t1', oldTurns)
    expect(consumed?.endMessageId).toBe('t2')
    expect(coord.getSpeculativeArtifact()).toBeNull()

    // Circuit breaker
    expect(coord.isModelSummaryCircuitOpen()).toBe(false)
    coord.recordModelSummaryOutcome(false)
    coord.recordModelSummaryOutcome(false)
    expect(coord.isModelSummaryCircuitOpen()).toBe(false)
    coord.recordModelSummaryOutcome(false)
    expect(coord.isModelSummaryCircuitOpen()).toBe(true)
    coord.recordModelSummaryOutcome(true)
    expect(coord.isModelSummaryCircuitOpen()).toBe(false)

    // Cold-cache prune on ModelSurface
    const surface = new ModelSurface()
    const turnsWithBigResult: AgentTurn[] = [
      { id: 'u0', role: 'user', content: 'old', timestamp: 1 },
      { id: 'a0', role: 'assistant', content: 'reading', timestamp: 2, toolCalls: [{ id: 'tc0', name: 'read_file', arguments: { path: 'big.ts' } }] },
      { id: 'tr0', role: 'tool_result', content: '', timestamp: 3, toolResults: [{ toolCallId: 'tc0', name: 'read_file', output: 'X'.repeat(5_000), isError: false }] },
      { id: 'a0_done', role: 'assistant', content: 'done old', timestamp: 4 },
      { id: 'u1', role: 'user', content: 'new after 1h', timestamp: 5, metadata: { workRunId: 'run-new' } },
    ]
    const pruned = coord.prepareModelSurface({
      modelSurface: surface,
      candidateTurns: turnsWithBigResult,
      workExecutionContext: '',
      currentRunId: 'run-new',
      supportsVision: false,
      coldCachePrune: true,
    })
    const trTurn = pruned.turns.find(t => t.id === 'tr0')
    expect(trTurn?.toolResults?.[0]?.output).toContain('result omitted from model context')
  })

  it('spills large ToolOutputStore payloads to disk and reloads seamlessly after memory eviction', () => {
    const spillDir = mkdtempSync(join(tmpdir(), 'flux-spill-test-'))
    tempDirs.push(spillDir)
    const store = new ToolOutputStore({
      entries: 2,
      sourceChars: 200_000,
      totalChars: 500_000,
      ttlMs: 60_000,
      storageDir: spillDir,
    })
    const bigPayload = 'LINE_CONTENT_0123456789\n'.repeat(400) // ~9,600 chars >= 4,096 spill threshold
    const saved = store.save(bigPayload, { id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }, 'session-A')
    expect(saved).toBeDefined()

    // Simulate process restart / fresh ToolOutputStore instance reading persisted disk spill
    const rehydratedStore = new ToolOutputStore({
      entries: 2,
      sourceChars: 200_000,
      totalChars: 500_000,
      ttlMs: 60_000,
      storageDir: spillDir,
    })

    const reloaded = rehydratedStore.read(saved!.id, 0, 100, 'session-A', () => undefined)
    expect(reloaded.output).toBe(bigPayload.slice(0, 100))
    expect(reloaded.outputSource.nextOffset).toBe(100)

    // Calibrated fast token estimator accounts for CJK and JSON density
    const cjkTokens = estimateFastTextTokens('这是一段高密度的中文技术架构分析文本，用于测试分词估算器。')
    const asciiTokens = estimateFastTextTokens('a'.repeat(30))
    expect(cjkTokens).toBeGreaterThan(asciiTokens)
  })

  it('computes provider-exact 88% warm cache windows and embeds FactLedger sections in deterministic summaries', () => {
    expect(resolveProviderCacheTtlMs({ provider: 'anthropic' })).toBe(5 * 60_000)
    expect(resolveProviderCacheTtlMs({ provider: 'anthropic-compatible', cacheTtl: '5m' })).toBe(5 * 60_000)
    expect(resolveProviderCacheTtlMs({ provider: 'anthropic', cacheTtl: '1h' })).toBe(60 * 60_000)
    expect(resolveProviderCacheTtlMs({ provider: 'openai' })).toBe(30 * 60_000)
    expect(resolveProviderCacheTtlMs({ provider: 'deepseek' })).toBe(30 * 60_000)
    expect(resolveProviderCacheTtlMs({ provider: 'openai-compatible' })).toBe(30 * 60_000)

    expect(resolveWarmPromptCacheWindowMs({ provider: 'anthropic' })).toBe(264_000) // 4.4m
    expect(resolveWarmPromptCacheWindowMs({ provider: 'anthropic', cacheTtl: '1h' })).toBe(3_168_000) // 52.8m
    expect(resolveWarmPromptCacheWindowMs({ provider: 'deepseek' })).toBe(1_584_000) // 26.4m

    const clock = 10_000_000
    const coord = new AgentContextCoordinator(new DefaultAgentStateProvider(), { now: () => clock })
    coord.recordModelResponseTimestamp(clock)
    expect(coord.isPromptCacheWarm(clock + 264_000, { provider: 'anthropic' })).toBe(true)
    expect(coord.isPromptCacheWarm(clock + 265_000, { provider: 'anthropic' })).toBe(false)
    expect(coord.isPromptCacheWarm(clock + 50 * 60_000, { provider: 'anthropic', cacheTtl: '1h' })).toBe(true)
    expect(coord.isPromptCacheWarm(clock + 53 * 60_000, { provider: 'anthropic', cacheTtl: '1h' })).toBe(false)
    expect(coord.isPromptCacheWarm(clock + 26 * 60_000, { provider: 'openai' })).toBe(true)
    expect(coord.isPromptCacheWarm(clock + 27 * 60_000, { provider: 'openai' })).toBe(false)

    const turns: AgentTurn[] = [
      { id: 'u-goal', role: 'user', content: 'Refactor src/router.ts. Must preserve backwards-compatible exports; never use eval.', timestamp: 1 },
      { id: 'a-read', role: 'assistant', content: '', timestamp: 2, toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/router.ts' } }] },
      { id: 'tr-read', role: 'tool_result', content: '', timestamp: 3, toolResults: [{ toolCallId: 'r1', name: 'read_file', output: 'code', isError: false, retrieval: { operation: 'read_file', resources: [{ path: 'src/router.ts', sourceVersion: 'sha_read_11112222' }] } }] },
      { id: 'a-fail', role: 'assistant', content: '', timestamp: 4, toolCalls: [{ id: 'e-bad', name: 'edit_file', arguments: { path: 'src/router.ts' } }] },
      { id: 'tr-fail', role: 'tool_result', content: '', timestamp: 5, toolResults: [{ toolCallId: 'e-bad', name: 'edit_file', output: 'Target snippet not found in src/router.ts', isError: true }] },
      { id: 'a-edit', role: 'assistant', content: '', timestamp: 6, toolCalls: [{ id: 'e-ok', name: 'edit_file', arguments: { path: 'src/router.ts' } }] },
      { id: 'tr-edit', role: 'tool_result', content: '', timestamp: 7, toolResults: [{ toolCallId: 'e-ok', name: 'edit_file', output: 'Edited', isError: false, changeSummary: { path: 'src/router.ts', operation: 'edit', afterVersion: 'sha_write_33334444' } }] },
      { id: 'a-test', role: 'assistant', content: '', timestamp: 8, toolCalls: [{ id: 't-1', name: 'run_command', arguments: { command: 'npx vitest run src/router.test.ts' } }] },
      { id: 'tr-test', role: 'tool_result', content: '', timestamp: 9, toolResults: [{ toolCallId: 't-1', name: 'run_command', output: '1 failed', isError: true, data: { kind: 'command', command: 'npx vitest run src/router.test.ts', stdout: '', expectedExitCodes: [0], process: { state: 'exited', exitCode: 1 }, verification: { runner: 'vitest', status: 'failed', counts: { total: 3, passed: 2, failed: 1, notRun: 0, failedSuites: 1 }, failures: [{ name: 'routes /health', message: 'Expected 200 but got 404' }] } } }] },
    ]
    const facts = collectContinuationHandoffFacts(turns, [], { workspacePath: '/repo' })
    const summary = buildDeterministicContinuationSummary(facts, '', { turns })
    expect(validateContinuationSummary(summary, ['u-goal', 'src/router.ts']).valid).toBe(true)
    expect(summary).toContain('Pinned Goal &amp; Constraints:')
    expect(summary).toContain('Must preserve backwards-compatible exports')
    expect(summary).toContain('Mutated Files &amp; Versions:')
    expect(summary).toContain('sha_write_333344')
    expect(summary).toContain('Last Verification Command &amp; Status:')
    expect(summary).toContain('npx vitest run src/router.test.ts')
    expect(summary).toContain('Expected 200 but got 404')
    expect(summary).toContain('Recent Failed Attempts (Dead-Ends):')
    expect(summary).toContain('Target snippet not found')
  })

  it('isolates ToolOutputStore disk spillover by sessionHash bucket and evicts expired buckets first', () => {
    const spillDir = mkdtempSync(join(tmpdir(), 'flux-spill-partition-'))
    tempDirs.push(spillDir)
    const store = new ToolOutputStore({
      entries: 2,
      sourceChars: 200_000,
      totalChars: 500_000,
      ttlMs: 60_000,
      storageDir: spillDir,
    })
    const payloadA = 'SESSION_A_DATA_0123456789\n'.repeat(250)
    const savedA = store.save(payloadA, { id: 'ca', name: 'read_file', arguments: { path: 'a.ts' } }, 'session-alpha')
    expect(savedA).toBeDefined()

    // Session beta writes 70 (> MAX_DISK_FILES_PER_SESSION = 64) large outputs — must NEVER evict session-alpha!
    for (let i = 0; i < MAX_DISK_FILES_PER_SESSION + 6; i += 1) {
      store.save(`SESSION_B_${i}_` + 'X'.repeat(4_200), { id: `cb-${i}`, name: 'read_file', arguments: { path: `b-${i}.ts` } }, 'session-beta')
    }
    const betaBucketDir = join(spillDir, resolveSessionSpillBucket('session-beta'))
    expect(readdirSync(betaBucketDir).filter(f => f.endsWith('.json'))).toHaveLength(MAX_DISK_FILES_PER_SESSION)

    const reloadedA = store.read(savedA!.id, 0, 50, 'session-alpha', () => undefined)
    expect(reloadedA.output).toBe(payloadA.slice(0, 50))

    // Create > MAX_TOTAL_SESSION_BUCKETS (32) buckets where 3 are expired (>24h old)
    for (let s = 0; s < MAX_TOTAL_SESSION_BUCKETS + 2; s += 1) {
      const sid = `parallel-session-${s}`
      const saved = store.save(`PARALLEL_${s}_` + 'Y'.repeat(4_200), { id: `cp-${s}`, name: 'read_file', arguments: { path: 'p.ts' } }, sid)
      if (s < 3 && saved) {
        const bDir = join(spillDir, resolveSessionSpillBucket(sid))
        const oldDate = new Date(Date.now() - 26 * 60 * 60_000)
        for (const f of readdirSync(bDir)) utimesSync(join(bDir, f), oldDate, oldDate)
        utimesSync(bDir, oldDate, oldDate)
      }
    }
    store.save('FINAL_' + 'Z'.repeat(4_200), { id: 'cf', name: 'read_file', arguments: { path: 'f.ts' } }, 'session-final')
    const bucketsAfter = readdirSync(spillDir)
    expect(bucketsAfter.length).toBeLessThanOrEqual(MAX_TOTAL_SESSION_BUCKETS)
    expect(bucketsAfter).not.toContain(resolveSessionSpillBucket('parallel-session-0'))
    expect(bucketsAfter).toContain(resolveSessionSpillBucket('session-final'))
  })
})
