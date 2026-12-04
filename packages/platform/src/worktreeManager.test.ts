import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupOrPreserveWorktree,
  createIsolatedWorktree,
  inspectWorktreeStatus,
  integrateWorktreeChanges,
  validateWorktreeSlug,
  WorktreeManager,
} from './worktreeManager'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const base = process.platform === 'darwin' && existsSync('/private/tmp') ? '/private/tmp' : tmpdir()
  const dir = mkdtempSync(join(base, prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(): { repoDir: string; worktreesRoot: string } {
  const root = makeTempDir('fluxos-wt-test-')
  const repoDir = join(root, 'repo')
  const worktreesRoot = join(root, 'worktrees')
  mkdirSync(repoDir, { recursive: true })

  const git = (args: string[], cwd = repoDir) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'FluxTest',
        GIT_AUTHOR_EMAIL: 'test@fluxos.local',
        GIT_COMMITTER_NAME: 'FluxTest',
        GIT_COMMITTER_EMAIL: 'test@fluxos.local',
      },
    })

  git(['init'])
  writeFileSync(join(repoDir, 'app.ts'), 'export const version = 1\n', 'utf8')
  git(['add', 'app.ts'])
  git(['commit', '-m', 'initial commit'])

  // Add an unreachable fake remote to prove zero `git fetch` is ever attempted
  git(['remote', 'add', 'origin', 'https://127.0.0.1:1/unreachable-remote.git'])

  return { repoDir, worktreesRoot }
}

describe('Zero-Fetch Git WorktreeManager (SPEC-06 §2.1)', () => {
  it('validates worktree slugs strictly and blocks path traversal', () => {
    expect(validateWorktreeSlug('worker-1_a.2')).toBe('worker-1_a.2')
    for (const badSlug of ['', '..', '.', '../escape', 'a/b', 'a\\b', 'foo..bar', 'bad slug']) {
      expect(() => validateWorktreeSlug(badSlug)).toThrow(/Invalid worktree slug/i)
    }
  })

  it('creates isolated worktrees concurrently with node_modules symlink sharing, auto-cleans read-only worktrees, and preserves dirty/committed worktrees', async () => {
    const { repoDir, worktreesRoot } = initGitRepo()
    // Create a fake node_modules directory in the main repo (even without .gitignore!)
    mkdirSync(join(repoDir, 'node_modules', 'fake-pkg'), { recursive: true })
    writeFileSync(join(repoDir, 'node_modules', 'fake-pkg', 'index.js'), 'module.exports = 42\n')

    const manager = new WorktreeManager({ worktreesRoot })

    // Spawn 3 isolated worktrees concurrently:
    // - wtClean: read-only explorer (zero edits) -> should auto-remove on convergence
    // - wtDirty: modifies app.ts + adds new.ts without committing -> preserved
    // - wtCommitted: commits a different change to app.ts -> preserved
    const [wtClean, wtDirty, wtCommitted] = await Promise.all([
      manager.createIsolatedWorktree(repoDir, 'explorer-clean'),
      createIsolatedWorktree(repoDir, 'worker-dirty', { worktreesRoot }),
      createIsolatedWorktree(repoDir, 'worker-committed', { worktreesRoot }),
    ])

    expect(wtClean.baseSha).toMatch(/^[0-9a-f]{40}$/)
    expect(wtClean.branchName).toBe('flux/worktree-explorer-clean')
    expect(wtDirty.branchName).toBe('flux/worktree-worker-dirty')
    expect(wtCommitted.branchName).toBe('flux/worktree-worker-committed')
    expect(
      execFileSync('git', ['rev-parse', '--verify', `refs/heads/${wtClean.branchName}`], { cwd: repoDir, encoding: 'utf8' }).trim(),
    ).toBe(wtClean.baseSha)
    expect(wtClean.sharedSymlinks).toContain('node_modules')
    expect(lstatSync(join(wtClean.worktreePath, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(wtClean.worktreePath, 'node_modules', 'fake-pkg', 'index.js'), 'utf8')).toContain('42')

    // Concurrent conflicting edits in wtDirty and wtCommitted do NOT pollute repoDir or collide
    writeFileSync(join(wtDirty.worktreePath, 'app.ts'), 'export const version = 2 // dirty worker\n', 'utf8')
    writeFileSync(join(wtDirty.worktreePath, 'extra.ts'), 'export const extra = true\n', 'utf8')

    writeFileSync(join(wtCommitted.worktreePath, 'app.ts'), 'export const version = 3 // committed worker\n', 'utf8')
    execFileSync('git', ['add', 'app.ts'], { cwd: wtCommitted.worktreePath })
    execFileSync('git', ['commit', '-m', 'worker commit'], {
      cwd: wtCommitted.worktreePath,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Worker',
        GIT_AUTHOR_EMAIL: 'worker@fluxos.local',
        GIT_COMMITTER_NAME: 'Worker',
        GIT_COMMITTER_EMAIL: 'worker@fluxos.local',
      },
    })

    // Verify original repo working tree is 100% untouched
    expect(readFileSync(join(repoDir, 'app.ts'), 'utf8')).toBe('export const version = 1\n')

    // 1. Clean worktree status & auto-removal (without deleting main repo's node_modules!)
    const cleanInspect = await inspectWorktreeStatus(wtClean)
    expect(cleanInspect.clean).toBe(true)
    expect(cleanInspect.changedFiles).toEqual([])

    const cleanResult = await cleanupOrPreserveWorktree(wtClean)
    expect(cleanResult.action).toBe('cleaned')
    expect(existsSync(wtClean.worktreePath)).toBe(false)
    expect(existsSync(join(repoDir, 'node_modules', 'fake-pkg', 'index.js'))).toBe(true)
    // Clean worktree removal also deletes the temporary local branch
    expect(() =>
      execFileSync('git', ['rev-parse', '--verify', `refs/heads/${wtClean.branchName}`], { cwd: repoDir, stdio: 'pipe' }),
    ).toThrow()

    // 2. Dirty uncommitted worktree is preserved with structured receipt & real local branch
    const dirtyResult = await cleanupOrPreserveWorktree(wtDirty)
    expect(dirtyResult.action).toBe('preserved')
    expect(dirtyResult.clean).toBe(false)
    expect(dirtyResult.changedFiles).toEqual(['app.ts', 'extra.ts'])
    expect(dirtyResult.diffStat).toContain('app.ts')
    expect(dirtyResult.diffStat).toContain('extra.ts')
    expect(existsSync(wtDirty.worktreePath)).toBe(true)
    expect(
      execFileSync('git', ['rev-parse', '--verify', `refs/heads/${wtDirty.branchName}`], { cwd: repoDir, encoding: 'utf8' }).trim(),
    ).toBe(wtDirty.baseSha)

    // 3. Committed worktree ahead of baseSha is preserved with headSha != baseSha and real branch at headSha
    const committedResult = await cleanupOrPreserveWorktree(wtCommitted)
    expect(committedResult.action).toBe('preserved')
    expect(committedResult.clean).toBe(false)
    expect(committedResult.headSha).not.toBe(committedResult.baseSha)
    expect(committedResult.changedFiles).toEqual(['app.ts'])
    expect(committedResult.diffStat).toContain('app.ts')
    expect(existsSync(wtCommitted.worktreePath)).toBe(true)
    expect(
      execFileSync('git', ['rev-parse', '--verify', `refs/heads/${wtCommitted.branchName}`], { cwd: repoDir, encoding: 'utf8' }).trim(),
    ).toBe(committedResult.headSha)
  })

  it('integrates non-conflicting worktree changes via 3-way apply and safely aborts on conflicts without polluting repoRoot', async () => {
    const { repoDir, worktreesRoot } = initGitRepo()
    // Seed multi-line file + injected node_modules without .gitignore
    const initialLines = Array.from({ length: 15 }, (_, idx) => `export const line${idx + 1} = ${idx + 1}`).join('\n') + '\n'
    writeFileSync(join(repoDir, 'app.ts'), initialLines, 'utf8')
    execFileSync('git', ['add', 'app.ts'], {
      cwd: repoDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'FluxTest',
        GIT_AUTHOR_EMAIL: 'test@fluxos.local',
        GIT_COMMITTER_NAME: 'FluxTest',
        GIT_COMMITTER_EMAIL: 'test@fluxos.local',
      },
    })
    execFileSync('git', ['commit', '-q', '-m', 'multi-line app.ts'], {
      cwd: repoDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'FluxTest',
        GIT_AUTHOR_EMAIL: 'test@fluxos.local',
        GIT_COMMITTER_NAME: 'FluxTest',
        GIT_COMMITTER_EMAIL: 'test@fluxos.local',
      },
    })
    mkdirSync(join(repoDir, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(repoDir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')

    const manager = new WorktreeManager({ worktreesRoot })
    const [wtEmpty, wtAlpha, wtBeta, wtConflict] = await Promise.all([
      manager.createIsolatedWorktree(repoDir, 'empty-worker'),
      manager.createIsolatedWorktree(repoDir, 'alpha-worker'),
      manager.createIsolatedWorktree(repoDir, 'beta-worker'),
      manager.createIsolatedWorktree(repoDir, 'conflict-worker'),
    ])

    // 1. Empty worktree returns { integrated: false, empty: true, changedFiles: [] }
    const emptyRes = await integrateWorktreeChanges({
      repoRoot: repoDir,
      worktreePath: wtEmpty.worktreePath,
      baseSha: wtEmpty.baseSha,
    })
    expect(emptyRes).toEqual({ integrated: false, empty: true, changedFiles: [] })

    // 2. Alpha modifies line 1 of app.ts + adds alpha.ts (uncommitted)
    const alphaLines = initialLines.replace('export const line1 = 1', 'export const line1 = 101')
    writeFileSync(join(wtAlpha.worktreePath, 'app.ts'), alphaLines, 'utf8')
    writeFileSync(join(wtAlpha.worktreePath, 'alpha.ts'), 'export const alpha = "ok"\n', 'utf8')

    // 3. Beta modifies line 15 of app.ts + adds beta.ts (disjoint hunk + new file!)
    const betaLines = initialLines.replace('export const line15 = 15', 'export const line15 = 1500')
    writeFileSync(join(wtBeta.worktreePath, 'app.ts'), betaLines, 'utf8')
    writeFileSync(join(wtBeta.worktreePath, 'beta.ts'), 'export const beta = "ok"\n', 'utf8')

    // 4. Conflict worker also modifies line 1 of app.ts differently
    const conflictLines = initialLines.replace('export const line1 = 1', 'export const line1 = 999')
    writeFileSync(join(wtConflict.worktreePath, 'app.ts'), conflictLines, 'utf8')

    const alphaRes = await manager.integrateWorktreeChanges({
      repoRoot: repoDir,
      worktreePath: wtAlpha.worktreePath,
      baseSha: wtAlpha.baseSha,
    })
    expect(alphaRes).toEqual({
      integrated: true,
      empty: false,
      changedFiles: ['alpha.ts', 'app.ts'],
    })
    // Branch flux/worktree-alpha-worker holds the real worker commit ahead of baseSha
    const alphaHead = execFileSync('git', ['rev-parse', `refs/heads/${wtAlpha.branchName}`], { cwd: repoDir, encoding: 'utf8' }).trim()
    expect(alphaHead).not.toBe(wtAlpha.baseSha)

    const betaRes = await manager.integrateWorktreeChanges({
      repoRoot: repoDir,
      worktreePath: wtBeta.worktreePath,
      baseSha: wtBeta.baseSha,
    })
    expect(betaRes).toEqual({
      integrated: true,
      empty: false,
      changedFiles: ['app.ts', 'beta.ts'],
    })

    // Both disjoint edits to app.ts AND both new files landed cleanly in repoDir!
    const mergedApp = readFileSync(join(repoDir, 'app.ts'), 'utf8')
    expect(mergedApp).toContain('export const line1 = 101')
    expect(mergedApp).toContain('export const line15 = 1500')
    expect(readFileSync(join(repoDir, 'alpha.ts'), 'utf8')).toBe('export const alpha = "ok"\n')
    expect(readFileSync(join(repoDir, 'beta.ts'), 'utf8')).toBe('export const beta = "ok"\n')

    // Conflicting worker is rejected without writing conflict markers into repoDir
    const conflictRes = await manager.integrateWorktreeChanges({
      repoRoot: repoDir,
      worktreePath: wtConflict.worktreePath,
      baseSha: wtConflict.baseSha,
    })
    expect(conflictRes.integrated).toBe(false)
    expect(conflictRes.empty).toBe(false)
    expect(conflictRes.changedFiles).toEqual(['app.ts'])
    expect(conflictRes.conflict).toBeTruthy()
    expect(readFileSync(join(repoDir, 'app.ts'), 'utf8')).toBe(mergedApp)
    expect(readFileSync(join(repoDir, 'app.ts'), 'utf8')).not.toContain('<<<<<<<')
    // Conflicting branch & worktree remain preserved for parent inspection
    const conflictHead = execFileSync('git', ['rev-parse', `refs/heads/${wtConflict.branchName}`], { cwd: repoDir, encoding: 'utf8' }).trim()
    expect(conflictHead).not.toBe(wtConflict.baseSha)
  })
})
