import { isIP } from 'node:net'

const BLOCKED_CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'fd00:ec2::254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
])

export interface ScopeCheckResult {
  allowed: boolean
  normalizedHost?: string
  normalizedUrl?: string
  reason?: string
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
  const lower = trimmed.toLowerCase()
  if (BLOCKED_CLOUD_METADATA_HOSTS.has(lower)) {
    return { allowed: false, reason: `Blocked cloud instance metadata endpoint: ${lower}` }
  }
  const ipKind = isIP(lower)
  if (ipKind === 4 && lower.startsWith('169.254.')) {
    return { allowed: false, reason: `Blocked link-local metadata address range: ${lower}` }
  }
  if (!ipKind && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(lower)) {
    return { allowed: false, reason: `Malformed hostname: ${rawHost}` }
  }
  return { allowed: true, normalizedHost: lower }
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
