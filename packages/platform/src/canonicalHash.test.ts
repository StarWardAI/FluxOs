import { describe, expect, it } from 'vitest'
import {
  canonicalJsonStringify,
  canonicalizeForHash,
  sha256Hex,
  sha256Short,
} from './canonicalHash'

describe('canonicalHash', () => {
  it('recursively sorts object keys and omits undefined properties', () => {
    const first = { b: 1, a: { d: 4, c: 3, ignored: undefined }, list: [{ z: 1, y: 2 }, -0] }
    const second = { a: { c: 3, d: 4 }, b: 1, list: [{ y: 2, z: 1 }, 0] }

    expect(canonicalizeForHash(first)).toEqual({
      a: { c: 3, d: 4 },
      b: 1,
      list: [{ y: 2, z: 1 }, 0],
    })
    expect(canonicalJsonStringify(first)).toBe(canonicalJsonStringify(second))
    expect(canonicalJsonStringify(first)).toBe('{"a":{"c":3,"d":4},"b":1,"list":[{"y":2,"z":1},0]}')
  })

  it('handles shared DAG references and cyclic references safely', () => {
    const shared = { b: 2, a: 1 }
    expect(canonicalJsonStringify({ right: shared, left: shared })).toBe('{"left":{"a":1,"b":2},"right":{"a":1,"b":2}}')

    const cyclic: Record<string, unknown> = { name: 'node' }
    cyclic.self = cyclic
    expect(canonicalJsonStringify(cyclic)).toBe('{"name":"node","self":"[Circular]"}')
  })

  it('computes deterministic sha256 hex and short digests', () => {
    const full = sha256Hex('abc')
    expect(full).toHaveLength(64)
    expect(full).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(sha256Short('abc')).toBe(full.slice(0, 16))
    expect(sha256Short('abc', 8)).toBe(full.slice(0, 8))
  })
})
