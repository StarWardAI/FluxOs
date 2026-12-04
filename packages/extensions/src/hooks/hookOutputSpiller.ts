import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const MAX_HOOK_OUTPUT_TOKENS = 2_500
export const MAX_HOOK_OUTPUT_CHARS = 10_000

export interface HookOutputSpillerOptions {
  tempDir?: string
  maxChars?: number
}

export interface HookOutputSpillResult {
  text: string
  spilled: boolean
  spillPath?: string
}

function sanitizeSessionSegment(sessionId: string | undefined): string {
  const cleaned = (sessionId ?? 'default')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 96)
  return cleaned || 'default'
}

export class HookOutputSpiller {
  private readonly tempDir: string
  private readonly maxChars: number

  constructor(options: HookOutputSpillerOptions = {}) {
    this.tempDir = options.tempDir ?? tmpdir()
    this.maxChars = Math.max(256, Math.floor(options.maxChars ?? MAX_HOOK_OUTPUT_CHARS))
  }

  spillIfNeeded(rawText: string, sessionId?: string): HookOutputSpillResult {
    if (!rawText || rawText.length <= this.maxChars) {
      return { text: rawText, spilled: false }
    }

    const safeSession = sanitizeSessionSegment(sessionId)
    const sessionDir = join(this.tempDir, 'fluxagent-hook-outputs', safeSession)
    const spillPath = join(sessionDir, `${randomUUID()}.log`)

    let persistedPath: string | undefined
    try {
      mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
      writeFileSync(spillPath, rawText, { encoding: 'utf8', mode: 0o600 })
      persistedPath = spillPath
    } catch {
      persistedPath = undefined
    }

    const footer = persistedPath
      ? `\n[Full hook output saved to: ${persistedPath}]`
      : '\n[Full hook output truncated]'
    const markerReserve = 64 + footer.length
    const availablePreviewChars = Math.max(128, this.maxChars - markerReserve)
    const headLen = Math.floor(availablePreviewChars / 2)
    const tailLen = availablePreviewChars - headLen
    const omittedCount = Math.max(0, rawText.length - headLen - tailLen)

    const head = rawText.slice(0, headLen)
    const tail = rawText.slice(rawText.length - tailLen)
    const preview = `${head}\n... [${omittedCount} chars omitted] ...\n${tail}${footer}`

    return {
      text: preview,
      spilled: Boolean(persistedPath),
      ...(persistedPath ? { spillPath: persistedPath } : {}),
    }
  }
}

export function spillHookOutputIfNeeded(
  rawText: string,
  sessionId?: string,
  options?: HookOutputSpillerOptions,
): HookOutputSpillResult {
  return new HookOutputSpiller(options).spillIfNeeded(rawText, sessionId)
}
