import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { assertSafeAuditUrl, resolveAndValidateTargetHost } from '../scopeGuard'
import { createPinnedLookup, MAX_AUDIT_REDIRECTS, runHttpSecurityAudit } from './httpSecurityAudit'

describe('SSRF DNS-Pinned HTTP Security Audit', () => {
  it('pins validated IP via custom Agent lookup with zero second DNS query (closing TOCTOU rebinding)', async () => {
    let observedHostHeader = ''
    const server = createServer((req, res) => {
      observedHostHeader = req.headers.host ?? ''
      res.writeHead(200, {
        'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Permissions-Policy': 'camera=()',
      })
      res.end('pinned-ok')
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as AddressInfo).port

    let dnsCalls = 0
    try {
      const report = await runHttpSecurityAudit({
        url: `http://rebind-test.example.com:${port}/audit`,
        resolver: async hostname => {
          dnsCalls += 1
          expect(hostname).toBe('rebind-test.example.com')
          if (dnsCalls > 1) {
            // If an unpinned HTTP client ever triggered a second lookup, it would rebind to AWS IMDS!
            return [{ address: '169.254.169.254', family: 4 }]
          }
          return [{ address: '127.0.0.1', family: 4 }]
        },
      })

      expect(dnsCalls).toBe(1)
      expect(observedHostHeader).toBe(`rebind-test.example.com:${port}`)
      expect(report.status).toBe(200)
      expect(report.grade).toBe('A+')
    } finally {
      await new Promise<void>(r => server.close(() => r()))
    }
  })

  it('blocks initial and redirect DNS records that resolve to cloud metadata IPs', async () => {
    await expect(
      runHttpSecurityAudit({
        url: 'http://evil-rebind.example.com/',
        resolver: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
    ).rejects.toThrow(/169\.254\.169\.254|blocked/i)

    const redirector = createServer((_, res) => {
      res.writeHead(302, { Location: 'http://redirect-rebind.example.com/secret' })
      res.end()
    })
    await new Promise<void>(r => redirector.listen(0, '127.0.0.1', () => r()))
    const port = (redirector.address() as AddressInfo).port

    try {
      await expect(
        runHttpSecurityAudit({
          url: `http://127.0.0.1:${port}/start`,
          resolver: async host => {
            if (host === 'redirect-rebind.example.com') {
              return [{ address: '::ffff:169.254.169.254', family: 6 }]
            }
            return [{ address: '127.0.0.1', family: 4 }]
          },
        }),
      ).rejects.toThrow(/blocked|disallowed/i)
    } finally {
      await new Promise<void>(r => redirector.close(() => r()))
    }
  })

  it('supports both single-address and { all: true } Node LookupFunction signatures and rejects mismatched hosts', () => {
    const lookupFn = createPinnedLookup('example.com', '93.184.216.34', 4)

    let singleResult: { addr: unknown; fam: unknown } | undefined
    lookupFn('example.com', {}, (err, address, family) => {
      expect(err).toBeNull()
      singleResult = { addr: address, fam: family }
    })
    expect(singleResult).toEqual({ addr: '93.184.216.34', fam: 4 })

    let allResult: unknown
    lookupFn('example.com', { all: true }, (err, addresses) => {
      expect(err).toBeNull()
      allResult = addresses
    })
    expect(allResult).toEqual([{ address: '93.184.216.34', family: 4 }])

    let mismatchErr: Error | null = null
    lookupFn('other.example.com', {}, err => {
      mismatchErr = err
    })
    expect(mismatchErr).toBeInstanceOf(Error)
  })

  it('fails closed in scopeGuard and runHttpSecurityAudit when DNS lookup fails or returns empty records', async () => {
    const failingResolver = async (host: string): Promise<never> => {
      const err = Object.assign(new Error(`queryA ENOTFOUND ${host}`), { code: 'ENOTFOUND' })
      throw err
    }

    await expect(resolveAndValidateTargetHost('nxdomain.example.invalid', failingResolver)).rejects.toThrow(
      /DNS resolution failed for "nxdomain\.example\.invalid"/i,
    )
    await expect(assertSafeAuditUrl('https://nxdomain.example.invalid/check', failingResolver)).rejects.toThrow(
      /DNS resolution failed for "nxdomain\.example\.invalid"/i,
    )
    await expect(assertSafeAuditUrl('https://empty.example.invalid/check', async () => [])).rejects.toThrow(
      /DNS resolution returned no addresses/i,
    )

    const validPinned = await assertSafeAuditUrl(
      'https://safe-audit.example.com:8443/path',
      async () => [{ address: '93.184.216.34', family: 4 }],
    )
    expect(validPinned).toEqual({
      normalizedUrl: 'https://safe-audit.example.com:8443/path',
      normalizedHost: 'safe-audit.example.com',
      resolvedIp: '93.184.216.34',
      resolvedFamily: 4,
    })

    await expect(
      runHttpSecurityAudit({
        url: 'http://nxdomain.example.invalid/audit',
        resolver: failingResolver,
      }),
    ).rejects.toThrow(/DNS resolution failed/i)
  })

  it('re-validates and re-pins every redirect hop up to maxRedirects=3 and rejects hop 4', async () => {
    expect(MAX_AUDIT_REDIRECTS).toBe(3)

    const observedHosts: string[] = []
    const server = createServer((req, res) => {
      observedHosts.push(req.headers.host ?? '')
      const url = req.url ?? '/'
      if (url === '/hop0') {
        res.writeHead(302, { Location: `http://hop1.example.com:${port}/hop1` })
        res.end()
        return
      }
      if (url === '/hop1') {
        res.writeHead(302, { Location: `http://hop2.example.com:${port}/hop2` })
        res.end()
        return
      }
      if (url === '/hop2') {
        res.writeHead(302, { Location: `http://hop3.example.com:${port}/done` })
        res.end()
        return
      }
      if (url === '/done') {
        res.writeHead(200, { 'X-Content-Type-Options': 'nosniff' })
        res.end('ok')
        return
      }
      if (url.startsWith('/loop')) {
        const idx = Number(url.slice('/loop'.length) || '0')
        res.writeHead(302, { Location: `http://hop${idx + 1}.example.com:${port}/loop${idx + 1}` })
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as AddressInfo).port
    const resolvedHosts: string[] = []

    try {
      const okReport = await runHttpSecurityAudit({
        url: `http://hop0.example.com:${port}/hop0`,
        resolver: async host => {
          resolvedHosts.push(host)
          return [{ address: '127.0.0.1', family: 4 }]
        },
      })
      expect(okReport.status).toBe(200)
      expect(okReport.finalUrl).toBe(`http://hop3.example.com:${port}/done`)
      expect(resolvedHosts).toEqual([
        'hop0.example.com',
        'hop1.example.com',
        'hop2.example.com',
        'hop3.example.com',
      ])
      expect(observedHosts).toEqual([
        `hop0.example.com:${port}`,
        `hop1.example.com:${port}`,
        `hop2.example.com:${port}`,
        `hop3.example.com:${port}`,
      ])

      await expect(
        runHttpSecurityAudit({
          url: `http://hop0.example.com:${port}/loop0`,
          resolver: async () => [{ address: '127.0.0.1', family: 4 }],
        }),
      ).rejects.toThrow(/Exceeded maximum redirect hops \(3\)/)
    } finally {
      await new Promise<void>(r => server.close(() => r()))
    }
  })
})
