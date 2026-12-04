import { describe, expect, it } from 'vitest'
import { DEFAULT_HEAD_TAIL_MAX_BYTES, HeadTailBuffer } from './headTailBuffer'

describe('HeadTailBuffer', () => {
  it('retains exact output without marker when total bytes are within the 1 MiB budget', () => {
    const buf = new HeadTailBuffer()
    expect(buf.maxBytes).toBe(DEFAULT_HEAD_TAIL_MAX_BYTES)
    expect(buf.headCapacity).toBe(512 * 1024)
    expect(buf.tailCapacity).toBe(512 * 1024)

    // Multi-byte UTF-8 straddling the 512 KiB internal head/tail boundary without overflow
    const prefix = 'a'.repeat(512 * 1024 - 1)
    const bridge = '🚀end-of-log\n' // 4-byte emoji right across byte 524287..524290
    buf.append(prefix)
    buf.append(bridge)

    const snap = buf.snapshot()
    expect(snap.truncated).toBe(false)
    expect(snap.omittedBytes).toBe(0)
    expect(snap.text).toBe(prefix + bridge)
    expect(snap.text).not.toContain('bytes omitted')
  })

  it('retains exact 512 KiB head + 512 KiB tail and accurate omitted count on 3 MiB output', () => {
    const buf = new HeadTailBuffer()
    const chunkSize = 64 * 1024
    const totalChunks = 48 // 48 * 64 KiB = 3 MiB (3,145,728 bytes)

    for (let i = 0; i < totalChunks; i += 1) {
      const fill = String(i % 10)
      const tag = `[BLOCK-${String(i).padStart(2, '0')}]`
      const block = tag + fill.repeat(chunkSize - tag.length)
      buf.append(block)
    }

    const snap = buf.snapshot()
    expect(snap.totalBytes).toBe(3 * 1024 * 1024)
    expect(snap.truncated).toBe(true)
    expect(snap.headBytes).toBe(512 * 1024)
    expect(snap.tailBytes).toBe(512 * 1024)
    expect(snap.omittedBytes).toBe(2 * 1024 * 1024)
    expect(snap.text.startsWith('[BLOCK-00]')).toBe(true)
    expect(snap.text).toContain('\n... [2097152 bytes omitted] ...\n')
    expect(snap.text).toContain('[BLOCK-47]')
    expect(snap.text).not.toContain('[BLOCK-20]')
  })

  it('trims split multi-byte UTF-8 sequences cleanly at both head end and tail start without U+FFFD', () => {
    // 10 bytes head + 10 bytes tail = 20 bytes total budget
    const buf = new HeadTailBuffer({ maxBytes: 20 })
    // 'ab' (2B) + '星河璀璨' (4 * 3B = 12B) + '🚀🔥✨' (3 * 4B = 12B) + 'yz' (2B) = 28 bytes
    const full = Buffer.from('ab星河璀璨🚀🔥✨yz', 'utf8')
    // Stream byte-by-byte to stress arbitrary chunk boundaries
    for (let i = 0; i < full.length; i += 3) {
      buf.append(full.subarray(i, Math.min(full.length, i + 3)))
    }

    const snap = buf.snapshot()
    expect(snap.truncated).toBe(true)
    expect(snap.text.includes('\uFFFD')).toBe(false)
    expect(snap.headBytes + snap.omittedBytes + snap.tailBytes).toBe(full.length)
    expect(snap.text.startsWith('ab星河')).toBe(true)
    expect(snap.text.endsWith('🔥✨yz')).toBe(true)
    expect(snap.text).toContain(`\n... [${snap.omittedBytes} bytes omitted] ...\n`)
  })
})
