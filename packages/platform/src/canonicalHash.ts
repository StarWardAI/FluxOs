import { createHash } from 'node:crypto'

function canonicalizeInternal(value: unknown, seen: Set<object>): unknown {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'string') {
    return value
  }
  if (typeof value === 'number') {
    return Object.is(value, -0) ? 0 : value
  }
  if (typeof value === 'bigint') {
    return value.toString()
  }
  if (typeof value !== 'object') {
    return undefined
  }
  if (value instanceof Date) {
    return value.toISOString()
  }
  if (seen.has(value)) {
    return '[Circular]'
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map(item => canonicalizeInternal(item, seen))
    }
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      const child = record[key]
      if (child === undefined) continue
      const normalizedChild = canonicalizeInternal(child, seen)
      if (normalizedChild === undefined) continue
      sorted[key] = normalizedChild
    }
    return sorted
  } finally {
    seen.delete(value)
  }
}

export function canonicalizeForHash(value: unknown): unknown {
  return canonicalizeInternal(value, new Set())
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeForHash(value)) ?? 'null'
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}

export function sha256Short(input: string | Uint8Array, length = 16): string {
  return sha256Hex(input).slice(0, Math.max(0, length))
}
