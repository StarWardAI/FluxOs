import { describe, expect, it } from 'vitest'
import {
  appendRuntimeContextToLatestUserMessage,
  formatToolResultForModel,
  isGenuineOpenAIUserMessage,
  isGenuineUserMessage,
  normalizeAnthropicToolMessages,
  normalizeOpenAIToolMessages,
  TOOL_VISUAL_EVIDENCE_PREFIX,
} from './modelMessages'

describe('appendRuntimeContextToLatestUserMessage', () => {
  it('does not create a synthetic user turn after tool results', () => {
    const messages: Array<Record<string, unknown>> = [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'build the app' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'tc1' }] },
      { role: 'tool', tool_call_id: 'tc1', content: 'done' },
    ]

    const appended = appendRuntimeContextToLatestUserMessage(messages, '<runtime_context>internal</runtime_context>', 'openai')

    expect(appended).toBe(true)
    expect(messages).toHaveLength(4)
    expect(messages[1]?.content).toContain('build the app')
    expect(messages[1]?.content).toContain('<runtime_context>internal</runtime_context>')
    expect(messages.at(-1)).toMatchObject({ role: 'tool' })
  })

  it('appends to anthropic user content blocks', () => {
    const messages: Array<Record<string, unknown>> = [
      { role: 'system', content: 'system' },
      { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ]

    const appended = appendRuntimeContextToLatestUserMessage(messages, '<runtime_context>internal</runtime_context>', 'anthropic')

    expect(appended).toBe(true)
    expect(messages).toHaveLength(3)
    expect(messages[1]?.content).toEqual([
      { type: 'text', text: 'continue' },
      { type: 'text', text: '<runtime_context>internal</runtime_context>' },
    ])
  })
})

describe('normalizeAnthropicToolMessages', () => {
  it('combines matching results and synthesizes missing results immediately after tool use', () => {
    const messages = normalizeAnthropicToolMessages([
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'checking' },
          { type: 'tool_use', id: 'tc1', name: 'read_file', input: { path: 'a.ts' } },
          { type: 'tool_use', id: 'tc2', name: 'read_file', input: { path: 'b.ts' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'a' }] },
      { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    ])

    expect(messages).toHaveLength(3)
    expect(messages[1]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tc1', content: 'a' },
        {
          type: 'tool_result',
          tool_use_id: 'tc2',
          content: 'Error: The tool result is unavailable. Inspect current state before deciding whether any work can be retried.',
          is_error: true,
        },
        { type: 'text', text: 'continue' },
      ],
    })
  })

  it('drops orphan and duplicate tool results', () => {
    const messages = normalizeAnthropicToolMessages([
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'orphan', content: 'bad' }, { type: 'text', text: 'hello' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tc1', name: 'read_file', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'first' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'duplicate' }] },
    ])

    expect(messages[0]).toEqual({ role: 'user', content: [{ type: 'text', text: 'hello' }] })
    expect(messages[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'first' }],
    })
  })
})

describe('normalizeOpenAIToolMessages', () => {
  it('synthesizes unavailable tool outputs for unsettled assistant tool_calls and drops orphan tool messages', () => {
    const messages = normalizeOpenAIToolMessages([
      { role: 'system', content: 'system' },
      { role: 'tool', tool_call_id: 'orphan', content: 'stale' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'tc1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
          { id: 'tc2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'tc1', content: 'ok-a' },
      { role: 'user', content: 'continue after crash' },
    ])

    expect(messages.map(m => m.role)).toEqual(['system', 'assistant', 'tool', 'tool', 'user'])
    expect(messages[2]).toEqual({ role: 'tool', tool_call_id: 'tc1', content: 'ok-a' })
    expect(messages[3]).toMatchObject({
      role: 'tool',
      tool_call_id: 'tc2',
      content: expect.stringContaining('The tool result is unavailable'),
    })
  })

  it('writes back assistant tool-turn reasoning under any declared non-empty interleavedReasoningField while stripping historical turns (SPEC-23)', () => {
    for (const field of ['reasoning_content', 'reasoning', 'reasoning_details'] as const) {
      const messages = normalizeOpenAIToolMessages([
        { role: 'user', content: 'first prompt' },
        {
          role: 'assistant',
          content: 'done 1',
          reasoning_content: 'historical thought',
          [field]: 'historical custom thought',
        },
        { role: 'user', content: 'second prompt' },
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'step 1 thought',
          tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
        },
        { role: 'tool', tool_call_id: 'tc_1', content: 'const a = 1' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'tc_2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } }],
        },
        { role: 'tool', tool_call_id: 'tc_2', content: 'const b = 2' },
      ], {
        provider: 'custom',
        model: 'stranger-interleaved-v1',
        reasoningEnabled: true,
        interleavedReasoningField: field,
      })

      // Historical assistant turn before latest genuine user prompt has all reasoning fields stripped
      expect(messages[1]).not.toHaveProperty('reasoning')
      expect(messages[1]).not.toHaveProperty('reasoning_content')
      expect(messages[1]).not.toHaveProperty(field)

      // Active assistant tool turns write back reasoning text under the exact declared field name
      expect(messages[3]?.[field]).toBe('step 1 thought')
      expect(messages[5]?.[field]).toBe('')
      if (field !== 'reasoning_content') {
        expect(messages[3]).not.toHaveProperty('reasoning_content')
        expect(messages[5]).not.toHaveProperty('reasoning_content')
      }
      if (field !== 'reasoning') {
        expect(messages[3]).not.toHaveProperty('reasoning')
        expect(messages[5]).not.toHaveProperty('reasoning')
      }
    }
  })
})

describe('formatToolResultForModel raw UTF-8 wire contract (SPEC-18)', () => {
  it('emits clean unescaped UTF-8 text without JSON wrapper or 64-char sourceVersion hash leakage', () => {
    const sourceHash = 'a1b2c3d4'.repeat(8)
    const sourceCode = 'export function greet(name: string): string {\n  return `Hello, "${name}"!`\n}\n'
    const readResult = {
      toolCallId: 'call_read',
      name: 'read_file',
      output: sourceCode,
      isError: false,
      retrieval: {
        operation: 'read_file' as const,
        resources: [{ path: 'src/greet.ts', sourceVersion: sourceHash }],
      },
      changeSummary: {
        path: 'src/greet.ts',
        operation: 'edit' as const,
        beforeVersion: sourceHash,
        afterVersion: sourceHash,
      },
    }

    const formatted = formatToolResultForModel(readResult, r => JSON.stringify(r.output))
    expect(formatted).toBe(sourceCode)
    expect(formatted).not.toContain(sourceHash)
    expect(formatted).not.toContain('\\"')
    expect(formatted).not.toContain('{"status":')
    // Client-side structured metadata on ToolResult stays completely untouched
    expect(readResult.retrieval.resources[0]?.sourceVersion).toBe(sourceHash)
    expect(readResult.changeSummary.afterVersion).toBe(sourceHash)
  })

  it('keeps git_status, search_content, and run_command outputs as raw text without double JSON encoding', () => {
    for (const [name, rawOutput] of [
      ['git_status', 'On branch main\nChanges not staged for commit:\n  modified: src/index.ts'],
      ['search_content', 'src/index.ts:12: const token = "abc"'],
      ['run_command', 'PASS src/app.test.ts (3 tests)\nDone in 0.42s.'],
    ] as const) {
      const formatted = formatToolResultForModel({
        toolCallId: `tc_${name}`,
        name,
        output: rawOutput,
        isError: false,
      })
      expect(formatted).toBe(rawOutput)
    }
  })

  it('prefixes errors cleanly and appends recovery guidance and truncated spillPath notice without duplication', () => {
    const spillPath = '/tmp/fluxos-spill/session-abc/call-1-run_command.log'
    const formatted = formatToolResultForModel({
      toolCallId: 'tc_err',
      name: 'run_command',
      output: 'pytest failed with exit code 1',
      isError: true,
      recovery: {
        effects: 'unknown',
        retry: 'after_inspection',
        guidance: 'Inspect failing assertions before retrying.',
      },
      outputSource: {
        id: 'output-1',
        toolName: 'run_command',
        totalChars: 85_000,
        expiresAt: 999_999,
        unit: 'utf16',
        offset: 0,
        endOffset: 30_000,
        truncated: true,
        spillPath,
      },
    })

    expect(formatted).toBe([
      'Error: pytest failed with exit code 1',
      'Inspect failing assertions before retrying.',
      `(Full output saved to: ${spillPath}. Use search_content or read_file with offset/limit on this path to inspect.)`,
    ].join('\n\n'))

    const alreadyPrefixed = formatToolResultForModel({
      toolCallId: 'tc_err2',
      name: 'read_file',
      output: `[error] ENOENT (saved at ${spillPath})`,
      isError: true,
      outputSource: {
        id: 'output-2',
        toolName: 'read_file',
        totalChars: 50_000,
        expiresAt: 999_999,
        unit: 'utf16',
        offset: 0,
        endOffset: 30_000,
        truncated: true,
        spillPath,
      },
    })
    expect(alreadyPrefixed).toBe(`[error] ENOENT (saved at ${spillPath})`)
  })
})

describe('isGenuineOpenAIUserMessage synthetic context detection (SPEC-18)', () => {
  it('excludes synthetic context envelopes while keeping genuine human prompts', () => {
    expect(isGenuineOpenAIUserMessage({ role: 'user', content: 'Fix the failing test', isSyntheticContext: true })).toBe(false)
    expect(isGenuineOpenAIUserMessage({
      role: 'user',
      content: '<model_context source="work_execution" revision="2" state="current">\n<work>running</work>\n</model_context>',
    })).toBe(false)
    expect(isGenuineOpenAIUserMessage({
      role: 'user',
      content: '<model_context source="work_execution" revision="3" state="cleared" />',
    })).toBe(false)
    expect(isGenuineOpenAIUserMessage({
      role: 'user',
      content: '<system-reminder>\nWorkspace mode: vibe\n</system-reminder>',
    })).toBe(false)
    expect(isGenuineOpenAIUserMessage({
      role: 'user',
      content: '<fact_ledger_gate reason="unverified">\nRun tests before concluding.\n</fact_ledger_gate>',
    })).toBe(false)
    expect(isGenuineOpenAIUserMessage({
      role: 'user',
      content: '<runtime_context>\n<fact_ledger_gate reason="unverified">\nVerify first.\n</fact_ledger_gate>\n</runtime_context>',
    })).toBe(false)
    expect(isGenuineOpenAIUserMessage({
      role: 'user',
      content: '<subagent_completions>\n<subagent id="child-1">done</subagent>\n</subagent_completions>',
    })).toBe(false)

    // Genuine human inputs remain true even when paired with context tags
    expect(isGenuineOpenAIUserMessage({ role: 'user', content: 'Implement SPEC-18' })).toBe(true)
    expect(isGenuineOpenAIUserMessage({
      role: 'user',
      content: '<system-reminder>context</system-reminder>\n\nNow explain why the build failed.',
    })).toBe(true)

    // Tool visual evidence attachments and mixed [tool_result, synthetic_text] envelopes are excluded across both protocols
    expect(isGenuineUserMessage({
      role: 'user',
      content: [
        { type: 'text', text: `${TOOL_VISUAL_EVIDENCE_PREFIX}\n<attachments />` },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ],
    })).toBe(false)
    expect(isGenuineUserMessage({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tc_1', content: 'ok' },
        { type: 'text', text: '<system-reminder>internal</system-reminder>' },
      ],
    })).toBe(false)
  })
})
