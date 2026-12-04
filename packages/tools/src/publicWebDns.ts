import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { interceptors, type Dispatcher } from 'undici'
import { getPinnedNetworkDispatcher } from '@fluxos/platform/networkProxy'

type Address = { address: string; family: 4 | 6 }
const blocked = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(address, prefix, 'ipv4')
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blocked.addSubnet(address, prefix, 'ipv6')
}
const globalIpv6 = new BlockList()
globalIpv6.addSubnet('2000::', 3, 'ipv6')
const synthetic = new BlockList()
synthetic.addSubnet('198.18.0.0', 15, 'ipv4')
const BLOCKED_MESSAGE = 'Local, private-network, and reserved addresses cannot be read'

function parseIpv6Words(cleanedIpv6: string): Uint16Array | null {
  let normalized = cleanedIpv6
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':')
    if (lastColon < 0) return null
    const v4Part = normalized.slice(lastColon + 1)
    if (isIP(v4Part) !== 4) return null
    const octets = v4Part.split('.').map(Number)
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16)
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16)
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  let groups: string[]
  if (normalized.includes('::')) {
    const parts = normalized.split('::')
    if (parts.length !== 2) return null
    const left = parts[0] ? parts[0].split(':') : []
    const right = parts[1] ? parts[1].split(':') : []
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  } else {
    groups = normalized.split(':')
  }

  if (groups.length !== 8) return null
  const words = new Uint16Array(8)
  for (let i = 0; i < 8; i += 1) {
    const g = groups[i]!
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null
    words[i] = parseInt(g, 16)
  }
  return words
}

function extractEmbeddedIpv4(rawAddress: string): { ipv4: string; isStandardV4Mapped: boolean } | null {
  const cleaned = rawAddress.trim().replace(/^\[|\]$/g, '').toLowerCase()
  if (!cleaned || cleaned.includes('%') || isIP(cleaned) !== 6) return null
  const w = parseIpv6Words(cleaned)
  if (!w) return null

  const isStandardV4Mapped = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0xffff
  const isV4Compatible = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0 && (w[6] !== 0 || w[7]! > 1)
  const isSiitTranslated = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0
  const isNat64 = w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0

  if (!isStandardV4Mapped && !isV4Compatible && !isSiitTranslated && !isNat64) {
    return null
  }
  const ipv4 = `${w[6]! >>> 8}.${w[6]! & 0xff}.${w[7]! >>> 8}.${w[7]! & 0xff}`
  return { ipv4, isStandardV4Mapped }
}

function normalizeValidatedPublicAddress(rawAddress: string): Address | null {
  const cleaned = rawAddress.trim().replace(/^\[|\]$/g, '')
  if (!cleaned || cleaned.includes('%')) return null
  const family = isIP(cleaned)
  if (family === 4) {
    return blocked.check(cleaned, 'ipv4') ? null : { address: cleaned, family: 4 }
  }
  if (family === 6) {
    const embedded = extractEmbeddedIpv4(cleaned)
    if (embedded) {
      if (!embedded.isStandardV4Mapped || blocked.check(embedded.ipv4, 'ipv4')) {
        return null
      }
      return { address: embedded.ipv4, family: 4 }
    }
    return globalIpv6.check(cleaned, 'ipv6') && !blocked.check(cleaned, 'ipv6')
      ? { address: cleaned, family: 6 }
      : null
  }
  return null
}

function assertPublic(addresses: Address[]): Address[] {
  if (!addresses.length) throw new Error(BLOCKED_MESSAGE)
  const validated: Address[] = []
  for (const item of addresses) {
    const normalized = normalizeValidatedPublicAddress(item.address)
    if (!normalized) throw new Error(BLOCKED_MESSAGE)
    validated.push(normalized)
  }
  return validated
}

async function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** Resolve a proxy's synthetic DNS response via a fixed TLS-authenticated
 * resolver. This never permits connecting to 198.18/15 or arbitrary private
 * targets. Both the resolver bootstrap and the final transport are IP-pinned.
 */
async function resolveSyntheticHostname(hostname: string, parentSignal: AbortSignal): Promise<Address[]> {
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(5000)])
  const query = new URL('https://cloudflare-dns.com/dns-query')
  query.searchParams.set('name', hostname)
  query.searchParams.set('type', 'A')
  const dispatcher = getPinnedNetworkDispatcher(query).compose(interceptors.dns({
    maxTTL: 5000, maxItems: 1,
    lookup: (origin, _options, callback) => {
      if (origin.hostname !== 'cloudflare-dns.com') return callback(new Error('Invalid DNS resolver target'), [])
      callback(null, [{ address: '1.1.1.1', family: 4, ttl: 5000 }])
    },
  }))
  const response = await withAbort(fetch(query, {
    headers: { Accept: 'application/dns-json' }, redirect: 'error', signal, dispatcher,
  } as RequestInit & { dispatcher: Dispatcher }), signal)
  const reader = response.body?.getReader()
  try {
    if (!response.ok || !reader) throw new Error('Public DNS lookup failed: HTTP ' + response.status)
    const chunks: Uint8Array[] = []
    let bytes = 0
    while (true) {
      const next = await withAbort(reader.read(), signal)
      if (next.done) break
      bytes += next.value.byteLength
      if (bytes > 16_384) throw new Error('Public DNS response exceeds its size limit')
      chunks.push(next.value)
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      Status?: number; TC?: boolean; Question?: Array<{ name: string; type: number }>
      Answer?: Array<{ name: string; type: number; data: string }>
    }
    const normalize = (value: string) => value.toLowerCase().replace(/\.$/, '')
    if (data.Status !== 0 || data.TC || data.Question?.[0]?.type !== 1 || normalize(data.Question[0].name) !== hostname) {
      throw new Error('Public DNS lookup returned an invalid or unsuccessful answer')
    }
    const answers = data.Answer || []
    const names = new Set([hostname])
    // Only accept address records for the question or its CNAME chain.
    for (let hop = 0; hop < 8; hop++) for (const answer of answers) {
      if (answer.type === 5 && names.has(normalize(answer.name))) names.add(normalize(answer.data))
    }
    return assertPublic(answers.filter(answer => answer.type === 1 && names.has(normalize(answer.name)))
      .map(answer => ({ address: answer.data, family: 4 as const })))
  } finally {
    if (reader) { await reader.cancel().catch(() => undefined); reader.releaseLock() }
  }
}

export async function resolvePublicWebAddresses(hostname: string, signal: AbortSignal): Promise<Address[]> {
  signal.throwIfAborted()
  const cleanedHostname = hostname.trim().replace(/^\[|\]$/g, '')
  if (cleanedHostname.includes('%')) throw new Error(BLOCKED_MESSAGE)
  const family = isIP(cleanedHostname)
  if (family) return assertPublic([{ address: cleanedHostname, family: family as 4 | 6 }])
  const addresses = (await withAbort(lookup(cleanedHostname, { all: true, verbatim: true }), signal)) as Address[]
  // Only an exclusively synthetic answer enables recovery. Mixed or ordinary
  // private answers remain blocked, including each redirected destination.
  if (addresses.length && addresses.every(item => item.family === 4 && synthetic.check(item.address, 'ipv4'))) {
    try { return await resolveSyntheticHostname(cleanedHostname, signal) } catch (error) {
      signal.throwIfAborted()
      throw new Error('The local proxy returned synthetic DNS addresses; public DNS validation failed. ' + (error instanceof Error ? error.message : String(error)), { cause: error })
    }
  }
  return assertPublic(addresses)
}
