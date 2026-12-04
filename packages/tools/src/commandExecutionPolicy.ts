export const MIN_YIELD_TIME_MS = 250
export const MAX_YIELD_TIME_MS = 300_000

export function clampYieldTimeMs(value: number): number {
  if (!Number.isFinite(value)) return MIN_YIELD_TIME_MS
  return Math.max(MIN_YIELD_TIME_MS, Math.min(MAX_YIELD_TIME_MS, Math.floor(value)))
}

const SEGMENT_START = /(?:^|[;&|]\s*|\(\s*)(?:sudo\s+)?(?:env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?/
const PACKAGE_MANAGER_COMMAND = new RegExp(`${SEGMENT_START.source}(?:npm|pnpm|yarn|bun)\\s+(?:i|install|ci|add|update|upgrade|link|rebuild|dedupe|prune)\\b`, 'i')
const PACKAGE_SCRIPT_COMMAND = new RegExp(`${SEGMENT_START.source}(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:build|test|type-check|lint|check|dev|watch|start)\\b`, 'i')
const TOOLCHAIN_COMMAND = new RegExp(`${SEGMENT_START.source}(?:(?:npx|pnpm\\s+dlx|bunx)\\s+(?:tsc|vitest|jest|eslint|prettier)\\b|(?:pip|pip3|uv)\\s+(?:install|sync)\\b|cargo\\s+(?:build|check|test|fetch|install)\\b|go\\s+(?:build|test|generate)\\b|dotnet\\s+(?:restore|build|test)\\b|(?:mvn|gradle|make)(?:\\s|$))`, 'i')

function stripQuotedText(command: string): string {
  return command.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""')
}

export function shouldAutoBackgroundCommand(command: string): boolean {
  const normalized = stripQuotedText(command).replace(/\s+/g, ' ').trim()
  if (!normalized) return false
  return PACKAGE_MANAGER_COMMAND.test(normalized)
    || PACKAGE_SCRIPT_COMMAND.test(normalized)
    || TOOLCHAIN_COMMAND.test(normalized)
}
