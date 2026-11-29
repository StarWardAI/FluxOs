import { describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import type { ToolExecutor } from '@fluxos/contracts/toolExecutor'
import type { TestVerification } from '@fluxos/contracts/toolResultData'
import { hashText } from '@fluxos/platform/fileIO'
import { checkVerificationSources, nodeTestVerification, vitestVerification } from './testVerification'

const displayPath = (path: string) => path
const assertion = (status: string) => ({
  status,
  fullName: 'total computes tax',
  failureMessages: ['Expected 42 to equal 43'],
  location: { line: 6 },
})

describe('verification evidence recheck', () => {
  const root = resolve('fixture-workspace')
  const sourceVersion = hashText('export const unchanged = 1')
  const recorded: TestVerification & { logSource: string } = { runner: 'vitest', status: 'passed', logSource: 'command-log/fixture', observationRoot: hashText(root),
    sources: [{ path: 'index.ts', status: 'unchanged', before: sourceVersion, after: sourceVersion }] }

  it('preserves the historical outcome and distinguishes matching, changed, and missing observations', async () => {
    const versions = new Map([[resolve(root, 'index.ts'), sourceVersion]])
    const readFileRange = vi.fn(async (path: string) => ({ success: versions.has(path), data: { sourceVersion: versions.get(path) } }))
    const executor = { readFileRange } as unknown as ToolExecutor
    expect(await checkVerificationSources(executor, root, recorded)).toMatchObject({ status: 'observed_inputs_match', recordedStatus: 'passed' })
    versions.set(resolve(root, 'index.ts'), hashText('export const changed = 2'))
    expect(await checkVerificationSources(executor, root, recorded)).toMatchObject({ status: 'stale', recordedStatus: 'passed', changedPaths: ['index.ts'] })
    versions.clear()
    expect(await checkVerificationSources(executor, root, recorded)).toMatchObject({ status: 'unconfirmed', unavailablePaths: ['index.ts'] })
    expect(await checkVerificationSources(executor, root, { ...recorded, sources: undefined })).toMatchObject({ status: 'unconfirmed' })
    readFileRange.mockClear()
    expect(await checkVerificationSources(executor, resolve('other-workspace'), recorded)).toMatchObject({ status: 'unconfirmed', unavailablePaths: ['index.ts'] })
    expect(readFileRange).not.toHaveBeenCalled()
    expect(recorded.status).toBe('passed')
  })
})
const fixture = (status: 'passed' | 'failed' | 'skipped') => JSON.stringify({
  numTotalTests: 1,
  numPassedTests: Number(status === 'passed'),
  numFailedTests: Number(status === 'failed'),
  numFailedTestSuites: Number(status === 'failed'),
  success: status !== 'failed',
  testResults: [{ name: 'test/total.test.ts', status: status === 'failed' ? 'failed' : 'passed', assertionResults: [assertion(status)] }],
})

describe('Vitest verification', () => {
  it('reads the reporter amid output and returns the failed assertion and its file', () => {
    expect(vitestVerification('application log\n' + fixture('failed') + '\n', { state: 'exited', exitCode: 1 }, false, displayPath))
      .toMatchObject({ status: 'failed', counts: { total: 1, failed: 1 },
        failures: [{ path: 'test/total.test.ts', name: 'total computes tax', line: 6, message: 'Expected 42 to equal 43' }] })
  })

  it('requires executed assertions, a complete report and a successful process for a pass', () => {
    const outcome = { state: 'exited', exitCode: 0 } as const
    expect(vitestVerification(fixture('passed'), outcome, false, displayPath).status).toBe('passed')
    expect(vitestVerification(fixture('skipped'), outcome, false, displayPath).status).toBe('no_tests')
    expect(vitestVerification(fixture('passed').slice(0, 50), outcome, true, displayPath))
      .toMatchObject({ status: 'unconfirmed', reason: 'truncated_report' })
    expect(vitestVerification(fixture('passed'), { state: 'timed_out', exitCode: null }, false, displayPath).status).toBe('interrupted')
    expect(vitestVerification(fixture('passed'), { state: 'exited', exitCode: 1 }, false, displayPath))
      .toMatchObject({ status: 'unconfirmed', reason: 'runner_error' })
    expect(vitestVerification(fixture('passed'), outcome, true, displayPath))
      .toMatchObject({ status: 'unconfirmed', reason: 'truncated_report' })
    expect(vitestVerification(`${fixture('failed')}\n${fixture('passed')}`, outcome, false, displayPath))
      .toMatchObject({ status: 'unconfirmed', reason: 'inconsistent_report' })
  })
})

it('rejects a partial or contradictory TAP report even when the command exited successfully', () => {
  const outcome = { state: 'exited', exitCode: 0 } as const
  const emptyRun = 'TAP version 13\n1..0\n# tests 0\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.0\n'
  expect(nodeTestVerification(emptyRun, outcome, false, displayPath).status).toBe('no_tests')
  expect(nodeTestVerification(emptyRun.replace('1..0', '1..1'), outcome, false, displayPath))
    .toMatchObject({ status: 'unconfirmed', reason: 'inconsistent_report' })
  expect(nodeTestVerification(emptyRun, outcome, true, displayPath))
    .toMatchObject({ status: 'unconfirmed', reason: 'truncated_report' })
  expect(nodeTestVerification(emptyRun, { state: 'aborted', exitCode: null }, false, displayPath).status).toBe('interrupted')
})
