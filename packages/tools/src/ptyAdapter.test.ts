import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ensureDarwinSpawnHelperExecutable,
  spawnPtyOrPipeProcess,
  type PtyProvider,
} from './ptyAdapter'

function makeTempDir(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
}

describe('ptyAdapter hardening (SPEC-24 §2.4)', () => {
  it.skipIf(process.platform === 'win32')('self-heals missing execute bit on darwin spawn-helper binaries including app.asar.unpacked siblings', () => {
    const root = makeTempDir('fluxos-pty-helper-')
    try {
      const asarNodePty = join(root, 'app.asar', 'node_modules', 'node-pty')
      const unpackedNodePty = join(root, 'app.asar.unpacked', 'node_modules', 'node-pty')
      const releaseHelper = join(asarNodePty, 'build', 'Release', 'spawn-helper')
      const prebuildHelper = join(unpackedNodePty, 'prebuilds', 'darwin-arm64', 'spawn-helper')

      mkdirSync(join(asarNodePty, 'build', 'Release'), { recursive: true })
      mkdirSync(join(unpackedNodePty, 'prebuilds', 'darwin-arm64'), { recursive: true })
      writeFileSync(releaseHelper, '#!/bin/sh\n', { mode: 0o644 })
      writeFileSync(prebuildHelper, '#!/bin/sh\n', { mode: 0o644 })
      chmodSync(releaseHelper, 0o644)
      chmodSync(prebuildHelper, 0o644)

      expect(statSync(releaseHelper).mode & 0o111).toBe(0)
      expect(statSync(prebuildHelper).mode & 0o111).toBe(0)

      // Non-darwin no-op
      expect(ensureDarwinSpawnHelperExecutable(asarNodePty, { platform: 'linux' })).toEqual([])
      expect(statSync(releaseHelper).mode & 0o111).toBe(0)

      // Different owner uid skipped safely
      expect(ensureDarwinSpawnHelperExecutable(asarNodePty, { platform: 'darwin', getuid: () => 999_999 })).toEqual([])
      expect(statSync(releaseHelper).mode & 0o111).toBe(0)

      // Current owner uid self-heals both Release and app.asar.unpacked prebuilds
      const currentUid = process.getuid ? process.getuid() : 0
      const repaired = ensureDarwinSpawnHelperExecutable(asarNodePty, {
        platform: 'darwin',
        getuid: () => currentUid,
      })
      expect(repaired).toEqual(expect.arrayContaining([releaseHelper, prebuildHelper]))
      expect(statSync(releaseHelper).mode & 0o111).toBe(0o111)
      expect(statSync(prebuildHelper).mode & 0o111).toBe(0o111)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('uses PtyProvider when preferPty is true and falls back cleanly to pipe if provider throws or is null', async () => {
    const workspace = makeTempDir('fluxos-pty-fallback-')
    try {
      const brokenProvider: PtyProvider = {
        spawn() {
          throw new Error('posix_spawnp failed')
        },
      }
      const handle = spawnPtyOrPipeProcess(
        process.execPath,
        ['-e', 'process.stdout.write("pipe-fallback-ok")'],
        { cwd: workspace, preferPty: true, provider: brokenProvider },
      )
      expect(handle.tty).toBe(false)
      let out = ''
      handle.stdout.on('data', chunk => {
        out += chunk.toString()
      })
      await new Promise<void>(resolve => handle.once('close', () => resolve()))
      expect(out).toBe('pipe-fallback-ok')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})
