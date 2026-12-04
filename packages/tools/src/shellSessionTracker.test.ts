import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CapabilityBoundary } from './capabilityBoundary'
import {
  FLUX_CWD_ENV_VAR,
  FLUX_ENV_DUMP_VAR,
  formatCwdNotice,
  parseExportedEnvDump,
  ShellSessionTracker,
  wrapPosixCommandWithCwdTracker,
} from './shellSessionTracker'

function makeTempDir(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
}

describe('ShellSessionTracker', () => {
  it('tracks per-conversation cwd inside workspace and auto-resets if directory is deleted or escapes boundary', () => {
    const workspace = makeTempDir('fluxos-shell-tracker-ws-')
    const outside = makeTempDir('fluxos-shell-tracker-out-')
    try {
      const subA = join(workspace, 'packages', 'tools')
      const subB = join(workspace, 'packages', 'models')
      mkdirSync(subA, { recursive: true })
      mkdirSync(subB, { recursive: true })

      // Even under danger-full-access, session cwd persistence clamps to workspaceRoot
      const boundary = new CapabilityBoundary(workspace, 'danger-full-access')
      const tracker = new ShellSessionTracker(boundary)

      expect(tracker.getCwd('conv-1')).toBe(workspace)
      expect(tracker.getCwd('conv-2')).toBe(workspace)

      const upd1 = tracker.updateFromMarker('conv-1', `${subA}\n`)
      expect(upd1).toEqual({
        cwd: subA,
        previousCwd: workspace,
        changed: true,
        clampedToWorkspaceRoot: false,
      })
      // Isolated per conversation
      expect(tracker.getCwd('conv-1')).toBe(subA)
      expect(tracker.getCwd('conv-2')).toBe(workspace)

      // Default workspaceRoot or '.' passed without explicitCwd inherits tracked subA
      expect(tracker.resolveCommandCwd(workspace, { sessionId: 'conv-1' })).toBe(subA)
      expect(tracker.resolveCommandCwd('.', { sessionId: 'conv-1' })).toBe(subA)
      expect(tracker.formatCwdNotice('conv-1')).toBe('[cwd: packages/tools]')
      expect(tracker.formatCwdNotice('conv-2')).toBe('')

      // Explicit override to subB uses subB
      expect(tracker.resolveCommandCwd(subB, { sessionId: 'conv-1' })).toBe(subB)

      // Explicit reset to '.' with explicitCwd: true resets tracked session cwd back to workspaceRoot
      expect(tracker.resolveCommandCwd('.', { sessionId: 'conv-1', explicitCwd: true })).toBe(workspace)
      expect(tracker.getCwd('conv-1')).toBe(workspace)
      expect(tracker.formatCwdNotice('conv-1')).toBe('')

      // Move back to subA, then reset via absolute workspaceRoot (both 2-arg and 3-arg call forms)
      tracker.updateFromMarker('conv-1', subA)
      expect(tracker.formatCwdNotice('conv-1')).toBe('[cwd: packages/tools]')
      expect(tracker.resolveCommandCwd(workspace, { sessionId: 'conv-1', explicitCwd: true })).toBe(workspace)
      expect(tracker.getCwd('conv-1')).toBe(workspace)

      tracker.updateFromMarker('conv-1', subA)
      expect(tracker.resolveCommandCwd('conv-1', '.', { explicitCwd: true })).toBe(workspace)
      expect(tracker.getCwd('conv-1')).toBe(workspace)
      expect(tracker.formatCwdNotice('conv-1')).toBe('')

      // Escaping outside workspace clamps back to workspaceRoot
      const escaped = tracker.updateFromMarker('conv-1', outside)
      expect(escaped.cwd).toBe(workspace)
      expect(escaped.clampedToWorkspaceRoot).toBe(true)
      expect(tracker.getCwd('conv-1')).toBe(workspace)

      // Move into subA, then delete subA from disk -> auto-resets to workspaceRoot!
      tracker.updateFromMarker('conv-1', subA)
      expect(tracker.getCwd('conv-1')).toBe(subA)
      rmSync(subA, { recursive: true, force: true })
      expect(tracker.getCwd('conv-1')).toBe(workspace)

      // Symlink pointing outside workspace clamps back to workspaceRoot
      const linkDir = join(workspace, 'evil-dir-link')
      symlinkSync(outside, linkDir, 'dir')
      const strictBoundary = new CapabilityBoundary(workspace, 'workspace-write')
      tracker.setCapabilityBoundary(strictBoundary)
      const linkUpdate = tracker.updateFromMarker('conv-1', linkDir)
      expect(linkUpdate.cwd).toBe(workspace)
      expect(linkUpdate.clampedToWorkspaceRoot).toBe(true)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('parses zsh/bash/sh export -p and env -0 dumps and filters dangerous, secret, and out-of-bounds env vars', () => {
    const workspace = makeTempDir('fluxos-env-tracker-ws-')
    const outside = makeTempDir('fluxos-env-tracker-out-')
    try {
      const venvDir = join(workspace, '.venv')
      const venvBin = join(venvDir, 'bin')
      const srcDir = join(workspace, 'src')
      mkdirSync(venvBin, { recursive: true })
      mkdirSync(srcDir, { recursive: true })

      const parsedZsh = parseExportedEnvDump([
        'export SIMPLE=flux42',
        "export QUOTED='it'\\''s \"quoted\"'",
        "export MULTI=$'line1\\nline2'",
        'declare -x BASH_STYLE="hello \\"world\\""',
      ].join('\n'))
      expect(parsedZsh).toEqual({
        SIMPLE: 'flux42',
        QUOTED: 'it\'s "quoted"',
        MULTI: 'line1\nline2',
        BASH_STYLE: 'hello "world"',
      })

      const parsedNul = parseExportedEnvDump('A=1\0B=two=2\0')
      expect(parsedNul).toEqual({ A: '1', B: 'two=2' })

      const boundary = new CapabilityBoundary(workspace, 'workspace-write')
      const tracker = new ShellSessionTracker(boundary)

      const preEnv = {
        PATH: '/usr/bin:/bin',
        EXISTING_VAR: 'same',
        TO_BE_UNSET: 'old',
      }
      tracker.updateEnvFromMarker('s1', 'TO_BE_UNSET=old\0', {})
      expect(tracker.getExportedEnv('s1')).toEqual({ TO_BE_UNSET: 'old' })

      const postDump = [
        `PATH=${venvBin}:/usr/bin:/bin`,
        `VIRTUAL_ENV=${venvDir}`,
        `PYTHONPATH=${srcDir}`,
        'EXISTING_VAR=same',
        'MY_BUILD_TAG=flux42',
        'RUSTFLAGS=-Dwarnings',
        'GOOS=linux',
        'GOARCH=arm64',
        'NODE_ENV=test',
        'LD_PRELOAD=/tmp/evil.so',
        'DYLD_INSERT_LIBRARIES=/tmp/evil.dylib',
        'NODE_OPTIONS=--require /tmp/evil.js',
        'BASH_ENV=/tmp/evil.sh',
        'ZDOTDIR=/tmp/zdot',
        'OPENAI_API_KEY=sk-secret',
        'FLUXAGENT_API_KEY=flux-secret',
        'FLUX_INTERNAL=1',
        'HTTP_PROXY=http://127.0.0.1:8080',
        '',
      ].join('\0')

      const delta = tracker.updateEnvFromMarker('s1', postDump, preEnv, { postCwd: workspace })
      expect(delta.removed).toEqual(['TO_BE_UNSET'])
      expect(delta.exportedEnv).toEqual({
        PATH: `${venvBin}:/usr/bin:/bin`,
        VIRTUAL_ENV: venvDir,
        PYTHONPATH: srcDir,
        MY_BUILD_TAG: 'flux42',
        RUSTFLAGS: '-Dwarnings',
        GOOS: 'linux',
        GOARCH: 'arm64',
        NODE_ENV: 'test',
      })
      expect(delta.rejected).toEqual(expect.arrayContaining([
        'LD_PRELOAD',
        'DYLD_INSERT_LIBRARIES',
        'NODE_OPTIONS',
        'BASH_ENV',
        'ZDOTDIR',
        'OPENAI_API_KEY',
        'FLUXAGENT_API_KEY',
        'FLUX_INTERNAL',
        'HTTP_PROXY',
      ]))

      // Reject relative PATH hijacking and out-of-workspace PYTHONPATH
      const badDelta = tracker.updateEnvFromMarker(
        's2',
        `PATH=./evil:/usr/bin\0PYTHONPATH=${outside}\0`,
        { PATH: '/usr/bin' },
        { postCwd: workspace },
      )
      expect(badDelta.exportedEnv).toEqual({})
      expect(badDelta.rejected).toEqual(expect.arrayContaining(['PATH', 'PYTHONPATH']))

      expect(formatCwdNotice(workspace, srcDir, workspace)).toBe('[cwd: src]')
      expect(formatCwdNotice(srcDir, srcDir, workspace)).toBe('')
      expect(tracker.formatCwdNotice(workspace, srcDir)).toBe('[cwd: src]')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('preserves user EXIT traps and exit codes while capturing cwd and exported env in zsh and bash', () => {
    const workspace = makeTempDir('fluxos-trap-safe-')
    try {
      const subDir = join(workspace, 'subdir')
      mkdirSync(subDir, { recursive: true })
      const shells = ['/bin/zsh', '/bin/bash'].filter(sh => existsSync(sh))

      for (const sh of shells) {
        const cwdFile = join(workspace, `cwd-${sh.replace(/\//g, '_')}`)
        const envFile = join(workspace, `env-${sh.replace(/\//g, '_')}`)
        const wrapped = wrapPosixCommandWithCwdTracker(
          `trap 'printf "USER_TRAP_OK"; export TRAP_TAG=preserved' EXIT\ncd "${subDir}"\nexport MY_TAG=flux99\nexit 7`,
        )
        const flags = sh.endsWith('zsh') ? ['--no-rcs', '-c', wrapped] : ['--noprofile', '--norc', '-c', wrapped]
        let stdout = ''
        let status = 0
        try {
          stdout = execFileSync(sh, flags, {
            cwd: workspace,
            env: {
              ...process.env,
              [FLUX_CWD_ENV_VAR]: cwdFile,
              [FLUX_ENV_DUMP_VAR]: envFile,
            },
            encoding: 'utf8',
          })
        } catch (err: any) {
          status = err.status
          stdout = String(err.stdout || '')
        }

        expect(status).toBe(7)
        expect(stdout).toBe('USER_TRAP_OK')
        expect(readFileSync(cwdFile, 'utf8').trim()).toBe(subDir)
        const parsed = parseExportedEnvDump(readFileSync(envFile, 'utf8'))
        expect(parsed.MY_TAG).toBe('flux99')
        expect(parsed.TRAP_TAG).toBe('preserved')
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})
