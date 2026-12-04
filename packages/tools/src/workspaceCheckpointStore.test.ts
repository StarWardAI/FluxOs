import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkspaceCheckpointStore } from './workspaceCheckpointStore'

const cleanupDirs: string[] = []
afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('WorkspaceCheckpointStore (Zero-Intrusion Shadow Git)', () => {
  it('captures, diffs, and atomically restores modified, deleted, and newly created files without creating .git in workspace', async () => {
    const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), 'fluxos-ckpt-ws-')))
    const ckptRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'fluxos-ckpt-store-')))
    cleanupDirs.push(workspace, ckptRoot)

    mkdirSync(join(workspace, 'src'), { recursive: true })
    writeFileSync(join(workspace, 'src', 'app.ts'), 'export const version = 1\n')
    writeFileSync(join(workspace, 'src', 'keepOrDelete.ts'), 'export const alive = true\n')

    const store = new WorkspaceCheckpointStore(workspace, ckptRoot)
    const snap = await store.captureCheckpoint()
    expect(snap).not.toBeNull()
    expect(existsSync(join(workspace, '.git'))).toBe(false)

    // Mutate workspace (modify app.ts, delete keepOrDelete.ts, add extra.ts via shell-like write)
    writeFileSync(join(workspace, 'src', 'app.ts'), 'export const version = 2\nexport const broken = true\n')
    unlinkSync(join(workspace, 'src', 'keepOrDelete.ts'))
    writeFileSync(join(workspace, 'src', 'generated.ts'), 'export const generated = 99\n')

    const diff = store.diffTreesSync(snap!.treeHash)
    expect(diff).not.toBeNull()
    expect(diff!.modifiedPaths).toEqual(['src/app.ts'])
    expect(diff!.deletedPaths).toEqual(['src/keepOrDelete.ts'])
    expect(diff!.addedPaths).toEqual(['src/generated.ts'])
    expect(diff!.insertions).toBeGreaterThanOrEqual(2)

    const restored = store.restoreCheckpointSync(snap!.treeHash)
    expect(restored).not.toBeNull()
    expect(restored!.skippedFiles).toEqual([])
    expect(readFileSync(join(workspace, 'src', 'app.ts'), 'utf8')).toBe('export const version = 1\n')
    expect(readFileSync(join(workspace, 'src', 'keepOrDelete.ts'), 'utf8')).toBe('export const alive = true\n')
    expect(existsSync(join(workspace, 'src', 'generated.ts'))).toBe(false)
    expect(existsSync(join(workspace, '.git'))).toBe(false)
  })
})
