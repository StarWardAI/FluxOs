import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { ToolExecutor } from '@fluxos/contracts/toolExecutor'
import { isWorkspaceRelativeFile } from './workspaceFileVersions'

const MAX_PACKAGE_DEPTH = 24
const MAX_MANIFEST_BYTES = 128 * 1024
const NPM_TEST_COMMAND = /^npm[ \t]+(?:run[ \t]+)?test$/u
const NODE_TEST_REPORTER = ' -- --test-reporter=tap'
const CONFIG_FILES = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs', 'vitest.config.cts', 'vitest.config.cjs',
  'vitest.workspace.ts', 'vitest.workspace.js', 'vitest.workspace.mts', 'vitest.workspace.mjs',
  'vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cts', 'vite.config.cjs', 'tsconfig.json']
const PYTEST_CONFIG_FILES = [
  { name: 'pytest.toml' }, { name: '.pytest.toml' }, { name: 'pytest.ini' }, { name: '.pytest.ini' },
  { name: 'pyproject.toml', section: /^\s*\[tool\.pytest(?:\.ini_options)?\]\s*(?:#.*)?$/mu },
  { name: 'tox.ini', section: /^\s*\[pytest\]\s*(?:[#;].*)?$/mu },
  { name: 'setup.cfg', section: /^\s*\[tool:pytest\]\s*(?:[#;].*)?$/mu },
]

function parseManifest(text: string) {
  const manifest = JSON.parse(text.replace(/^\uFEFF/, ''))
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Expected a package object')
  return manifest
}

function isDirectNodeTest(script: unknown): boolean {
  return typeof script === 'string' && script.trim() === 'node --test'
}

export async function inferNodeTestReportCommand(executor: ToolExecutor, workspace: string, cwd: string, command: string) {
  const invocation = command.trim()
  if (!workspace || !NPM_TEST_COMMAND.test(invocation)) return undefined
  const manifestPath = resolve(cwd, 'package.json')
  if (!isWorkspaceRelativeFile(workspace, relative(workspace, manifestPath))) return undefined
  try {
    const read = await executor.readFile(manifestPath, { maxBytes: MAX_MANIFEST_BYTES })
    if (!read.success || read.data === undefined) return undefined
    const { scripts } = parseManifest(read.data)
    if (!isDirectNodeTest(scripts?.test) || scripts.pretest != null || scripts.posttest != null) return undefined
    return invocation + NODE_TEST_REPORTER
  } catch {
    return undefined
  }
}

export function isNodeTestReportCommand(command: string): boolean {
  return command.endsWith(NODE_TEST_REPORTER)
    && NPM_TEST_COMMAND.test(command.slice(0, -NODE_TEST_REPORTER.length).trim())
}

export async function discoverTests(executor: ToolExecutor, workspace: string, path: string, signal?: AbortSignal) {
  workspace = resolve(workspace)
  const requested = resolve(workspace, path)
  const inside = relative(workspace, requested)
  if (isAbsolute(path) || isAbsolute(inside) || inside === '..' || inside.startsWith('../') || inside.startsWith('..\\')) {
    throw new Error('Use a directory relative to the current workspace')
  }
  const display = (target: string) => relative(workspace, target).split(/[\\/]/).join('/') || '.'
  const locations: string[] = []
  for (let directory = requested; locations.length < MAX_PACKAGE_DEPTH; directory = dirname(directory)) {
    locations.push(directory)
    if (directory === workspace) break
  }
  if (locations.at(-1) !== workspace) throw new Error('Test discovery path exceeds the package search depth')

  const manifests: Array<{ directory: string; packageFile: string; script?: string; parseError?: string; vitestDeclared: boolean }> = []
  for (const directory of locations) {
    signal?.throwIfAborted()
    const file = resolve(directory, 'package.json')
    const read = await executor.readFile(file, { maxBytes: MAX_MANIFEST_BYTES })
    if (!read.success || read.data === undefined) continue
    try {
      const manifest = parseManifest(read.data)
      const script = typeof manifest.scripts?.test === 'string' ? manifest.scripts.test : undefined
      manifests.push({ directory, packageFile: display(file), ...(script ? { script } : {}),
        vitestDeclared: typeof manifest.devDependencies?.vitest === 'string' || typeof manifest.dependencies?.vitest === 'string' })
    } catch {
      manifests.push({ directory, packageFile: display(file), parseError: 'invalid_manifest', vitestDeclared: false })
    }
  }

  const localPackages = new Set<string>()
  for (const directory of locations) {
    signal?.throwIfAborted()
    const bin = process.platform === 'win32' ? 'vitest.cmd' : 'vitest'
    if ((await executor.readFile(resolve(directory, 'node_modules/.bin', bin), { maxBytes: MAX_MANIFEST_BYTES })).success) localPackages.add(directory)
  }

  const configs = new Map<string, string[]>()
  for (const root of new Set([...manifests.map(entry => entry.directory), workspace])) {
    signal?.throwIfAborted()
    const paths = CONFIG_FILES.map(name => resolve(root, name))
    const present = await Promise.all(paths.map(async file => {
      const result = await executor.readFile(file, { maxBytes: 4_096 })
      return result.success || result.errorKind === 'validation'
    }))
    configs.set(root, paths.filter((_, index) => present[index]).map(display))
  }

  const packages = manifests.map(entry => {
    const { directory, script, packageFile, parseError, vitestDeclared } = entry
    signal?.throwIfAborted()
    const installed = locations.slice(locations.indexOf(directory)).some(location => localPackages.has(location))
    // A complex project script is still useful evidence, but the runtime cannot
    // infer whether it forwards a reporter or starts an interactive process.
    const bare = script?.trim() === 'vitest'
    const direct = bare || (script && /^\s*vitest\s+run(?:\s+[\w./:@=-]+)*\s*$/u.test(script)
      && !/(?:^|\s)(?:-w|--(?:watch|ui|reporter|outputFile)(?:=\S+)?)(?=\s|$)/u.test(script))
    const nodeTest = isDirectNodeTest(script)
    const scope = directory === workspace ? [directory] : [directory, workspace]
    const configFiles = scope.flatMap(root => configs.get(root) ?? [])
    return { cwd: display(directory), packageFile, vitestDeclared, vitestInstalled: installed, configFiles,
      ...(script ? { script: script.slice(0, 800) } : {}),
      status: parseError ?? (nodeTest ? 'ready' : !script ? 'missing_script' : !direct ? 'review_script' : !installed ? 'dependency_unavailable' : 'ready'),
      ...(nodeTest ? { command: 'npm run test -- --test-reporter=tap', verification: 'node-test' }
        : direct && installed ? { command: `npm run test -- ${bare ? '--run ' : ''}--reporter=json --includeTaskLocation`, verification: 'vitest' } : {}) }
  })
  const pythonProjects = []
  for (const directory of locations) {
    signal?.throwIfAborted()
    const matching = await Promise.all(PYTEST_CONFIG_FILES.map(async ({ name, section }) => {
      const path = resolve(directory, name)
      const config = await executor.readFile(path, { maxBytes: MAX_MANIFEST_BYTES })
      return config.success && (!section || section.test(config.data ?? '')) ? display(path) : undefined
    }))
    const configFiles = matching.filter((path): path is string => path !== undefined)
    if (configFiles.length) {
      pythonProjects.push({ cwd: display(directory), configFiles, status: 'review_environment',
        command: process.platform === 'win32' ? 'python -m pytest' : 'python3 -m pytest', verification: 'pytest' })
    }
  }
  signal?.throwIfAborted()
  return { requestedDirectory: display(requested), packages: [...packages, ...pythonProjects] }
}
