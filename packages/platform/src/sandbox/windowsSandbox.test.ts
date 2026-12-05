import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeSandboxConfig } from '@fluxos/contracts/sandboxTypes'
import {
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

describe('Windows Sandbox Support (windowsSandbox.ts)', () => {
  it('honestly reports Windows native process sandboxing as unavailable on win32 and non-win32', () => {
    const darwinSupport = detectWindowsSandboxSupport({ platform: 'darwin' })
    expect(darwinSupport.available).toBe(false)
    expect(darwinSupport.reason).toContain('darwin')

    const winSupport = detectWindowsSandboxSupport({
      platform: 'win32',
      env: {
        SystemRoot: 'C:\\Windows',
        USERDOMAIN: 'FLUXCORP',
        USERNAME: 'devuser',
        Path: 'C:\\Windows\\System32',
      },
      fileExists: () => true,
    })
    expect(winSupport.available).toBe(false)
    expect(winSupport.reason).toContain('Windows native process sandboxing is not supported')

    const runtimeStatus = detectSandboxRuntimeStatus('win32')
    expect(runtimeStatus.available).toBe(false)
    expect(runtimeStatus.backend).toBe('none')
    expect(runtimeStatus.capabilities).toEqual({
      filesystemReadDeny: false,
      filesystemWriteAllowlist: false,
      protectedSubpathCarveouts: false,
      networkIsolation: false,
      proxyDomainFiltering: false,
      violationTelemetry: false,
    })
  })

  it('never invokes aclRunner or mutates NTFS ACLs when prepareWindowsRestrictedSandbox is called', () => {
    const workspace = makeTempDir('fluxsbx-win-ws-')
    const scratch = makeTempDir('fluxsbx-win-scratch-')
    let aclCalled = false

    expect(() =>
      prepareWindowsRestrictedSandbox({
        support: { available: true },
        profile: 'workspace-write',
        workspaceRoot: workspace,
        cwd: workspace,
        scratchDir: scratch,
        config: normalizeSandboxConfig(),
        aclRunner: () => {
          aclCalled = true
          return { status: 0 }
        },
      }),
    ).toThrow(/not supported/i)

    expect(aclCalled).toBe(false)
  })

  it('throws SandboxUnavailableError in SandboxManager when failIfUnavailable is enabled on win32', async () => {
    const workspace = makeTempDir('fluxsbx-win-mgr-')
    const manager = new SandboxManager({
      statusResolver: () => detectSandboxRuntimeStatus('win32'),
    })

    try {
      await expect(
        manager.prepareInvocation({
          executable: 'powershell.exe',
          args: ['-Command', 'git status'],
          cwd: workspace,
          workspaceRoot: workspace,
          profile: 'workspace-write',
          config: normalizeSandboxConfig({ failIfUnavailable: true }),
        }),
      ).rejects.toThrow(SandboxUnavailableError)
    } finally {
      await manager.shutdown()
    }
  })
})
