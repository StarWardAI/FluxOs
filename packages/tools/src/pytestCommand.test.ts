import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { isAutomaticPytestCommand, pytestCommandArgs, readPytestReport } from './pytestCommand'

it('keeps static arguments and project report options while rejecting shell operators', () => {
  expect(pytestCommandArgs('pytest -q "tests/test tags.py::test_label[wide]"')).toMatchObject({
    argv: ['pytest', '-q', 'tests/test tags.py::test_label[wide]'], testArgumentsStart: 1,
  })
  expect(pytestCommandArgs('"C:\\env path\\python.exe" -m pytest -k "tag and not codec"')?.argv).toEqual([
    'C:\\env path\\python.exe', '-m', 'pytest', '-k', 'tag and not codec',
  ])
  expect(pytestCommandArgs('uv run --no-sync -- pytest -q')?.testArgumentsStart).toBe(5)
  expect(pytestCommandArgs('poetry run python -m pytest')?.testArgumentsStart).toBe(5)
  expect(pytestCommandArgs('pytest --junitxml="report name.xml"')).toBeUndefined()
  expect(pytestCommandArgs('pytest --junit-xml "report name.xml"')?.argv).toEqual(['pytest', '--junit-xml', 'report name.xml'])
  for (const command of ['pytest && echo $?','pytest | tee test.log','PYTHONPATH=src python3 -m pytest',
    'pytest "$TEST_TARGET"', 'npm test']) {
    expect(pytestCommandArgs(command)).toBeUndefined()
  }
})

it('recognizes shell invocations without intercepting introspection or pipelines', () => {
  const command = `"/test environment/python" -m pytest -k 'term and not "long"' -- 'test name.py'`
  expect(isAutomaticPytestCommand(command, 'darwin')).toBe(true)
  expect(isAutomaticPytestCommand('pytest --junitxml=mine.xml', 'darwin')).toBe(true)
  expect(isAutomaticPytestCommand('python -m pytest -q', 'win32')).toBe(true)
  for (const command of ['pytest | tail -20', 'pytest --version', 'pytest --collect-only',
    'pytest \\-- test_file.py', 'pytest ; echo "$?"']) {
    expect(isAutomaticPytestCommand(command, 'darwin')).toBe(false)
  }
  expect(isAutomaticPytestCommand('"C:\\test environment\\python.exe" -m pytest', 'win32')).toBe(false)
  expect(isAutomaticPytestCommand('& "C:\\test environment\\python.exe" -m pytest -q', 'win32')).toBe(true)
})

it('keeps reporter capture bounded and rejects symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fluxos-pytest-capture-'))
  try {
    const file = join(root, 'report.xml')
    expect(await readPytestReport(file)).toEqual({ status: 'missing' })
    await writeFile(file, '<testsuites/>')
    expect(await readPytestReport(file)).toEqual({ status: 'captured', xml: '<testsuites/>' })
    await writeFile(file, Buffer.alloc(2 * 1024 * 1024 + 1))
    expect(await readPytestReport(file)).toEqual({ status: 'too_large' })
    if (process.platform !== 'win32') {
      const link = join(root, 'link.xml')
      await symlink(file, link)
      expect(await readPytestReport(link)).toEqual({ status: 'invalid' })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
