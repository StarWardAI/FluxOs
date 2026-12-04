import { createHash } from 'node:crypto'
import { toolResultExecutionStatus } from '@fluxos/contracts/toolResultData'
import type { ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import { isMcpTool } from '@fluxos/extensions/mcp/toolBridge'
import { analyzeShellCommandSecurity } from '@fluxos/tools/shellSecurity'

// ============================================================================
// Periodic Tool-Cycle & Streaming Prose Repetition Detector
// ----------------------------------------------------------------------------
// Catches alternating k=2..4 dead-loops (e.g. edit -> test -> edit -> test
// with identical arguments and zero forward progress) as well as runaway
// streaming prose repetition while exempting Markdown code blocks, tables,
// and scattered wide-gap structured records.
// ============================================================================

export interface RoundStepSignature {
  callFingerprint: string
  mutatedStateAdvanced: boolean
}

export interface PeriodicLoopVerdict {
  detected: boolean
  period: number
  cycles: number
  summary?: string
}

const TASK_MUTATION_TOOLS = new Set([
  'create_tasks',
  'update_task',
  'add_task_dependency',
  'remove_task_dependency',
  'swarm_plan',
  'swarm_claim',
  'swarm_complete',
  'swarm_message',
])

const MCP_READ_TOOL_NAME_RE = /(?:^|__)(?:get|list|read|search|query|fetch|inspect|describe|check|status)(?:_|$)/i

function stableStepHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

export class PeriodicToolLoopDetector {
  private readonly history: RoundStepSignature[] = []
  private readonly seenFileVersions = new Set<string>()

  constructor(
    private readonly resolveTool?: (name: string) => { isReadOnly?: boolean } | undefined,
  ) {}

  recordRound(calls: readonly ToolCall[], results: readonly ToolResult[]): PeriodicLoopVerdict {
    const callById = new Map(calls.map(c => [c.id, c]))
    let mutatedStateAdvanced = false

    for (const res of results) {
      if (toolResultExecutionStatus(res) !== 'completed') continue
      const matchedCall = callById.get(res.toolCallId)
      const toolName = res.name || matchedCall?.name || ''
      if (res.changeSummary?.afterVersion) {
        const key = `${res.changeSummary.path}:${res.changeSummary.afterVersion}`
        if (!this.seenFileVersions.has(key)) {
          this.seenFileVersions.add(key)
          mutatedStateAdvanced = true
        }
      }
      if (res.data?.kind === 'patch') {
        for (const item of res.data.committed) {
          if (item.afterVersion) {
            const key = `${item.displayPath || item.path}:${item.afterVersion}`
            if (!this.seenFileVersions.has(key)) {
              this.seenFileVersions.add(key)
              mutatedStateAdvanced = true
            }
          }
        }
      }
      if (toolName === 'read_terminal') {
        const out = res.output ?? ''
        if (
          Boolean(out.trim())
          && !out.includes('(no new output)')
          && !out.includes('[no new output since last read]')
        ) {
          mutatedStateAdvanced = true
        }
      } else if (toolName === 'write_terminal') {
        mutatedStateAdvanced = true
      } else if (toolName === 'run_command') {
        const cmd = (res.data?.kind === 'command' && res.data.command)
          ? res.data.command
          : typeof matchedCall?.arguments?.command === 'string'
            ? matchedCall.arguments.command
            : ''
        if (
          (res.data?.kind === 'command' && res.data.process.state === 'running')
          || Boolean(res.output?.includes('[Note: command updated tracked file(s):'))
          || (cmd.trim().length > 0 && !analyzeShellCommandSecurity(cmd).isReadOnly)
        ) {
          mutatedStateAdvanced = true
        }
      } else if ((toolName && TASK_MUTATION_TOOLS.has(toolName)) || res.data?.kind === 'tasks') {
        mutatedStateAdvanced = true
      } else if (toolName && isMcpTool(toolName)) {
        const resolved = this.resolveTool?.(toolName)
        const isMutatingMcp = resolved ? !resolved.isReadOnly : !MCP_READ_TOOL_NAME_RE.test(toolName)
        if (isMutatingMcp) {
          mutatedStateAdvanced = true
        }
      }
    }

    const canonical = calls
      .map(c => `${c.name}:${JSON.stringify(c.arguments ?? {})}`)
      .join('|')
    this.history.push({
      callFingerprint: stableStepHash(canonical),
      mutatedStateAdvanced,
    })
    if (this.history.length > 48) {
      this.history.shift()
    }

    // Check periodic cycles of period k = 2..4
    const requiredCycles = 3
    for (let period = 2; period <= 4; period += 1) {
      const span = period * requiredCycles
      if (this.history.length < span) continue
      const window = this.history.slice(-span)
      // Never flag a loop if any step in the recent cycle produced forward state/output progress!
      if (window.slice(-period * 2).some(step => step.mutatedStateAdvanced)) continue

      let matchesCycle = true
      for (let idx = period; idx < span; idx += 1) {
        if (window[idx]!.callFingerprint !== window[idx % period]!.callFingerprint) {
          matchesCycle = false
          break
        }
      }
      if (matchesCycle) {
        const names = calls.map(c => c.name).join(', ')
        return {
          detected: true,
          period,
          cycles: requiredCycles,
          summary: `Detected a repeating ${period}-step tool cycle (${requiredCycles} consecutive cycles involving \`${names}\`) without net workspace progress.`,
        }
      }
    }

    return { detected: false, period: 0, cycles: 0 }
  }
}

const STREAM_WINDOW_CHARS = 4_800
const CHUNK_LEN = 56
const REPEAT_THRESHOLD = 9
const MAX_CONSECUTIVE_GAP_CHARS = 600

export class StreamingProseLoopDetector {
  private buffer = ''
  private fenceCount = 0

  feed(delta: string): boolean {
    if (!delta) return false
    // Track triple-backtick fences so code blocks are exempted from prose loop tripping
    const fenceMatches = delta.match(/```/g)
    if (fenceMatches) this.fenceCount += fenceMatches.length
    if (this.fenceCount % 2 === 1) return false

    this.buffer += delta
    if (this.buffer.length > STREAM_WINDOW_CHARS) {
      this.buffer = this.buffer.slice(-STREAM_WINDOW_CHARS)
    }
    if (this.buffer.length < CHUNK_LEN * REPEAT_THRESHOLD) return false

    const tail = this.buffer.slice(-CHUNK_LEN)
    // Exempt markdown tables, horizontal rules, whitespace padding, and list dividers
    if (/^\s*[|#-]{3,}|^\s*$/.test(tail) || (tail.match(/\|/g)?.length ?? 0) >= 3) {
      return false
    }

    let streak = 0
    let prevEnd = -1
    let pos = 0
    while (true) {
      const idx = this.buffer.indexOf(tail, pos)
      if (idx === -1) break
      if (prevEnd !== -1 && idx - prevEnd > MAX_CONSECUTIVE_GAP_CHARS) {
        streak = 1
      } else {
        streak += 1
      }
      if (streak >= REPEAT_THRESHOLD) return true
      prevEnd = idx + CHUNK_LEN
      pos = idx + Math.max(8, Math.floor(CHUNK_LEN / 2))
    }
    return false
  }
}
