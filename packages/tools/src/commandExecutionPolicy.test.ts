import { describe, expect, it } from 'vitest'
import { clampYieldTimeMs, MAX_YIELD_TIME_MS, MIN_YIELD_TIME_MS } from './commandExecutionPolicy'

describe('clampYieldTimeMs', () => {
  it('clamps yield_time_ms strictly into [250, 300_000]', () => {
    expect(clampYieldTimeMs(0)).toBe(MIN_YIELD_TIME_MS)
    expect(clampYieldTimeMs(100)).toBe(250)
    expect(clampYieldTimeMs(300)).toBe(300)
    expect(clampYieldTimeMs(999_999)).toBe(MAX_YIELD_TIME_MS)
    expect(clampYieldTimeMs(Number.NaN)).toBe(MIN_YIELD_TIME_MS)
  })
})
