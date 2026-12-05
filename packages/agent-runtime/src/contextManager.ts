import { selectVisionAttachmentIds, turnToModelMessages } from '@fluxos/models/modelTurnMessages'
import type { AgentTurn, TokenUsage, ToolResult } from '@fluxos/contracts/agentTypes'
import type { ContextHandoff, ContextSegment } from '@fluxos/contracts/stateTypes'
import type { ContextPolicyProfile } from './contextPolicy'
import { blockingContextLimit, resolveContextPolicyProfile } from './contextPolicy'
import { countContextMessageTokens, countContextTextTokens } from '@fluxos/models/contextBudgetTokens'
import { handoffDocumentWithoutSummary } from './contextCompaction'
import { truncateHeadTailUtf16 } from './tokenCompressor'

// ==================== Context Manager ====================

function getInputBudget(contextWindow: number, maxOutputTokens: number): number {
  return blockingContextLimit(contextWindow, maxOutputTokens)
}

interface RenderedContextSegments {
  header: string
  sections: string[]
  costs: number[]
  handoffSummaryIndex: number
}

const MAX_CACHED_TOOL_OUTPUT_BYTES = 8 * 1024 * 1024
const MIN_CACHED_TOOL_OUTPUT_LENGTH = 1024

export class ContextManager {
  private currentContextUsage: TokenUsage | null = null
  private quotedToolOutputs = new WeakMap<ToolResult, { output: string; quoted: string }>()

  private renderTurns(turns: AgentTurn[], provider: 'openai' | 'anthropic', visionAttachmentIds: ReadonlySet<string>) {
    const next = new WeakMap<ToolResult, { output: string; quoted: string }>()
    let bytes = 0
    const quoteOutput = (result: ToolResult): string | undefined => {
      const output = result.output
      if (output.length < MIN_CACHED_TOOL_OUTPUT_LENGTH) return undefined
      const seen = next.get(result)
      if (seen) return seen.quoted
      if (bytes + output.length * 2 > MAX_CACHED_TOOL_OUTPUT_BYTES) return undefined
      const cached = this.quotedToolOutputs.get(result)
      const entry = cached?.output === output ? cached : { output, quoted: JSON.stringify(output) }
      // Count both strings at up to two bytes per code unit.
      const entryBytes = (output.length + entry.quoted.length) * 2
      if (bytes + entryBytes <= MAX_CACHED_TOOL_OUTPUT_BYTES) {
        next.set(result, entry)
        bytes += entryBytes
      }
      return entry.quoted
    }
    const messages = turns.map(turn => turnToModelMessages(turn, provider, visionAttachmentIds, quoteOutput))
    // Drop references to compacted turns after rendering the current history.
    this.quotedToolOutputs = next
    return messages
  }

  buildHandoffContext(handoff?: ContextHandoff | null): string {
    const document = handoff?.compactDocument?.trim()
    if (!document) return ''
    return [
      '<development_handoff_checkpoint>',
      'A previous context window was compacted. Read this durable handoff before acting, continue from it instead of restarting, and verify against the live workspace when precision matters.',
      document,
      '</development_handoff_checkpoint>',
    ].join('\n')
  }

  private async prepareSegments(contextSegments: ContextSegment[], handoffSegment?: ContextSegment, signal?: AbortSignal): Promise<RenderedContextSegments | undefined> {
    const validSegments = contextSegments
      .filter(segment => segment.isValid && segment.summary.trim())
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))

    if (validSegments.length === 0) return undefined
    const header = [
      '<compressed_conversation_history>',
      'Earlier conversation turns were compacted. Treat these summaries as continuity context; re-read files when exact contents are needed.',
    ].join('\n')
    const sections = validSegments.map(segment => [
      `<segment start="${segment.startMessageId}" end="${segment.endMessageId}" source="${segment.isModelGenerated ? 'model' : 'structured'}">`,
      segment.summary.trim(),
      '</segment>',
    ].join('\n'))
    const costs = await countContextTextTokens([header, ...sections], signal)
    signal?.throwIfAborted()
    const handoffSummaryIndex = validSegments.findIndex(segment => segment === handoffSegment
      && segment.summary.trim() === segment.handoff?.modelSummary.trim())
    return { header, sections, costs, handoffSummaryIndex }
  }

  private renderSegments(segments: RenderedContextSegments | undefined, maxTokens: number): { text: string; includesHandoffSummary: boolean } {
    if (!segments) return { text: '', includesHandoffSummary: false }
    const parts = [segments.header]
    let usedTokens = segments.costs[0]!
    let includesHandoffSummary = false
    for (const [index, section] of segments.sections.entries()) {
      const segmentTokens = segments.costs[index + 1]!
      if (usedTokens + segmentTokens > maxTokens && parts.length > 1) continue
      parts.push(section)
      usedTokens += segmentTokens
      if (index === segments.handoffSummaryIndex) includesHandoffSummary = true
    }

    parts.push('</compressed_conversation_history>')
    return { text: parts.join('\n'), includesHandoffSummary }
  }

  /**
   * Build the messages array for the API call, respecting the model's context window.
   *
   * Strategy (layered memory):
   * 1. Short-term: Recent N turns kept fully intact
   * 2. Mid-term: Valid context segments are injected as continuation summaries
   * 3. Fallback: If no segment covers old turns, use structured extraction
   * 4. The first user message (original goal) is always preserved
   *
   * Key principle: truncation is NOT compression. A truncated file content is worse
   * than no file content — it misleads the model. Instead, we inject model-generated
   * continuation summaries or structured WHO/WHAT/WHY extractions.
   */
  async buildMessages(
    turns: AgentTurn[],
    systemPrompt: string,
    contextWindow: number,
    provider: 'openai' | 'anthropic',
    maxOutputTokens: number,
    contextSegments?: ContextSegment[],
    policyProfile: ContextPolicyProfile = resolveContextPolicyProfile(),
    _model?: string,
    supportsVision = true,
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>>> {
    signal?.throwIfAborted()
    const liveTurnIds = new Set(turns.map(turn => turn.id))
    const handoffSegment = (contextSegments ?? [])
      .filter(segment => segment.isValid && segment.handoff?.compactDocument?.trim())
      .sort((a, b) => (b.handoff?.createdAt ?? b.createdAt ?? 0) - (a.handoff?.createdAt ?? a.createdAt ?? 0))[0]
    const handoff = handoffSegment?.handoff
    const injectableSegments = (contextSegments ?? []).filter(segment =>
      !(liveTurnIds.has(segment.startMessageId) && liveTurnIds.has(segment.endMessageId))
    )
    const inputBudget = getInputBudget(contextWindow, maxOutputTokens)
    const handoffContext = this.buildHandoffContext(handoff)
    const segments = await this.prepareSegments(injectableSegments, handoffSegment, signal)
    const history = this.renderSegments(segments, policyProfile.maxSegmentTokens)
    const summarylessDocument = handoff && handoffDocumentWithoutSummary(handoff)
    const handoffWithoutSummary = handoff && summarylessDocument
      ? this.buildHandoffContext({ ...handoff, compactDocument: summarylessDocument }) : ''
    const wireHandoff = history.includesHandoffSummary && handoffWithoutSummary ? handoffWithoutSummary : handoffContext

    // Cacheable history stays append-only until an explicit compaction.
    const prefix: Array<Record<string, unknown>> = [
      { role: 'system', content: systemPrompt },
    ]
    if (wireHandoff) {
      prefix.push(this.contextMessage(wireHandoff))
    }
    if (history.text) {
      prefix.push(this.contextMessage(history.text))
    }
    const nonSystemTurns = turns.filter(t => t.role !== 'system')
    const selectedVisionAttachmentIds = supportsVision ? selectVisionAttachmentIds(nonSystemTurns) : new Set<string>()
    const turnMessages = this.renderTurns(nonSystemTurns, provider, selectedVisionAttachmentIds)
    const messages = [...prefix, ...turnMessages.flat()]
    const costs = await countContextMessageTokens(messages, signal)
    signal?.throwIfAborted()
    if (costs.reduce((total, value) => total + value, 0) <= inputBudget) {
      return messages
    }

    return this.buildBudgetedMessages({
      nonSystemTurns,
      turnMessages,
      turnCosts: costs.slice(prefix.length),
      systemMessage: prefix[0]!,
      baseTokens: costs[0]!,
      segments,
      handoffContext,
      handoffWithoutSummary,
      inputBudget,
      policyProfile,
      signal,
    })
  }

  private async buildBudgetedMessages(params: {
    nonSystemTurns: AgentTurn[]
    turnMessages: Array<Array<Record<string, unknown>>>
    turnCosts: number[]
    systemMessage: Record<string, unknown>
    baseTokens: number
    segments?: RenderedContextSegments
    handoffContext: string
    handoffWithoutSummary: string
    inputBudget: number
    policyProfile: ContextPolicyProfile
    signal?: AbortSignal
  }): Promise<Array<Record<string, unknown>>> {
    const { nonSystemTurns, turnMessages, turnCosts, systemMessage, baseTokens,
      segments, handoffContext, handoffWithoutSummary, inputBudget, policyProfile, signal } = params
    const messages: Array<Record<string, unknown>> = [systemMessage]
    const costs = [baseTokens]
    let totalTokens = baseTokens
    const hardFloor = Math.max(1024, Math.floor(inputBudget * 0.18))
    let remaining = Math.max(hardFloor, inputBudget - baseTokens)

    const groups = this.groupTurnsForBudget(nonSystemTurns, turnMessages, turnCosts)
    const selectedGroups: typeof groups = []
    const desiredTailGroups = Math.min(groups.length, Math.max(1, Math.ceil(policyProfile.minTailTurns / 2)))
    const protectedTailGroups = Math.min(groups.length, 2)
    const summaryReserve = (handoffContext || segments)
      ? Math.min(Math.floor(inputBudget * 0.2), 4096)
      : 0

    for (let index = groups.length - 1; index >= 0; index -= 1) {
      const group = groups[index]
      const mustKeep = selectedGroups.length < protectedTailGroups
      const shouldKeepTail = selectedGroups.length < desiredTailGroups
        && group.tokens <= Math.floor(Math.max(1024, inputBudget - summaryReserve) * 0.35)
        && remaining - group.tokens >= summaryReserve
      if (mustKeep || shouldKeepTail) {
        selectedGroups.push(group)
        remaining -= Math.min(group.tokens, remaining)
      } else {
        break
      }
    }
    selectedGroups.reverse()

    const firstSelectedIndex = selectedGroups[0]?.firstIndex ?? nonSystemTurns.length
    const omittedTurns = nonSystemTurns.slice(0, firstSelectedIndex)
    const summaryMessages: Array<Record<string, unknown>> = []
    const segmentBudget = Math.max(0, Math.min(policyProfile.maxSegmentTokens, Math.floor(inputBudget * 0.25)))
    const history = this.renderSegments(segments, segmentBudget)
    if (handoffContext) {
      summaryMessages.push(this.contextMessage(handoffContext))
    }
    if (history.text) {
      summaryMessages.push(this.contextMessage(history.text))
    }

    if (omittedTurns.length > 0) {
      summaryMessages.push(this.contextMessage([
        '<windowed_history_summary>',
        `${omittedTurns.length} older live turn${omittedTurns.length === 1 ? '' : 's'} omitted from this request to fit the active model context window. Re-read files or inspect history when exact evidence is needed.`,
        '</windowed_history_summary>',
      ].join('\n')))
    }

    const shorterHandoff = history.includesHandoffSummary && handoffWithoutSummary
      ? this.contextMessage(handoffWithoutSummary) : undefined
    const summaryCosts = await countContextMessageTokens(shorterHandoff ? [...summaryMessages, shorterHandoff] : summaryMessages, signal)
    signal?.throwIfAborted()
    if (shorterHandoff) {
      const shorterCost = summaryCosts.pop()!
      const tailCost = selectedGroups.reduce((sum, group) => sum + group.tokens, 0)
      const available = Math.min(remaining, inputBudget - baseTokens - tailCost)
      // Remove the repeated copy only when both messages fit after the protected tail.
      if (shorterCost + summaryCosts[1]! <= available) {
        summaryMessages[0] = shorterHandoff
        summaryCosts[0] = shorterCost
        remaining = available
      }
    }
    for (const [index, summaryMessage] of summaryMessages.entries()) {
      const tokens = summaryCosts[index]!
      const isPrimaryHandoff = Boolean(handoffContext) && index === 0 && tokens <= Math.floor(inputBudget * 0.35)
      if (tokens <= remaining || isPrimaryHandoff) {
        messages.push(summaryMessage)
        costs.push(tokens)
        totalTokens += tokens
        remaining = Math.max(0, remaining - tokens)
      }
    }

    for (const group of selectedGroups) {
      messages.push(...group.messages)
      costs.push(...group.costs)
      totalTokens += group.tokens
    }

    while (totalTokens > inputBudget && messages.length > 2) {
      const removableIndex = messages.findIndex((message, index) =>
        index > 0 && typeof message.content === 'string' && String(message.content).includes('<compressed_conversation_history>')
      )
      if (removableIndex > 0) {
        messages.splice(removableIndex, 1)
        totalTokens -= costs.splice(removableIndex, 1)[0]!
        continue
      }
      const firstSummary = messages.findIndex((message, index) =>
        index > 0 && typeof message.content === 'string' && String(message.content).includes('<windowed_history_summary>')
      )
      if (firstSummary <= 0) break
      messages.splice(firstSummary, 1)
      totalTokens -= costs.splice(firstSummary, 1)[0]!
    }

    return totalTokens > inputBudget
      ? this.shrinkOversizedToolMessages(messages, costs, totalTokens, inputBudget, signal)
      : messages
  }

  private groupTurnsForBudget(
    turns: AgentTurn[],
    turnMessages: Array<Array<Record<string, unknown>>>,
    turnCosts: number[],
  ): Array<{ firstIndex: number; messages: Array<Record<string, unknown>>; costs: number[]; tokens: number }> {
    const groups: Array<{ firstIndex: number; messages: Array<Record<string, unknown>>; costs: number[]; tokens: number }> = []
    let firstCost = 0

    for (let index = 0; index < turns.length; index += 1) {
      const turn = turns[index]
      const firstIndex = index
      let messages = turnMessages[index]!
      if (turn.role === 'assistant' && turn.toolCalls && turns[index + 1]?.role === 'tool_result') {
        index += 1
        messages = [...messages, ...turnMessages[index]!]
      }
      const costs = turnCosts.slice(firstCost, firstCost + messages.length)
      firstCost += messages.length
      groups.push({
        firstIndex,
        messages,
        costs,
        tokens: costs.reduce((total, value) => total + value, 0),
      })
    }

    return groups
  }

  private async shrinkOversizedToolMessages(
    messages: Array<Record<string, unknown>>,
    costs: number[],
    totalTokens: number,
    inputBudget: number,
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>>> {
    const MIN_SHRUNK_TOOL_CHARS = 512
    const TRUNCATION_SUFFIX = '\n<truncated_for_active_context_window />'

    const measureToolMessageChars = (message: Record<string, unknown>): number => {
      if (message.role === 'tool' && typeof message.content === 'string') {
        return message.content.length
      }
      if (message.role === 'user' && Array.isArray(message.content)) {
        let chars = 0
        for (const block of message.content as Array<Record<string, unknown>>) {
          if (!block || typeof block !== 'object' || block.type !== 'tool_result') continue
          if (typeof block.content === 'string') {
            chars += block.content.length
          } else if (Array.isArray(block.content)) {
            for (const part of block.content as Array<Record<string, unknown>>) {
              if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
                chars += part.text.length
              }
            }
          }
        }
        return chars
      }
      return 0
    }

    const truncateToolText = (text: string, maxChars: number): string => {
      if (text.length <= maxChars) return text
      const bodyBudget = Math.max(64, maxChars - TRUNCATION_SUFFIX.length)
      const truncated = truncateHeadTailUtf16(text, bodyBudget)
      return truncated.truncated ? `${truncated.text}${TRUNCATION_SUFFIX}` : text
    }

    const exhausted = new Set<number>()
    const maxPasses = Math.max(8, messages.length * 3)

    for (let pass = 0; pass < maxPasses && totalTokens > inputBudget; pass += 1) {
      let targetIndex = -1
      let largestCost = -1
      let targetChars = 0

      for (let index = 0; index < messages.length; index += 1) {
        if (exhausted.has(index)) continue
        const chars = measureToolMessageChars(messages[index]!)
        if (chars <= MIN_SHRUNK_TOOL_CHARS) continue
        const cost = costs[index] ?? 0
        if (cost > largestCost) {
          largestCost = cost
          targetIndex = index
          targetChars = chars
        }
      }

      if (targetIndex < 0) break

      const message = messages[targetIndex]!
      const currentCost = costs[targetIndex] ?? 0
      const excessTokens = totalTokens - inputBudget
      const desiredTokens = Math.max(128, currentCost - excessTokens)
      const charsPerToken = currentCost > 0 ? targetChars / currentCost : 3
      const nextTotalChars = Math.max(
        MIN_SHRUNK_TOOL_CHARS,
        Math.min(targetChars - 1, Math.floor(desiredTokens * charsPerToken * 0.85)),
      )

      let shortened: Record<string, unknown> | null = null
      if (message.role === 'tool' && typeof message.content === 'string') {
        const nextContent = truncateToolText(message.content, nextTotalChars)
        if (nextContent.length < message.content.length) {
          shortened = { ...message, content: nextContent }
        }
      } else if (message.role === 'user' && Array.isArray(message.content)) {
        const ratio = nextTotalChars / Math.max(1, targetChars)
        let changed = false
        const nextBlocks = (message.content as Array<Record<string, unknown>>).map(block => {
          if (!block || typeof block !== 'object' || block.type !== 'tool_result') return block
          if (typeof block.content === 'string') {
            const cap = Math.max(MIN_SHRUNK_TOOL_CHARS, Math.floor(block.content.length * ratio))
            const nextContent = truncateToolText(block.content, cap)
            if (nextContent.length < block.content.length) {
              changed = true
              return { ...block, content: nextContent }
            }
            return block
          }
          if (Array.isArray(block.content)) {
            let innerChanged = false
            const inner = (block.content as Array<Record<string, unknown>>).map(part => {
              if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
                const cap = Math.max(MIN_SHRUNK_TOOL_CHARS, Math.floor(part.text.length * ratio))
                const nextText = truncateToolText(part.text, cap)
                if (nextText.length < part.text.length) {
                  innerChanged = true
                  return { ...part, text: nextText }
                }
              }
              return part
            })
            if (innerChanged) {
              changed = true
              return { ...block, content: inner }
            }
          }
          return block
        })
        if (changed) {
          shortened = { ...message, content: nextBlocks }
        }
      }

      if (!shortened) {
        exhausted.add(targetIndex)
        continue
      }

      const [newCost] = await countContextMessageTokens([shortened], signal)
      signal?.throwIfAborted()
      messages[targetIndex] = shortened
      totalTokens += newCost! - currentCost
      costs[targetIndex] = newCost!
      if (newCost! >= currentCost || measureToolMessageChars(shortened) <= MIN_SHRUNK_TOOL_CHARS) {
        exhausted.add(targetIndex)
      }
    }

    return messages
  }

  private contextMessage(text: string): Record<string, unknown> {
    return {
      role: 'user',
      content: text,
    }
  }

  /**
   * Replace the current context snapshot with provider-reported values.
   * Input is the complete prompt context, output is the content appended by
   * the response, and cached is the subset of input served from cache.
   */
  updateCurrentContextUsage(inputTokens: number, outputTokens: number, cachedTokens = 0): void {
    this.currentContextUsage = {
      input: inputTokens,
      output: outputTokens,
      cached: Math.max(0, cachedTokens),
      total: inputTokens + outputTokens,
      source: inputTokens > 0 || outputTokens > 0 ? 'provider' : 'unknown',
    }
  }

  getCurrentContextUsage(): TokenUsage {
    return this.currentContextUsage ?? { source: 'unknown' }
  }

  /**
   * Reset state for a new session.
   */
  reset(): void {
    this.currentContextUsage = null
  }

  /**
   * Clears the cached provider usage snapshot after conversation rollback or rewind.
   * Subsequent occupancy reads report `unknown` until the next provider response
   * supplies authoritative token usage.
   */
  restoreBaseline(_turns?: AgentTurn[], _systemPrompt?: string): void {
    this.currentContextUsage = null
  }


}
