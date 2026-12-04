import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { getActiveProfilePaths } from './profilePaths'
import { safeRealpath } from './sandbox/pathCarveouts'

const SAFE_WORKTREE_SLUG_RE = /^[a-zA-Z0-9._-]+$/
const DEFAULT_SHARED_DEPENDENCY_DIRS: readonly string[] = ['node_modules', '.venv'] as const

export interface CreateIsolatedWorktreeOptions {
  /** Override base directory for isolated worktrees; defaults to `<activeProfile.configRoot>/worktrees`. */
  worktreesRoot?: string
  /** Whether to symlink existing heavy dependency directories (`node_modules`, `.venv`) into the new worktree. Defaults to `true`. */
  shareDependencies?: boolean
  /** Dependency directories under `repoRoot` to symlink when `shareDependencies` is enabled. */
  sharedDependencyDirs?: readonly string[]
  /** Optional local commit-ish reference; defaults to `HEAD`. Never triggers network `git fetch`. */
  baseRef?: string
}

export interface IsolatedWorktreeHandle {
  repoRoot: string
  repoHash: string
  slug: string
  branchName: string
  worktreePath: string
  baseSha: string
  sharedSymlinks: string[]
}

export type CreatedWorktree = IsolatedWorktreeHandle

export interface IntegrateWorktreeChangesOptions {
  repoRoot: string
  worktreePath: string
  baseSha: string
  sharedSymlinks?: readonly string[]
}

export interface IntegrateWorktreeChangesResult {
  integrated: boolean
  empty: boolean
  changedFiles: string[]
  conflict?: string
}

export interface WorktreeStatusInspection {
  worktreePath: string
  baseSha: string
  headSha: string
  clean: boolean
  hasUncommittedChanges: boolean
  commitCountAhead: number
  changedFiles: string[]
  diffStat: string
}

export type WorktreeConvergenceResult =
  | {
      action: 'cleaned'
      clean: true
      worktreePath: string
      baseSha: string
      headSha: string
      changedFiles: []
      diffStat: ''
    }
  | {
      action: 'preserved'
      clean: false
      worktreePath: string
      baseSha: string
      headSha: string
      changedFiles: string[]
      diffStat: string
    }

export type WorktreeInspectionInput = Pick<IsolatedWorktreeHandle, 'worktreePath' | 'baseSha'> & {
  repoRoot?: string
  branchName?: string
  slug?: string
  sharedSymlinks?: readonly string[]
}

const GIT_SUBPROCESS_ENV = () => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
})

function runLocalGit(cwd: string, args: readonly string[], timeoutMs = 15_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveGit, rejectGit) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout: timeoutMs,
        env: GIT_SUBPROCESS_ENV(),
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || stdout || error.message).trim()
          rejectGit(new Error(`git ${args.join(' ')} failed: ${detail}`))
          return
        }
        resolveGit({ stdout, stderr })
      },
    )
  })
}

function runLocalGitBuffer(cwd: string, args: readonly string[], timeoutMs = 30_000): Promise<Buffer> {
  return new Promise((resolveGit, rejectGit) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        encoding: 'buffer',
        maxBuffer: 64 * 1024 * 1024,
        timeout: timeoutMs,
        env: GIT_SUBPROCESS_ENV(),
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr?.toString('utf8') || stdout?.toString('utf8') || error.message).trim()
          rejectGit(new Error(`git ${args.join(' ')} failed: ${detail}`))
          return
        }
        resolveGit(stdout)
      },
    )
  })
}

function runLocalGitWithStdin(
  cwd: string,
  args: readonly string[],
  input: Buffer,
  timeoutMs = 30_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolveGit, rejectGit) => {
    const child = spawn('git', ['-C', cwd, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: GIT_SUBPROCESS_ENV(),
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGKILL') } catch {}
      rejectGit(new Error(`git ${args.join(' ')} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectGit(err)
    })
    child.stdin.on('error', () => {
      // git may close stdin early on validation error; exit handler surfaces stderr
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveGit({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
    child.stdin.end(input)
  })
}

function hasThreeWayApplyConflict(res: { exitCode: number; stdout: string; stderr: string }): boolean {
  if (res.exitCode !== 0) return true
  const combined = `${res.stderr}\n${res.stdout}`
  return /\bwith conflicts\b|^error:|patch failed:|does not match index|already exists in working directory|cannot apply binary patch/im.test(
    combined,
  )
}

export function validateWorktreeSlug(slug: string): string {
  const trimmed = slug.trim()
  if (
    !trimmed
    || trimmed.length > 128
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('..')
    || !SAFE_WORKTREE_SLUG_RE.test(trimmed)
  ) {
    throw new Error(
      `Invalid worktree slug "${slug}": only [a-zA-Z0-9._-] without ".." path traversal is allowed`,
    )
  }
  return trimmed
}

function assertStrictlyInside(parentDir: string, candidatePath: string): void {
  const rel = relative(parentDir, candidatePath)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Worktree path "${candidatePath}" escapes base directory "${parentDir}"`)
  }
}

export async function createIsolatedWorktree(
  workspaceRoot: string,
  slug: string,
  options: CreateIsolatedWorktreeOptions = {},
): Promise<IsolatedWorktreeHandle> {
  const validSlug = validateWorktreeSlug(slug)
  const resolvedWorkspace = safeRealpath(resolve(workspaceRoot))
  if (!existsSync(resolvedWorkspace)) {
    throw new Error(`Workspace root does not exist: ${workspaceRoot}`)
  }

  const topLevelRes = await runLocalGit(resolvedWorkspace, ['rev-parse', '--show-toplevel'])
  const repoRoot = safeRealpath(topLevelRes.stdout.trim())

  const baseRef = (options.baseRef ?? 'HEAD').trim() || 'HEAD'
  // Zero-fetch local commit resolution (`HEAD^{commit}`)
  const revParseRes = await runLocalGit(repoRoot, ['rev-parse', '--verify', `${baseRef}^{commit}`])
  const baseSha = revParseRes.stdout.trim()
  if (!/^[0-9a-f]{40,64}$/i.test(baseSha)) {
    throw new Error(`Failed to resolve local commit SHA for "${baseRef}" in ${repoRoot}`)
  }

  const repoHash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 12)
  const worktreesBase = options.worktreesRoot
    ? resolve(options.worktreesRoot)
    : join(getActiveProfilePaths().configRoot, 'worktrees')
  const repoBucketDir = join(worktreesBase, repoHash)
  mkdirSync(repoBucketDir, { recursive: true, mode: 0o700 })
  const canonicalBucket = safeRealpath(repoBucketDir)

  const targetWorktreePath = join(canonicalBucket, validSlug)
  assertStrictlyInside(canonicalBucket, targetWorktreePath)

  if (existsSync(targetWorktreePath)) {
    throw new Error(`Isolated worktree already exists for slug "${validSlug}" at ${targetWorktreePath}`)
  }

  const branchName = `flux/worktree-${validSlug}`
  await runLocalGit(repoRoot, ['worktree', 'prune']).catch(() => {})
  await runLocalGit(repoRoot, ['worktree', 'add', '-B', branchName, targetWorktreePath, baseSha])

  const worktreePath = safeRealpath(targetWorktreePath)
  const sharedSymlinks: string[] = []

  if (options.shareDependencies !== false) {
    const depDirs = options.sharedDependencyDirs ?? DEFAULT_SHARED_DEPENDENCY_DIRS
    for (const depName of depDirs) {
      if (!depName || depName.includes('/') || depName.includes('\\') || depName === '.' || depName === '..') {
        continue
      }
      const sourceDep = join(repoRoot, depName)
      const destDep = join(worktreePath, depName)
      if (!existsSync(sourceDep) || existsSync(destDep)) continue
      try {
        const st = lstatSync(sourceDep)
        if (!st.isDirectory() && !st.isSymbolicLink()) continue
        symlinkSync(sourceDep, destDep, process.platform === 'win32' ? 'junction' : 'dir')
        sharedSymlinks.push(depName)
      } catch {
        // Best-effort acceleration: skip if filesystem disallows symlinks
      }
    }
  }

  return {
    repoRoot,
    repoHash,
    slug: validSlug,
    branchName,
    worktreePath,
    baseSha,
    sharedSymlinks,
  }
}

function isInjectedSharedSymlink(
  worktreePath: string,
  relPath: string,
  sharedNames: ReadonlySet<string>,
  repoRoot?: string,
): boolean {
  const normalized = relPath.replace(/\/+$/, '')
  if (!sharedNames.has(normalized)) return false
  try {
    const fullPath = join(worktreePath, normalized)
    const st = lstatSync(fullPath)
    if (!st.isSymbolicLink()) return false
    if (!repoRoot) return true
    const target = resolve(dirname(fullPath), readlinkSync(fullPath))
    return safeRealpath(target) === safeRealpath(join(repoRoot, normalized))
  } catch {
    return false
  }
}

function parsePorcelainZStatus(
  porcelainZ: string,
  worktreePath: string,
  sharedNames: ReadonlySet<string>,
  repoRoot?: string,
): { changedFiles: string[]; untrackedFiles: string[] } {
  if (!porcelainZ) return { changedFiles: [], untrackedFiles: [] }
  const tokens = porcelainZ.split('\0')
  const changed = new Set<string>()
  const untracked: string[] = []

  let i = 0
  while (i < tokens.length) {
    const entry = tokens[i]!
    i += 1
    if (entry.length < 4) continue
    const xy = entry.slice(0, 2)
    const filePath = entry.slice(3)
    // Rename / copy entries in `-z` mode are followed by the original path token
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const origPath = tokens[i]
      if (origPath !== undefined) {
        i += 1
        if (origPath) changed.add(origPath)
      }
    }
    if (xy === '??') {
      const topSegment = filePath.split('/')[0] ?? filePath
      if (
        isInjectedSharedSymlink(worktreePath, filePath, sharedNames, repoRoot)
        || isInjectedSharedSymlink(worktreePath, topSegment, sharedNames, repoRoot)
      ) {
        continue
      }
      untracked.push(filePath)
    }
    changed.add(filePath)
  }
  return { changedFiles: [...changed], untrackedFiles: untracked }
}

export async function inspectWorktreeStatus(input: WorktreeInspectionInput): Promise<WorktreeStatusInspection> {
  const worktreePath = safeRealpath(resolve(input.worktreePath))
  const sharedNames = new Set<string>(input.sharedSymlinks ?? DEFAULT_SHARED_DEPENDENCY_DIRS)

  const [headRes, statusRes, aheadRes] = await Promise.all([
    runLocalGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}']),
    runLocalGit(worktreePath, ['status', '--porcelain=v1', '-z', '-uall']),
    runLocalGit(worktreePath, ['rev-list', '--count', `${input.baseSha}..HEAD`]),
  ])

  const headSha = headRes.stdout.trim()
  const commitCountAhead = Number.parseInt(aheadRes.stdout.trim(), 10) || 0
  const parsedStatus = parsePorcelainZStatus(statusRes.stdout, worktreePath, sharedNames, input.repoRoot)
  const allChanged = new Set<string>(parsedStatus.changedFiles)

  if (commitCountAhead > 0) {
    const committedDiff = await runLocalGit(worktreePath, ['diff', '--name-only', '-z', `${input.baseSha}..HEAD`])
    for (const file of committedDiff.stdout.split('\0')) {
      if (file) allChanged.add(file)
    }
  }

  const hasUncommittedChanges = parsedStatus.changedFiles.length > 0
  const clean = !hasUncommittedChanges && commitCountAhead === 0
  const changedFiles = [...allChanged].sort()

  let diffStat = ''
  if (!clean) {
    const statRes = await runLocalGit(worktreePath, ['diff', '--stat', input.baseSha]).catch(() => ({ stdout: '' }))
    const lines: string[] = []
    if (statRes.stdout.trim()) {
      lines.push(statRes.stdout.trim())
    }
    if (parsedStatus.untrackedFiles.length > 0) {
      lines.push(
        `Untracked files (${parsedStatus.untrackedFiles.length}): ${parsedStatus.untrackedFiles.slice(0, 10).join(', ')}`,
      )
    }
    diffStat = lines.join('\n')
  }

  return {
    worktreePath,
    baseSha: input.baseSha,
    headSha,
    clean,
    hasUncommittedChanges,
    commitCountAhead,
    changedFiles,
    diffStat,
  }
}

function unlinkInjectedSymlinks(worktreePath: string, sharedNames: ReadonlySet<string>): void {
  for (const name of sharedNames) {
    const candidate = join(worktreePath, name)
    try {
      if (!existsSync(candidate) && !lstatSync(candidate).isSymbolicLink()) continue
    } catch {
      continue
    }
    try {
      if (lstatSync(candidate).isSymbolicLink()) {
        unlinkSync(candidate)
      }
    } catch {
      // Ignore cleanup race
    }
  }
}

export async function removeWorktreeDirectory(options: {
  worktreePath: string
  repoRoot?: string
  sharedSymlinks?: readonly string[]
  deleteBranchName?: string
}): Promise<void> {
  const worktreePath = existsSync(options.worktreePath)
    ? safeRealpath(resolve(options.worktreePath))
    : resolve(options.worktreePath)
  const sharedNames = new Set<string>(options.sharedSymlinks ?? DEFAULT_SHARED_DEPENDENCY_DIRS)
  if (existsSync(worktreePath)) {
    unlinkInjectedSymlinks(worktreePath, sharedNames)
  }

  let gitAnchor = options.repoRoot
  if (!gitAnchor && existsSync(worktreePath)) {
    const commonRes = await runLocalGit(worktreePath, ['rev-parse', '--git-common-dir']).catch(() => null)
    if (commonRes?.stdout.trim()) {
      const commonDir = resolve(worktreePath, commonRes.stdout.trim())
      gitAnchor = dirname(commonDir)
    }
  }

  try {
    await runLocalGit(gitAnchor || dirname(worktreePath), ['worktree', 'remove', '--force', worktreePath])
  } catch {
    rmSync(worktreePath, { recursive: true, force: true })
    if (gitAnchor) {
      await runLocalGit(gitAnchor, ['worktree', 'prune']).catch(() => {})
    }
  }

  if (gitAnchor && options.deleteBranchName) {
    await runLocalGit(gitAnchor, ['branch', '-D', options.deleteBranchName]).catch(() => {})
  }

  // Remove empty <repoHash> bucket directory when no sibling worktrees remain
  const bucketDir = dirname(worktreePath)
  try {
    if (existsSync(bucketDir) && readdirSync(bucketDir).length === 0) {
      rmSync(bucketDir, { recursive: false, force: true })
    }
  } catch {
    // Ignore concurrent sibling creation
  }
}

export async function cleanupOrPreserveWorktree(input: WorktreeInspectionInput): Promise<WorktreeConvergenceResult> {
  const status = await inspectWorktreeStatus(input)
  if (!status.clean) {
    return {
      action: 'preserved',
      clean: false,
      worktreePath: status.worktreePath,
      baseSha: status.baseSha,
      headSha: status.headSha,
      changedFiles: status.changedFiles,
      diffStat: status.diffStat,
    }
  }

  let branchToDelete = input.branchName?.trim()
  if (!branchToDelete) {
    const branchRes = await runLocalGit(status.worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null)
    const currentBranch = branchRes?.stdout.trim()
    if (currentBranch && currentBranch.startsWith('flux/worktree-')) {
      branchToDelete = currentBranch
    } else if (input.slug?.trim()) {
      branchToDelete = `flux/worktree-${input.slug.trim()}`
    }
  }

  await removeWorktreeDirectory({
    worktreePath: status.worktreePath,
    repoRoot: input.repoRoot,
    sharedSymlinks: input.sharedSymlinks,
    deleteBranchName: branchToDelete,
  })

  return {
    action: 'cleaned',
    clean: true,
    worktreePath: status.worktreePath,
    baseSha: status.baseSha,
    headSha: status.headSha,
    changedFiles: [],
    diffStat: '',
  }
}

export async function commitWorktreeChanges(options: {
  repoRoot?: string
  worktreePath: string
  baseSha: string
  sharedSymlinks?: readonly string[]
  commitMessage?: string
}): Promise<{ empty: boolean; headSha: string; changedFiles: string[] }> {
  const worktreePath = safeRealpath(resolve(options.worktreePath))
  const repoRoot = options.repoRoot ? safeRealpath(resolve(options.repoRoot)) : undefined
  const sharedNames = new Set<string>(options.sharedSymlinks ?? DEFAULT_SHARED_DEPENDENCY_DIRS)
  const status = await inspectWorktreeStatus({
    worktreePath,
    baseSha: options.baseSha,
    repoRoot,
    sharedSymlinks: options.sharedSymlinks,
  })
  if (status.clean) {
    return { empty: true, headSha: status.headSha, changedFiles: [] }
  }

  if (status.hasUncommittedChanges) {
    const injectedExcludes: string[] = []
    for (const name of sharedNames) {
      if (isInjectedSharedSymlink(worktreePath, name, sharedNames, repoRoot)) {
        injectedExcludes.push(`:(exclude)${name}`)
      }
    }
    await runLocalGit(worktreePath, ['add', '-A', '--', '.', ...injectedExcludes])
    for (const name of sharedNames) {
      if (isInjectedSharedSymlink(worktreePath, name, sharedNames, repoRoot)) {
        await runLocalGit(worktreePath, ['reset', '-q', 'HEAD', '--', name]).catch(() => {})
      }
    }
    const stagedRes = await runLocalGit(worktreePath, ['diff', '--cached', '--name-only', '-z'])
    if (stagedRes.stdout.split('\0').some(Boolean)) {
      await runLocalGit(worktreePath, [
        '-c', 'user.name=FluxAgent Worker',
        '-c', 'user.email=worker@fluxagent.local',
        '-c', 'commit.gpgsign=false',
        'commit',
        '-q',
        '--no-verify',
        '-m',
        options.commitMessage ?? 'chore(swarm): worker changes',
      ])
    }
  }

  const [headRes, diffNamesRes] = await Promise.all([
    runLocalGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}']),
    runLocalGit(worktreePath, ['diff', '--name-only', '-z', `${options.baseSha}..HEAD`]),
  ])
  const headSha = headRes.stdout.trim()
  const changedFiles = diffNamesRes.stdout.split('\0').filter(Boolean).sort()
  if (changedFiles.length === 0 || headSha === options.baseSha) {
    return { empty: true, headSha, changedFiles: [] }
  }
  return { empty: false, headSha, changedFiles }
}

export async function exportWorktreePatch(options: {
  worktreePath: string
  baseSha: string
  headRef?: string
}): Promise<Buffer> {
  const worktreePath = safeRealpath(resolve(options.worktreePath))
  const headRef = (options.headRef ?? 'HEAD').trim() || 'HEAD'
  return runLocalGitBuffer(worktreePath, ['diff', '--binary', '--full-index', `${options.baseSha}..${headRef}`])
}

export async function checkWorktreePatchThreeWay(
  targetPath: string,
  patch: Buffer,
): Promise<{ clean: boolean; conflict?: string }> {
  if (patch.length === 0) return { clean: true }
  const resolvedTarget = safeRealpath(resolve(targetPath))
  const checkRes = await runLocalGitWithStdin(resolvedTarget, ['apply', '--3way', '--check'], patch)
  if (hasThreeWayApplyConflict(checkRes)) {
    return {
      clean: false,
      conflict: (checkRes.stderr || checkRes.stdout || 'git apply --3way --check reported conflicts').trim(),
    }
  }
  return { clean: true }
}

export async function applyWorktreePatchThreeWay(
  targetPath: string,
  patch: Buffer,
  options?: { commitAsBaseline?: boolean; commitMessage?: string },
): Promise<{ applied: boolean; baseSha?: string; conflict?: string }> {
  if (patch.length === 0) return { applied: true }
  const resolvedTarget = safeRealpath(resolve(targetPath))
  const check = await checkWorktreePatchThreeWay(resolvedTarget, patch)
  if (!check.clean) {
    return { applied: false, conflict: check.conflict }
  }
  const applyRes = await runLocalGitWithStdin(resolvedTarget, ['apply', '--3way'], patch)
  if (hasThreeWayApplyConflict(applyRes)) {
    return {
      applied: false,
      conflict: (applyRes.stderr || applyRes.stdout || 'git apply --3way failed').trim(),
    }
  }
  if (options?.commitAsBaseline) {
    const sharedNames = new Set<string>(DEFAULT_SHARED_DEPENDENCY_DIRS)
    const injectedExcludes: string[] = []
    for (const name of sharedNames) {
      if (isInjectedSharedSymlink(resolvedTarget, name, sharedNames)) {
        injectedExcludes.push(`:(exclude)${name}`)
      }
    }
    await runLocalGit(resolvedTarget, ['add', '-A', '--', '.', ...injectedExcludes])
    const stagedRes = await runLocalGit(resolvedTarget, ['diff', '--cached', '--name-only', '-z'])
    if (stagedRes.stdout.split('\0').some(Boolean)) {
      await runLocalGit(resolvedTarget, [
        '-c', 'user.name=FluxAgent Worker',
        '-c', 'user.email=worker@fluxagent.local',
        '-c', 'commit.gpgsign=false',
        'commit',
        '-q',
        '--no-verify',
        '-m',
        options.commitMessage ?? 'chore(swarm): upstream wave baseline',
      ])
    }
    const headRes = await runLocalGit(resolvedTarget, ['rev-parse', '--verify', 'HEAD^{commit}'])
    return { applied: true, baseSha: headRes.stdout.trim() }
  }
  return { applied: true }
}

export async function integrateWorktreeChanges(
  options: IntegrateWorktreeChangesOptions,
): Promise<IntegrateWorktreeChangesResult> {
  const repoRoot = safeRealpath(resolve(options.repoRoot))
  const worktreePath = safeRealpath(resolve(options.worktreePath))

  const committed = await commitWorktreeChanges({
    repoRoot,
    worktreePath,
    baseSha: options.baseSha,
    sharedSymlinks: options.sharedSymlinks,
  })
  if (committed.empty) {
    return { integrated: false, empty: true, changedFiles: [] }
  }

  const patch = await exportWorktreePatch({
    worktreePath,
    baseSha: options.baseSha,
    headRef: committed.headSha,
  })
  if (patch.length === 0) {
    return { integrated: false, empty: true, changedFiles: [] }
  }

  const check = await checkWorktreePatchThreeWay(repoRoot, patch)
  if (!check.clean) {
    return {
      integrated: false,
      empty: false,
      changedFiles: committed.changedFiles,
      conflict: check.conflict || 'Three-way apply check failed with conflicts',
    }
  }

  const applyRes = await runLocalGitWithStdin(repoRoot, ['apply', '--3way'], patch)
  if (hasThreeWayApplyConflict(applyRes)) {
    return {
      integrated: false,
      empty: false,
      changedFiles: committed.changedFiles,
      conflict: (applyRes.stderr || applyRes.stdout || 'Three-way apply failed').trim(),
    }
  }

  return {
    integrated: true,
    empty: false,
    changedFiles: committed.changedFiles,
  }
}

export class WorktreeManager {
  constructor(private readonly defaultOptions: CreateIsolatedWorktreeOptions = {}) {}

  createIsolatedWorktree(
    workspaceRoot: string,
    slug: string,
    options?: CreateIsolatedWorktreeOptions,
  ): Promise<IsolatedWorktreeHandle> {
    return createIsolatedWorktree(workspaceRoot, slug, { ...this.defaultOptions, ...options })
  }

  inspectWorktreeStatus(handle: WorktreeInspectionInput): Promise<WorktreeStatusInspection> {
    return inspectWorktreeStatus(handle)
  }

  cleanupOrPreserveWorktree(handle: WorktreeInspectionInput): Promise<WorktreeConvergenceResult> {
    return cleanupOrPreserveWorktree(handle)
  }

  integrateWorktreeChanges(options: IntegrateWorktreeChangesOptions): Promise<IntegrateWorktreeChangesResult> {
    return integrateWorktreeChanges(options)
  }
}
