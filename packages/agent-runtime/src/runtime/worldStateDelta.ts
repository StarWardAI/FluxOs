import { createHash } from 'node:crypto'
import type { AgentTurn } from '@fluxos/contracts/agentTypes'

export const WORLD_STATE_SECTION_KEYS = [
  'workspace_env',
  'workspace_instructions',
  'collaboration_mode',
  'available_skills',
  'emphasized_capabilities',
] as const

export type WorldStateSectionKey = typeof WORLD_STATE_SECTION_KEYS[number]

export interface WorldStateInput {
  workspaceEnv?: string | null
  workspaceInstructions?: string | null
  collaborationMode?: string | null
  availableSkills?: string | null
  emphasizedCapabilities?: string | null
}

export interface WorldStateDeltaResult {
  changedSections: WorldStateSectionKey[]
  deltaText: string
  byteLength: number
  digests: Record<WorldStateSectionKey, string>
}

const EMPTY_DIGEST = sha256('')

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Strips redundant outer XML wrappers (such as `<workspace_memory>...</workspace_memory>`
 * or `<workspace_instructions>...</workspace_instructions>`) so sections inside
 * `<system-reminder>` never suffer from double tag nesting (`SPEC-21` §1.1 & §2.1).
 */
export function normalizeWorldStateSectionContent(
  section: WorldStateSectionKey,
  raw: string | null | undefined,
): string {
  let text = String(raw ?? '').replace(/\r\n/g, '\n').trim()
  if (!text) return ''

  const candidateTags = section === 'workspace_instructions'
    ? ['workspace_instructions', 'workspace_memory']
    : [section]

  let stripped = true
  while (stripped && text) {
    stripped = false
    for (const tag of candidateTags) {
      const openPrefix = `<${tag}`
      const closeSuffix = `</${tag}>`
      if (text.startsWith(openPrefix) && text.endsWith(closeSuffix)) {
        const openEnd = text.indexOf('>')
        if (openEnd !== -1 && openEnd < text.length - closeSuffix.length) {
          text = text.slice(openEnd + 1, text.length - closeSuffix.length).trim()
          stripped = true
          break
        }
      }
    }
  }
  return text
}

/**
 * Incremental SHA-256 environment state machine (`SPEC-21` §2.1).
 *
 * Emits a clean `<system-reminder>` synthetic block on Turn 1 and **0 bytes**
 * on subsequent turns unless one or more tracked dimensions actually changed,
 * in which case ONLY the changed dimensions are emitted.
 */
export class WorldStateDeltaTracker {
  private readonly lastDigests = new Map<WorldStateSectionKey, string>()

  reset(): void {
    this.lastDigests.clear()
  }

  hasBaseline(): boolean {
    return this.lastDigests.size > 0
  }

  getDigests(): Partial<Record<WorldStateSectionKey, string>> {
    return Object.fromEntries(this.lastDigests.entries()) as Partial<Record<WorldStateSectionKey, string>>
  }

  restoreDigests(snapshot: Partial<Record<WorldStateSectionKey, string>>): void {
    this.lastDigests.clear()
    for (const key of WORLD_STATE_SECTION_KEYS) {
      const val = snapshot[key]
      if (typeof val === 'string') {
        this.lastDigests.set(key, val)
      }
    }
  }

  consumeDelta(input: WorldStateInput, transientBlocks: readonly string[] = []): WorldStateDeltaResult {
    const rawMap: Record<WorldStateSectionKey, string | null | undefined> = {
      workspace_env: input.workspaceEnv,
      workspace_instructions: input.workspaceInstructions,
      collaboration_mode: input.collaborationMode,
      available_skills: input.availableSkills,
      emphasized_capabilities: input.emphasizedCapabilities,
    }

    const changedSections: WorldStateSectionKey[] = []
    const renderedBlocks: string[] = []
    const digests = {} as Record<WorldStateSectionKey, string>

    for (const key of WORLD_STATE_SECTION_KEYS) {
      const normalized = normalizeWorldStateSectionContent(key, rawMap[key])
      const nextDigest = normalized ? sha256(normalized) : EMPTY_DIGEST
      digests[key] = nextDigest

      const prevDigest = this.lastDigests.get(key)
      if (prevDigest === undefined) {
        this.lastDigests.set(key, nextDigest)
        if (normalized) {
          changedSections.push(key)
          renderedBlocks.push(`<${key}>\n${normalized}\n</${key}>`)
        }
        continue
      }

      if (prevDigest === nextDigest) {
        continue
      }

      this.lastDigests.set(key, nextDigest)
      changedSections.push(key)
      if (normalized) {
        renderedBlocks.push(`<${key}>\n${normalized}\n</${key}>`)
      } else if (key === 'workspace_instructions' || key === 'available_skills') {
        renderedBlocks.push(`<${key} state="cleared" />`)
      }
    }

    for (const block of transientBlocks) {
      const trimmed = block.trim()
      if (trimmed) renderedBlocks.push(trimmed)
    }

    if (renderedBlocks.length === 0) {
      return {
        changedSections,
        deltaText: '',
        byteLength: 0,
        digests,
      }
    }

    const deltaText = `<system-reminder>\n${renderedBlocks.join('\n\n')}\n</system-reminder>`
    return {
      changedSections,
      deltaText,
      byteLength: Buffer.byteLength(deltaText, 'utf8'),
      digests,
    }
  }

  /**
   * Reconstructs baseline section digests from persisted `<system-reminder>`
   * synthetic delta turns when resuming a conversation.
   */
  rehydrateFromTurns(turns: readonly AgentTurn[]): void {
    this.lastDigests.clear()
    let sawWorldStateTurn = false

    for (const turn of turns) {
      if (turn.role !== 'user') continue
      const candidates: string[] = []
      if (
        turn.metadata?.internalKind === 'world_state_delta'
        || (turn.content.trim().startsWith('<system-reminder>') && turn.content.trim().endsWith('</system-reminder>'))
      ) {
        candidates.push(turn.content)
      }
      const persistedCtx = turn.metadata?.runtimeContext
      if (
        typeof persistedCtx === 'string'
        && persistedCtx.trim().startsWith('<system-reminder>')
        && persistedCtx.trim().endsWith('</system-reminder>')
      ) {
        candidates.push(persistedCtx)
      }
      if (candidates.length === 0) continue

      sawWorldStateTurn = true
      for (const candidate of candidates) {
        for (const key of WORLD_STATE_SECTION_KEYS) {
          const clearedRe = new RegExp(`<${key}\\s+state="cleared"\\s*/>`)
          if (clearedRe.test(candidate)) {
            this.lastDigests.set(key, EMPTY_DIGEST)
            continue
          }
          const blockRe = new RegExp(`<${key}>\\n?([\\s\\S]*?)\\n?</${key}>`)
          const match = blockRe.exec(candidate)
          if (match) {
            const normalized = normalizeWorldStateSectionContent(key, match[1])
            this.lastDigests.set(key, normalized ? sha256(normalized) : EMPTY_DIGEST)
          }
        }
      }
    }

    if (sawWorldStateTurn) {
      for (const key of WORLD_STATE_SECTION_KEYS) {
        if (!this.lastDigests.has(key)) {
          this.lastDigests.set(key, EMPTY_DIGEST)
        }
      }
    }
  }
}
