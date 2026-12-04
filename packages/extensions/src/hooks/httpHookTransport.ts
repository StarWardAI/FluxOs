import { lookup as dnsLookup } from 'node:dns/promises'
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage, type RequestOptions as HttpRequestOptions } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'

export const MAX_HOOK_OUTPUT_BYTES = 256 * 1024

export interface ResolvedHookIpAddress {
  address: string
  family: 4 | 6
}

export type HookDnsLookupFn = (
  hostname: string,
  signal?: AbortSignal,
) => Promise<ResolvedHookIpAddress[]>

export interface HttpHookTransportRequest {
  url: URL
  headers: Record<string, string>
  body: string
  agent: HttpAgent | HttpsAgent
  pinnedAddress: ResolvedHookIpAddress
  timeoutMs: number
  signal?: AbortSignal
}

export interface HttpHookTransportResponse {
  statusCode: number
  body: string
}

export type HttpHookTransportFn = (
  request: HttpHookTransportRequest,
) => Promise<HttpHookTransportResponse>

const IPV4_LOOPBACK_RANGE = new BlockList()
IPV4_LOOPBACK_RANGE.addSubnet('127.0.0.0', 8, 'ipv4')

const IPV4_BLOCKED_RANGES = new BlockList()
for (const [subnet, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  IPV4_BLOCKED_RANGES.addSubnet(subnet, prefix, 'ipv4')
}

const IPV6_GLOBAL_UNICAST = new BlockList()
IPV6_GLOBAL_UNICAST.addSubnet('2000::', 3, 'ipv6')

const IPV6_BLOCKED_RANGES = new BlockList()
for (const [subnet, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  IPV6_BLOCKED_RANGES.addSubnet(subnet, prefix, 'ipv6')
}

export function extractMappedIpv4(ipv6Address: string): string | null {
  const lower = ipv6Address.toLowerCase()
  const dottedMatch = /^(?:::ffff:|0:0:0:0:0:ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower)
  if (dottedMatch?.[1] && isIP(dottedMatch[1]) === 4) {
    return dottedMatch[1]
  }
  const hexMatch = /^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (hexMatch?.[1] && hexMatch[2]) {
    const hi = Number.parseInt(hexMatch[1], 16)
    const lo = Number.parseInt(hexMatch[2], 16)
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  }
  return null
}

export function isLoopbackHookIpAddress(rawAddress: string): boolean {
  const normalized = rawAddress.trim().replace(/^\[|\]$/g, '').replace(/%.+$/, '')
  if (!normalized) return false
  const mappedV4 = extractMappedIpv4(normalized)
  if (mappedV4) {
    return IPV4_LOOPBACK_RANGE.check(mappedV4, 'ipv4')
  }
  const family = isIP(normalized)
  if (family === 4) {
    return IPV4_LOOPBACK_RANGE.check(normalized, 'ipv4')
  }
  if (family === 6) {
    return normalized.toLowerCase() === '::1' || normalized.toLowerCase() === '0:0:0:0:0:0:0:1'
  }
  return false
}

export function isPublicHookIpAddress(rawAddress: string): boolean {
  const normalized = rawAddress.trim().replace(/^\[|\]$/g, '').replace(/%.+$/, '')
  if (!normalized) return false
  const mappedV4 = extractMappedIpv4(normalized)
  if (mappedV4) {
    return !IPV4_BLOCKED_RANGES.check(mappedV4, 'ipv4')
  }
  const family = isIP(normalized)
  if (family === 4) {
    return !IPV4_BLOCKED_RANGES.check(normalized, 'ipv4')
  }
  if (family === 6) {
    return IPV6_GLOBAL_UNICAST.check(normalized, 'ipv6')
      && !IPV6_BLOCKED_RANGES.check(normalized, 'ipv6')
  }
  return false
}

export class HookSsrfBlockedError extends Error {
  readonly code = 'HOOK_SSRF_BLOCKED'

  constructor(message: string) {
    super(message)
    this.name = 'HookSsrfBlockedError'
  }
}

export const defaultDnsLookup: HookDnsLookupFn = async (hostname, signal) => {
  signal?.throwIfAborted()
  const records = await dnsLookup(hostname, { all: true, verbatim: true })
  signal?.throwIfAborted()
  return records
    .filter((entry): entry is { address: string; family: 4 | 6 } => entry.family === 4 || entry.family === 6)
    .map(entry => ({ address: entry.address, family: entry.family }))
}

export interface ValidateHookTargetOptions {
  allowLoopback?: boolean
}

export async function validateAndResolvePublicHookTarget(
  rawUrl: string,
  lookupFn: HookDnsLookupFn = defaultDnsLookup,
  signal?: AbortSignal,
  options: ValidateHookTargetOptions = {},
): Promise<{ url: URL; hostname: string; pinned: ResolvedHookIpAddress }> {
  const allowLoopback = options.allowLoopback === true
  const isPermittedAddress = (addr: string): boolean =>
    isPublicHookIpAddress(addr) || (allowLoopback && isLoopbackHookIpAddress(addr))

  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid HTTP hook URL: ${rawUrl}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HookSsrfBlockedError(`Unsupported HTTP hook URL protocol "${url.protocol}" (expected http: or https:)`)
  }
  if (url.username || url.password || url.hash) {
    throw new HookSsrfBlockedError('HTTP hook URL must not include credentials or fragments')
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const isLocalhostName = hostname === 'localhost' || hostname.endsWith('.localhost')
  if (!hostname || hostname.endsWith('.local') || (isLocalhostName && !allowLoopback)) {
    throw new HookSsrfBlockedError(`Blocked loopback or local hostname in HTTP hook URL: ${url.hostname}`)
  }

  const literalFamily = isIP(hostname)
  if (literalFamily === 4 || literalFamily === 6) {
    if (!isPermittedAddress(hostname)) {
      throw new HookSsrfBlockedError(`Blocked private, loopback, or link-local IP in HTTP hook URL: ${hostname}`)
    }
    return {
      url,
      hostname,
      pinned: { address: hostname, family: literalFamily },
    }
  }

  const resolved = await lookupFn(hostname, signal)
  if (!resolved.length) {
    throw new HookSsrfBlockedError(`DNS resolution returned no addresses for HTTP hook host: ${hostname}`)
  }
  for (const candidate of resolved) {
    if (!isPermittedAddress(candidate.address)) {
      throw new HookSsrfBlockedError(
        `Blocked SSRF target "${hostname}" resolving to disallowed address "${candidate.address}"`,
      )
    }
  }

  return {
    url,
    hostname,
    pinned: resolved[0]!,
  }
}

export function createPinnedHttpAgent(
  protocol: 'http:' | 'https:',
  hostname: string,
  pinned: ResolvedHookIpAddress,
): HttpAgent | HttpsAgent {
  const pinnedLookup = (
    _requestedHost: string,
    options: unknown,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void,
  ): void => {
    const wantsAll = Boolean(options && typeof options === 'object' && (options as { all?: boolean }).all)
    if (wantsAll) {
      callback(null, [{ address: pinned.address, family: pinned.family }])
      return
    }
    callback(null, pinned.address, pinned.family)
  }

  if (protocol === 'https:') {
    return new HttpsAgent({
      keepAlive: false,
      servername: isIP(hostname) ? undefined : hostname,
      lookup: pinnedLookup as ConstructorParameters<typeof HttpsAgent>[0] extends { lookup?: infer L } ? L : never,
    })
  }

  return new HttpAgent({
    keepAlive: false,
    lookup: pinnedLookup as ConstructorParameters<typeof HttpAgent>[0] extends { lookup?: infer L } ? L : never,
  })
}

function stripHeaderControlChars(value: string): string {
  return value.replace(/[\r\n\0]/g, '')
}

export function interpolateHookHeaders(
  headers: Record<string, string> | undefined,
  allowedEnvVars: readonly string[] | undefined,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  if (!headers) return {}
  const allowlist = new Set(
    (allowedEnvVars ?? [])
      .filter((name): name is string => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)),
  )
  const interpolated: Record<string, string> = {}

  for (const [rawKey, rawTemplate] of Object.entries(headers)) {
    if (typeof rawTemplate !== 'string') continue
    const cleanKey = stripHeaderControlChars(rawKey).trim()
    if (!cleanKey || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(cleanKey)) continue
    const expanded = rawTemplate.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (_match, bracedName: string | undefined, bareName: string | undefined) => {
        const varName = bracedName ?? bareName ?? ''
        if (!allowlist.has(varName)) return ''
        const envVal = sourceEnv[varName]
        return typeof envVal === 'string' ? envVal : ''
      },
    )
    interpolated[cleanKey] = stripHeaderControlChars(expanded)
  }

  return interpolated
}

export const defaultHttpTransport: HttpHookTransportFn = ({
  url,
  headers,
  body,
  agent,
  timeoutMs,
  signal,
}) => new Promise<HttpHookTransportResponse>((resolvePromise, rejectPromise) => {
  if (signal?.aborted) {
    rejectPromise(signal.reason instanceof Error ? signal.reason : new Error('Hook HTTP request aborted'))
    return
  }

  const bodyBuffer = Buffer.from(body, 'utf8')
  const requestHeaders: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'accept': 'application/json, text/plain;q=0.8',
    'user-agent': 'FluxAgent-HookEngine/2.0',
    ...headers,
    'content-length': String(bodyBuffer.byteLength),
  }

  const requestOptions: HttpRequestOptions = {
    protocol: url.protocol,
    hostname: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80),
    path: `${url.pathname}${url.search}`,
    method: 'POST',
    headers: requestHeaders,
    agent,
  }

  const requestFn = url.protocol === 'https:' ? httpsRequest : httpRequest
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const finish = (fn: () => void) => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    agent.destroy()
    fn()
  }

  const req = requestFn(requestOptions, (res: IncomingMessage) => {
    const statusCode = res.statusCode ?? 0
    if (statusCode >= 300 && statusCode < 400) {
      res.resume()
      finish(() => rejectPromise(new HookSsrfBlockedError(`HTTP hook redirects are forbidden (HTTP ${statusCode})`)))
      return
    }

    const chunks: Buffer[] = []
    let totalBytes = 0
    res.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      totalBytes += buf.byteLength
      if (totalBytes <= MAX_HOOK_OUTPUT_BYTES) {
        chunks.push(buf)
      } else {
        req.destroy(new Error(`HTTP hook response exceeded ${MAX_HOOK_OUTPUT_BYTES} bytes`))
      }
    })
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      finish(() => resolvePromise({ statusCode, body: text }))
    })
    res.on('error', err => {
      finish(() => rejectPromise(err))
    })
  })

  const onAbort = () => {
    const abortErr = signal?.reason instanceof Error ? signal.reason : new Error('Hook HTTP request aborted')
    req.destroy(abortErr)
    finish(() => rejectPromise(abortErr))
  }

  signal?.addEventListener('abort', onAbort, { once: true })

  timer = setTimeout(() => {
    const timeoutErr = new Error(`HTTP hook timed out after ${timeoutMs}ms`)
    ;(timeoutErr as Error & { code?: string }).code = 'HOOK_TIMEOUT'
    req.destroy(timeoutErr)
    finish(() => rejectPromise(timeoutErr))
  }, timeoutMs)

  req.on('error', err => {
    finish(() => rejectPromise(err))
  })

  req.write(bodyBuffer)
  req.end()
})
