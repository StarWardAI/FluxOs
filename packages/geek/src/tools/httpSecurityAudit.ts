import { lookup } from 'node:dns/promises'
import type { LookupAddress, LookupOptions } from 'node:dns'
import { Agent as HttpAgent, request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { assertSafeAuditUrl, type ScopeDnsResolver } from '../scopeGuard'

export interface HttpAuditFinding {
  severity: 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO'
  check: string
  owasp: string
  detail: string
  remediation: string
}

export interface HttpSecurityAuditReport {
  url: string
  finalUrl: string
  status: number
  grade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F'
  score: number
  fingerprints: Record<string, string>
  presentSecurityHeaders: Record<string, string>
  findings: HttpAuditFinding[]
}

export type AuditDnsResolver = ScopeDnsResolver

export const MAX_AUDIT_REDIRECTS = 3

const REQUIRED_HEADERS: ReadonlyArray<{
  header: string
  severity: 'HIGH' | 'MEDIUM' | 'LOW'
  penalty: number
  owasp: string
  remediation: string
}> = [
  {
    header: 'content-security-policy',
    severity: 'MEDIUM',
    penalty: 20,
    owasp: 'WSTG-CONF-12 / A05:2021',
    remediation: "Define a strict Content-Security-Policy (e.g. default-src 'self'; object-src 'none'; frame-ancestors 'none').",
  },
  {
    header: 'strict-transport-security',
    severity: 'MEDIUM',
    penalty: 15,
    owasp: 'WSTG-CRYP-03 / A02:2021',
    remediation: 'Enable HSTS over HTTPS: Strict-Transport-Security: max-age=63072000; includeSubDomains; preload.',
  },
  {
    header: 'x-content-type-options',
    severity: 'LOW',
    penalty: 10,
    owasp: 'A05:2021-Security Misconfiguration',
    remediation: 'Send X-Content-Type-Options: nosniff to block MIME-sniffing attacks.',
  },
  {
    header: 'x-frame-options',
    severity: 'LOW',
    penalty: 10,
    owasp: 'WSTG-CLNT-09 / Clickjacking',
    remediation: 'Send X-Frame-Options: DENY (or frame-ancestors in CSP) to prevent clickjacking.',
  },
  {
    header: 'referrer-policy',
    severity: 'LOW',
    penalty: 5,
    owasp: 'A05:2021-Security Misconfiguration',
    remediation: 'Set Referrer-Policy: strict-origin-when-cross-origin or no-referrer.',
  },
  {
    header: 'permissions-policy',
    severity: 'LOW',
    penalty: 5,
    owasp: 'A05:2021-Security Misconfiguration',
    remediation: 'Restrict browser features with Permissions-Policy (camera=(), microphone=(), geolocation=()).',
  },
]

function computeGrade(score: number): HttpSecurityAuditReport['grade'] {
  if (score >= 95) return 'A+'
  if (score >= 85) return 'A'
  if (score >= 70) return 'B'
  if (score >= 55) return 'C'
  if (score >= 40) return 'D'
  return 'F'
}

type PinnedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void

export function createPinnedLookup(
  expectedHost: string,
  pinnedIp: string,
  pinnedFamily: 4 | 6,
) {
  const canonicalExpected = expectedHost.trim().replace(/^\[|\]$/g, '').toLowerCase()
  return (
    hostname: string,
    options: LookupOptions | number | PinnedLookupCallback,
    callback?: PinnedLookupCallback,
  ): void => {
    const cb = typeof options === 'function' ? options : callback!
    const opts = typeof options === 'object' && options !== null ? options : {}
    const normalized = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase()
    if (normalized !== canonicalExpected) {
      cb(
        new Error(
          `SSRF pinned lookup rejected unexpected hostname "${hostname}" (expected "${canonicalExpected}")`,
        ) as NodeJS.ErrnoException,
        '',
      )
      return
    }
    if (opts.all) {
      cb(null, [{ address: pinnedIp, family: pinnedFamily }])
    } else {
      cb(null, pinnedIp, pinnedFamily)
    }
  }
}

interface RawHopResponse {
  status: number
  headers: IncomingHttpHeaders
}

function getHeaderString(headers: IncomingHttpHeaders, lowerKey: string): string | null {
  const val = headers[lowerKey]
  if (typeof val === 'string') return val
  if (Array.isArray(val)) return val.join(', ')
  return null
}

function performPinnedRequest(
  targetUrl: string,
  normalizedHost: string,
  pinned: { pinnedIp: string; pinnedFamily: 4 | 6 },
  method: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<RawHopResponse> {
  const parsed = new URL(targetUrl)
  const isHttps = parsed.protocol === 'https:'
  const lookupFn = createPinnedLookup(normalizedHost, pinned.pinnedIp, pinned.pinnedFamily)
  const sniServername = isIP(normalizedHost) ? undefined : normalizedHost
  const agent = isHttps
    ? new HttpsAgent({
        keepAlive: false,
        lookup: lookupFn,
        ...(sniServername ? { servername: sniServername } : {}),
      })
    : new HttpAgent({
        keepAlive: false,
        lookup: lookupFn,
      })

  const port = parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80)
  const requestHeaders: Record<string, string> = {
    Host: parsed.host,
    ...headers,
  }

  return new Promise<RawHopResponse>((resolveResp, rejectResp) => {
    const reqFn = isHttps ? httpsRequest : httpRequest
    const req = reqFn(
      {
        protocol: parsed.protocol,
        hostname: normalizedHost,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: requestHeaders,
        agent,
        lookup: lookupFn,
        ...(isHttps && sniServername ? { servername: sniServername } : {}),
        signal,
      },
      res => {
        const status = res.statusCode ?? 0
        const responseHeaders = res.headers
        // Drain/discard response body immediately; only status and headers are audited
        res.resume()
        res.once('error', () => {})
        agent.destroy()
        resolveResp({ status, headers: responseHeaders })
      },
    )

    req.once('error', err => {
      agent.destroy()
      rejectResp(err)
    })

    req.end()
  })
}

export async function runHttpSecurityAudit(options: {
  url: string
  method?: 'GET' | 'HEAD' | 'OPTIONS'
  timeoutMs?: number
  checkCorsOrigin?: boolean
  signal?: AbortSignal
  resolver?: AuditDnsResolver
}): Promise<HttpSecurityAuditReport> {
  const dnsResolver: AuditDnsResolver = options.resolver
    ?? (hostname => lookup(hostname, { all: true, verbatim: true }))

  let target = await assertSafeAuditUrl(options.url, dnsResolver)
  const initialUrl = target.normalizedUrl

  const timeoutMs = Math.max(1_000, Math.min(15_000, options.timeoutMs ?? 8_000))
  const probeOrigin = 'https://redkit-cors-probe.invalid'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`HTTP audit timed out after ${timeoutMs}ms`)), timeoutMs)
  const onAbort = () => controller.abort(options.signal?.reason)
  if (options.signal?.aborted) {
    clearTimeout(timer)
    throw options.signal.reason ?? new Error('HTTP audit aborted')
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const headers: Record<string, string> = {
      'User-Agent': 'FluxAgent-RedKit-Audit/1.0 (Authorized Security Assessment)',
    }
    if (options.checkCorsOrigin !== false) headers.Origin = probeOrigin

    let currentMethod = options.method ?? 'GET'
    let response: RawHopResponse | undefined
    const maxRedirects = MAX_AUDIT_REDIRECTS

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      response = await performPinnedRequest(
        target.normalizedUrl,
        target.normalizedHost,
        { pinnedIp: target.resolvedIp, pinnedFamily: target.resolvedFamily },
        currentMethod,
        headers,
        controller.signal,
      )

      if (response.status < 300 || response.status >= 400) break
      const location = getHeaderString(response.headers, 'location')
      if (!location) break
      if (hop === maxRedirects) {
        throw new Error(`Exceeded maximum redirect hops (${maxRedirects})`)
      }

      const redirectedUrl = new URL(location, target.normalizedUrl).toString()
      target = await assertSafeAuditUrl(redirectedUrl, dnsResolver)
      if ((response.status === 301 || response.status === 302 || response.status === 303) && currentMethod !== 'HEAD') {
        currentMethod = 'GET'
      }
    }

    const currentUrl = target.normalizedUrl
    if (!response) throw new Error('Failed to obtain HTTP response')

    let score = 100
    const findings: HttpAuditFinding[] = []
    const presentSecurityHeaders: Record<string, string> = {}
    const fingerprints: Record<string, string> = {}
    const isHttps = currentUrl.startsWith('https://')

    for (const banner of ['server', 'x-powered-by', 'x-aspnet-version', 'x-generator', 'via']) {
      const val = getHeaderString(response.headers, banner)
      if (val) {
        fingerprints[banner] = val
        if (/\d+\.\d+/.test(val)) {
          score -= 5
          findings.push({
            severity: 'LOW',
            check: `Banner Version Disclosure (${banner})`,
            owasp: 'WSTG-INFO-02 / Fingerprint Web Server',
            detail: `Header "${banner}: ${val}" discloses exact software version metadata.`,
            remediation: `Suppress version tokens in "${banner}" response headers.`,
          })
        }
      }
    }

    for (const req of REQUIRED_HEADERS) {
      if (req.header === 'strict-transport-security' && !isHttps) continue
      const val = getHeaderString(response.headers, req.header)
      if (val) {
        presentSecurityHeaders[req.header] = val
      } else {
        if (req.header === 'x-frame-options' && presentSecurityHeaders['content-security-policy']?.includes('frame-ancestors')) {
          continue
        }
        score -= req.penalty
        findings.push({
          severity: req.severity,
          check: `Missing ${req.header}`,
          owasp: req.owasp,
          detail: `Response does not set "${req.header}".`,
          remediation: req.remediation,
        })
      }
    }

    const csp = presentSecurityHeaders['content-security-policy']
    if (csp && /'unsafe-inline'|'unsafe-eval'/.test(csp)) {
      score -= 10
      findings.push({
        severity: 'MEDIUM',
        check: 'Weak Content-Security-Policy Directives',
        owasp: 'WSTG-CONF-12',
        detail: `CSP contains unsafe directives (${csp.slice(0, 120)}).`,
        remediation: "Replace 'unsafe-inline' / 'unsafe-eval' with cryptographic nonces or hashes.",
      })
    }

    const acao = getHeaderString(response.headers, 'access-control-allow-origin')
    const acac = getHeaderString(response.headers, 'access-control-allow-credentials')
    if (acao === probeOrigin && acac?.toLowerCase() === 'true') {
      score -= 35
      findings.push({
        severity: 'HIGH',
        check: 'Arbitrary Origin CORS Reflection with Credentials',
        owasp: 'WSTG-CLNT-07 / CWE-942',
        detail: `Endpoint reflected untrusted Origin "${probeOrigin}" with Access-Control-Allow-Credentials: true.`,
        remediation: 'Validate Origin against a strict allowlist before reflecting it with credentials.',
      })
    } else if (acao === '*') {
      findings.push({
        severity: 'INFO',
        check: 'Wildcard Access-Control-Allow-Origin',
        owasp: 'WSTG-CLNT-07',
        detail: 'Endpoint allows wildcard (*) cross-origin reads; verify no sensitive authenticated responses use this policy.',
        remediation: 'Scope wildcard CORS strictly to public unauthenticated assets.',
      })
    }

    const rawSetCookie = response.headers['set-cookie']
    const cookies = Array.isArray(rawSetCookie)
      ? rawSetCookie
      : typeof rawSetCookie === 'string'
        ? [rawSetCookie]
        : []

    for (const cookie of cookies) {
      const name = cookie.split('=')[0]?.trim() || 'cookie'
      const lower = cookie.toLowerCase()
      if (!lower.includes('httponly')) {
        score -= 10
        findings.push({
          severity: 'MEDIUM',
          check: `Cookie Missing HttpOnly (${name})`,
          owasp: 'WSTG-SESS-02 / CWE-1004',
          detail: `Set-Cookie "${name}" lacks HttpOnly, exposing it to document.cookie theft on XSS.`,
          remediation: 'Add the HttpOnly flag to session and authentication cookies.',
        })
      }
      if (isHttps && !lower.includes('secure')) {
        score -= 10
        findings.push({
          severity: 'MEDIUM',
          check: `Cookie Missing Secure Flag (${name})`,
          owasp: 'WSTG-SESS-02 / CWE-614',
          detail: `Set-Cookie "${name}" over HTTPS lacks the Secure attribute.`,
          remediation: 'Add the Secure attribute so the cookie is never transmitted over cleartext HTTP.',
        })
      }
      if (!lower.includes('samesite=')) {
        score -= 5
        findings.push({
          severity: 'LOW',
          check: `Cookie Missing SameSite (${name})`,
          owasp: 'WSTG-CSRF-01',
          detail: `Set-Cookie "${name}" does not declare SameSite=Lax or SameSite=Strict.`,
          remediation: 'Explicitly set SameSite=Lax or SameSite=Strict to mitigate CSRF.',
        })
      }
    }

    const clamped = Math.max(0, Math.min(100, score))
    return {
      url: initialUrl,
      finalUrl: currentUrl,
      status: response.status,
      grade: computeGrade(clamped),
      score: clamped,
      fingerprints,
      presentSecurityHeaders,
      findings,
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
