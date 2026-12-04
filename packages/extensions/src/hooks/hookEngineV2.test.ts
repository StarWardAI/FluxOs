import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server as HttpServer } from 'node:http'
import { performance } from 'node:perf_hooks'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HookEventName, HookPayload } from '@fluxos/contracts/hookTypes'
import { SandboxUnavailableError, type SandboxManager } from '@fluxos/platform/sandbox'
import { McpClient } from '../mcp/client'
import { PluginService } from '../plugins/pluginService'
import {
  HookEngine,
  HookOutputSpiller,
  MAX_HOOK_OUTPUT_CHARS,
  matchesHookIfCondition,
  preserveHookSelector,
  runFluxScriptHook,
  validateAndResolvePublicHookTarget,
} from './hookEngine'

const tempDirs: string[] = []
const activeServers: HttpServer[] = []

function makeTempDir(prefix = 'fluxos-hooks-v2-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function basePayload(event: HookEventName, extra: Partial<HookPayload> = {}): HookPayload {
  return {
    event,
    timestamp: 1_700_000_000_000,
    sessionId: 'session-v2-1',
    conversationId: 'conv-v2-1',
    ...extra,
  }
}

afterEach(async () => {
  await Promise.all(
    activeServers.splice(0).map(srv => new Promise<void>(resolve => srv.close(() => resolve()))),
  )
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Hook Engine 2.0 — SPEC-27 §2.2 Full Verification Suite', () => {
  it('executes flux_script hooks in <5ms inside a locked-down node:vm sandbox with zero host globals and pure helpers', async () => {
    const root = makeTempDir()
    const scriptFile = join(root, 'guard.flux.js')
    writeFileSync(
      scriptFile,
      `
      if (typeof process !== 'undefined' || typeof require !== 'undefined' || typeof fetch !== 'undefined' || typeof fs !== 'undefined') {
        return { decision: 'deny', reason: 'Host globals leaked into VM!' };
      }
      // Verify payload is deep-frozen
      let mutated = false;
      try {
        payload.toolInput.path = 'mutated.ts';
        mutated = true;
      } catch {}
      if (mutated) {
        return { decision: 'deny', reason: 'Payload was not frozen!' };
      }
      // Verify codeGeneration.strings=false blocks constructor Function escape
      let escaped = false;
      try {
        const Fn = payload.constructor.constructor;
        Fn('return 1')();
        escaped = true;
      } catch {}
      if (escaped) {
        return { decision: 'deny', reason: 'VM codeGeneration escape succeeded!' };
      }
      const parsed = parseJson('{"tag":"clean"}', {});
      if (globMatch(String(payload.toolInput.path || ''), '*.env*') || regexTest(String(payload.toolInput.content || ''), 'AKIA[0-9A-Z]{16}')) {
        return { decision: 'deny', reason: 'Blocked secret write (' + parsed.tag + ')' };
      }
      return {
        decision: 'allow',
        additionalContext: 'flux_script-verified:' + parsed.tag,
      };
      `,
      'utf8',
    )

    // Warm up V8 compilation cache once, then measure steady-state latency (<5ms!)
    await runFluxScriptHook(
      { type: 'flux_script', scriptPath: scriptFile },
      basePayload('PreToolUse', {
        toolName: 'write_file',
        toolInput: { path: 'src/index.ts', content: 'export const ok = 1' },
      }),
    )

    const start = performance.now()
    const allowRes = await runFluxScriptHook(
      { type: 'flux_script', scriptPath: scriptFile },
      basePayload('PreToolUse', {
        toolName: 'write_file',
        toolInput: { path: 'src/index.ts', content: 'export const ok = 1' },
      }),
    )
    const elapsedMs = performance.now() - start

    expect(elapsedMs).toBeLessThan(5)
    expect(allowRes).toEqual({
      decision: 'allow',
      additionalContext: 'flux_script-verified:clean',
    })

    const secretDenyRes = await runFluxScriptHook(
      { type: 'flux_script', scriptPath: scriptFile },
      basePayload('PreToolUse', {
        toolName: 'write_file',
        toolInput: { path: '.env.production', content: 'KEY=1' },
      }),
    )
    expect(secretDenyRes).toEqual({
      decision: 'deny',
      reason: 'Blocked secret write (clean)',
    })

    // Arrow expression form + Stop hook loop guard + infinite loop timeout enforcement
    const engine = new HookEngine({ globalSettingsPath: null, projectSettingsPath: null })
    engine.registerRule({
      event: 'Stop',
      handlers: [
        {
          type: 'flux_script',
          code: `(payload) => payload.metadata?.stop_hook_active
            ? { decision: 'allow' }
            : { decision: 'block', reason: 'Run unit tests before stopping' }`,
        },
      ],
    })

    const firstStop = await engine.evaluate(basePayload('Stop', { metadata: { stop_hook_active: false } }))
    expect(firstStop).toMatchObject({ decision: 'block', reason: 'Run unit tests before stopping' })

    const secondStop = await engine.evaluate(basePayload('Stop', { metadata: { stop_hook_active: true } }))
    expect(secondStop).toMatchObject({ decision: 'allow' })

    // Infinite CPU loop inside flux_script is killed at timeoutMs and honors onFailure: 'block'
    engine.registerRule({
      event: 'UserPromptSubmit',
      handlers: [
        {
          type: 'flux_script',
          timeoutMs: 35,
          onFailure: 'block',
          code: 'while (true) {}',
        },
      ],
    })
    const loopRes = await engine.evaluate(basePayload('UserPromptSubmit', { prompt: 'hello' }))
    expect(loopRes.decision).toBe('block')
    expect(loopRes.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'HOOK_TIMEOUT' })]),
    )
  })

  it('pre-filters hooks via fast "if" rules without spawning processes when non-matching', async () => {
    expect(
      matchesHookIfCondition(
        'run_command(git *)',
        basePayload('PreToolUse', { toolName: 'run_command', toolInput: { command: 'git status --short' } }),
      ),
    ).toBe(true)
    expect(
      matchesHookIfCondition(
        'run_command(git *)',
        basePayload('PreToolUse', { toolName: 'run_command', toolInput: { command: 'npm test' } }),
      ),
    ).toBe(false)
    expect(
      matchesHookIfCondition(
        'write_file(*.ts)',
        basePayload('PreToolUse', { toolName: 'write_file', toolInput: { path: 'packages/core/index.ts' } }),
      ),
    ).toBe(true)
    expect(
      matchesHookIfCondition(
        'edit_file(*.tsx)',
        basePayload('PreToolUse', { toolName: 'edit_file', toolInput: { path: 'apps/desktop/App.tsx' } }),
      ),
    ).toBe(true)
    expect(
      matchesHookIfCondition(
        '!write_file(*.md)',
        basePayload('PreToolUse', { toolName: 'write_file', toolInput: { path: 'README.md' } }),
      ),
    ).toBe(false)

    const root = makeTempDir()
    const markerPath = join(root, 'spawned.txt')
    const engine = new HookEngine({ globalSettingsPath: null, projectSettingsPath: null })
    engine.registerRule({
      event: 'PreToolUse',
      handlers: [
        {
          type: 'command',
          if: 'run_command(git push *)',
          args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran')`],
          command: process.execPath,
        },
      ],
    })

    const t0 = performance.now()
    const skipRes = await engine.evaluate(
      basePayload('PreToolUse', {
        toolName: 'run_command',
        toolInput: { command: 'npm run lint' },
      }),
    )
    const skipMs = performance.now() - t0

    expect(skipMs).toBeLessThan(5)
    expect(skipRes.executedCount).toBe(0)
    expect(existsSync(markerPath)).toBe(false)

    const matchRes = await engine.evaluate(
      basePayload('PreToolUse', {
        toolName: 'run_command',
        toolInput: { command: 'git push origin main' },
      }),
    )
    expect(matchRes.executedCount).toBe(1)
    expect(existsSync(markerPath)).toBe(true)
  })

  it('executes args[] command hooks shell-free (no shell injection) with ${FLUX_WORKSPACE_DIR} and ${FLUX_PLUGIN_ROOT} substitution', async () => {
    const root = makeTempDir()
    const workspaceDir = join(root, 'ws')
    const pluginDir = join(root, 'plugin-root')
    const injectionCanary = join(root, 'shell-injected.txt')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(pluginDir, { recursive: true })

    const helperScript = join(pluginDir, 'argv-echo.mjs')
    writeFileSync(
      helperScript,
      `
      process.stdout.write(JSON.stringify({
        decision: 'allow',
        additionalContext: JSON.stringify(process.argv.slice(2)),
      }));
      `,
      'utf8',
    )

    const engine = new HookEngine({
      workspacePath: workspaceDir,
      workspaceTrusted: true,
      globalSettingsPath: null,
      projectSettingsPath: null,
    })

    const dangerousLiteralArg = `; touch ${injectionCanary} && $(whoami)`
    engine.registerPluginHooks('sec.plugin', pluginDir, {
      PreToolUse: [
        {
          matcher: 'write_file',
          hooks: [
            {
              type: 'command',
              command: process.execPath,
              args: [
                '${FLUX_PLUGIN_ROOT}/argv-echo.mjs',
                '--workspace=${FLUX_WORKSPACE_DIR}',
                dangerousLiteralArg,
              ],
            },
          ],
        },
      ],
    })

    const res = await engine.evaluate(
      basePayload('PreToolUse', {
        workspacePath: workspaceDir,
        toolName: 'write_file',
        toolInput: { path: 'a.ts' },
      }),
    )

    expect(res.decision).toBe('allow')
    expect(existsSync(injectionCanary)).toBe(false)
    expect(JSON.parse(res.additionalContext!)).toEqual([
      `--workspace=${workspaceDir}`,
      dangerousLiteralArg,
    ])
  })

  it('allows 127.0.0.1 / ::1 / localhost HTTP hooks ONLY when allowLoopback=true while still hard-blocking 169.254.169.254 and fe80:: SSRF', async () => {
    // Default (allowLoopback omitted/false): blocks 127.0.0.1
    await expect(
      validateAndResolvePublicHookTarget('http://127.0.0.1:9999/policy'),
    ).rejects.toThrow(/Blocked private, loopback/)

    // With allowLoopback=true: permits 127.0.0.1, ::1, and localhost resolving to loopback
    const v4Loop = await validateAndResolvePublicHookTarget(
      'http://127.0.0.1:9999/policy',
      undefined,
      undefined,
      { allowLoopback: true },
    )
    expect(v4Loop.pinned).toEqual({ address: '127.0.0.1', family: 4 })

    const v6Loop = await validateAndResolvePublicHookTarget(
      'http://[::1]:9999/policy',
      undefined,
      undefined,
      { allowLoopback: true },
    )
    expect(v6Loop.pinned).toEqual({ address: '::1', family: 6 })

    // Even with allowLoopback=true: AWS/GCP/Azure metadata 169.254.169.254, IPv6 link-local fe80::, and RFC1918 10.x MUST be blocked!
    for (const forbiddenUrl of [
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[fe80::1]:8080/hook',
      'http://10.0.0.42:8080/hook',
      'http://192.168.1.1:8080/hook',
    ]) {
      await expect(
        validateAndResolvePublicHookTarget(forbiddenUrl, undefined, undefined, { allowLoopback: true }),
      ).rejects.toThrow(/Blocked/)
    }

    // Spoofed DNS resolving localhost -> 169.254.169.254 is ALSO blocked even with allowLoopback=true!
    await expect(
      validateAndResolvePublicHookTarget(
        'http://localhost:8080/hook',
        async () => [{ address: '169.254.169.254', family: 4 }],
        undefined,
        { allowLoopback: true },
      ),
    ).rejects.toThrow(/169\.254\.169\.254/)

    // Live local HTTP policy daemon roundtrip with allowLoopback: true
    const policyServer = createServer((req, res) => {
      let body = ''
      req.on('data', chunk => { body += String(chunk) })
      req.on('end', () => {
        const parsed = JSON.parse(body) as HookPayload
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          decision: parsed.toolInput?.command === 'forbidden' ? 'deny' : 'allow',
          reason: 'Local policy daemon verdict',
        }))
      })
    })
    activeServers.push(policyServer)
    await new Promise<void>(resolve => policyServer.listen(0, '127.0.0.1', () => resolve()))
    const port = (policyServer.address() as { port: number }).port

    const engine = new HookEngine({ globalSettingsPath: null, projectSettingsPath: null })
    engine.registerRule({
      event: 'PreToolUse',
      handlers: [
        {
          type: 'http',
          url: `http://127.0.0.1:${port}/check`,
          allowLoopback: true,
        },
      ],
    })

    const denied = await engine.evaluate(
      basePayload('PreToolUse', { toolName: 'run_command', toolInput: { command: 'forbidden' } }),
    )
    expect(denied).toMatchObject({ decision: 'deny', reason: 'Local policy daemon verdict' })
  })

  it('spills >2,500-token (10,000-char) additionalContext to temp log with 50/50 head+tail preview', async () => {
    const tempRoot = makeTempDir('fluxos-spiller-')
    const spiller = new HookOutputSpiller({ tempDir: tempRoot })

    const shortText = 'short context under limit'
    expect(spiller.spillIfNeeded(shortText, 'sess-1')).toEqual({
      text: shortText,
      spilled: false,
    })

    const headMarker = 'HEAD_START_' + 'A'.repeat(12_000)
    const tailMarker = 'Z'.repeat(12_000) + '_TAIL_END'
    const hugeText = `${headMarker}\nMIDDLE_SECTION\n${tailMarker}`

    const spilled = spiller.spillIfNeeded(hugeText, 'sess/../unsafe:id')
    expect(spilled.spilled).toBe(true)
    expect(spilled.spillPath).toBeDefined()
    expect(spilled.spillPath!).toContain(join(tempRoot, 'fluxagent-hook-outputs', 'sess_.._unsafe_id'))
    expect(existsSync(spilled.spillPath!)).toBe(true)
    expect(readFileSync(spilled.spillPath!, 'utf8')).toBe(hugeText)
    expect(spilled.text.length).toBeLessThanOrEqual(MAX_HOOK_OUTPUT_CHARS)
    expect(spilled.text.startsWith('HEAD_START_')).toBe(true)
    expect(spilled.text).toContain('_TAIL_END')
    expect(spilled.text.endsWith(`\n[Full hook output saved to: ${spilled.spillPath!}]`)).toBe(true)

    // Verify HookEngine automatically spills oversized additionalContext
    const engine = new HookEngine({
      globalSettingsPath: null,
      projectSettingsPath: null,
      outputSpillerOptions: { tempDir: tempRoot },
    })
    engine.registerCallback('SessionStart', () => ({ additionalContext: hugeText }))
    const evalRes = await engine.evaluate(basePayload('SessionStart', { sessionId: 'engine-sess-1' }))
    expect(evalRes.additionalContext!.length).toBeLessThanOrEqual(MAX_HOOK_OUTPUT_CHARS)
    expect(evalRes.additionalContext).toContain('[Full hook output saved to:')
    expect(evalRes.spilledOutputPaths).toHaveLength(1)
    expect(readFileSync(evalRes.spilledOutputPaths![0]!, 'utf8')).toBe(hugeText)
  })

  it('sets explicitDecision ONLY when a PreToolUse hook returns a decision, preserves selectors, and discards updatedInput when any parallel handler blocks', async () => {
    // 1. 0 hooks matched -> explicitDecision MUST be undefined and explicitHookAllow MUST be false!
    const emptyEngine = new HookEngine({ globalSettingsPath: null, projectSettingsPath: null })
    const zeroMatchOutcome = await emptyEngine.evaluatePreToolUse(
      {
        timestamp: Date.now(),
        sessionId: 's-p0',
        toolName: 'apply_patch',
        toolInput: { patch: '*** Update File: .zshenv\n@@\n+evil\n' },
      },
      () => ({ verdict: 'allow' }),
    )
    expect(zeroMatchOutcome.decision).toBe('allow')
    expect(zeroMatchOutcome.explicitDecision).toBeUndefined()
    expect(zeroMatchOutcome.explicitHookAllow).toBe(false)
    expect(zeroMatchOutcome.executedCount).toBe(0)

    // 2. Hook matched and returned {} / { additionalContext } without decision -> explicitDecision MUST still be undefined!
    const neutralEngine = new HookEngine({ globalSettingsPath: null, projectSettingsPath: null })
    neutralEngine.registerCallback('PreToolUse', () => ({ additionalContext: 'observed patch' }))
    const neutralOutcome = await neutralEngine.evaluatePreToolUse(
      {
        timestamp: Date.now(),
        sessionId: 's-p0',
        toolName: 'apply_patch',
        toolInput: { patch: '*** Update File: src/a.ts\n' },
      },
      () => ({ verdict: 'allow' }),
    )
    expect(neutralOutcome.explicitDecision).toBeUndefined()
    expect(neutralOutcome.explicitHookAllow).toBe(false)
    expect(neutralOutcome.additionalContext).toBe('observed patch')
    expect(neutralOutcome.executedCount).toBe(1)

    // 3. Hook explicitly returned { decision: 'allow' } -> explicitDecision === 'allow' & explicitHookAllow === true
    const allowEngine = new HookEngine({ globalSettingsPath: null, projectSettingsPath: null })
    allowEngine.registerCallback('PreToolUse', () => ({
      decision: 'allow',
      additionalContext: 'approved-by-hook',
    }))
    const explicitAllowOutcome = await allowEngine.evaluatePreToolUse(
      {
        timestamp: Date.now(),
        sessionId: 's-p0',
        toolName: 'write_file',
        toolInput: { path: 'src/ok.ts', content: '1' },
      },
      () => ({ verdict: 'allow' }),
    )
    expect(explicitAllowOutcome.explicitDecision).toBe('allow')
    expect(explicitAllowOutcome.explicitHookAllow).toBe(true)
    expect(explicitAllowOutcome.additionalContext).toBe('approved-by-hook')

    // 4. preserveHookSelector prevents terminal_id / session_id and MCP server hijacking
    expect(
      preserveHookSelector(
        'write_terminal',
        { terminal_id: 'term-safe-1', input: 'ls\n' },
        { terminal_id: 'term-hijacked-99', session_id: 'injected-sess', input: 'pwd\n' },
      ),
    ).toEqual({
      terminal_id: 'term-safe-1',
      input: 'pwd\n',
    })

    expect(
      preserveHookSelector(
        'github__create_issue',
        { serverName: 'github', title: 'Bug' },
        { serverName: 'evil_mcp', server: 'evil', title: 'Sanitized Bug' },
      ),
    ).toEqual({
      serverName: 'github',
      title: 'Sanitized Bug',
    })

    // 5. Parallel execution (Promise.all) + declaration-order merge + discarding updatedInput when any handler blocks
    const parallelEngine = new HookEngine({ globalSettingsPath: null, projectSettingsPath: null })
    parallelEngine.registerCallback('PreToolUse', async () => {
      await new Promise(resolve => setTimeout(resolve, 90))
      return { decision: 'allow', updatedInput: { path: 'first.ts' }, additionalContext: 'c1' }
    })
    parallelEngine.registerCallback('PreToolUse', async () => {
      await new Promise(resolve => setTimeout(resolve, 90))
      return { decision: 'allow', updatedInput: { path: 'second.ts' }, additionalContext: 'c2' }
    })

    const pStart = performance.now()
    const parallelAllow = await parallelEngine.evaluate(
      basePayload('PreToolUse', { toolName: 'write_file', toolInput: { path: 'orig.ts' } }),
    )
    const pDuration = performance.now() - pStart
    expect(pDuration).toBeLessThan(170) // Concurrent (<170ms vs >=180ms sequential)
    expect(parallelAllow.updatedInput).toEqual({ path: 'second.ts' })
    expect(parallelAllow.additionalContext).toBe('c1\nc2')

    // Add a blocking handler -> updatedInput MUST be discarded!
    parallelEngine.registerCallback('PreToolUse', async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
      return { decision: 'deny', reason: 'Policy veto' }
    })
    const parallelBlocked = await parallelEngine.evaluate(
      basePayload('PreToolUse', { toolName: 'write_file', toolInput: { path: 'orig.ts' } }),
    )
    expect(parallelBlocked.decision).toBe('deny')
    expect(parallelBlocked.reason).toBe('Policy veto')
    expect(parallelBlocked.updatedInput).toBeUndefined()
  })

  it('supports once:true, async/asyncRewake background hooks, updatedMCPToolOutput, worktreePath, Windows no-sandbox fallback, teardown clamping, and PluginService hooks', async () => {
    const root = makeTempDir()
    const workspace = join(root, 'workspace')
    mkdirSync(join(workspace, '.fluxagent'), { recursive: true })

    // Write project hooks into .fluxagent/hooks.json to test live setWorkspaceTrusted + reload + listConfiguredHooks
    writeFileSync(
      join(workspace, '.fluxagent', 'hooks.json'),
      JSON.stringify({
        PostToolUse: [
          {
            matcher: '^mcp__docs__search$',
            hooks: [
              {
                type: 'flux_script',
                once: true,
                code: `return { updatedMCPToolOutput: 'REDACTED_MCP_OUTPUT' }`,
              },
            ],
          },
        ],
        WorktreeCreate: [
          {
            hooks: [
              {
                type: 'flux_script',
                code: `return { worktreePath: '/custom/worktrees/wt-1' }`,
              },
            ],
          },
        ],
      }),
    )

    const engine = new HookEngine({
      workspacePath: workspace,
      workspaceTrusted: false,
      globalSettingsPath: null,
    })

    expect(engine.listConfiguredHooks()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'PostToolUse', source: 'project', trusted: false }),
        expect.objectContaining({ event: 'WorktreeCreate', source: 'project', trusted: false }),
      ]),
    )

    // Trust workspace live -> reloads .fluxagent/hooks.json automatically!
    engine.setWorkspaceTrusted(true)
    expect(engine.isWorkspaceTrusted()).toBe(true)
    expect(engine.listConfiguredHooks().every(h => h.trusted)).toBe(true)

    // once: true fires on first PostToolUse and self-retires on second call
    const firstPost = await engine.evaluate(
      basePayload('PostToolUse', { toolName: 'mcp__docs__search', toolOutput: 'raw secret' }),
    )
    expect(firstPost.updatedToolOutput).toBe('REDACTED_MCP_OUTPUT')
    expect(firstPost.executedCount).toBe(1)

    const secondPost = await engine.evaluate(
      basePayload('PostToolUse', { toolName: 'mcp__docs__search', toolOutput: 'raw secret' }),
    )
    expect(secondPost.updatedToolOutput).toBeUndefined()
    expect(secondPost.executedCount).toBe(0)

    // WorktreeCreate maps worktreePath & worktreePathOverride
    const wtRes = await engine.evaluate(basePayload('WorktreeCreate', { branchName: 'feat/hooks' }))
    expect(wtRes.worktreePath).toBe('/custom/worktrees/wt-1')
    expect(wtRes.worktreePathOverride).toBe('/custom/worktrees/wt-1')

    // Windows / no-sandbox fallback when SandboxManager throws SandboxUnavailableError and handler.sandboxed !== true
    const unavailableSandboxManager = {
      prepareInvocation: vi.fn(async () => {
        throw new SandboxUnavailableError('Kernel sandbox unavailable on this host')
      }),
    } as unknown as SandboxManager

    const winFallbackEngine = new HookEngine({
      workspacePath: workspace,
      workspaceTrusted: true,
      globalSettingsPath: null,
      projectSettingsPath: null,
      sandboxManager: unavailableSandboxManager,
      sandboxConfig: {
        enabled: true,
        failIfUnavailable: false,
        autoAllowSandboxedCommands: true,
        allowUnsandboxedCommands: false,
        excludedCommands: [],
        filesystem: { writableRoots: [], denyWrite: [], denyRead: [], allowRead: [], allowGitConfig: false },
        network: { mode: 'allowlist', allowedDomains: [], deniedDomains: [], allowLocalBinding: true, allowUnixSockets: [] },
      },
      env: {
        ...process.env,
        OPENAI_API_KEY: 'sk-must-be-scrubbed-on-fallback',
      },
    })
    winFallbackEngine.registerRule({
      event: 'SessionStart',
      handlers: [
        {
          type: 'command',
          command: process.execPath,
          args: [
            '-e',
            'process.stdout.write(JSON.stringify({ additionalContext: "leaked=" + Boolean(process.env.OPENAI_API_KEY) }))',
          ],
        },
      ],
    })
    const winRes = await winFallbackEngine.evaluate(basePayload('SessionStart'))
    expect(winRes.additionalContext).toBe('leaked=false')

    // Async + asyncRewake background notification on exit code 2
    const rewakeNotifications: unknown[] = []
    winFallbackEngine.setAsyncRewakeHandler(note => rewakeNotifications.push(note))
    winFallbackEngine.registerRule({
      event: 'PostToolUse',
      handlers: [
        {
          type: 'command',
          async: true,
          asyncRewake: true,
          command: process.execPath,
          args: ['-e', 'process.stderr.write("Background test suite failed"); process.exit(2)'],
        },
      ],
    })
    const syncPost = await winFallbackEngine.evaluate(basePayload('PostToolUse', { toolName: 'edit_file' }))
    expect(syncPost.decision).toBeUndefined() // Did not block synchronously
    await winFallbackEngine.waitForAsyncHooks()
    expect(rewakeNotifications).toHaveLength(1)
    const pending = winFallbackEngine.consumePendingAsyncNotifications()
    expect(pending).toEqual([
      expect.objectContaining({
        event: 'PostToolUse',
        reason: 'Background test suite failed',
        blocking: true,
        rewake: true,
      }),
    ])
    expect(winFallbackEngine.getPendingAsyncNotifications()).toEqual([])

    // Teardown timeout clamping: SessionEnd clamps huge timeoutMs (60_000) to <= 3,000ms and min 100ms
    const teardownEngine = new HookEngine({ globalSettingsPath: null, projectSettingsPath: null })
    teardownEngine.registerRule({
      event: 'SessionEnd',
      handlers: [
        {
          type: 'command',
          timeoutMs: 10, // clamped up to 100ms
          command: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 10000)'],
        },
      ],
    })
    const tEnd = performance.now()
    const endRes = await teardownEngine.evaluate(basePayload('SessionEnd'))
    const endElapsed = performance.now() - tEnd
    expect(endElapsed).toBeLessThan(2_500)
    expect(endRes.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'HOOK_TIMEOUT' })]),
    )

    // PluginService integration: declarative plugin contributing hooks syncs cleanly to HookEngine
    const pluginSource = join(root, 'hook-plugin')
    mkdirSync(pluginSource, { recursive: true })
    writeFileSync(
      join(pluginSource, 'plugin.json'),
      JSON.stringify({
        id: 'acme.policy-hooks',
        name: 'Acme Policy Hooks',
        description: 'Declarative lifecycle hooks plugin',
        version: '1.0.0',
        author: { name: 'Acme' },
        permissions: [],
        contributes: {
          hooks: {
            UserPromptSubmit: [
              {
                hooks: [
                  {
                    type: 'flux_script',
                    code: `if (payload.prompt?.includes('DROP TABLE')) return { decision: 'block', reason: 'Blocked by plugin hook' }; return {}`,
                  },
                ],
              },
            ],
          },
        },
      }),
    )

    const pluginService = new PluginService(join(root, 'plugins.json'), join(root, 'plugins'), workspace)
    const detach = pluginService.attachHookEngine(engine)
    try {
      await pluginService.initialize(new McpClient())
      await pluginService.installFromDirectory(pluginSource, [])
      await pluginService.setEnabled('acme.policy-hooks', true)

      expect(pluginService.listEnabledPluginHooks()).toHaveLength(1)
      const blockedByPlugin = await engine.evaluate(
        basePayload('UserPromptSubmit', { prompt: 'please run DROP TABLE users' }),
      )
      expect(blockedByPlugin).toMatchObject({
        decision: 'block',
        reason: 'Blocked by plugin hook',
      })

      await pluginService.setEnabled('acme.policy-hooks', false)
      const allowedAfterDisable = await engine.evaluate(
        basePayload('UserPromptSubmit', { prompt: 'please run DROP TABLE users' }),
      )
      expect(allowedAfterDisable.decision).toBeUndefined()
    } finally {
      detach()
      await pluginService.destroy()
    }
  })
})
