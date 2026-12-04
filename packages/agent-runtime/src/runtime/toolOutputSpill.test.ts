import { afterEach, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getFluxOsSpillRoot,
  isFluxOsSpillPath,
  pruneExpiredFluxOsSpillDirs,
  SPILL_GC_MAX_AGE_MS,
  ToolOutputStore,
} from './toolOutputStore'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('ToolOutputStore real disk spill & >7-day async GC (SPEC-20)', () => {
  it('writes full multi-MB outputs atomically to session-<hash>/<callId>-<safeTool>.log with 0o700/0o600 permissions', () => {
    const customSpillRoot = mkdtempSync(join(tmpdir(), 'fluxos-spill-unit-'))
    tempDirs.push(customSpillRoot)

    const store = new ToolOutputStore({
      entries: 4,
      sourceChars: 100_000,
      totalChars: 200_000,
      ttlMs: 30 * 60_000,
      spillRootDir: customSpillRoot,
    })

    // Create a 2.5 MB pytest/cargo failure output (> sourceChars 100_000, <= 64 MiB)
    const lines = [
      '=== cargo test --workspace ===',
      ...Array.from({ length: 199 }, (_, i) => `test mod_${i}::case_ok ... ok`),
      'thread "core::delta::panicked" at src/lib.rs:200:9: assertion `left == right` failed',
      ...Array.from({ length: 199 }, (_, i) => `padding_${'x'.repeat(12_000)}_${i}`),
      'test result: FAILED. 398 passed; 1 failed;',
    ]
    const bigText = lines.join('\n')
    expect(Buffer.byteLength(bigText, 'utf8')).toBeGreaterThan(2 * 1024 * 1024)

    const ref = store.save(
      bigText,
      { id: 'call_42/unsafe..id', name: 'mcp__server/run:test', arguments: { command: 'cargo test' } },
      'session-test-123',
    )

    expect(ref).toBeDefined()
    expect(ref!.spillPath).toBeDefined()
    expect(existsSync(ref!.spillPath!)).toBe(true)
    expect(ref!.spillPath!).toMatch(/session-[a-f0-9]{12}[\\/]call_42_unsafe_id-mcp__server_run_test\.log$/)
    expect(readFileSync(ref!.spillPath!, 'utf8')).toBe(bigText)

    if (process.platform !== 'win32') {
      const fileMode = statSync(ref!.spillPath!).mode & 0o777
      const dirMode = statSync(join(ref!.spillPath!, '..')).mode & 0o777
      expect(fileMode).toBe(0o600)
      expect(dirMode).toBe(0o700)
    }

    // Even though payload exceeded in-memory sourceChars, read() slices seamlessly from spillPath!
    const slice = store.read(ref!.id, 0, 120, 'session-test-123', () => undefined)
    expect(slice.output).toBe(bigText.slice(0, 120))
    expect(slice.outputSource.spillPath).toBe(ref!.spillPath)
  })

  it('validates spill paths strictly and rejects traversal or symlink escapes', () => {
    const customSpillRoot = mkdtempSync(join(tmpdir(), 'fluxos-spill-guard-'))
    const outsideDir = mkdtempSync(join(tmpdir(), 'fluxos-outside-secret-'))
    tempDirs.push(customSpillRoot, outsideDir)

    const sessionDir = join(customSpillRoot, 'session-abcdef012345')
    mkdirSync(sessionDir, { recursive: true })
    const validLog = join(sessionDir, 'c1-run_command.log')
    writeFileSync(validLog, 'ok')

    const secretFile = join(outsideDir, 'secret.txt')
    writeFileSync(secretFile, 'top-secret')
    const escapingSymlink = join(sessionDir, 'escape.log')
    symlinkSync(secretFile, escapingSymlink)

    expect(ToolOutputStore.getSpillRootDir()).toBe(getFluxOsSpillRoot())
    expect(isFluxOsSpillPath(validLog, customSpillRoot)).toBe(true)
    expect(isFluxOsSpillPath(join(sessionDir, '..', '..', basenameOrSegment(outsideDir), 'secret.txt'), customSpillRoot)).toBe(false)
    expect(isFluxOsSpillPath('relative/path.log', customSpillRoot)).toBe(false)
    expect(isFluxOsSpillPath(secretFile, customSpillRoot)).toBe(false)
    expect(isFluxOsSpillPath(escapingSymlink, customSpillRoot)).toBe(false)
  })

  it('prunes >7-day expired session spill directories asynchronously while keeping active sessions', async () => {
    const customSpillRoot = mkdtempSync(join(tmpdir(), 'fluxos-spill-gc-'))
    tempDirs.push(customSpillRoot)

    const staleSession = join(customSpillRoot, 'session-000000000001')
    const freshSession = join(customSpillRoot, 'session-000000000002')
    mkdirSync(staleSession, { recursive: true })
    mkdirSync(freshSession, { recursive: true })
    const staleLog = join(staleSession, 'old-run_command.log')
    const freshLog = join(freshSession, 'new-run_command.log')
    writeFileSync(staleLog, 'stale')
    writeFileSync(freshLog, 'fresh')

    const eightDaysAgo = new Date(Date.now() - SPILL_GC_MAX_AGE_MS - 24 * 60 * 60_000)
    utimesSync(staleLog, eightDaysAgo, eightDaysAgo)
    utimesSync(staleSession, eightDaysAgo, eightDaysAgo)

    const removed = await pruneExpiredFluxOsSpillDirs(customSpillRoot)
    expect(removed).toBe(1)
    expect(existsSync(staleSession)).toBe(false)
    expect(existsSync(freshLog)).toBe(true)
  })
})

function basenameOrSegment(p: string): string {
  return p.replace(/\\/g, '/').split('/').filter(Boolean).pop() || ''
}
