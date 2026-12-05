import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configureActiveProfilePaths, defaultActiveProfilePaths } from '@fluxos/platform/profilePaths'
import { saveConfig, createEmptyConfig } from '@fluxos/models/config'
import { NodeToolExecutor } from '@fluxos/tools/nodeToolExecutor'
import * as agentRuntimeModule from './runtime/agentRuntime'
import {
  FluxSdkSchemaValidationError,
  query,
  runQuery,
  stripJsonCodeFence,
  type FluxSdkApprovalRequest,
  type FluxSdkEvent,
} from './sdk'

interface MockToolCall {
  id?: string
  name: string
  arguments: Record<string, unknown>
}

interface MockStreamReply {
  thinking?: string
  text?: string
  toolCalls?: MockToolCall[]
  promptTokens?: number
  completionTokens?: number
  beforeComplete?: (signal?: AbortSignal) => Promise<void>
}

describe('FluxOs Programmable SDK', () => {
  let scratchDir: string
  let workspaceDir: string
  let storageDir: string
  let profileRoot: string
  let originalProfilePaths: ReturnType<typeof defaultActiveProfilePaths>
  let queuedReplies: MockStreamReply[]
  let capturedBodies: Array<Record<string, unknown>>
  let callCounter: number

  function emitOpenAiSseReply(
    reply: MockStreamReply,
    onLine: (line: string) => void,
  ): void {
    const responseId = `chatcmpl-sdk-${++callCounter}`
    const sendDelta = (delta: Record<string, unknown>) => {
      onLine(
        `data: ${JSON.stringify({
          id: responseId,
          choices: [{ index: 0, delta, finish_reason: null }],
        })}`,
      )
    }

    if (reply.thinking) {
      for (const chunk of reply.thinking.match(/.{1,12}/gsu) ?? []) {
        sendDelta({ reasoning_content: chunk })
      }
    }

    if (reply.text) {
      for (const chunk of reply.text.match(/.{1,10}/gsu) ?? []) {
        sendDelta({ content: chunk })
      }
    }

    if (reply.toolCalls?.length) {
      reply.toolCalls.forEach((tc, index) => {
        sendDelta({
          tool_calls: [
            {
              index,
              id: tc.id ?? `call_${callCounter}_${index}`,
              type: 'function',
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.arguments),
              },
            },
          ],
        })
      })
    }

    const finishReason = reply.toolCalls?.length ? 'tool_calls' : 'stop'
    const promptTokens = reply.promptTokens ?? 120
    const completionTokens = reply.completionTokens ?? 32
    onLine(
      `data: ${JSON.stringify({
        id: responseId,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      })}`,
    )
    onLine('data: [DONE]')
  }

  beforeEach(() => {
    scratchDir = mkdtempSync(join(tmpdir(), 'fluxos-sdk-test-'))
    workspaceDir = join(scratchDir, 'workspace')
    storageDir = join(scratchDir, 'runtime-storage')
    profileRoot = join(scratchDir, 'profile')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(storageDir, { recursive: true })
    mkdirSync(profileRoot, { recursive: true })

    originalProfilePaths = defaultActiveProfilePaths()
    configureActiveProfilePaths({
      configRoot: join(profileRoot, 'config'),
      conversationsRoot: join(profileRoot, 'conversations'),
      userSkillsRoot: join(profileRoot, 'skills'),
      globalMcpSettingsPath: join(profileRoot, 'mcp.json'),
    })

    queuedReplies = []
    capturedBodies = []
    callCounter = 0

    vi.spyOn(NodeToolExecutor.prototype, 'streamMessage').mockImplementation(
      async (_url, _headers, body, onLine, options) => {
        if (options?.signal?.aborted) {
          return { success: false, error: 'Request aborted' }
        }
        capturedBodies.push(JSON.parse(body) as Record<string, unknown>)
        const reply = queuedReplies.shift() ?? { text: 'Default mock response' }
        if (reply.beforeComplete) {
          await reply.beforeComplete(options?.signal)
        }
        if (options?.signal?.aborted) {
          return { success: false, error: 'Request aborted' }
        }
        emitOpenAiSseReply(reply, onLine)
        return { success: true, data: '', status: 200 }
      },
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    configureActiveProfilePaths(originalProfilePaths)
    rmSync(scratchDir, { recursive: true, force: true })
  })

  const baseConnection = {
    provider: 'custom' as const,
    apiKey: 'sdk-test-key',
    baseUrl: 'http://127.0.0.1:19999/v1',
    model: 'sdk-mock-model',
  }

  it('streams init, thinking_delta, text_delta, and result events via query() and destroys runtime', async () => {
    let destroySpy: ReturnType<typeof vi.spyOn> | undefined
    const realCreateRuntime = agentRuntimeModule.createAgentRuntime
    vi.spyOn(agentRuntimeModule, 'createAgentRuntime').mockImplementation(opts => {
      const rt = realCreateRuntime(opts)
      destroySpy = vi.spyOn(rt, 'destroy')
      return rt
    })

    queuedReplies.push({
      thinking: 'Analyzing repository layout...',
      text: ' FluxOs SDK streaming works!',
      promptTokens: 150,
      completionTokens: 25,
    })

    const events: FluxSdkEvent[] = []
    const gen = query('Verify streaming SDK', {
      ...baseConnection,
      workspacePath: workspaceDir,
      runtimeStoragePath: storageDir,
      systemPrompt: 'SDK_CUSTOM_SYSTEM_PROMPT',
      appendSystemPrompt: 'SDK_APPENDED_PROMPT_RULE',
    })

    const consumeAll = async (): Promise<Awaited<ReturnType<typeof runQuery>>> => {
      const step = await gen.next()
      if (step.done) return step.value
      events.push(step.value)
      return consumeAll()
    }
    const returnValue = await consumeAll()

    expect(events[0]).toMatchObject({
      type: 'init',
      model: 'sdk-mock-model',
      workspacePath: workspaceDir,
    })
    const initSessionId = (events[0] as Extract<FluxSdkEvent, { type: 'init' }>).sessionId
    expect(initSessionId).toMatch(/^[0-9a-f-]{36}$|^sdk-/)

    const thinkingText = events
      .filter((ev): ev is Extract<FluxSdkEvent, { type: 'thinking_delta' }> => ev.type === 'thinking_delta')
      .map(ev => ev.delta)
      .join('')
    expect(thinkingText).toBe('Analyzing repository layout...')

    const streamedText = events
      .filter((ev): ev is Extract<FluxSdkEvent, { type: 'text_delta' }> => ev.type === 'text_delta')
      .map(ev => ev.delta)
      .join('')
    expect(streamedText).toContain('FluxOs SDK streaming works!')

    const resultEvent = events.at(-1)
    expect(resultEvent).toMatchObject({
      type: 'result',
      sessionId: initSessionId,
      text: 'FluxOs SDK streaming works!',
      structuredOutput: undefined,
      turns: 1,
    })
    expect(returnValue).toMatchObject({
      sessionId: initSessionId,
      text: 'FluxOs SDK streaming works!',
      turns: 1,
    })
    expect(returnValue!.usage.input).toBeGreaterThan(0)
    expect(returnValue!.usage.output).toBeGreaterThan(0)
    expect(returnValue!.usage.total).toBe(returnValue!.usage.input + returnValue!.usage.output + returnValue!.usage.cached)

    // System prompt and appendSystemPrompt are injected on the wire
    const wireMessages = (capturedBodies[0]?.messages ?? []) as Array<{ role?: string; content?: unknown }>
    const systemContent = wireMessages
      .filter(m => m.role === 'system')
      .map(m => String(m.content))
      .join('\n')
    expect(systemContent).toContain('SDK_CUSTOM_SYSTEM_PROMPT')
    expect(systemContent).toContain('SDK_APPENDED_PROMPT_RULE')

    expect(destroySpy).toHaveBeenCalledTimes(1)
  })

  it('executes multi-turn tool call loops and emits tool_start, tool_result, and subagent events', async () => {
    writeFileSync(join(workspaceDir, 'hello.txt'), 'KERNEL_PAYLOAD_42\n', 'utf8')

    let capturedEngine: agentRuntimeModule.AgentRuntime['engine'] | undefined
    const realCreateRuntime = agentRuntimeModule.createAgentRuntime
    vi.spyOn(agentRuntimeModule, 'createAgentRuntime').mockImplementation(opts => {
      const rt = realCreateRuntime(opts)
      capturedEngine = rt.engine
      return rt
    })

    queuedReplies.push(
      {
        text: 'Reading target file.',
        toolCalls: [{ id: 'tc_read_1', name: 'read_file', arguments: { path: 'hello.txt' } }],
      },
      {
        beforeComplete: async () => {
          // Simulate a subagent lifecycle notification during the turn
          ;(capturedEngine as unknown as { emit: (ev: unknown) => void })?.emit({
            type: 'subagent:start',
            agentId: 'child-1',
            agentType: 'explorer',
            label: 'Explorer',
            objective: 'Inspect module',
          })
        },
        text: 'Found payload: KERNEL_PAYLOAD_42',
      },
    )

    const collected: FluxSdkEvent[] = []
    for await (const ev of query('Read hello.txt and report its payload', {
      ...baseConnection,
      workspacePath: workspaceDir,
      runtimeStoragePath: storageDir,
    })) {
      collected.push(ev)
    }

    const toolStarts = collected.filter(
      (ev): ev is Extract<FluxSdkEvent, { type: 'tool_start' }> => ev.type === 'tool_start',
    )
    expect(toolStarts).toEqual([
      {
        type: 'tool_start',
        toolCallId: 'tc_read_1',
        name: 'read_file',
        input: { path: 'hello.txt' },
      },
    ])

    const toolResults = collected.filter(
      (ev): ev is Extract<FluxSdkEvent, { type: 'tool_result' }> => ev.type === 'tool_result',
    )
    expect(toolResults).toHaveLength(1)
    expect(toolResults[0]?.toolCallId).toBe('tc_read_1')
    expect(toolResults[0]?.name).toBe('read_file')
    expect(toolResults[0]?.isError).toBe(false)
    expect(toolResults[0]?.output).toContain('KERNEL_PAYLOAD_42')

    const subagentEvents = collected.filter(
      (ev): ev is Extract<FluxSdkEvent, { type: 'subagent' }> => ev.type === 'subagent',
    )
    expect(subagentEvents).toHaveLength(1)
    expect(subagentEvents[0]?.event).toMatchObject({
      type: 'subagent:start',
      agentId: 'child-1',
      agentType: 'explorer',
    })

    const finalEvent = collected.at(-1) as Extract<FluxSdkEvent, { type: 'result' }>
    expect(finalEvent.type).toBe('result')
    expect(finalEvent.turns).toBe(2)
    expect(finalEvent.text).toBe('Found payload: KERNEL_PAYLOAD_42')
  })

  it('enforces allowedTools and disallowedTools on wire schemas and execution, plus custom onApprovalRequest', async () => {
    queuedReplies.push(
      {
        toolCalls: [{ id: 'tc_cmd_blocked', name: 'run_command', arguments: { command: 'echo forbidden' } }],
      },
      {
        text: 'Command was blocked by allowlist.',
      },
    )

    const result = await runQuery('Attempt command', {
      ...baseConnection,
      workspacePath: workspaceDir,
      runtimeStoragePath: storageDir,
      allowedTools: ['read_file', 'run_command'],
      disallowedTools: ['run_command'],
    })

    expect(result.text).toBe('Command was blocked by allowlist.')
    const wireTools = ((capturedBodies[0]?.tools ?? []) as Array<{ function?: { name?: string }; name?: string }>)
      .map(t => t.function?.name ?? t.name ?? '')
    expect(wireTools).toContain('read_file')
    expect(wireTools).not.toContain('run_command')

    // Now test approvalPolicy: 'ask' with onApprovalRequest callback
    const seenApprovals: FluxSdkApprovalRequest[] = []
    queuedReplies.push(
      {
        toolCalls: [{ id: 'tc_cmd_ask', name: 'run_command', arguments: { command: 'printf sdk-approved-ok' } }],
      },
      {
        text: 'Approved command executed.',
      },
    )

    const events: FluxSdkEvent[] = []
    for await (const ev of query('Run approved command', {
      ...baseConnection,
      workspacePath: workspaceDir,
      runtimeStoragePath: storageDir,
      approvalPolicy: 'ask',
      onApprovalRequest: async req => {
        seenApprovals.push(req)
        return 'allow-once'
      },
    })) {
      events.push(ev)
    }

    expect(seenApprovals).toHaveLength(1)
    expect(seenApprovals[0]?.toolName).toBe('run_command')
    const cmdResult = events.find(
      (ev): ev is Extract<FluxSdkEvent, { type: 'tool_result' }> => ev.type === 'tool_result',
    )
    expect(cmdResult?.isError).toBe(false)
    expect(cmdResult?.output).toContain('sdk-approved-ok')
  })

  it('aborts cleanly on AbortSignal and always invokes runtime.destroy() even on early break', async () => {
    let destroyCount = 0
    const realCreateRuntime = agentRuntimeModule.createAgentRuntime
    vi.spyOn(agentRuntimeModule, 'createAgentRuntime').mockImplementation(opts => {
      const rt = realCreateRuntime(opts)
      const origDestroy = rt.destroy.bind(rt)
      rt.destroy = async () => {
        destroyCount += 1
        return origDestroy()
      }
      return rt
    })

    // 1. Mid-flight AbortSignal cancellation
    const controller = new AbortController()
    queuedReplies.push({
      beforeComplete: signal =>
        new Promise<void>((_resolve, reject) => {
          const onAbort = () => reject(new DOMException('Aborted by test', 'AbortError'))
          if (signal?.aborted) {
            onAbort()
            return
          }
          signal?.addEventListener('abort', onAbort, { once: true })
          setTimeout(() => controller.abort(), 15)
        }),
      text: 'Unreachable',
    })

    await expect(
      runQuery('Long running query', {
        ...baseConnection,
        workspacePath: workspaceDir,
        runtimeStoragePath: storageDir,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/abort/i)
    expect(destroyCount).toBe(1)

    // 2. Consumer breaks out of `for await` after `init`
    queuedReplies.push({ text: 'Quick reply' })
    for await (const ev of query('Break early', {
      ...baseConnection,
      workspacePath: workspaceDir,
      runtimeStoragePath: storageDir,
    })) {
      if (ev.type === 'init') break
    }
    expect(destroyCount).toBe(2)
  })

  it('strips ```json fences, validates jsonSchema, and returns typed structuredOutput', async () => {
    expect(stripJsonCodeFence('```json\n{"ok":true}\n```')).toBe('{"ok":true}')
    expect(stripJsonCodeFence('```JSON {"count":3} ```')).toBe('{"count":3}')

    interface ReviewVerdict {
      verdict: 'ship' | 'block'
      issues: Array<{ file: string; line: number }>
    }

    const schema = {
      type: 'object',
      required: ['verdict', 'issues'],
      additionalProperties: false,
      properties: {
        verdict: { type: 'string', enum: ['ship', 'block'] },
        issues: {
          type: 'array',
          items: {
            type: 'object',
            required: ['file', 'line'],
            properties: {
              file: { type: 'string' },
              line: { type: 'integer', minimum: 1 },
            },
          },
        },
      },
    }

    queuedReplies.push({
      text: '```json\n{\n  "verdict": "ship",\n  "issues": [{ "file": "src/sdk.ts", "line": 12 }]\n}\n```',
    })

    const res = await runQuery<ReviewVerdict>('Audit src/sdk.ts', {
      ...baseConnection,
      workspacePath: workspaceDir,
      runtimeStoragePath: storageDir,
      jsonSchema: schema,
    })

    expect(JSON.stringify(capturedBodies[0]?.messages ?? [])).toContain('JSON Schema')
    expect(res.structuredOutput).toEqual({
      verdict: 'ship',
      issues: [{ file: 'src/sdk.ts', line: 12 }],
    })

    // Schema violation throws FluxSdkSchemaValidationError
    queuedReplies.push({
      text: '```json\n{"verdict": "unknown", "issues": []}\n```',
    })
    await expect(
      runQuery<ReviewVerdict>('Audit invalid', {
        ...baseConnection,
        workspacePath: workspaceDir,
        runtimeStoragePath: storageDir,
        jsonSchema: schema,
      }),
    ).rejects.toBeInstanceOf(FluxSdkSchemaValidationError)
  })

  it('persists and resumes multi-turn sessions via sessionId and loads config via loadConfig() when omitted', async () => {
    // Configure local profile config so omitted connection fields resolve via loadConfig()
    const savedCfg = createEmptyConfig()
    saveConfig({
      ...savedCfg,
      provider: 'custom',
      apiKey: 'disk-config-key',
      baseUrl: 'http://127.0.0.1:19999/v1',
      model: 'disk-configured-model',
    })

    queuedReplies.push({
      text: 'Stored token: NEBULA-9000.',
    })

    const turn1 = await runQuery('Remember token NEBULA-9000', {
      workspacePath: workspaceDir,
      runtimeStoragePath: storageDir,
      persistSession: true,
    })

    expect(turn1.sessionId).toMatch(/^[0-9a-f-]{36}$|^sdk-/)
    expect(capturedBodies.at(-1)?.model).toBe('disk-configured-model')

    queuedReplies.push({
      text: 'Your token is NEBULA-9000.',
    })

    const turn2 = await runQuery('What token did I ask you to remember?', {
      workspacePath: workspaceDir,
      runtimeStoragePath: storageDir,
      sessionId: turn1.sessionId,
      persistSession: true,
    })

    expect(turn2.sessionId).toBe(turn1.sessionId)
    expect(turn2.text).toBe('Your token is NEBULA-9000.')

    const turn2MessagesJson = JSON.stringify(capturedBodies.at(-1)?.messages ?? [])
    expect(turn2MessagesJson).toContain('NEBULA-9000')

    // Verify persistSession: false does not create a resumable history
    queuedReplies.push({ text: 'Ephemeral secret TRANSIENT-777' })
    const ephemeral = await runQuery('Ephemeral turn', {
      workspacePath: workspaceDir,
      runtimeStoragePath: storageDir,
      sessionId: 'ephemeral-session-id',
      persistSession: false,
    })
    expect(ephemeral.sessionId).toBe('ephemeral-session-id')

    queuedReplies.push({ text: 'Fresh session.' })
    await runQuery('Check ephemeral history', {
      workspacePath: workspaceDir,
      runtimeStoragePath: storageDir,
      sessionId: 'ephemeral-session-id',
      persistSession: false,
    })
    const afterEphemeralWire = JSON.stringify(capturedBodies.at(-1)?.messages ?? [])
    expect(afterEphemeralWire).not.toContain('TRANSIENT-777')
  })

  it('bounds multi-turn tool loops via maxTurns and supports plan mode', async () => {
    queuedReplies.push(
      {
        text: 'Turn 1 inspecting.',
        toolCalls: [{ id: 'tc_loop_1', name: 'list_directory', arguments: { path: '.' } }],
      },
      {
        text: 'Turn 2 should not execute when maxTurns is 1.',
      },
    )

    const res = await runQuery('Bound to 1 turn', {
      ...baseConnection,
      workspacePath: workspaceDir,
      runtimeStoragePath: storageDir,
      mode: 'plan',
      maxTurns: 1,
    })

    expect(res.turns).toBe(1)
    expect(capturedBodies).toHaveLength(1)
    const wireMessages = capturedBodies[0]?.messages ?? []
    const systemMsg = wireMessages.find(m => m.role === 'system')?.content as string
    expect(systemMsg).not.toContain('<collaboration_mode')
    expect(JSON.stringify(wireMessages)).toContain('<collaboration_mode>\\nmode: plan\\n</collaboration_mode>')
  })
})
