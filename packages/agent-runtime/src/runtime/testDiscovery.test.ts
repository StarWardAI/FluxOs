import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { NodeToolExecutor } from '@fluxos/tools/nodeToolExecutor'
import { discoverTests, inferNodeTestReportCommand } from './testDiscovery'

it('finds nested and root test scripts without executing lifecycle code', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fluxagent-test-discovery-'))
  const bin = join(root, 'node_modules', '.bin')
  const nested = join(root, 'packages', 'tax')
  try {
    await Promise.all([mkdir(bin, { recursive: true }), mkdir(nested, { recursive: true })])
    await Promise.all([
      writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } })),
      writeFile(join(root, 'vitest.config.ts'), 'throw new Error("discovery must never evaluate this")'),
      writeFile(join(nested, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run tax.test.ts', pretest: 'node setup.js' } })),
    ])
    const executor = new NodeToolExecutor(root)
    const find = () => discoverTests(executor, root, 'packages/tax')
    expect((await find()).packages.map(entry => entry.status)).toEqual(['dependency_unavailable', 'dependency_unavailable'])
    await writeFile(join(bin, process.platform === 'win32' ? 'vitest.cmd' : 'vitest'), '# fixture shim')
    expect((await find()).packages).toMatchObject([
      { cwd: 'packages/tax', packageFile: 'packages/tax/package.json', configFiles: ['vitest.config.ts'], status: 'ready', verification: 'vitest' },
      { cwd: '.', status: 'ready' },
    ])
    await writeFile(join(nested, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run && node verify.js' } }))
    expect((await find()).packages[0]).toMatchObject({ status: 'review_script' })
    await writeFile(join(nested, 'package.json'), '{"scripts":{"test":"node --test"}}')
    expect((await find()).packages[0]).toMatchObject({ status: 'ready', verification: 'node-test', command: 'npm run test -- --test-reporter=tap' })
    expect(await inferNodeTestReportCommand(executor, root, nested, 'npm test')).toBe('npm test -- --test-reporter=tap')
    expect(await inferNodeTestReportCommand(executor, root, nested, 'npm test | tail -20')).toBeUndefined()
    expect(await inferNodeTestReportCommand(executor, root, nested, 'npm run test -- --help')).toBeUndefined()
    expect(await inferNodeTestReportCommand(executor, root, join(root, '..'), 'npm test')).toBeUndefined()
    await writeFile(join(nested, 'package.json'), '{"scripts":{"test":"node --test","posttest":"node after.js"}}')
    expect(await inferNodeTestReportCommand(executor, root, nested, 'npm test')).toBeUndefined()
    await writeFile(join(nested, 'package.json'), '{"private":true}')
    expect((await find()).packages[0]).toMatchObject({ status: 'missing_script' })
    await expect(discoverTests(executor, root, '../outside')).rejects.toThrow('relative to the current workspace')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('finds pytest configuration without claiming the interpreter is ready', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fluxagent-python-discovery-'))
  try {
    await mkdir(join(root, 'modules', 'labels'), { recursive: true })
    await writeFile(join(root, 'pyproject.toml'), '[project]\nname = "fixture"\n')
    await writeFile(join(root, 'modules', 'labels', 'tox.ini'), '[pytest]\naddopts = -q\n')
    const executor = new NodeToolExecutor(root)
    expect((await discoverTests(executor, root, 'modules/labels')).packages).toEqual([
      { cwd: 'modules/labels', configFiles: ['modules/labels/tox.ini'], status: 'review_environment',
        command: process.platform === 'win32' ? 'python -m pytest' : 'python3 -m pytest', verification: 'pytest' },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
