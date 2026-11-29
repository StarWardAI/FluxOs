import { SaxesParser } from 'saxes'
import type { PytestCommandReport } from '@fluxos/contracts/toolExecutor'
import type { CommandProcessOutcome, TestVerification } from '@fluxos/contracts/toolResultData'

type CaseOutcome = 'passed' | 'failure' | 'error' | 'skipped'
type Case = { key: string; name: string; path?: string; line?: number; outcome: CaseOutcome; message?: string; detail?: string }
type Suite = { total: number; failed: number; errors: number; skipped: number }

function reportCount(value: string | undefined): number {
  if (!value || !/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid pytest report count')
  return Number(value)
}

function reportLine(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  if (!/^-?\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid pytest report line')
  const parsed = Number(value)
  return parsed < 0 ? undefined : parsed
}
function parseReport(xml: string) {
  const parser = new SaxesParser()
  const stack: string[] = []
  const cases: Case[] = []
  let suite: Suite | undefined
  let current: Case | undefined

  parser.on('doctype', () => { throw new Error('Unexpected document type in pytest report') })
  parser.on('opentag', ({ name, attributes }) => {
    const parent = stack.at(-1)
    if (stack.length === 0 && name !== 'testsuites' && name !== 'testsuite') throw new Error('Invalid pytest report root')
    if (stack.length >= 32) throw new Error('pytest report is nested too deeply')
    if (name === 'testsuite' && (parent === 'testsuites' || !parent)) {
      if (suite) throw new Error('Expected one pytest suite')
      suite = { total: reportCount(attributes.tests), failed: reportCount(attributes.failures),
        errors: reportCount(attributes.errors), skipped: reportCount(attributes.skipped) }
    } else if (name === 'testcase' && parent === 'testsuite' && suite) {
      if (!attributes.name) throw new Error('Missing pytest test name')
      const location = reportLine(attributes.line)
      current = {
        key: JSON.stringify([attributes.file, attributes.classname, attributes.name, location]),
        name: attributes.name,
        path: attributes.file,
        line: location === undefined ? undefined : location + 1,
        outcome: 'passed',
      }
    } else if (current && parent === 'testcase' && (name === 'failure' || name === 'error' || name === 'skipped')) {
      if (current.outcome !== 'passed') throw new Error('Conflicting testcase outcomes')
      current.outcome = name
      current.message = attributes.message?.slice(0, 600)
    }
    stack.push(name)
  })
  const captureDetail = (text: string) => {
    const top = stack.at(-1)
    if (current && (current.outcome === 'error' && top === 'error' || current.outcome === 'failure' && top === 'failure')) {
      current.detail = ((current.detail ?? '') + text).slice(0, 600)
    }
  }
  parser.on('text', captureDetail)
  parser.on('cdata', captureDetail)
  parser.on('closetag', ({ name }) => {
    stack.pop()
    if (name === 'testcase' && current && stack.at(-1) === 'testsuite') {
      cases.push(current)
      current = undefined
    }
  })

  parser.write(xml).close()
  if (!suite) throw new Error('Missing pytest suite')
  return { suite, cases }
}

/** Derive counts from finished testcase records. Pytest can count a call and teardown separately. */
export function pytestVerification(
  report: PytestCommandReport | undefined,
  process: CommandProcessOutcome,
  displayPath: (path: string) => string,
): TestVerification {
  const runner = 'pytest' as const
  if (process.state === 'timed_out' || process.state === 'aborted' || process.state === 'signaled') return { runner, status: 'interrupted' }
  if (process.state !== 'exited') return { runner, status: 'unconfirmed', reason: 'runner_error' }
  if (report?.status !== 'captured') return { runner, status: 'unconfirmed',
    reason: report?.status === 'too_large' ? 'truncated_report' : report?.status === 'invalid' ? 'inconsistent_report'
      : process.exitCode === 0 || process.exitCode === 5 ? 'missing_report' : 'runner_error' }

  let parsed: ReturnType<typeof parseReport>
  try { parsed = parseReport(report.xml) }
  catch { return { runner, status: 'unconfirmed', reason: 'inconsistent_report' } }
  const { suite, cases } = parsed
  const counts = { total: 0, passed: 0, failed: 0, notRun: 0, failedSuites: 0 }
  const failures: NonNullable<TestVerification['failures']> = []
  const paths = new Set<string>()
  const collectionFailures = new Set<string>()
  let reportFailures = 0
  let reportErrors = 0
  let teardownErrors = 0
  let pairedTeardowns = 0
  for (const [index, current] of cases.entries()) {
    const path = current.path ? displayPath(current.path).slice(0, 420) : undefined
    if (path) paths.add(path)
    if (current.outcome === 'passed') counts.passed++
    else if (current.outcome === 'skipped') counts.notRun++
    else {
      const collection = current.outcome === 'error' && current.message === 'collection failure'
      const teardown = current.outcome === 'error' && current.message?.startsWith('failed on teardown')
      const previous = cases[index - 1]
      const pairedFailure = teardown && previous?.outcome === 'failure' && previous.key === current.key
      const pairedPassed = teardown && previous?.outcome === 'passed' && previous.key === current.key
      if (current.outcome === 'failure') reportFailures++
      else reportErrors++
      if (teardown) teardownErrors++
      if (pairedFailure) {
        pairedTeardowns++
      } else if (pairedPassed) {
        pairedTeardowns++
        counts.passed = Math.max(0, counts.passed - 1)
        counts.failed++
      } else if (collection) {
        collectionFailures.add(path || current.key)
      } else {
        counts.failed++
      }
      if (failures.length < 4) {
        const message = current.outcome === 'error' && current.detail?.trim()
          ? [current.message, current.detail.trim()].filter(Boolean).join('\n').slice(0, 600)
          : current.message || current.detail?.trim()
        failures.push({ path, line: current.line, name: current.name.slice(0, 240), message })
      }
    }
  }
  const represented = cases.length - pairedTeardowns
  if (reportFailures !== suite.failed || reportErrors !== suite.errors || counts.notRun !== suite.skipped
      || suite.total < represented || suite.total > represented + teardownErrors - pairedTeardowns) {
    return { runner, status: 'unconfirmed', reason: 'inconsistent_report' }
  }
  counts.total = counts.passed + counts.failed + counts.notRun
  counts.failedSuites = collectionFailures.size
  const details = { runner, counts, failures, testFiles: { total: paths.size, paths: [...paths].slice(0, 12) } }
  if ((process.exitCode === 1 || process.exitCode === 2 && counts.failedSuites > 0) && (counts.failed || counts.failedSuites)) {
    return { ...details, status: 'failed' }
  }
  if (process.exitCode === 2) return { ...details, status: 'interrupted' }
  if ((process.exitCode === 0 || process.exitCode === 5) && !counts.failed && !counts.failedSuites) {
    if (!counts.passed) return { ...details, status: 'no_tests' }
    if (process.exitCode === 0) return { ...details, status: 'passed' }
  }
  return { ...details, status: 'unconfirmed', reason: 'runner_error' }
}
