export const MIN_YIELD_TIME_MS = 250
export const MAX_YIELD_TIME_MS = 300_000

export function clampYieldTimeMs(value: number): number {
  if (!Number.isFinite(value)) return MIN_YIELD_TIME_MS
  return Math.max(MIN_YIELD_TIME_MS, Math.min(MAX_YIELD_TIME_MS, Math.floor(value)))
}
