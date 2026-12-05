import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentTurn, ToolResult } from '@fluxos/contracts/agentTypes'
import { turnToModelMessages } from '@fluxos/models/modelTurnMessages'
import type { ContextSegment } from '@fluxos/contracts/stateTypes'
import { buildContextHandoff } from './contextCompaction'
import { ContextManager } from './contextManager'

function userTurn(id: string, content: string): AgentTurn {
  return { id, role: 'user', content, timestamp: 1 }
}

function segment(params: Partial<ContextSegment> & { summary: string }): ContextSegment {
  return {
    startMessageId: params.startMessageId ?? 'start',
    endMessageId: params.endMessageId ?? 'end',
    summary: params.summary,
    isModelGenerated: params.isModelGenerated ?? true,
    originalCharCount: params.originalCharCount ?? params.summary.length,
    isValid: params.isValid ?? true,
    createdAt: params.createdAt,
    handoff: params.handoff,
  }
}

function summarizedSegment(summary: string): ContextSegment {
  const startMessageId = 'u-compacted'
  const endMessageId = 'a-compacted'
  const workspace = { workspacePath: '/workspace' }
  return segment({
    startMessageId, endMessageId, summary, createdAt: 20,
    handoff: buildContextHandoff({
      oldTurns: [userTurn(startMessageId, 'Preserve the original test evidence.')], recentTurns: [], workspace,
      modelSummary: summary, startMessageId, endMessageId, source: 'manual', summarySource: 'model', createdAt: 20,
      facts: {
        userRequirements: [], files: [], decisions: [], errors: [], progress: [], workspace: { path: workspace.workspacePath },
        commands: [{
          toolCallId: 'test-1', tool: 'run_command', command: 'node --test', status: 'error',
          result: 'command-log/test-1',
        }],
      },
    }),
  })
}

describe('ContextManager', () => {
  it.each(['openai', 'anthropic'] as const)('keeps quoted tool output and live metadata identical for %s', async provider => {
    const manager = new ContextManager()
    const result: ToolResult = {
      toolCallId: 'read-1', name: 'read_file', isError: false,
      output: '\\t\t\r\n"中文😀\uD800"'.repeat(140),
    }
    const turn: AgentTurn = { id: 'tool-turn', role: 'tool_result', timestamp: 3, content: '', toolResults: [result] }
    const assistant: AgentTurn = {
      id: 'assistant', role: 'assistant', timestamp: 2, content: '',
      toolCalls: [{ id: result.toolCallId, name: result.name, arguments: { path: 'file.txt' } }],
    }
    const build = () => manager.buildMessages([userTurn('u', 'Read the file'), assistant, turn], 'system', 1_000_000, provider, 4096)
    const expectCurrentToolMessage = async () => expect((await build()).slice(-1)).toEqual(turnToModelMessages(turn, provider))
    await expectCurrentToolMessage()
    result.isError = true
    await expectCurrentToolMessage()
    result.output += '\nnew output'
    await expectCurrentToolMessage()
  })

  it('converts image attachments into OpenAI-compatible image_url content blocks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fluxagent-image-test-'))
    try {
      const imagePath = join(dir, 'sample.png')
      writeFileSync(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64'))
      const manager = new ContextManager()
      const messages = await manager.buildMessages([
        {
          id: 'u1',
          role: 'user',
          content: '[Image #1] describe this image',
          timestamp: 1,
          metadata: {
            runtimeContext: '<runtime_context>stable attachment turn</runtime_context>',
            attachments: [{
              id: 'image1',
              type: 'image',
              path: imagePath,
              mime: 'image/png',
              filename: 'sample.png',
              size: 68,
            }],
          },
        },
      ], 'system prompt', 1_000_000, 'openai', 4096, undefined, undefined, 'gpt-5.5')

      const content = messages[1]?.content as Array<Record<string, any>>
      expect(Array.isArray(content)).toBe(true)
      expect(content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('[Image #1]') })
      expect(content[0]?.text).toContain('<attachments>')
      expect(content[0]?.text).toContain('stable attachment turn')
      expect(content[0]?.text).not.toContain(imagePath)
      expect(content[0]?.text).toContain('local_path_redacted="true"')
      expect(content[1]).toMatchObject({ type: 'image_url' })
      expect(content[1]?.image_url.url).toMatch(/^data:image\/png;base64,/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('converts image attachments into Anthropic image content blocks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fluxagent-image-test-'))
    try {
      const imagePath = join(dir, 'sample.png')
      writeFileSync(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64'))
      const manager = new ContextManager()
      const messages = await manager.buildMessages([
        {
          id: 'u1',
          role: 'user',
          content: '[Image #1] describe this image',
          timestamp: 1,
          metadata: {
            attachments: [{
              id: 'image1',
              type: 'image',
              path: imagePath,
              mime: 'image/png',
              filename: 'sample.png',
              size: 68,
            }],
          },
        },
      ], 'system prompt', 1_000_000, 'anthropic', 4096, undefined, undefined, 'claude-opus-4-8')

      const content = messages[1]?.content as Array<Record<string, any>>
      expect(Array.isArray(content)).toBe(true)
      expect(content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('[Image #1]') })
      expect(content[0]?.text).toContain('<attachments>')
      expect(content[0]?.text).not.toContain(imagePath)
      expect(content[0]?.text).toContain('local_path_redacted="true"')
      expect(content[1]).toMatchObject({
        type: 'image',
        source: { type: 'base64', media_type: 'image/png' },
      })
      expect(content[1]?.source.data).toEqual(expect.any(String))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['browser__visual_observe', 'computer__observe'])(
    'appends visual evidence after OpenAI %s outputs',
    async toolName => {
    const dir = mkdtempSync(join(tmpdir(), 'fluxagent-tool-image-test-'))
    try {
      const imagePath = join(dir, 'viewport.png')
      writeFileSync(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64'))
      const manager = new ContextManager()
      const messages = await manager.buildMessages([{
        id: 'tool-result-1',
        role: 'tool_result',
        content: '',
        timestamp: 1,
        toolResults: [{
          toolCallId: 'call-1',
          name: toolName,
          output: '{"viewport":"current"}',
          isError: false,
          attachments: [{
            id: 'capture-1',
            type: 'image',
            path: imagePath,
            mime: 'image/png',
            filename: 'viewport.png',
            size: 68,
          }],
        }],
      }], 'system prompt', 1_000_000, 'openai', 4096)

      expect(messages[1]).toMatchObject({
        role: 'tool',
        tool_call_id: 'call-1',
        content: '{"viewport":"current"}',
      })
      expect(messages[2]?.role).toBe('user')
      const visualContent = messages[2]?.content as Array<Record<string, any>>
      expect(visualContent[0]?.text).toContain('Visual evidence returned by a tool')
      expect(visualContent[0]?.text).toContain('frame-relative')
      expect(visualContent[0]?.text).not.toContain(imagePath)
      expect(visualContent[1]?.image_url.url).toMatch(/^data:image\/png;base64,/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps only the newest visual evidence within the request image budget', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fluxagent-tool-image-budget-test-'))
    try {
      const manager = new ContextManager()
      const turns: AgentTurn[] = []
      for (let index = 0; index < 4; index += 1) {
        const imagePath = join(dir, `viewport-${index}.png`)
        writeFileSync(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64'))
        turns.push({
          id: `tool-result-${index}`,
          role: 'tool_result',
          content: '',
          timestamp: index,
          toolResults: [{
            toolCallId: `call-${index}`,
            name: 'browser__visual_observe',
            output: `capture ${index}`,
            isError: false,
            attachments: [{ id: `capture-${index}`, type: 'image', path: imagePath, mime: 'image/png', filename: `viewport-${index}.png`, size: 68 }],
          }],
        })
      }
      const messages = await manager.buildMessages(turns, 'system prompt', 1_000_000, 'openai', 4096)
      const imageUrls = messages.flatMap(message => Array.isArray(message.content)
        ? message.content.filter((item: Record<string, unknown>) => item.type === 'image_url')
        : [])
      expect(imageUrls).toHaveLength(3)
      expect(JSON.stringify(messages)).toContain('viewport-0.png')
      expect(JSON.stringify(messages)).toContain('omitted from this model request')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps screenshots in history without sending image blocks to a text-only model', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fluxagent-text-only-image-test-'))
    try {
      const imagePath = join(dir, 'viewport.png')
      writeFileSync(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64'))
      const manager = new ContextManager()
      const messages = await manager.buildMessages([{
        id: 'tool-result-1',
        role: 'tool_result',
        content: '',
        timestamp: 1,
        toolResults: [{
          toolCallId: 'call-1',
          name: 'browser__screenshot',
          output: '{"title":"AI Index"}',
          isError: false,
          attachments: [{ id: 'capture-1', type: 'image', path: imagePath, mime: 'image/png', filename: 'viewport.png', size: 68 }],
        }],
      }], 'system prompt', 1_000_000, 'openai', 4096, undefined, undefined, 'deepseek-v4-pro', false)

      expect(JSON.stringify(messages)).not.toContain('image_url')
      expect(JSON.stringify(messages)).toContain('omitted from this model request')
      expect(JSON.stringify(messages)).toContain('viewport.png')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('embeds browser tool images inside Anthropic tool results', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fluxagent-tool-image-test-'))
    try {
      const imagePath = join(dir, 'viewport.png')
      writeFileSync(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64'))
      const manager = new ContextManager()
      const messages = await manager.buildMessages([{
        id: 'tool-result-1',
        role: 'tool_result',
        content: '',
        timestamp: 1,
        toolResults: [{
          toolCallId: 'call-1',
          name: 'browser__visual_observe',
          output: '{"viewport":"current"}',
          isError: false,
          attachments: [{
            id: 'capture-1',
            type: 'image',
            path: imagePath,
            mime: 'image/png',
            filename: 'viewport.png',
            size: 68,
          }],
        }],
      }], 'system prompt', 1_000_000, 'anthropic', 4096)

      const content = messages[1]?.content as Array<Record<string, any>>
      expect(content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'call-1' })
      expect(content[0]?.content[0]).toEqual({ type: 'text', text: '{"viewport":"current"}' })
      expect(content[0]?.content[1]).toMatchObject({
        type: 'image',
        source: { type: 'base64', media_type: 'image/png' },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('injects valid compressed conversation segments as a cache-safe context message', async () => {
    const manager = new ContextManager()
    const messages = await manager.buildMessages(
      [userTurn('u1', 'continue please')],
      'system prompt',
      1_000_000,
      'openai',
      4096,
      [
        segment({
          startMessageId: 'u-old',
          endMessageId: 'a-old',
          summary: '<continuation_summary>old task state</continuation_summary>',
          createdAt: 10,
        }),
      ],
      undefined,
      'gpt-5.5',
    )

    expect(messages[0]).toMatchObject({ role: 'system' })
    expect(messages[0]?.content).toBe('system prompt')
    expect(messages[1]).toMatchObject({ role: 'user' })
    expect(messages[1]?.content).toContain('<compressed_conversation_history>')
    expect(messages[1]?.content).toContain('old task state')
    expect(messages[1]?.content).toContain('Earlier conversation turns were compacted')
  })

  it('injects the latest durable handoff before compressed history on every request', async () => {
    const manager = new ContextManager()
    const handoff = {
      version: 1 as const,
      revision: 2,
      createdAt: 20,
      startMessageId: 'u-old',
      endMessageId: 'a-old',
      coveredTurnIds: ['u-old', 'a-old'],
      source: 'compact' as const,
      summarySource: 'model' as const,
      modelSummary: '<continuation_summary>latest delivery</continuation_summary>',
      facts: {
        userRequirements: [],
        files: [],
        commands: [],
        decisions: [],
        errors: [],
        progress: [],
        workspace: {},
      },
      document: '# FluxOs Development Handoff\nfull latest delivery',
      compactDocument: '# FluxOs Development Handoff\ncompact latest delivery',
    }
    const segments = [
      segment({
        startMessageId: 'u-old',
        endMessageId: 'a-old',
        summary: '<continuation_summary>old task state</continuation_summary>',
        createdAt: 20,
        handoff,
      }),
    ]
    const build = () => manager.buildMessages(
      [userTurn('u1', 'continue please')],
      'system prompt',
      1_000_000,
      'openai',
      4096,
      segments,
      undefined,
      'gpt-5.5',
    )

    const first = await build()
    const second = await build()
    for (const messages of [first, second]) {
      expect(messages[1]?.content).toContain('<development_handoff_checkpoint>')
      expect(messages[1]?.content).toContain('compact latest delivery')
      expect(messages[2]?.content).toContain('<compressed_conversation_history>')
    }
  })

  it('sends the full recent summary once and retains earlier segments and the test receipt', async () => {
    const summary = `SUMMARY_HEAD ${'evidence '.repeat(1_400)} SUMMARY_TAIL`
    const latest = summarizedSegment(summary)
    const savedDocument = latest.handoff?.compactDocument
    const older = segment({ summary: 'Earlier independent decision', createdAt: 10 })
    const messages = await new ContextManager().buildMessages(
      [userTurn('resume', 'Continue the repair.')], 'system', 1_000_000, 'openai', 4096, [older, latest],
    )

    expect(messages[1]?.content).toContain('node --test')
    expect(messages[1]?.content).toContain('command-log/test-1')
    expect(messages[1]?.content).not.toContain('SUMMARY_HEAD')
    expect(messages[2]?.content).toContain('Earlier independent decision')
    expect(messages[2]?.content).toContain(summary)
    expect(latest.handoff?.compactDocument).toBe(savedDocument)
  })

  it('deduplicates the pair when the history budget retains the full summary', async () => {
    const summary = 'A distinct archived summary about retry rates.'
    const messages = await new ContextManager().buildMessages([
      userTurn('too-large', 'previous discussion '.repeat(6_000)),
      userTurn('latest-test', 'The test has now run.'),
      userTurn('resume', 'Continue the repair.'),
    ], 'system', 7_000, 'openai', 0, [summarizedSegment(summary)])

    expect(messages.some(message => String(message.content).includes('<windowed_history_summary>'))).toBe(true)
    expect(messages[1]?.content).toContain('command-log/test-1')
    expect(messages[1]?.content).not.toContain(summary)
    expect(messages[2]?.content).toContain(summary)
  })

  it('keeps the handoff narrative when the budget omits its full history segment', async () => {
    const summary = `SUMMARY_HEAD ${'evidence '.repeat(4_000)} SUMMARY_TAIL`
    const messages = await new ContextManager().buildMessages([
      userTurn('too-large', 'previous discussion '.repeat(6_000)),
      userTurn('latest-test', 'The test has now run.'),
      userTurn('resume', 'Continue the repair.'),
    ], 'system', 5_500, 'openai', 0, [summarizedSegment(summary)])

    expect(messages[1]?.content).toContain('SUMMARY_HEAD')
    expect(messages[1]?.content).toContain('SUMMARY_TAIL')
    expect(messages[1]?.content).toContain('command-log/test-1')
    expect(messages.some(message => String(message.content).includes('<compressed_conversation_history>'))).toBe(false)
  })

  it('does not inject invalid or empty context segments', async () => {
    const manager = new ContextManager()
    const messages = await manager.buildMessages(
      [userTurn('u1', 'continue please')],
      'system prompt',
      1_000_000,
      'openai',
      4096,
      [
        segment({ summary: 'valid segment', createdAt: 1 }),
        segment({ summary: 'invalid segment', isValid: false, createdAt: 2 }),
        segment({ summary: '   ', createdAt: 3 }),
      ],
      undefined,
      'gpt-5.5',
    )

    expect(messages[1]?.content).toContain('valid segment')
    expect(messages[1]?.content).not.toContain('invalid segment')
  })

  it('does not duplicate recap segments while the covered turns are still live', async () => {
    const manager = new ContextManager()
    const messages = await manager.buildMessages(
      [userTurn('u-old', 'original task'), userTurn('a-old', 'assistant note'), userTurn('u1', 'continue please')],
      'system prompt',
      1_000_000,
      'openai',
      4096,
      [
        segment({
          startMessageId: 'u-old',
          endMessageId: 'a-old',
          summary: '<cache_safe_recap>old task state</cache_safe_recap>',
          createdAt: 10,
        }),
      ],
      undefined,
      'gpt-5.5',
    )

    expect(messages.some(message => String(message.content).includes('cache_safe_recap'))).toBe(false)
  })

  it('tracks provider usage without local estimates', () => {
    const manager = new ContextManager()

    expect(manager.getCurrentContextUsage()).toEqual({ source: 'unknown' })

    manager.updateCurrentContextUsage(42_000, 500, 30_000)

    expect(manager.getCurrentContextUsage()).toEqual({
      input: 42_000,
      output: 500,
      cached: 30_000,
      total: 42_500,
      source: 'provider',
    })
  })

  it('preserves different read ranges from the same path', async () => {
    const manager = new ContextManager()
    const turns: AgentTurn[] = [
      userTurn('u1', 'inspect file'),
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        timestamp: 2,
        toolCalls: [{ id: 'tc-full', name: 'read_file', arguments: { path: 'src/a.ts', limit: 2000 } }],
      },
      {
        id: 'tr1',
        role: 'tool_result',
        content: '',
        timestamp: 3,
        toolResults: [{ toolCallId: 'tc-full', name: 'read_file', output: 'export const oldHint = 1\nlarge stale body', isError: false }],
      },
      {
        id: 'a2',
        role: 'assistant',
        content: '',
        timestamp: 4,
        toolCalls: [{ id: 'tc-range', name: 'read_file', arguments: { path: 'src/a.ts', offset: 1, limit: 5 } }],
      },
      {
        id: 'tr2',
        role: 'tool_result',
        content: '',
        timestamp: 5,
        toolResults: [{ toolCallId: 'tc-range', name: 'read_file', output: 'latest range content', isError: false }],
      },
    ]

    const messages = await manager.buildMessages(turns, 'system prompt', 1_000_000, 'openai', 4096, undefined, undefined, 'gpt-5.5')
    const toolMessages = messages.filter(message => message.role === 'tool')

    expect(toolMessages[0]?.content).toContain('oldHint')
    expect(toolMessages[0]?.content).toContain('large stale body')
    expect(toolMessages[1]?.content).toBe('latest range content')
  })

  it('keeps earlier duplicate reads immutable for prefix caching', async () => {
    const manager = new ContextManager()
    const turns: AgentTurn[] = [
      userTurn('u1', 'inspect file'),
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        timestamp: 2,
        toolCalls: [{ id: 'tc-old', name: 'read_file', arguments: { path: 'src/a.ts', offset: 20, limit: 40 } }],
      },
      {
        id: 'tr1',
        role: 'tool_result',
        content: '',
        timestamp: 3,
        toolResults: [{ toolCallId: 'tc-old', name: 'read_file', output: 'old range content', isError: false }],
      },
      {
        id: 'a2',
        role: 'assistant',
        content: '',
        timestamp: 4,
        toolCalls: [{ id: 'tc-new', name: 'read_file', arguments: { path: 'src/a.ts', offset: 20, limit: 40 } }],
      },
      {
        id: 'tr2',
        role: 'tool_result',
        content: '',
        timestamp: 5,
        toolResults: [{ toolCallId: 'tc-new', name: 'read_file', output: 'new range content', isError: false }],
      },
    ]

    const messages = await manager.buildMessages(turns, 'system prompt', 1_000_000, 'openai', 4096, undefined, undefined, 'gpt-5.5')
    const toolMessages = messages.filter(message => message.role === 'tool')

    expect(toolMessages[0]?.content).toBe('old range content')
    expect(toolMessages[1]?.content).toBe('new range content')
  })

  it('keeps the rendered message prefix stable as tool results are appended', async () => {
    const manager = new ContextManager()
    const turns: AgentTurn[] = [userTurn('u1', 'inspect the repository')]

    for (let index = 0; index < 10; index += 1) {
      turns.push({
        id: `a${index}`,
        role: 'assistant',
        content: '',
        timestamp: index * 2 + 2,
        toolCalls: [{ id: `tc${index}`, name: 'read_file', arguments: { path: `src/${index}.ts` } }],
      })
      turns.push({
        id: `tr${index}`,
        role: 'tool_result',
        content: '',
        timestamp: index * 2 + 3,
        toolResults: [{
          toolCallId: `tc${index}`,
          name: 'read_file',
          output: `stable result ${index} ${'content '.repeat(100)}`,
          isError: false,
        }],
      })
    }

    const first = await manager.buildMessages(turns, 'system prompt', 1_000_000, 'openai', 4096)
    turns.push({
      id: 'a10',
      role: 'assistant',
      content: '',
      timestamp: 22,
      toolCalls: [{ id: 'tc10', name: 'read_file', arguments: { path: 'src/10.ts' } }],
    }, {
      id: 'tr10',
      role: 'tool_result',
      content: '',
      timestamp: 23,
      toolResults: [{ toolCallId: 'tc10', name: 'read_file', output: 'new tail result', isError: false }],
    })
    const second = await manager.buildMessages(turns, 'system prompt', 1_000_000, 'openai', 4096)

    expect(second.slice(0, first.length)).toEqual(first)
  })

  it('renders persisted runtime context with normal user turns', async () => {
    const manager = new ContextManager()
    const runtimeContext = '<runtime_context>\nstable workspace state\n</runtime_context>'
    const messages = await manager.buildMessages([{
      id: 'u1',
      role: 'user',
      content: 'continue',
      timestamp: 1,
      metadata: { runtimeContext },
    }], 'system prompt', 1_000_000, 'openai', 4096)

    expect(messages[1]?.content).toBe(`continue\n\n${runtimeContext}`)
  })

  it('budgets messages for smaller model windows by summarizing older live turns', async () => {
    const manager = new ContextManager()
    const turns: AgentTurn[] = [
      userTurn('u1', `original goal ${'old '.repeat(5000)}`),
      {
        id: 'a1',
        role: 'assistant',
        content: `old assistant ${'details '.repeat(5000)}`,
        timestamp: 2,
      },
      userTurn('u2', 'recent user request'),
      {
        id: 'a2',
        role: 'assistant',
        content: 'recent assistant answer',
        timestamp: 3,
      },
    ]

    const messages = await manager.buildMessages(turns, 'system prompt', 12_000, 'openai', 1_000, undefined, undefined, 'gpt-5.5')

    expect(messages[0]).toMatchObject({ role: 'system' })
    expect(messages.some(message => String(message.content).includes('<windowed_history_summary>'))).toBe(true)
    expect(messages.some(message => String(message.content).includes('recent user request'))).toBe(true)
    expect(messages.some(message => String(message.content).includes('details '.repeat(100)))).toBe(false)
  })

  it('uses rough estimates to budget models without a local tokenizer', async () => {
    const manager = new ContextManager()
    const turns: AgentTurn[] = [
      userTurn('u1', `original goal ${'old '.repeat(5000)}`),
      {
        id: 'a1',
        role: 'assistant',
        content: `old assistant ${'details '.repeat(5000)}`,
        timestamp: 2,
      },
      userTurn('u2', 'recent user request'),
      {
        id: 'a2',
        role: 'assistant',
        content: 'recent assistant answer',
        timestamp: 3,
      },
      userTurn('u3', 'final follow up'),
    ]

    const messages = await manager.buildMessages(turns, 'system prompt', 6_000, 'openai', 1_000, undefined, undefined, 'deepseek-v4-pro')

    expect(messages.some(message => String(message.content).includes('<windowed_history_summary>'))).toBe(true)
    expect(messages.some(message => String(message.content).includes('recent user request'))).toBe(true)
  })

  it('iteratively shrinks oversized tool messages to fit inputBudget using surrogate-safe head+tail truncation', async () => {
    const manager = new ContextManager()
    // Two huge tool results whose individual char lengths would have bypassed the old `inputBudget * 2` cap
    const makePayload = (tag: string) =>
      `${tag}-HEAD\n${Array.from({ length: 1_500 }, (_, i) => `${tag}-row-${i} 🚀 ${'alpha '.repeat(8)}`).join('\n')}\n${tag}-TAIL`
    const turns: AgentTurn[] = [
      userTurn('u1', 'inspect logs'),
      {
        id: 'a1',
        role: 'assistant',
        content: 'reading both logs',
        timestamp: 2,
        toolCalls: [
          { id: 'c1', name: 'read_file', arguments: { path: 'a.log' } },
          { id: 'c2', name: 'read_file', arguments: { path: 'b.log' } },
        ],
      },
      {
        id: 't1',
        role: 'tool_result',
        content: '',
        timestamp: 3,
        toolResults: [
          { toolCallId: 'c1', name: 'read_file', output: makePayload('LOGA'), isError: false },
          { toolCallId: 'c2', name: 'read_file', output: makePayload('LOGB'), isError: false },
        ],
      },
    ]

    const messages = await manager.buildMessages(turns, 'system prompt', 24_000, 'openai', 4_000, undefined, undefined, 'gpt-4o')
    const toolMessages = messages.filter(m => m.role === 'tool')
    expect(toolMessages).toHaveLength(2)
    for (const msg of toolMessages) {
      const text = String(msg.content)
      expect(text).toContain('<truncated_for_active_context_window />')
      expect(text).toContain('omitted')
      // Verify no lone UTF-16 surrogates were introduced
      expect(text.isWellFormed()).toBe(true)
    }
    expect(String(toolMessages[0]!.content)).toContain('LOGA-HEAD')
    expect(String(toolMessages[0]!.content)).toContain('LOGA-TAIL')
  })
})
