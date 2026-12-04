import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SANDBOX_CONFIG } from '@fluxos/contracts/sandboxTypes'
import { configureActiveProfilePaths, getActiveProfilePaths } from '@fluxos/platform/profilePaths'
import { CapabilityBoundary, CapabilityViolationError } from './capabilityBoundary'
import { NodeToolExecutor } from './nodeToolExecutor'
import { PermissionPipeline } from './permissions'
import { getToolByName, validateToolArgs } from './toolRegistry'

function withDirectories(run: (workspace: string, outside: string) => void): void {
  const workspace = mkdtempSync(join(tmpdir(), 'fluxagent-capability-workspace-'))
  const outside = mkdtempSync(join(tmpdir(), 'fluxagent-capability-outside-'))
  try {
    run(workspace, outside)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
}

describe('CapabilityBoundary', () => {
  it('keeps workspace reads and writes inside the canonical root', () => withDirectories((workspace) => {
    const boundary = new CapabilityBoundary(workspace)

    expect(boundary.resolvePath('src/file.ts', 'read')).toBe(resolve(boundary.workspaceRoot, 'src/file.ts'))
    expect(boundary.resolvePath('src/file.ts', 'write')).toBe(resolve(boundary.workspaceRoot, 'src/file.ts'))
  }))

  it('blocks absolute and parent traversal escapes by default', () => withDirectories((workspace, outside) => {
    const boundary = new CapabilityBoundary(workspace)

    expect(() => boundary.resolvePath(join(outside, 'secret.txt'))).toThrow(CapabilityViolationError)
    expect(() => boundary.resolvePath(join('..', 'secret.txt'))).toThrow(CapabilityViolationError)
  }))

  it('blocks symlink and junction escapes for existing and missing targets', () => withDirectories((workspace, outside) => {
    writeFileSync(join(outside, 'secret.txt'), 'outside', 'utf-8')
    const linkPath = join(workspace, 'linked')
    const danglingFileLink = join(workspace, 'dangling-outside.txt')
    try {
      symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
      symlinkSync(join('..', '..', outside.split(/[\\/]/).pop()!, 'new-outside.txt'), danglingFileLink)
    } catch {
      return
    }

    const boundary = new CapabilityBoundary(workspace)
    expect(() => boundary.resolvePath(join(linkPath, 'secret.txt'))).toThrow(CapabilityViolationError)
    expect(() => boundary.resolvePath(join(linkPath, 'missing.txt'), 'write')).toThrow(CapabilityViolationError)
    expect(() => boundary.resolvePath(danglingFileLink, 'write')).toThrow(CapabilityViolationError)
  }))

  it('blocks direct file writes into .git metadata unless danger-full-access is enabled', () => withDirectories((workspace) => {
    const boundary = new CapabilityBoundary(workspace, 'workspace-write')
    expect(() => boundary.resolvePath('.git/config', 'write')).toThrow(CapabilityViolationError)
    expect(() => boundary.resolvePath('.git/hooks/pre-commit', 'write')).toThrow(CapabilityViolationError)
    expect(boundary.resolvePath('.git/config', 'read')).toBe(resolve(boundary.workspaceRoot, '.git/config'))
    expect(boundary.resolvePath('.github/workflows/ci.yml', 'write')).toBe(resolve(boundary.workspaceRoot, '.github/workflows/ci.yml'))
  }))

  it('blocks all writes in read-only mode and requires an active OS sandbox for commands', () => withDirectories((workspace) => {
    const boundary = new CapabilityBoundary(workspace, 'read-only')

    expect(() => boundary.resolvePath('new.txt', 'write')).toThrow(CapabilityViolationError)
    expect(() => boundary.assertCommandAllowed({ sandboxAvailable: false })).toThrow(CapabilityViolationError)
    expect(() => boundary.assertCommandAllowed({ sandboxEnabled: false })).toThrow(CapabilityViolationError)
    expect(boundary.assertCommandAllowed({ sandboxAvailable: true, sandboxEnabled: true })).toBe('sandboxed')
    expect(boundary.resolvePath('existing.txt', 'read')).toBe(resolve(boundary.workspaceRoot, 'existing.txt'))
  }))

  it('blocks protected agent config, shell rc, and NTFS ADS / 8.3 short-name bypasses', () => withDirectories((workspace) => {
    const boundary = new CapabilityBoundary(workspace, 'workspace-write')

    expect(() => boundary.resolvePath('.fluxagent/settings.json', 'write')).toThrow(CapabilityViolationError)
    expect(() => boundary.resolvePath('.fluxagent/agents/hijack.md', 'write')).toThrow(CapabilityViolationError)
    expect(() => boundary.resolvePath('.zshrc', 'write')).toThrow(CapabilityViolationError)
    expect(() => boundary.resolvePath('.mcp.json', 'write')).toThrow(CapabilityViolationError)
    expect(() => boundary.resolvePath('src/file.ts::$DATA', 'write')).toThrow(/Alternate data stream/i)
    expect(() => boundary.resolvePath('GIT~1/config', 'write')).toThrow(/8\.3 short path/i)
  }))

  it('allows external paths and commands only in danger-full-access mode', () => withDirectories((workspace, outside) => {
    const boundary = new CapabilityBoundary(workspace, 'danger-full-access')

    expect(boundary.resolvePath(join(outside, 'new.txt'), 'write')).toBe(resolve(new CapabilityBoundary(outside).workspaceRoot, 'new.txt'))
    expect(() => boundary.assertCommandAllowed()).not.toThrow()
  }))

  it('rejects cross-drive and UNC paths before filesystem access on Windows', () => {
    if (process.platform !== 'win32') return
    withDirectories((workspace) => {
      const boundary = new CapabilityBoundary(workspace)
      const alternateDrive = workspace[0].toUpperCase() === 'Z' ? 'Y' : 'Z'

      expect(() => boundary.resolvePath(`${alternateDrive}:\\external\\file.txt`)).toThrow(CapabilityViolationError)
      expect(() => boundary.resolvePath('\\\\invalid-host\\share\\file.txt')).toThrow(CapabilityViolationError)
    })
  })

  it('allows explicit unsandboxed approval and permissive user-disabled sandbox in workspace-write while preserving fail-closed invariants', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'fluxagent-cap-unsandboxed-'))
    try {
      const boundary = new CapabilityBoundary(workspace, 'workspace-write')
      // Without explicit unsandboxed approval, unavailable host sandbox blocks in workspace-write
      expect(() => boundary.assertCommandAllowed({ sandboxAvailable: false })).toThrow(CapabilityViolationError)
      // Explicit user-approved unsandboxed escalation passes in workspace-write
      expect(boundary.assertCommandAllowed({ sandboxAvailable: false, unsandboxed: true })).toBe('unsandboxed')

      // Read-only never permits unsandboxed execution
      const roBoundary = new CapabilityBoundary(workspace, 'read-only')
      expect(() => roBoundary.assertCommandAllowed({ sandboxAvailable: false, unsandboxed: true })).toThrow(CapabilityViolationError)

      // User explicitly disabling sandbox (`enabled: false, failIfUnavailable: false`) permits execution
      const permissiveDisabled = new CapabilityBoundary(workspace, 'workspace-write', {
        ...DEFAULT_SANDBOX_CONFIG,
        enabled: false,
        failIfUnavailable: false,
      })
      expect(permissiveDisabled.assertCommandAllowed()).toBe('unsandboxed')

      // Fail-closed when `failIfUnavailable: true` and sandbox is disabled without unsandboxed approval
      const strictDisabled = new CapabilityBoundary(workspace, 'workspace-write', {
        ...DEFAULT_SANDBOX_CONFIG,
        enabled: false,
        failIfUnavailable: true,
      })
      expect(() => strictDisabled.assertCommandAllowed()).toThrow(CapabilityViolationError)
      expect(() => strictDisabled.assertCommandAllowed()).toThrow(/failIfUnavailable=false/i)

      // SPEC-26 §2.4: When host lacks kernel sandbox (`sandboxAvailable: false`) and `failIfUnavailable: false` (with `denyRead: []`):
      // 1) `workspace-write` downgrades cleanly to `unsandboxed`
      const wsFallback = new CapabilityBoundary(workspace, 'workspace-write', {
        ...DEFAULT_SANDBOX_CONFIG,
        enabled: true,
        failIfUnavailable: false,
      })
      expect(wsFallback.assertCommandAllowed({ sandboxAvailable: false })).toBe('unsandboxed')

      // 2) `read-only` allows verified strictly read-only commands (`isStrictlyReadOnly: true` or AST-verified `command`) when `failIfUnavailable: false`, while still blocking mutating commands and `denyRead` rules!
      const roFallback = new CapabilityBoundary(workspace, 'read-only', {
        ...DEFAULT_SANDBOX_CONFIG,
        enabled: true,
        failIfUnavailable: false,
      })
      expect(roFallback.assertCommandAllowed({ sandboxAvailable: false, isStrictlyReadOnly: true })).toBe('unsandboxed')
      expect(roFallback.assertCommandAllowed({ sandboxAvailable: false, command: 'git status' })).toBe('unsandboxed')
      expect(() => roFallback.assertCommandAllowed({ sandboxAvailable: false, command: 'rm -rf dist' })).toThrow(CapabilityViolationError)

      const roWithDenyRead = new CapabilityBoundary(workspace, 'read-only', {
        ...DEFAULT_SANDBOX_CONFIG,
        enabled: true,
        failIfUnavailable: false,
        filesystem: {
          ...DEFAULT_SANDBOX_CONFIG.filesystem,
          denyRead: ['/secret'],
        },
      })
      expect(() => roWithDenyRead.assertCommandAllowed({ sandboxAvailable: false, isStrictlyReadOnly: true })).toThrow(CapabilityViolationError)

      // Background command entry forwards `options.unsandboxed` cleanly
      const executor = new NodeToolExecutor(workspace, {
        capabilityProfile: 'workspace-write',
        sandbox: { enabled: false, failIfUnavailable: true },
        ptyProvider: null,
      })
      const blockedBg = await executor.startBackgroundCommand('echo bg-blocked', workspace, undefined, true)
      expect(blockedBg.success).toBe(false)

      const allowedBg = await executor.startBackgroundCommand(
        'echo bg-ok',
        workspace,
        undefined,
        true,
        undefined,
        [0],
        undefined,
        { unsandboxed: true },
      )
      expect(allowedBg.success).toBe(true)
      await executor.ptyKillAll()

      // PermissionPipeline requires confirmation for non-readonly write_terminal when sandbox is inactive
      const pipeline = new PermissionPipeline('agent')
      expect(
        pipeline.check('write_terminal', { terminal_id: 't1', data: 'python3 run.py\n' }, { sandboxAvailable: false }).verdict,
      ).toBe('ask')
      expect(
        pipeline.check('write_terminal', { terminal_id: 't1', data: '\n' }, { sandboxAvailable: false }).verdict,
      ).toBe('allow')
      expect(
        pipeline.check('write_terminal', { terminal_id: 't1', data: 'y\n' }, { sandboxAvailable: true }).verdict,
      ).toBe('allow')

      // memoryMaintainContinuum prefers non-empty sessionTurns over internal activity turns
      const memoryService = (executor as unknown as { memoryService: { maintainContinuum: (...a: unknown[]) => Promise<boolean> } }).memoryService
      const spy = vi.spyOn(memoryService, 'maintainContinuum').mockResolvedValue(true)
      const realTurns = [{ id: 'u1', role: 'user' as const, content: 'Always keep strict mode enabled', timestamp: 1 }]
      await executor.memoryMaintainContinuum(async () => '{}', new AbortController().signal, realTurns)
      expect(spy).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(AbortSignal),
        expect.objectContaining({ turns: realTurns }),
      )
      spy.mockRestore()
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('supports controlled additional read-only roots (addAllowedReadRoot & same-repo worktrees) while blocking writes and denyRead paths', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'fluxagent-cap-readroot-ws-'))
    const kbDir = mkdtempSync(join(tmpdir(), 'fluxagent-cap-readroot-kb-'))
    const secretDir = mkdtempSync(join(tmpdir(), 'fluxagent-cap-readroot-secret-'))
    const fakeProfileRoot = mkdtempSync(join(tmpdir(), 'fluxagent-cap-profile-'))
    const prevProfile = getActiveProfilePaths()
    try {
      configureActiveProfilePaths({
        configRoot: fakeProfileRoot,
        conversationsRoot: join(fakeProfileRoot, 'conversations'),
        userSkillsRoot: join(fakeProfileRoot, 'skills'),
        globalMcpSettingsPath: join(fakeProfileRoot, 'settings.json'),
      })

      writeFileSync(join(kbDir, 'cve-2024.md'), '# KB Advisory\n', 'utf-8')
      writeFileSync(join(secretDir, 'id_rsa'), 'PRIVATE KEY', 'utf-8')

      const executor = new NodeToolExecutor(workspace, {
        capabilityProfile: 'workspace-write',
        sandbox: {
          filesystem: {
            ...DEFAULT_SANDBOX_CONFIG.filesystem,
            denyRead: [secretDir],
          },
        },
      })

      // Before registering kbDir, outside read fails
      expect((await executor.readFile(join(kbDir, 'cve-2024.md'))).success).toBe(false)

      // Register kbDir via addAllowedReadRoot -> read succeeds, write still strictly blocked!
      executor.addAllowedReadRoot(kbDir)
      const kbRead = await executor.readFile(join(kbDir, 'cve-2024.md'))
      expect(kbRead).toMatchObject({ success: true, data: '# KB Advisory\n' })
      const kbWrite = await executor.writeFile(join(kbDir, 'tamper.md'), 'evil')
      expect(kbWrite.success).toBe(false)

      // Even if a symlink inside kbDir points to a denyRead target, read is blocked!
      const escapedLink = join(kbDir, 'leak-secret.md')
      symlinkSync(join(secretDir, 'id_rsa'), escapedLink)
      expect((await executor.readFile(escapedLink)).success).toBe(false)

      // Same-repo worktrees under `<configRoot>/worktrees/<repoHash>/...` are readable but never writable
      const canonicalWs = new CapabilityBoundary(workspace).workspaceRoot
      const repoHash = createHash('sha256').update(canonicalWs).digest('hex').slice(0, 12)
      const siblingWorktree = join(fakeProfileRoot, 'worktrees', repoHash, 'swarm-w1-s0')
      mkdirSync(siblingWorktree, { recursive: true })
      const receiptFile = join(siblingWorktree, 'artifact.ts')
      writeFileSync(receiptFile, 'export const wave1 = true\n', 'utf-8')

      const wtRead = await executor.readFile(receiptFile)
      expect(wtRead).toMatchObject({ success: true, data: 'export const wave1 = true\n' })
      const wtWrite = await executor.writeFile(receiptFile, 'overwritten')
      expect(wtWrite.success).toBe(false)

      // Different-repo worktree hash remains blocked
      const foreignWorktree = join(fakeProfileRoot, 'worktrees', '000000000000', 'foreign.ts')
      mkdirSync(join(fakeProfileRoot, 'worktrees', '000000000000'), { recursive: true })
      writeFileSync(foreignWorktree, 'secret', 'utf-8')
      expect((await executor.readFile(foreignWorktree)).success).toBe(false)

      // Validate updated toolRegistry descriptions and swarm_plan optional parameters
      expect(getToolByName('repo_map')?.description).toContain('PageRank')
      expect(getToolByName('repo_map')?.description).toContain('37')
      expect(
        validateToolArgs('swarm_plan', {
          tasks: [{ title: 'Wave 1 worker', mode: 'workspace-write', isolation: 'worktree' }],
          auto_execute: true,
          default_isolation: 'worktree',
          max_parallel_workers: 4,
          lease_duration_ms: 30_000,
          integrate_worktrees: true,
        }),
      ).toEqual({ valid: true })
    } finally {
      configureActiveProfilePaths(prevProfile)
      rmSync(workspace, { recursive: true, force: true })
      rmSync(kbDir, { recursive: true, force: true })
      rmSync(secretDir, { recursive: true, force: true })
      rmSync(fakeProfileRoot, { recursive: true, force: true })
    }
  })
})
