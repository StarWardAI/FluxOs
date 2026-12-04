import { describe, expect, it } from 'vitest'
import { clampYieldTimeMs, MAX_YIELD_TIME_MS, MIN_YIELD_TIME_MS, shouldAutoBackgroundCommand } from './commandExecutionPolicy'

describe('clampYieldTimeMs', () => {
  it('clamps yield_time_ms strictly into [250, 300_000]', () => {
    expect(clampYieldTimeMs(0)).toBe(MIN_YIELD_TIME_MS)
    expect(clampYieldTimeMs(100)).toBe(250)
    expect(clampYieldTimeMs(300)).toBe(300)
    expect(clampYieldTimeMs(999_999)).toBe(MAX_YIELD_TIME_MS)
    expect(clampYieldTimeMs(Number.NaN)).toBe(MIN_YIELD_TIME_MS)
  })
})

describe('shouldAutoBackgroundCommand', () => {
  it.each([
    'npm install',
    'pnpm add react',
    'yarn install --immutable',
    'bun run build',
    'npx vitest run',
    'uv sync',
    'cargo test',
    'dotnet restore',
  ])('moves long-running command to the background: %s', command => {
    expect(shouldAutoBackgroundCommand(command)).toBe(true)
  })

  it.each([
    'git status',
    'node --version',
    'npm list',
    'rg --files',
    'echo "make sure this stays foreground"',
    'git commit -m "cargo test passed"',
    'python -c "print(\'npm run dev\')"',
  ])('keeps bounded command in the foreground: %s', command => {
    expect(shouldAutoBackgroundCommand(command)).toBe(false)
  })
})
