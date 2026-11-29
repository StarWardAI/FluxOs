import { expect, it } from 'vitest'
import { pytestVerification } from './pytestVerification'

function scan(xml: string, exitCode: number) {
  return pytestVerification({ status: 'captured', xml }, { state: 'exited', exitCode }, path => path)
}

it('reports executed cases, native definition locations and skipped cases', () => {
  const xml = `<testsuites><testsuite tests="3" failures="1" errors="0" skipped="1">
    <testcase classname="test_sample" name="test_ok" file="test_sample.py" line="2"/>
    <testcase classname="test_sample" name="test_fail" file="test_sample.py" line="5"><failure message="assert 2 == 1"/></testcase>
    <testcase classname="test_sample" name="test_skip" file="test_sample.py" line="8"><skipped message="deferred"/></testcase>
  </testsuite></testsuites>`
  expect(scan(xml, 1)).toEqual({
    runner: 'pytest', status: 'failed',
    counts: { total: 3, passed: 1, failed: 1, notRun: 1, failedSuites: 0 },
    failures: [{ path: 'test_sample.py', line: 6, name: 'test_fail', message: 'assert 2 == 1' }],
    testFiles: { total: 1, paths: ['test_sample.py'] },
  })
  expect(scan(xml, 0)).toMatchObject({ status: 'unconfirmed', reason: 'runner_error' })
})

it('separates collection errors from test failures and excludes double teardown reports', () => {
  const collect = `<testsuites><testsuite tests="1" failures="0" errors="1" skipped="0">
    <testcase name="test_broken" file="test_broken.py"><error message="collection failure">ModuleNotFoundError: fixture_missing</error></testcase>
  </testsuite></testsuites>`
  expect(scan(collect, 2)).toMatchObject({ status: 'failed', counts: { total: 0, failed: 0, failedSuites: 1 },
    failures: [{ path: 'test_broken.py', message: 'collection failure\nModuleNotFoundError: fixture_missing' }] })

  const teardown = `<testsuites><testsuite tests="1" failures="1" errors="1" skipped="0">
    <testcase name="test_case" file="test_sample.py" line="3"><failure message="assert False"/></testcase>
    <testcase name="test_case" file="test_sample.py" line="3"><error message="failed on teardown with &quot;RuntimeError&quot;"/></testcase>
  </testsuite></testsuites>`
  expect(scan(teardown, 1)).toMatchObject({ status: 'failed', counts: { total: 1, failed: 1, failedSuites: 0 },
    failures: [{ line: 4 }, { line: 4 }] })
  const passedCall = teardown.replace('tests="1" failures="1"', 'tests="2" failures="0"')
    .replace(/^.*<failure[^\n]*\n/mu, '')
  expect(scan(passedCall, 1)).toMatchObject({ status: 'failed', counts: { total: 1, passed: 0, failed: 1 } })

  const negLineAndBodyFailure = `<testsuites><testsuite tests="1" failures="1" errors="0" skipped="0">
    <testcase name="test_generated" file="test_gen.py" line="-1"><failure>AssertionError: detailed traceback</failure></testcase>
  </testsuite></testsuites>`
  expect(scan(negLineAndBodyFailure, 1)).toMatchObject({
    status: 'failed',
    counts: { total: 1, failed: 1 },
    failures: [{ path: 'test_gen.py', line: undefined, message: 'AssertionError: detailed traceback' }],
  })
})

it('requires a complete, consistent report and an authoritative exit', () => {
  const empty = '<testsuites><testsuite tests="0" failures="0" errors="0" skipped="0"/></testsuites>'
  expect(scan(empty, 5)).toMatchObject({ status: 'no_tests', counts: { total: 0 } })
  expect(scan(empty, 2)).toMatchObject({ status: 'interrupted' })
  expect(scan(empty, 4)).toMatchObject({ status: 'unconfirmed', reason: 'runner_error' })
  expect(scan(empty.replace('tests="0"', 'tests="99"'), 0)).toMatchObject({ status: 'unconfirmed', reason: 'inconsistent_report' })
  expect(scan(empty.slice(0, -6), 0)).toMatchObject({ status: 'unconfirmed', reason: 'inconsistent_report' })
  expect(scan('<!DOCTYPE testsuites>' + empty, 0)).toMatchObject({ status: 'unconfirmed', reason: 'inconsistent_report' })
  expect(pytestVerification(undefined, { state: 'exited', exitCode: 0 }, String)).toMatchObject({ status: 'unconfirmed', reason: 'missing_report' })
  expect(pytestVerification({ status: 'missing' }, { state: 'exited', exitCode: 4 }, String)).toMatchObject({ status: 'unconfirmed', reason: 'runner_error' })
  expect(pytestVerification({ status: 'too_large' }, { state: 'exited', exitCode: 0 }, String)).toMatchObject({ status: 'unconfirmed', reason: 'truncated_report' })
  expect(pytestVerification(undefined, { state: 'aborted', exitCode: null }, String)).toEqual({ runner: 'pytest', status: 'interrupted' })
})
