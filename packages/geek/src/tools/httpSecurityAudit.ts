import { resolveAndValidateTargetHost, validateTargetUrl } from '../scopeGuard'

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

export async function runHttpSecurityAudit(options: {
  url: string
  method?: 'GET' | 'HEAD' | 'OPTIONS'
  timeoutMs?: number
  checkCorsOrigin?: boolean
  signal?: AbortSignal
}): Promise<HttpSecurityAuditReport> {
  const check = validateTargetUrl(options.url)
  if (!check.allowed || !check.normalizedUrl || !check.normalizedHost) {
    throw new Error(check.reason ?? 'Target URL failed scope validation')
  }
  const dnsCheck = await resolveAndValidateTargetHost(check.normalizedHost)
  if (!dnsCheck.allowed) {
    throw new Error(dnsCheck.reason ?? 'Target URL failed DNS scope validation')
  }

  const timeoutMs = Math.max(1_000, Math.min(15_000, options.timeoutMs ?? 8_000))
  const probeOrigin = 'https://redkit-cors-probe.invalid'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`HTTP audit timed out after ${timeoutMs}ms`)), timeoutMs)
  const onAbort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const headers: Record<string, string> = {
      'User-Agent': 'FluxAgent-RedKit-Audit/1.0 (Authorized Security Assessment)',
    }
    if (options.checkCorsOrigin !== false) headers.Origin = probeOrigin

    let currentUrl = check.normalizedUrl
    let currentMethod = options.method ?? 'GET'
    let response: Response | undefined
    const maxRedirects = 5
    for (let hop = 0; hop <= maxRedirects; hop++) {
      response = await fetch(currentUrl, {
        method: currentMethod,
        headers,
        redirect: 'manual',
        signal: controller.signal,
      })
      if (response.status < 300 || response.status >= 400) break
      const location = response.headers.get('location')
      if (!location) break
      await response.body?.cancel().catch(() => {})
      if (hop === maxRedirects) {
        throw new Error(`Exceeded maximum redirect hops (${maxRedirects})`)
      }
      const redirectedUrl = new URL(location, currentUrl).toString()
      const hopCheck = validateTargetUrl(redirectedUrl)
      if (!hopCheck.allowed || !hopCheck.normalizedUrl || !hopCheck.normalizedHost) {
        throw new Error(hopCheck.reason ?? `Redirect target blocked by scope guard: ${redirectedUrl}`)
      }
      const hopDnsCheck = await resolveAndValidateTargetHost(hopCheck.normalizedHost)
      if (!hopDnsCheck.allowed) {
        throw new Error(hopDnsCheck.reason ?? `Redirect target blocked by DNS scope guard: ${redirectedUrl}`)
      }
      if ((response.status === 301 || response.status === 302 || response.status === 303) && currentMethod !== 'HEAD') {
        currentMethod = 'GET'
      }
      currentUrl = hopCheck.normalizedUrl
    }
    if (!response) throw new Error('Failed to obtain HTTP response')

    let score = 100
    const findings: HttpAuditFinding[] = []
    const presentSecurityHeaders: Record<string, string> = {}
    const fingerprints: Record<string, string> = {}
    const isHttps = currentUrl.startsWith('https://')

    for (const banner of ['server', 'x-powered-by', 'x-aspnet-version', 'x-generator', 'via']) {
      const val = response.headers.get(banner)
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
      const val = response.headers.get(req.header)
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

    const acao = response.headers.get('access-control-allow-origin')
    const acac = response.headers.get('access-control-allow-credentials')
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

    const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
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
      url: check.normalizedUrl,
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
