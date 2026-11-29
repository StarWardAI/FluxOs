import type { CommandProcessOutcome, TestVerification, TestVerificationCheck } from '@fluxos/contracts/toolResultData'
import type { ToolExecutor } from '@fluxos/contracts/toolExecutor'
import { hashText } from '@fluxos/platform/fileIO'
import { observeWorkspaceFileVersions } from './workspaceFileVersions'

type Report = Record<string, unknown>
type Observation = NonNullable<TestVerification['sources']>[number]
const MAX_REPORT_FILES = 12
const MAX_OBSERVED_FILES = 12
const MAX_FAILURES = 4

function object(value: unknown): value is Report {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parseReport(stdout: string): { report?: Report; multiple?: boolean } {
  const parse = (candidate: string) => {
    try {
      const value: unknown = JSON.parse(candidate)
      if (object(value) && 'numTotalTests' in value && 'testResults' in value) return value
    } catch { /* stdout may include application logs */ }
    return undefined
  }
  const whole = parse(stdout)
  if (whole) return { report: whole }
  // Vitest writes the JSON report on its own line. Scan all candidate lines so
  // chained runs (e.g. `vitest a ; vitest b`) cannot hide an earlier failed report.
  const found: Report[] = []
  let nonReportAttempts = 0
  for (const line of stdout.trimEnd().split(/\r?\n/).reverse()) {
    if (!line.startsWith('{') || !line.endsWith('}')) continue
    const value = parse(line)
    if (value) {
      found.push(value)
      if (found.length > 1) return { multiple: true }
    } else if (++nonReportAttempts >= 16 && found.length > 0) {
      break
    }
  }
  return { report: found[0] }
}

export function verificationSources(before: Map<string, string | undefined>, after: Map<string, string | undefined>): Observation[] {
  return [...before].map(([path, previous]) => {
    const current = after.get(path)
    return {
      path,
      ...(previous ? { before: previous } : {}),
      ...(current ? { after: current } : {}),
      status: !current || !previous ? 'unavailable' : current === previous ? 'unchanged' : 'changed',
    }
  })
}

export async function checkVerificationSources(
  executor: ToolExecutor,
  workspace: string,
  verification: TestVerification & { logSource: string },
  signal?: AbortSignal,
): Promise<TestVerificationCheck> {
  const allSources = verification.sources ?? []
  const sources = allSources.slice(0, MAX_OBSERVED_FILES)
  const sameWorkspace = verification.observationRoot === hashText(workspace)
  const current = sameWorkspace ? await observeWorkspaceFileVersions(executor, workspace, sources.map(source => source.path), signal) : new Map()
  signal?.throwIfAborted()
  const changedPaths: string[] = []
  const unavailablePaths: string[] = []
  for (const source of sources) {
    const version = current.get(source.path)
    if (sameWorkspace && (source.status === 'changed' || (source.after && version && source.after !== version))) changedPaths.push(source.path)
    else if (source.status !== 'unchanged' || !source.after || !source.before || source.before !== source.after || !version) unavailablePaths.push(source.path)
  }
  const status = changedPaths.length ? 'stale' : unavailablePaths.length || !sources.length || allSources.length > sources.length
    ? 'unconfirmed' : 'observed_inputs_match'
  return { kind: 'verification_check', logSource: verification.logSource, recordedStatus: verification.status, status, changedPaths, unavailablePaths }
}

export function vitestVerification(
  stdout: string,
  process: CommandProcessOutcome,
  truncated: boolean,
  displayPath: (path: string) => string,
): TestVerification {
  const runner = 'vitest' as const
  if (process.state === 'timed_out' || process.state === 'aborted' || process.state === 'signaled') {
    return { runner, status: 'interrupted' }
  }
  if (process.state !== 'exited') return { runner, status: 'unconfirmed', reason: 'runner_error' }
  if (truncated) return { runner, status: 'unconfirmed', reason: 'truncated_report' }
  const parsedReport = parseReport(stdout)
  if (parsedReport.multiple) return { runner, status: 'unconfirmed', reason: 'inconsistent_report' }
  const report = parsedReport.report
  if (!report) return { runner, status: 'unconfirmed', reason: 'missing_report' }
  const { numTotalTests: total, numPassedTests: passed, numFailedTests: failed,
    numFailedTestSuites: failedSuites, testResults, success } = report
  if (!count(total) || !count(passed) || !count(failed) || !count(failedSuites)
      || passed + failed > total || !Array.isArray(testResults) || !testResults.every(file => object(file)
        && typeof file.name === 'string' && Array.isArray(file.assertionResults)
        && (file.status === 'failed' || file.status === 'passed'))
      || typeof success !== 'boolean') {
    return { runner, status: 'unconfirmed', reason: 'inconsistent_report' }
  }
  const testFiles = { total: testResults.length, paths: testResults.slice(0, MAX_REPORT_FILES)
    .map(file => displayPath(file.name).slice(0, 420)) }
  const failures: NonNullable<TestVerification['failures']> = []
  let reportedAssertionFailures = 0
  let reportedCompleted = 0
  let failedFiles = 0
  for (const file of testResults) {
    const path = displayPath(file.name).slice(0, 420)
    if (file.status === 'failed') failedFiles += 1
    let hasFailure = false
    for (const assertion of file.assertionResults as unknown[]) {
      if (!object(assertion)) continue
      if (assertion.status === 'passed' || assertion.status === 'failed') reportedCompleted += 1
      if (assertion.status !== 'failed') continue
      hasFailure = true
      reportedAssertionFailures += 1
      if (failures.length >= MAX_FAILURES) continue
      const name = typeof assertion.fullName === 'string' ? assertion.fullName.slice(0, 240) : undefined
      const message = Array.isArray(assertion.failureMessages) && typeof assertion.failureMessages[0] === 'string'
        ? assertion.failureMessages[0].slice(0, 600) : undefined
      const line = object(assertion.location) && count(assertion.location.line) ? assertion.location.line : undefined
      failures.push({ path, name, line, message })
    }
    if (file.status === 'failed' && !hasFailure && failures.length < MAX_FAILURES) {
      failures.push({ path, ...(typeof file.message === 'string' ? { message: file.message.slice(0, 600) } : {}) })
    }
  }
  const details = { runner, testFiles, counts: { total, passed, failed, notRun: total - passed - failed, failedSuites }, failures }
  if (reportedCompleted !== passed + failed || reportedAssertionFailures !== failed) {
    return { ...details, status: 'unconfirmed', reason: 'inconsistent_report' }
  }
  if (failed > 0 || failedSuites > 0 || failedFiles > 0) return { ...details, status: 'failed' }
  if (passed === 0) return { ...details, status: 'no_tests' }
  return success && process.exitCode === 0
    ? { ...details, status: 'passed' }
    : { ...details, status: 'unconfirmed', reason: 'runner_error' }
}

export function nodeTestVerification(
  stdout: string,
  process: CommandProcessOutcome,
  truncated: boolean,
  displayPath: (path: string) => string,
): TestVerification {
  const runner = 'node-test' as const
  if (process.state === 'timed_out' || process.state === 'aborted' || process.state === 'signaled') {
    return { runner, status: 'interrupted' }
  }
  if (process.state !== 'exited') return { runner, status: 'unconfirmed', reason: 'runner_error' }
  if (truncated) return { runner, status: 'unconfirmed', reason: 'truncated_report' }

  // npm may print its script banner before the TAP stream. The summary is
  // required as well as a complete top-level plan, including for an empty run.
  const lines = stdout.trimEnd().split(/\r?\n/u)
  const header = lines.indexOf('TAP version 13')
  if (header < 0) return { runner, status: 'unconfirmed', reason: 'missing_report' }
  const footer = lines.slice(-9).join('\n').match(/^1\.\.(\d+)\n# tests (\d+)\n# suites (\d+)\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)\n# duration_ms (\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/u)
  if (!footer) return { runner, status: 'unconfirmed', reason: 'inconsistent_report' }
  const [planned, total, suites, passed, failed, cancelled, skipped, todo] = footer.slice(1, 9).map(Number) as [number, number, number, number, number, number, number, number]
  if (![planned, total, suites, passed, failed, cancelled, skipped, todo].every(count)
      || passed + failed + cancelled + skipped + todo !== total) {
    return { runner, status: 'unconfirmed', reason: 'inconsistent_report' }
  }
  const report = lines.slice(header + 1, -9).join('\n')
  const records = [...report.matchAll(/^([ \t]*)(ok|not ok) (\d+)(?: - ([^\n]*))?$/gmu)]
  const topLevel = records.filter(record => !record[1])
  if (topLevel.length !== planned || topLevel.some((record, index) => Number(record[3]) !== index + 1)
      || /^Bail out!/mu.test(report)) {
    return { runner, status: 'unconfirmed', reason: 'inconsistent_report' }
  }

  const failures: NonNullable<TestVerification['failures']> = []
  let failedSuites = 0
  let unsuccessfulRecords = 0
  for (const record of records) {
    if (record[2] !== 'not ok' || /(?:^|[^\\])# (?:TODO|SKIP)(?:\s|$)/u.test(record[4] ?? '')) continue
    unsuccessfulRecords += 1
    const after = record.index + record[0].length
    const indent = `${record[1]}  `
    const end = report.indexOf(`\n${indent}...`, after)
    const diagnostics = report.startsWith(`\n${indent}---\n`, after) && end >= 0 ? report.slice(after, end) : ''
    if (diagnostics.includes(`\n${indent}type: 'suite'\n`)) failedSuites += 1
    if (failures.length >= MAX_FAILURES) continue
    const location = diagnostics.match(/^\s*location: '(.*):(\d+):\d+'$/mu)
    failures.push({
      ...(location ? { path: displayPath(location[1]!).slice(0, 420), line: Number(location[2]) } : {}),
      name: record[4]?.slice(0, 240),
    })
  }
  const details = { runner, counts: { total, passed, failed, notRun: total - passed - failed, failedSuites }, failures }
  if (unsuccessfulRecords < failed + cancelled || (unsuccessfulRecords && !failed && !cancelled && !failedSuites)) {
    return { ...details, status: 'unconfirmed', reason: 'inconsistent_report' }
  }
  if (failed || cancelled || failedSuites) return { ...details, status: 'failed' }
  if (process.exitCode !== 0) return { ...details, status: 'unconfirmed', reason: 'runner_error' }
  return { ...details, status: passed > 0 ? 'passed' : 'no_tests' }
}
