export const DEFAULT_HEAD_TAIL_MAX_BYTES = 1_048_576 // 1 MiB (512 KiB head + 512 KiB tail)

export interface HeadTailBufferOptions {
  maxBytes?: number
  headBytes?: number
  tailBytes?: number
}

export interface HeadTailSnapshot {
  text: string
  headBytes: number
  tailBytes: number
  omittedBytes: number
  totalBytes: number
  truncated: boolean
}

function utf8ExpectedSequenceLength(leadByte: number): number {
  if ((leadByte & 0x80) === 0x00) return 1
  if ((leadByte & 0xe0) === 0xc0) return 2
  if ((leadByte & 0xf0) === 0xe0) return 3
  if ((leadByte & 0xf8) === 0xf0) return 4
  return 1
}

/**
 * Count trailing bytes (0..3) at the end of `buf` that belong to an incomplete
 * multi-byte UTF-8 sequence cut off at the end of the head buffer.
 */
function countIncompleteTrailingUtf8Bytes(buf: Buffer): number {
  const len = buf.length
  if (len === 0) return 0
  const maxBack = Math.min(4, len)
  for (let back = 1; back <= maxBack; back += 1) {
    const byte = buf[len - back]!
    // Continuation byte 10xxxxxx: keep scanning backwards for its lead byte
    if ((byte & 0xc0) === 0x80) {
      continue
    }
    const expected = utf8ExpectedSequenceLength(byte)
    return back < expected ? back : 0
  }
  return 0
}

/**
 * Count leading continuation bytes (0..3) at the start of `buf` that belong to a
 * multi-byte UTF-8 sequence whose lead byte was evicted into the omitted middle gap.
 */
function countLeadingOrphanUtf8Bytes(buf: Buffer): number {
  const limit = Math.min(3, buf.length)
  let count = 0
  while (count < limit && (buf[count]! & 0xc0) === 0x80) {
    count += 1
  }
  return count
}

export class HeadTailBuffer {
  readonly headCapacity: number
  readonly tailCapacity: number
  readonly maxBytes: number

  private readonly headBuf: Buffer
  private headLength = 0

  private readonly tailRing: Buffer
  private tailStart = 0
  private tailLength = 0

  private _totalBytes = 0

  constructor(options: HeadTailBufferOptions = {}) {
    if (options.headBytes !== undefined || options.tailBytes !== undefined) {
      const h = Math.max(0, Math.floor(options.headBytes ?? Math.floor(DEFAULT_HEAD_TAIL_MAX_BYTES / 2)))
      const t = Math.max(0, Math.floor(options.tailBytes ?? Math.floor(DEFAULT_HEAD_TAIL_MAX_BYTES / 2)))
      this.headCapacity = h
      this.tailCapacity = t
      this.maxBytes = h + t
    } else {
      const total = Math.max(0, Math.floor(options.maxBytes ?? DEFAULT_HEAD_TAIL_MAX_BYTES))
      this.headCapacity = Math.floor(total / 2)
      this.tailCapacity = total - this.headCapacity
      this.maxBytes = total
    }

    this.headBuf = Buffer.allocUnsafe(this.headCapacity)
    this.tailRing = Buffer.allocUnsafe(this.tailCapacity)
  }

  get totalBytes(): number {
    return this._totalBytes
  }

  get truncated(): boolean {
    return this._totalBytes > this.maxBytes
  }

  get retainedBytes(): number {
    return this.snapshot().headBytes + this.snapshot().tailBytes
  }

  get omittedBytes(): number {
    return this.snapshot().omittedBytes
  }

  clear(): void {
    this.headLength = 0
    this.tailStart = 0
    this.tailLength = 0
    this._totalBytes = 0
  }

  append(chunk: Buffer | Uint8Array | string): void {
    const bytes = typeof chunk === 'string'
      ? Buffer.from(chunk, 'utf8')
      : Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)

    if (bytes.length === 0) return
    this._totalBytes += bytes.length

    let offset = 0
    if (this.headLength < this.headCapacity) {
      const toHead = Math.min(this.headCapacity - this.headLength, bytes.length)
      bytes.copy(this.headBuf, this.headLength, 0, toHead)
      this.headLength += toHead
      offset = toHead
    }

    const remaining = bytes.length - offset
    if (remaining <= 0 || this.tailCapacity === 0) return

    if (remaining >= this.tailCapacity) {
      // Only the final `tailCapacity` bytes survive in the rolling tail
      bytes.copy(this.tailRing, 0, bytes.length - this.tailCapacity, bytes.length)
      this.tailStart = 0
      this.tailLength = this.tailCapacity
      return
    }

    const writePos = (this.tailStart + this.tailLength) % this.tailCapacity
    const firstPart = Math.min(remaining, this.tailCapacity - writePos)
    bytes.copy(this.tailRing, writePos, offset, offset + firstPart)
    if (firstPart < remaining) {
      bytes.copy(this.tailRing, 0, offset + firstPart, offset + remaining)
    }

    if (this.tailLength + remaining <= this.tailCapacity) {
      this.tailLength += remaining
    } else {
      const evicted = this.tailLength + remaining - this.tailCapacity
      this.tailStart = (this.tailStart + evicted) % this.tailCapacity
      this.tailLength = this.tailCapacity
    }
  }

  private extractRawTail(): Buffer {
    if (this.tailLength === 0) return Buffer.alloc(0)
    const out = Buffer.allocUnsafe(this.tailLength)
    const firstChunk = Math.min(this.tailLength, this.tailCapacity - this.tailStart)
    this.tailRing.copy(out, 0, this.tailStart, this.tailStart + firstChunk)
    if (firstChunk < this.tailLength) {
      this.tailRing.copy(out, firstChunk, 0, this.tailLength - firstChunk)
    }
    return out
  }

  snapshot(): HeadTailSnapshot {
    if (this._totalBytes === 0) {
      return {
        text: '',
        headBytes: 0,
        tailBytes: 0,
        omittedBytes: 0,
        totalBytes: 0,
        truncated: false,
      }
    }

    const rawHead = this.headBuf.subarray(0, this.headLength)
    const rawTail = this.extractRawTail()

    // When no bytes were evicted from the middle, head + tail are contiguous original bytes!
    if (this._totalBytes <= this.maxBytes) {
      const combined = rawTail.length > 0 ? Buffer.concat([rawHead, rawTail]) : rawHead
      return {
        text: combined.toString('utf8'),
        headBytes: rawHead.length,
        tailBytes: rawTail.length,
        omittedBytes: 0,
        totalBytes: this._totalBytes,
        truncated: false,
      }
    }

    const headTrim = countIncompleteTrailingUtf8Bytes(rawHead)
    const tailTrim = countLeadingOrphanUtf8Bytes(rawTail)
    const cleanHead = rawHead.subarray(0, rawHead.length - headTrim)
    const cleanTail = rawTail.subarray(tailTrim)
    const rawEvicted = this._totalBytes - rawHead.length - rawTail.length
    const omittedBytes = rawEvicted + headTrim + tailTrim

    const headText = cleanHead.toString('utf8')
    const tailText = cleanTail.toString('utf8')
    const marker = `\n... [${omittedBytes} bytes omitted] ...\n`

    return {
      text: `${headText}${marker}${tailText}`,
      headBytes: cleanHead.length,
      tailBytes: cleanTail.length,
      omittedBytes,
      totalBytes: this._totalBytes,
      truncated: true,
    }
  }

  toString(): string {
    return this.snapshot().text
  }
}
