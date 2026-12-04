import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getFastShellExecutionArgs, ShellSnapshotManager } from './shellSnapshot'

function makeTempHome(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
}

describe('ShellSnapshotManager (SPEC-24 §2.2)', () => {
  it(' builds fast non-login shell args when snapshot is available and falls back to -lc otherwise', () => {
    expect(getFastShellExecutionArgs('/bin/zsh', 'echo hi', true, 'darwin')).toEqual({
      shell: '/bin/zsh',
      shellArgs: ['--no-rcs', '-c', 'echo hi'],
    })
    expect(getFastShellExecutionArgs('/bin/bash', 'echo hi', true, 'linux')).toEqual({
      shell: '/bin/bash',
      shellArgs: ['--noprofile', '--norc', '-c', 'echo hi'],
    })
    expect(getFastShellExecutionArgs('/bin/sh', 'echo hi', true, 'linux')).toEqual({
      shell: '/bin/sh',
      shellArgs: ['-c', 'echo hi'],
    })
    expect(getFastShellExecutionArgs('/bin/zsh', 'echo hi', false, 'darwin')).toEqual({
      shell: '/bin/zsh',
      shellArgs: ['-lc', 'echo hi'],
    })
  })

  it.skipIf(process.platform === 'win32')('captures login + interactive toolchain env once per (shellPath, homeDir), ignores banner chatter, and scrubs secrets', async () => {
    const home = makeTempHome('fluxos-snap-home-')
    const countFile = join(home, 'rc-invocations.log')
    try {
      const rcBody = [
        `echo "banner before snapshot"`,
        `echo "invoked" >> "${countFile}"`,
        `read -r maybe_prompt || true`,
        `export NVM_DIR="${home}/.nvm"`,
        `export CARGO_HOME="${home}/.cargo"`,
        `export PATH="${home}/.cargo/bin:${home}/.nvm/bin:$PATH"`,
        `export OPENAI_API_KEY="sk-should-be-scrubbed"`,
        `export FLUXAGENT_API_KEY="flux-secret-should-be-scrubbed"`,
      ].join('\n')
      writeFileSync(join(home, '.zshrc'), rcBody, 'utf8')
      writeFileSync(join(home, '.bashrc'), rcBody, 'utf8')

      const shell = process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
      const manager = new ShellSnapshotManager({
        timeoutMs: 5_000,
        baseEnv: {
          ...process.env,
          HOME: home,
          ANTHROPIC_API_KEY: 'sk-ant-host-secret',
          ELECTRON_RUN_AS_NODE: '1',
        },
      })

      const [snap1, snap2, snap3] = await Promise.all([
        manager.getSnapshot(shell, home),
        manager.getSnapshot(shell, home),
        manager.getSnapshot(shell, home),
      ])
      const snap4 = await manager.getSnapshot(shell, home)

      expect(snap1).toBe(snap2)
      expect(snap1).toBe(snap3)
      expect(snap1).toBe(snap4)
      expect(snap1.fromFallback).toBe(false)
      expect(snap1.env.NVM_DIR).toBe(`${home}/.nvm`)
      expect(snap1.env.CARGO_HOME).toBe(`${home}/.cargo`)
      expect(snap1.env.PATH).toContain(`${home}/.cargo/bin`)
      expect(snap1.env.OPENAI_API_KEY).toBeUndefined()
      expect(snap1.env.FLUXAGENT_API_KEY).toBeUndefined()
      expect(snap1.env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(snap1.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
      expect(snap1.env.PWD).toBeUndefined()

      const invocations = readFileSync(countFile, 'utf8').trim().split('\n')
      expect(invocations).toHaveLength(1)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('falls back cleanly without failing when shell rc hangs past timeout', async () => {
    const home = makeTempHome('fluxos-snap-hang-')
    const pidFile = join(home, 'hung-child.pid')
    try {
      const hungRc = `sleep 30 &\necho $! > "${pidFile}"\nwait\n`
      writeFileSync(join(home, '.zprofile'), hungRc, 'utf8')
      writeFileSync(join(home, '.bash_profile'), hungRc, 'utf8')

      const shell = process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
      const manager = new ShellSnapshotManager({
        timeoutMs: 350,
        baseEnv: {
          PATH: process.env.PATH,
          HOME: home,
          SAFE_BASE_VAR: 'preserved',
          OPENAI_API_KEY: 'sk-secret',
        },
      })

      const started = Date.now()
      const snap = await manager.getSnapshot(shell, home)
      const elapsed = Date.now() - started

      expect(snap.fromFallback).toBe(true)
      expect(elapsed).toBeLessThan(3_000)
      expect(snap.env.SAFE_BASE_VAR).toBe('preserved')
      expect(snap.env.OPENAI_API_KEY).toBeUndefined()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
