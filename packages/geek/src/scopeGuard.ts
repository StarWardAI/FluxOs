import { lookup } from 'node:dns/promises'
import { lstatSync, realpathSync } from 'node:fs'
import { BlockList, isIP } from 'node:net'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export function resolveWorkspaceContainedPath(
  workspacePath: string,
  requestedPath: string,
  options: { allowMissing?: boolean; disallowRoot?: boolean } = {},
): { root: string; resolved: string } {
  const root = realpathSync(resolve(workspacePath))
  const lexical = resolve(root, requestedPath)
  if (!isWithinRoot(root, lexical)) {
    throw new Error(`Path escapes workspace root: ${requestedPath}`)
  }

  const missingSegments: string[] = []
  let cursor = lexical
  while (true) {
    try {
      const stat = lstatSync(cursor)
      if (stat.isSymbolicLink()) {
        // Resolve the symlink target; if dangling, realpathSync throws ENOENT and we reject it.
        try {
          cursor = realpathSync(cursor)
        } catch {
          throw new Error(`Symlink target is broken or inaccessible: ${requestedPath}`)
        }
      } else {
        cursor = realpathSync(cursor)
      }
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
      if (!options.allowMissing) {
        throw new Error(`Path does not exist: ${requestedPath}`)
      }
      const parent = dirname(cursor)
      if (parent === cursor) throw error
      missingSegments.unshift(basename(cursor))
      cursor = parent
    }
  }

  const resolved = resolve(cursor, ...missingSegments)
  if (!isWithinRoot(root, resolved)) {
    throw new Error(`Resolved path escapes workspace root via symlink: ${requestedPath}`)
  }
  if (options.disallowRoot && resolved === root) {
    throw new Error(`Operation cannot target workspace root directly: ${requestedPath}`)
  }
  return { root, resolved }
}

const BLOCKED_CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'fd00:ec2::254',
  'fd00:ec2::23',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
])

const METADATA_BLOCKLIST = new BlockList()
METADATA_BLOCKLIST.addSubnet('169.254.0.0', 16, 'ipv4')
METADATA_BLOCKLIST.addAddress('100.100.100.200', 'ipv4')
METADATA_BLOCKLIST.addSubnet('::ffff:169.254.0.0', 112, 'ipv6')
METADATA_BLOCKLIST.addAddress('::ffff:100.100.100.200', 'ipv6')
METADATA_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6')
METADATA_BLOCKLIST.addSubnet('fd00:ec2::', 32, 'ipv6')

function extractMappedIpv4(ipv6: string): string | null {
  const lower = ipv6.toLowerCase()
  const dotted = /^(?:::ffff:|0:0:0:0:0:ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower)
  if (dotted && isIP(dotted[1]!) === 4) return dotted[1]!
  const hexPair = /^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (hexPair) {
    const hi = parseInt(hexPair[1]!, 16)
    const lo = parseInt(hexPair[2]!, 16)
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  }
  return null
}

function isBlockedIpAddress(ip: string): string | null {
  const clean = ip.split('%')[0]!.replace(/^\[|\]$/g, '').toLowerCase()
  const kind = isIP(clean)
  if (kind === 4) {
    if (BLOCKED_CLOUD_METADATA_HOSTS.has(clean) || METADATA_BLOCKLIST.check(clean, 'ipv4')) {
      return `Blocked cloud metadata / link-local IPv4 address: ${ip}`
    }
    return null
  }
  if (kind === 6) {
    const mapped = extractMappedIpv4(clean)
    if (mapped) {
      const mappedBlock = isBlockedIpAddress(mapped)
      if (mappedBlock) return `Blocked IPv4-mapped metadata address: ${ip}`
    }
    if (BLOCKED_CLOUD_METADATA_HOSTS.has(clean) || METADATA_BLOCKLIST.check(clean, 'ipv6')) {
      return `Blocked cloud metadata / link-local IPv6 address: ${ip}`
    }
    return null
  }
  return `Invalid resolved IP address: ${ip}`
}

export type ScopeDnsResolver = (
  hostname: string,
) => Promise<ReadonlyArray<{ address: string; family: number }>>

export interface ScopeCheckResult {
  allowed: boolean
  normalizedHost?: string
  normalizedUrl?: string
  resolvedIp?: string
  resolvedFamily?: 4 | 6
  reason?: string
}

export interface SafeAuditUrlTarget {
  normalizedUrl: string
  normalizedHost: string
  resolvedIp: string
  resolvedFamily: 4 | 6
}

/**
 * Validates network probe targets for Geek Mode's non-destructive diagnostic tools.
 * Blocks cloud instance metadata endpoints (SSRF safety) and malformed targets while
 * allowing localhost, lab/CTF networks, staging hosts, and authorized domains.
 */
export function validateTargetHost(rawHost: string): ScopeCheckResult {
  const trimmed = rawHost.trim().replace(/^\[|\]$/g, '')
  if (!trimmed || trimmed.length > 253 || /[\s/@?#\\]/.test(trimmed)) {
    return { allowed: false, reason: `Invalid target host: ${rawHost}` }
  }
  const withoutZone = trimmed.split('%')[0]!
  let canonical = withoutZone.toLowerCase()
  try {
    const probeUrl = new URL(withoutZone.includes(':') ? `http://[${withoutZone}]` : `http://${withoutZone}`)
    canonical = probeUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  } catch {
    return { allowed: false, reason: `Malformed target host: ${rawHost}` }
  }

  if (BLOCKED_CLOUD_METADATA_HOSTS.has(canonical)) {
    return { allowed: false, reason: `Blocked cloud instance metadata endpoint: ${canonical}` }
  }
  const ipKind = isIP(canonical)
  if (ipKind) {
    const blockedReason = isBlockedIpAddress(canonical)
    if (blockedReason) return { allowed: false, reason: blockedReason }
    return { allowed: true, normalizedHost: canonical }
  }
  if (
    canonical.endsWith('.') ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(canonical) ||
    /^\d+(?:\.\d+)*$/.test(canonical)
  ) {
    return { allowed: false, reason: `Malformed hostname: ${rawHost}` }
  }
  return { allowed: true, normalizedHost: canonical }
}

export async function resolveAndValidateTargetHost(
  rawHost: string,
  resolver: ScopeDnsResolver = hostname => lookup(hostname, { all: true, verbatim: true }),
): Promise<ScopeCheckResult> {
  const check = validateTargetHost(rawHost)
  if (!check.allowed || !check.normalizedHost) return check
  const host = check.normalizedHost
  const literalKind = isIP(host)
  if (literalKind === 4 || literalKind === 6) {
    return {
      ...check,
      resolvedIp: host,
      resolvedFamily: literalKind,
    }
  }

  let addresses: ReadonlyArray<{ address: string; family: number }>
  try {
    addresses = await resolver(host)
  } catch (error) {
    throw new Error(
      `DNS resolution failed for "${host}": ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (!addresses || addresses.length === 0) {
    throw new Error(`DNS resolution returned no addresses for "${host}"`)
  }

  for (const entry of addresses) {
    const blocked = isBlockedIpAddress(entry.address)
    if (blocked) {
      return {
        allowed: false,
        reason: `DNS rebinding / SSRF guard blocked "${host}": resolved to disallowed address (${entry.address}) — ${blocked}`,
      }
    }
    const ipHostCheck = validateTargetHost(entry.address)
    if (!ipHostCheck.allowed) {
      return {
        allowed: false,
        reason: `DNS rebinding / SSRF guard blocked "${host}": resolved to disallowed address (${entry.address}) — ${ipHostCheck.reason ?? 'blocked'}`,
      }
    }
  }

  const chosen = addresses[0]!
  const cleanAddress = chosen.address.split('%')[0]!.replace(/^\[|\]$/g, '')
  const resolvedFamily: 4 | 6 = chosen.family === 6 || isIP(cleanAddress) === 6 ? 6 : 4
  return {
    ...check,
    resolvedIp: cleanAddress,
    resolvedFamily,
  }
}

export function validateTargetUrl(rawUrl: string): ScopeCheckResult {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { allowed: false, reason: `Invalid URL: ${rawUrl}` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { allowed: false, reason: `Unsupported protocol "${parsed.protocol}" (expected http: or https:)` }
  }
  if (parsed.username || parsed.password) {
    return { allowed: false, reason: 'URLs containing inline credentials are rejected; pass headers explicitly if needed' }
  }
  const hostCheck = validateTargetHost(parsed.hostname)
  if (!hostCheck.allowed) return hostCheck
  return { allowed: true, normalizedHost: hostCheck.normalizedHost, normalizedUrl: parsed.toString() }
}

export async function assertSafeAuditUrl(
  rawUrl: string,
  resolver?: ScopeDnsResolver,
): Promise<SafeAuditUrlTarget> {
  const urlCheck = validateTargetUrl(rawUrl)
  if (!urlCheck.allowed || !urlCheck.normalizedUrl || !urlCheck.normalizedHost) {
    throw new Error(urlCheck.reason ?? `Target URL failed scope validation: ${rawUrl}`)
  }
  const hostCheck = await resolveAndValidateTargetHost(urlCheck.normalizedHost, resolver)
  if (!hostCheck.allowed || !hostCheck.normalizedHost || !hostCheck.resolvedIp || !hostCheck.resolvedFamily) {
    throw new Error(hostCheck.reason ?? `Target host failed scope validation: ${urlCheck.normalizedHost}`)
  }
  return {
    normalizedUrl: urlCheck.normalizedUrl,
    normalizedHost: hostCheck.normalizedHost,
    resolvedIp: hostCheck.resolvedIp,
    resolvedFamily: hostCheck.resolvedFamily,
  }
}
