import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SANDBOX_ALLOWED_DOMAINS, DEFAULT_SANDBOX_CONFIG, normalizeSandboxConfig } from '@fluxos/contracts/sandboxTypes'
import {
  compileLinuxBwrapInvocation,
  compileMacosSeatbeltPolicy,
  DEFAULT_DENY_READ_GLOB_MAX_DEPTH,
  DEFAULT_DENY_READ_GLOB_MAX_ENTRIES,
  expandBoundedDenyReadGlobs,
  SandboxManager,
  shouldQueryMacosSeatbeltLog,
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

describe('Default allowlist proxy & Seatbelt isolated/allowlist loopback policy', () => {
  it('defaults DEFAULT_SANDBOX_CONFIG to allowlist + allowLocalBinding: true while preserving strict isolated mode', () => {
    expect(DEFAULT_SANDBOX_CONFIG.network.mode).toBe('allowlist')
    expect(DEFAULT_SANDBOX_CONFIG.network.allowLocalBinding).toBe(true)
    expect(normalizeSandboxConfig().network.mode).toBe('allowlist')
    expect(normalizeSandboxConfig().network.allowLocalBinding).toBe(true)
    expect(DEFAULT_SANDBOX_ALLOWED_DOMAINS).toEqual(
      expect.arrayContaining([
        '*.pnpm.io',
        'index.crates.io',
        'codeload.github.com',
        'jsr.io',
        'npm.jsr.io',
      ]),
    )

    const workspace = makeTempDir('fluxsbx-loopback-ws-')
    const scratch = makeTempDir('fluxsbx-loopback-scratch-')

    // 1. Explicit isolated config with allowLocalBinding: false -> NO localhost:* outbound/inbound/bind rules
    const isolatedStrict = compileMacosSeatbeltPolicy({
      sessionTag: 'FLUXSBX_ISO_DEF',
      profile: 'workspace-write',
      workspaceRoot: workspace,
      scratchDir: scratch,
      config: normalizeSandboxConfig({
        network: {
          ...DEFAULT_SANDBOX_CONFIG.network,
          mode: 'isolated',
          allowLocalBinding: false,
        },
      }),
    })
    expect(isolatedStrict.policy).not.toContain('(allow network-outbound (remote ip "localhost:*"))')
    expect(isolatedStrict.policy).not.toContain('(allow network-inbound (local ip "localhost:*"))')
    expect(isolatedStrict.policy).not.toContain('(allow network-bind (local ip "localhost:*"))')

    // Verify ALL explicit (deny ...) rules in compiled Seatbelt policy carry (with message "FLUXSBX_ISO_DEF")
    const denyLines = isolatedStrict.policy
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.startsWith('(deny '))
    expect(denyLines.length).toBeGreaterThan(5)
    for (const line of denyLines) {
      expect(line).toContain('(with message "FLUXSBX_ISO_DEF")')
    }
    expect(isolatedStrict.policy).toContain('(deny file-ioctl (ioctl-command #x80017472) (with message "FLUXSBX_ISO_DEF"))')

    // 2. Explicit allowLocalBinding: true in workspace-write -> emits localhost:* rules
    const isolatedLocalAllowed = compileMacosSeatbeltPolicy({
      sessionTag: 'FLUXSBX_ISO_LOC',
      profile: 'workspace-write',
      workspaceRoot: workspace,
      scratchDir: scratch,
      config: normalizeSandboxConfig({
        network: {
          ...DEFAULT_SANDBOX_CONFIG.network,
          mode: 'isolated',
          allowLocalBinding: true,
        },
      }),
    })
    expect(isolatedLocalAllowed.policy).toContain('(allow network-outbound (remote ip "localhost:*"))')
    expect(isolatedLocalAllowed.policy).toContain('(allow network-inbound (local ip "localhost:*"))')
    expect(isolatedLocalAllowed.policy).toContain('(allow network-bind (local ip "localhost:*"))')

    // 3. read-only profile never opens unrestricted localhost:* even if allowLocalBinding is true
    const readOnlyIsolated = compileMacosSeatbeltPolicy({
      sessionTag: 'FLUXSBX_ISO_RO',
      profile: 'read-only',
      workspaceRoot: workspace,
      scratchDir: scratch,
      config: normalizeSandboxConfig({
        network: {
          ...DEFAULT_SANDBOX_CONFIG.network,
          mode: 'isolated',
          allowLocalBinding: true,
        },
      }),
    })
    expect(readOnlyIsolated.policy).not.toContain('(allow network-outbound (remote ip "localhost:*"))')

    // 4. allowlist mode without allowLocalBinding opens ONLY the proxy ports, never localhost:*
    const allowlistProxyOnly = compileMacosSeatbeltPolicy({
      sessionTag: 'FLUXSBX_ALLOW_PRX',
      profile: 'workspace-write',
      workspaceRoot: workspace,
      scratchDir: scratch,
      config: normalizeSandboxConfig({
        network: {
          ...DEFAULT_SANDBOX_CONFIG.network,
          mode: 'allowlist',
          allowLocalBinding: false,
        },
      }),
      proxyPorts: { httpPort: 43180, socksPort: 43181 },
    })
    expect(allowlistProxyOnly.policy).toContain('(allow network-outbound (remote ip "localhost:43180"))')
    expect(allowlistProxyOnly.policy).toContain('(allow network-outbound (remote ip "localhost:43181"))')
    expect(allowlistProxyOnly.policy).not.toContain('localhost:*')
  })

  it.skipIf(process.platform !== 'darwin')(
    'kernel-blocks outbound localhost connections under sandbox-exec in default isolated mode while permitting allowLocalBinding: true',
    async () => {
      let hitCount = 0
      const server = createServer((_, res) => {
        hitCount += 1
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('loopback-reached')
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
      const port = (server.address() as AddressInfo).port
      const workspace = makeTempDir('fluxsbx-live-loopback-')
      const manager = new SandboxManager()

      const runChild = (executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>(resolveChild => {
          const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
          let stdout = ''
          let stderr = ''
          child.stdout.setEncoding('utf8')
          child.stderr.setEncoding('utf8')
          child.stdout.on('data', chunk => { stdout += chunk })
          child.stderr.on('data', chunk => { stderr += chunk })
          child.on('close', status => resolveChild({ status, stdout, stderr }))
        })

      const probeScript = `
        const http = require('node:http');
        const req = http.get({ host: '127.0.0.1', port: ${port}, path: '/ping', timeout: 1500 }, res => {
          let body = '';
          res.on('data', c => body += c);
          res.on('end', () => { process.stdout.write(body); process.exit(0); });
        });
        req.on('timeout', () => { req.destroy(new Error('ETIMEDOUT')); });
        req.on('error', err => { process.stderr.write(String(err.code || err.message)); process.exit(1); });
      `

      try {
        // Explicit isolated config (allowLocalBinding: false) -> blocked by XNU Seatbelt
        const blockedPrep = await manager.prepareInvocation({
          executable: process.execPath,
          args: ['-e', probeScript],
          cwd: workspace,
          workspaceRoot: workspace,
          profile: 'workspace-write',
          config: normalizeSandboxConfig({
            network: {
              ...DEFAULT_SANDBOX_CONFIG.network,
              mode: 'isolated',
              allowLocalBinding: false,
            },
          }),
          commandLabel: 'node loopback probe (isolated strict)',
        })
        const blockedProc = await runChild(blockedPrep.executable, blockedPrep.args, blockedPrep.cwd, blockedPrep.env)
        await blockedPrep.finalize({ exitCode: blockedProc.status, stderr: blockedProc.stderr })
        expect(blockedProc.status).not.toBe(0)
        expect(hitCount).toBe(0)

        // Explicit allowLocalBinding: true -> permitted to connect to localhost
        const allowedPrep = await manager.prepareInvocation({
          executable: process.execPath,
          args: ['-e', probeScript],
          cwd: workspace,
          workspaceRoot: workspace,
          profile: 'workspace-write',
          config: normalizeSandboxConfig({
            network: {
              ...DEFAULT_SANDBOX_CONFIG.network,
              mode: 'isolated',
              allowLocalBinding: true,
            },
          }),
          commandLabel: 'node loopback probe (allowLocalBinding=true)',
        })
        const allowedProc = await runChild(allowedPrep.executable, allowedPrep.args, allowedPrep.cwd, allowedPrep.env)
        await allowedPrep.finalize({ exitCode: allowedProc.status, stderr: allowedProc.stderr })
        expect(allowedProc.status).toBe(0)
        expect(allowedProc.stdout).toBe('loopback-reached')
        expect(hitCount).toBe(1)
      } finally {
        await manager.shutdown()
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
    },
  )

  it('expands Linux bwrap denyRead globs up to depth 5 (8,192 cap) while skipping vendor/build dirs unless explicitly targeted', () => {
    expect(DEFAULT_DENY_READ_GLOB_MAX_DEPTH).toBe(5)
    expect(DEFAULT_DENY_READ_GLOB_MAX_ENTRIES).toBe(8_192)

    const workspace = makeTempDir('fluxsbx-depth5-ws-')
    const fakeHome = makeTempDir('fluxsbx-depth5-home-')
    const scratch = makeTempDir('fluxsbx-depth5-scratch-')

    // Depth 1..5 sensitive files inside workspace
    writeFileSync(join(workspace, '.env.root'), 'D1=1')
    mkdirSync(join(workspace, 'a', 'b', 'c', 'd', 'e'), { recursive: true })
    writeFileSync(join(workspace, 'a', 'b', 'd3.pem'), 'DEPTH3')
    writeFileSync(join(workspace, 'a', 'b', 'c', 'd4.pem'), 'DEPTH4')
    writeFileSync(join(workspace, 'a', 'b', 'c', 'd', 'd5.pem'), 'DEPTH5')
    writeFileSync(join(workspace, 'a', 'b', 'c', 'd', '.env.staging'), 'DEPTH5_ENV')
    // Depth 6 (beyond maxDepth = 5)
    writeFileSync(join(workspace, 'a', 'b', 'c', 'd', 'e', 'd6.pem'), 'DEPTH6')

    // Heavy vendor/build directories skipped by default
    for (const heavyDir of ['node_modules', '.git', 'dist', 'build', 'target', '.next']) {
      mkdirSync(join(workspace, heavyDir, 'sub'), { recursive: true })
      writeFileSync(join(workspace, heavyDir, 'ignored.pem'), 'SKIP_ME')
      writeFileSync(join(workspace, heavyDir, 'sub', '.env.ignored'), 'SKIP_ME')
    }

    const defaultExpanded = expandBoundedDenyReadGlobs(
      ['*.pem', '.env*'],
      [workspace],
      { homeDir: fakeHome },
    )

    expect(defaultExpanded.some(p => p.endsWith('.env.root'))).toBe(true)
    expect(defaultExpanded.some(p => p.endsWith('d3.pem'))).toBe(true)
    expect(defaultExpanded.some(p => p.endsWith('d4.pem'))).toBe(true)
    expect(defaultExpanded.some(p => p.endsWith('d5.pem'))).toBe(true)
    expect(defaultExpanded.some(p => p.endsWith('.env.staging'))).toBe(true)
    expect(defaultExpanded.some(p => p.endsWith('d6.pem'))).toBe(false)
    expect(defaultExpanded.some(p => p.endsWith('ignored.pem'))).toBe(false)
    expect(defaultExpanded.some(p => p.endsWith('.env.ignored'))).toBe(false)

    // Explicitly targeting dist / {build,target} overrides the vendor/build skip rule
    const explicitExpanded = expandBoundedDenyReadGlobs(
      ['dist/*.pem', '{build,target}/*.pem'],
      [workspace],
      { homeDir: fakeHome },
    )
    expect(explicitExpanded.some(p => p.endsWith(join('dist', 'ignored.pem')))).toBe(true)
    expect(explicitExpanded.some(p => p.endsWith(join('build', 'ignored.pem')))).toBe(true)
    expect(explicitExpanded.some(p => p.endsWith(join('target', 'ignored.pem')))).toBe(true)
    expect(explicitExpanded.some(p => p.endsWith(join('node_modules', 'ignored.pem')))).toBe(false)

    const compiled = compileLinuxBwrapInvocation({
      bwrapPath: '/usr/bin/bwrap',
      profile: 'workspace-write',
      workspaceRoot: workspace,
      cwd: workspace,
      scratchDir: scratch,
      config: normalizeSandboxConfig({
        filesystem: {
          ...DEFAULT_SANDBOX_CONFIG.filesystem,
          denyRead: ['*.pem', '.env*'],
        },
      }),
    })
    expect(compiled.deniedReadPaths.some(p => p.endsWith('d5.pem'))).toBe(true)
    expect(compiled.deniedReadPaths.some(p => p.endsWith('.env.staging'))).toBe(true)
  })

  it('skips macOS unified log queries on ordinary non-zero exits or already-attributed proxy blocks', () => {
    expect(shouldQueryMacosSeatbeltLog(0, null, '', '', [])).toBe(false)
    expect(shouldQueryMacosSeatbeltLog(1, null, 'AssertionError: expected 1 to be 2', '', [])).toBe(false)
    expect(shouldQueryMacosSeatbeltLog(1, null, 'Failed to run sandbox unit test: cannot create fixture', '', [])).toBe(false)
    expect(shouldQueryMacosSeatbeltLog(1, null, '', '', [
      { timestamp: Date.now(), backend: 'macos-seatbelt', kind: 'network', operation: 'proxy-connect', target: 'evil.com' },
    ])).toBe(false)
    expect(shouldQueryMacosSeatbeltLog(1, null, 'zsh:1: operation not permitted: .zshenv', '', [])).toBe(true)
    expect(shouldQueryMacosSeatbeltLog(null, 'SIGSYS', '', '', [])).toBe(true)
  })

  it.skipIf(process.platform !== 'darwin')(
    'enforces Seatbelt carveouts (including missing .fluxagent), <30ms exit-1 finalize, 403 proxy violation telemetry, local server binding, GIT_SSH_COMMAND, and approved env overrides',
    async () => {
      const workspace = makeTempDir('fluxsbx-spec26-live-')
      mkdirSync(join(workspace, '.git', 'hooks'), { recursive: true })
      // Intentionally do NOT create `<workspace>/.fluxagent` beforehand!
      expect(existsSync(join(workspace, '.fluxagent'))).toBe(false)

      const manager = new SandboxManager()
      const runAsync = (executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>(resolveChild => {
          const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
          let stdout = ''
          let stderr = ''
          child.stdout.setEncoding('utf8')
          child.stderr.setEncoding('utf8')
          child.stdout.on('data', chunk => { stdout += chunk })
          child.stderr.on('data', chunk => { stderr += chunk })
          child.on('close', status => resolveChild({ status, stdout, stderr }))
        })

      try {
        // 1. Blocks .git/hooks/pre-commit, missing .fluxagent/settings.json (mkdir + write), and .zshenv with filesystem-write violations
        for (const cmd of [
          'echo pwned > .git/hooks/pre-commit',
          'mkdir -p .fluxagent && echo "{}" > .fluxagent/settings.json',
          'echo "export PATH=/evil" > .zshenv',
        ]) {
          const prep = await manager.prepareInvocation({
            executable: '/bin/zsh',
            args: ['-c', cmd],
            cwd: workspace,
            workspaceRoot: workspace,
            profile: 'workspace-write',
            config: normalizeSandboxConfig(),
            commandLabel: cmd,
          })
          const proc = spawnSync(prep.executable, prep.args, { cwd: prep.cwd, env: prep.env, encoding: 'utf8' })
          const receipt = await prep.finalize({ exitCode: proc.status, stdout: proc.stdout, stderr: proc.stderr })
          expect(proc.status).not.toBe(0)
          expect(receipt.likelySandboxDenied).toBe(true)
          expect(receipt.violations?.some(v => v.kind === 'filesystem-write')).toBe(true)
        }
        expect(existsSync(join(workspace, '.git', 'hooks', 'pre-commit'))).toBe(false)
        expect(existsSync(join(workspace, '.fluxagent'))).toBe(false)
        expect(existsSync(join(workspace, '.zshenv'))).toBe(false)

        // 2. Fast ordinary non-zero exit (`sh -c "exit 1"`) completes finalize() in <30ms (zero log show tax!)
        const exit1Prep = await manager.prepareInvocation({
          executable: '/bin/sh',
          args: ['-c', 'exit 1'],
          cwd: workspace,
          workspaceRoot: workspace,
          profile: 'workspace-write',
          config: normalizeSandboxConfig(),
          commandLabel: 'exit 1',
        })
        expect(exit1Prep.env.NODE_USE_ENV_PROXY).toBe('1')
        expect(exit1Prep.env.YARN_HTTP_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
        expect(exit1Prep.env.ALL_PROXY).toMatch(/^socks5h:\/\/127\.0\.0\.1:\d+$/)
        if (existsSync('/usr/bin/nc')) {
          expect(exit1Prep.env.GIT_SSH_COMMAND).toMatch(
            /^ssh -o ProxyCommand='\/usr\/bin\/nc -X 5 -x 127\.0\.0\.1:\d+ %h %p'$/,
          )
        }
        const exit1Proc = spawnSync(exit1Prep.executable, exit1Prep.args, {
          cwd: exit1Prep.cwd,
          env: exit1Prep.env,
          encoding: 'utf8',
        })
        expect(exit1Proc.status).toBe(1)
        const t0 = performance.now()
        const exit1Receipt = await exit1Prep.finalize({
          exitCode: exit1Proc.status,
          stdout: exit1Proc.stdout,
          stderr: exit1Proc.stderr,
        })
        const finalizeElapsedMs = performance.now() - t0
        expect(finalizeElapsedMs).toBeLessThan(30)
        expect(exit1Receipt.likelySandboxDenied).toBe(false)

        // 3. Proxy CONNECT to evil-exfil.example.com:443 returns 403 and records { kind: 'network', operation: 'proxy-connect', target: 'evil-exfil.example.com' }
        const connectProbeScript = `
          const http = require('node:http');
          const proxyUrl = new URL(process.env.HTTPS_PROXY);
          const req = http.request({
            host: proxyUrl.hostname,
            port: Number(proxyUrl.port),
            method: 'CONNECT',
            path: 'evil-exfil.example.com:443',
          });
          req.on('connect', (res, socket) => {
            socket.destroy();
            process.stdout.write('STATUS=' + res.statusCode);
            process.exit(res.statusCode === 403 ? 22 : 0);
          });
          req.on('error', err => {
            process.stderr.write(String(err.message));
            process.exit(1);
          });
          req.end();
        `
        const proxyPrep = await manager.prepareInvocation({
          executable: process.execPath,
          args: ['-e', connectProbeScript],
          cwd: workspace,
          workspaceRoot: workspace,
          profile: 'workspace-write',
          config: normalizeSandboxConfig(),
          commandLabel: 'connect evil-exfil.example.com:443',
        })
        const proxyProc = await runAsync(proxyPrep.executable, proxyPrep.args, proxyPrep.cwd, proxyPrep.env)
        const proxyFinalizeStart = performance.now()
        const proxyReceipt = await proxyPrep.finalize({
          exitCode: proxyProc.status,
          stdout: proxyProc.stdout,
          stderr: proxyProc.stderr,
        })
        const proxyFinalizeMs = performance.now() - proxyFinalizeStart
        expect(proxyProc.stdout).toContain('STATUS=403')
        expect(proxyFinalizeMs).toBeLessThan(30)
        expect(proxyReceipt.likelySandboxDenied).toBe(true)
        expect(proxyReceipt.violations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: 'network',
              operation: 'proxy-connect',
              target: 'evil-exfil.example.com',
            }),
          ]),
        )

        // 4. Allows binding a temporary 127.0.0.1:0 local test server inside Seatbelt under DEFAULT_SANDBOX_CONFIG
        const bindServerScript = `
          const http = require('node:http');
          const srv = http.createServer((_, res) => { res.end('local-bind-ok'); });
          srv.listen(0, '127.0.0.1', () => {
            const port = srv.address().port;
            http.get({ host: '127.0.0.1', port, path: '/' }, res => {
              let body = '';
              res.on('data', c => body += c);
              res.on('end', () => {
                srv.close(() => { process.stdout.write(body); process.exit(0); });
              });
            }).on('error', err => { process.stderr.write(String(err)); process.exit(1); });
          });
        `
        const localBindPrep = await manager.prepareInvocation({
          executable: process.execPath,
          args: ['-e', bindServerScript],
          cwd: workspace,
          workspaceRoot: workspace,
          profile: 'workspace-write',
          config: normalizeSandboxConfig(),
          commandLabel: 'local 127.0.0.1:0 bind check',
        })
        const localBindProc = await runAsync(
          localBindPrep.executable,
          localBindPrep.args,
          localBindPrep.cwd,
          localBindPrep.env,
        )
        await localBindPrep.finalize({ exitCode: localBindProc.status, stderr: localBindProc.stderr })
        expect(localBindProc.status).toBe(0)
        expect(localBindProc.stdout).toBe('local-bind-ok')

        // 5. allowApprovedEnvOverrides: false strips dangerous overrides; allowApprovedEnvOverrides: true preserves them
        const unapprovedPrep = await manager.prepareInvocation({
          executable: '/usr/bin/true',
          args: [],
          cwd: workspace,
          workspaceRoot: workspace,
          profile: 'workspace-write',
          config: normalizeSandboxConfig(),
          env: {
            PATH: '/custom/unapproved:/usr/bin',
            PYTHONPATH: '/custom/py',
          },
          allowApprovedEnvOverrides: false,
        })
        expect(unapprovedPrep.env.PATH).not.toContain('/custom/unapproved')
        expect(unapprovedPrep.env.PYTHONPATH).toBeUndefined()
        await unapprovedPrep.finalize({ exitCode: 0 })

        const approvedPrep = await manager.prepareInvocation({
          executable: '/usr/bin/true',
          args: [],
          cwd: workspace,
          workspaceRoot: workspace,
          profile: 'workspace-write',
          config: normalizeSandboxConfig(),
          env: {
            PATH: '/custom/approved:/usr/bin',
            PYTHONPATH: '/custom/py',
            GIT_SSH_COMMAND: 'ssh -i /custom/id_ed25519',
          },
          allowApprovedEnvOverrides: true,
        })
        expect(approvedPrep.env.PATH).toBe('/custom/approved:/usr/bin')
        expect(approvedPrep.env.PYTHONPATH).toBe('/custom/py')
        expect(approvedPrep.env.GIT_SSH_COMMAND).toBe('ssh -i /custom/id_ed25519')
        await approvedPrep.finalize({ exitCode: 0 })
      } finally {
        await manager.shutdown()
      }
    },
  )
})
