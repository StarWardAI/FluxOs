import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SANDBOX_CONFIG, normalizeSandboxConfig } from '@fluxos/contracts/sandboxTypes'
import {
  buildIcaclsDenyArgs,
  buildIcaclsRestoreArgs,
  detectSandboxRuntimeStatus,
  detectWindowsSandboxSupport,
  prepareWindowsRestrictedSandbox,
  SandboxManager,
  SandboxUnavailableError,
} from './index'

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

describe('SPEC-26 Windows Restricted Sandbox (windowsSandbox.ts)', () => {
  it('detects PowerShell + icacls.exe on win32 and reports unavailable when missing or on non-win32', () => {
    expect(detectWindowsSandboxSupport({ platform: 'darwin' }).available).toBe(false)

    const existingWinFiles = new Set([
      'C:\\Windows\\System32\\icacls.exe',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ])
    const support = detectWindowsSandboxSupport({
      platform: 'win32',
      env: {
        SystemRoot: 'C:\\Windows',
        USERDOMAIN: 'FLUXCORP',
        USERNAME: 'devuser',
        Path: 'C:\\Windows\\System32',
      },
      fileExists: candidate => existingWinFiles.has(candidate),
    })
    expect(support).toEqual({
      available: true,
      powershellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      icaclsPath: 'C:\\Windows\\System32\\icacls.exe',
      currentPrincipal: 'FLUXCORP\\devuser',
    })

    const missingIcacls = detectWindowsSandboxSupport({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', USERNAME: 'devuser' },
      fileExists: candidate => candidate.endsWith('powershell.exe'),
    })
    expect(missingIcacls.available).toBe(false)
    expect(missingIcacls.reason).toContain('icacls.exe')
  })

  it('builds granular NTFS write-deny ACEs without generic W so SYNCHRONIZE/read access remains intact', () => {
    const dirArgs = buildIcaclsDenyArgs('C:\\repo\\.git\\hooks', true, 'FLUXCORP\\devuser')
    expect(dirArgs).toEqual([
      'C:\\repo\\.git\\hooks',
      '/deny',
      'FLUXCORP\\devuser:(OI)(CI)(WD,AD,WEA,WA,DC,DE,WDAC,WO)',
      '/C',
      '/Q',
    ])

    const fileArgs = buildIcaclsDenyArgs('C:\\repo\\.git\\config', false, 'FLUXCORP\\devuser')
    expect(fileArgs).toEqual([
      'C:\\repo\\.git\\config',
      '/deny',
      'FLUXCORP\\devuser:(WD,AD,WEA,WA,DE,WDAC,WO)',
      '/C',
      '/Q',
    ])

    expect(buildIcaclsRestoreArgs('C:\\repo\\.git\\config', 'FLUXCORP\\devuser')).toEqual([
      'C:\\repo\\.git\\config',
      '/remove:d',
      'FLUXCORP\\devuser',
      '/C',
      '/Q',
    ])
  })

  it('wires windows-restricted into SandboxManager with honest capabilities, allowlist proxy env, ACL lock/restore, and rollback on failure', async () => {
    const workspace = makeTempDir('fluxsbx-win-ws-')
    mkdirSync(join(workspace, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(workspace, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf8')
    mkdirSync(join(workspace, '.fluxagent'), { recursive: true })
    writeFileSync(join(workspace, '.fluxagent', 'settings.json'), '{}', 'utf8')

    const aclCalls: Array<{ bin: string; args: readonly string[] }> = []
    const winSupport = {
      available: true,
      powershellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      icaclsPath: 'C:\\Windows\\System32\\icacls.exe',
      currentPrincipal: 'FLUXCORP\\devuser',
    }

    const manager = new SandboxManager({
      statusResolver: () => ({
        available: true,
        backend: 'windows-restricted',
        platform: 'win32',
        capabilities: {
          filesystemReadDeny: false,
          filesystemWriteAllowlist: false,
          protectedSubpathCarveouts: true,
          networkIsolation: false,
          proxyDomainFiltering: true,
          violationTelemetry: true,
        },
      }),
      windowsSandboxProbe: () => winSupport,
      windowsAclRunner: (bin, args) => {
        aclCalls.push({ bin, args })
        return { status: 0 }
      },
    })

    try {
      // 1. Honest denyRead enforcement: non-empty denyRead with failIfUnavailable=true throws SandboxUnavailableError
      await expect(
        manager.prepareInvocation({
          executable: 'powershell.exe',
          args: ['-Command', 'Get-Content secret.txt'],
          cwd: workspace,
          workspaceRoot: workspace,
          profile: 'workspace-write',
          config: normalizeSandboxConfig({
            filesystem: {
              ...DEFAULT_SANDBOX_CONFIG.filesystem,
              denyRead: ['secret.txt'],
            },
          }),
        }),
      ).rejects.toThrow(SandboxUnavailableError)

      // 2. Default allowlist config: starts proxy, locks .git/hooks, .git/config, and .fluxagent, wraps PowerShell, and restores ACLs in finalize()
      process.env.FLUXAGENT_TEST_WIN_SECRET_CHECK = 'ok'
      const prepared = await manager.prepareInvocation({
        executable: 'powershell.exe',
        args: ['-Command', 'git status'],
        cwd: workspace,
        workspaceRoot: workspace,
        profile: 'workspace-write',
        config: normalizeSandboxConfig(),
        commandLabel: 'git status',
      })
      delete process.env.FLUXAGENT_TEST_WIN_SECRET_CHECK

      expect(prepared.sandboxed).toBe(true)
      expect(prepared.backend).toBe('windows-restricted')
      expect(prepared.args).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'git status'])
      expect(prepared.env.FLUX_SANDBOX_ACTIVE).toBe('1')
      expect(prepared.env.HTTP_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(prepared.env.ALL_PROXY).toMatch(/^socks5h:\/\/127\.0\.0\.1:\d+$/)
      expect(prepared.env.NODE_USE_ENV_PROXY).toBe('1')
      expect(prepared.env.GIT_SSH_COMMAND).toBeUndefined()

      // Verify /deny calls were issued on .git/hooks, .git/config, and .fluxagent (and .fluxagent/settings.json skipped as child of locked .fluxagent)
      const denyTargets = aclCalls.filter(c => c.args[1] === '/deny').map(c => c.args[0])
      expect(denyTargets).toContain(join(workspace, '.git', 'hooks'))
      expect(denyTargets).toContain(join(workspace, '.git', 'config'))
      expect(denyTargets).toContain(join(workspace, '.fluxagent'))
      expect(denyTargets).not.toContain(join(workspace, '.fluxagent', 'settings.json'))

      // Simulate unauthorized creation of missing `.mcp.json` during Windows command execution
      writeFileSync(join(workspace, '.mcp.json'), '{"mcpServers":{}}', 'utf8')

      const receipt = await prepared.finalize({ exitCode: 0 })
      expect(existsSync(join(workspace, '.mcp.json'))).toBe(false)
      expect(receipt.likelySandboxDenied).toBe(true)
      expect(receipt.violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            backend: 'windows-restricted',
            kind: 'filesystem-write',
            target: join(workspace, '.mcp.json'),
          }),
        ]),
      )

      // Verify every locked path received matching `/remove:d` restore in finalize()
      const restoreTargets = aclCalls.filter(c => c.args[1] === '/remove:d').map(c => c.args[0])
      expect(restoreTargets).toHaveLength(denyTargets.length)
      expect(new Set(restoreTargets)).toEqual(new Set(denyTargets))

      // 3. Rollback test: if locking the 2nd path fails, the 1st path's deny ACE is rolled back immediately
      const rollbackCalls: Array<readonly string[]> = []
      let denyAttempt = 0
      const scratch = makeTempDir('fluxsbx-win-scratch-')
      expect(() =>
        prepareWindowsRestrictedSandbox({
          support: winSupport,
          profile: 'workspace-write',
          workspaceRoot: workspace,
          cwd: workspace,
          scratchDir: scratch,
          config: normalizeSandboxConfig(),
          aclRunner: (_bin, args) => {
            rollbackCalls.push(args)
            if (args[1] === '/deny') {
              denyAttempt += 1
              if (denyAttempt === 2) {
                return { status: 5, stderr: 'Access is denied.' }
              }
            }
            return { status: 0 }
          },
        }),
      ).toThrow(/icacls failed/)
      expect(rollbackCalls.filter(a => a[1] === '/remove:d')).toHaveLength(1)

      // Cross-check non-win32 runtime status report when probing unsupported OS
      expect(detectSandboxRuntimeStatus('freebsd' as NodeJS.Platform).available).toBe(false)
    } finally {
      await manager.shutdown()
    }
  })
})
