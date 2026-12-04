import { promises as dns } from 'node:dns'
import { createConnection, isIP } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { validateTargetHost } from '../scopeGuard'

const DEFAULT_COMMON_PORTS = [21, 22, 53, 80, 443, 3000, 3306, 5432, 6379, 8000, 8080, 8443] as const

export type ReconDnsResolver = (
  hostname: string,
) => Promise<ReadonlyArray<{ address: string; family: number }>>

export interface PortProbeResult {
  port: number
  state: 'open' | 'closed' | 'filtered'
  latencyMs: number
  banner?: string
}

export interface TlsCertificateInfo {
  protocol?: string | null
  cipher?: string
  subject?: Record<string, string | string[]>
  issuer?: Record<string, string | string[]>
  subjectAltName?: string
  validFrom?: string
  validTo?: string
  daysRemaining?: number
  authorized: boolean
  authorizationError?: string
  warnings: string[]
}

async function resolveAndPinReconHost(
  rawHost: string,
  resolver: ReconDnsResolver,
): Promise<{ host: string; pinnedIp: string }> {
  const check = validateTargetHost(rawHost)
  if (!check.allowed || !check.normalizedHost) {
    throw new Error(check.reason ?? 'Target host failed scope validation')
  }
  const host = check.normalizedHost
  const ipKind = isIP(host)
  if (ipKind === 4 || ipKind === 6) {
    return { host, pinnedIp: host }
  }

  let records: ReadonlyArray<{ address: string; family: number }>
  try {
    records = await resolver(host)
  } catch (err) {
    throw new Error(
      `DNS resolution failed for "${host}": ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (!records || records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for "${host}"`)
  }
  for (const entry of records) {
    const ipCheck = validateTargetHost(entry.address)
    if (!ipCheck.allowed) {
      throw new Error(
        ipCheck.reason ?? `Hostname "${host}" resolves to blocked address (${entry.address})`,
      )
    }
  }
  return { host, pinnedIp: records[0]!.address }
}

async function probeSinglePort(pinnedIp: string, port: number, timeoutMs: number): Promise<PortProbeResult> {
  const started = Date.now()
  return new Promise(resolve => {
    let settled = false
    let banner = ''
    const socket = createConnection({ host: pinnedIp, port })
    const finish = (state: PortProbeResult['state']) => {
      if (settled) return
      settled = true
      socket.destroy()
      const cleanBanner = banner.replace(/[^\x20-\x7e\r\n]/g, '').trim().slice(0, 160)
      resolve({
        port,
        state,
        latencyMs: Date.now() - started,
        ...(cleanBanner ? { banner: cleanBanner } : {}),
      })
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => {
      // Wait briefly (up to 180ms) for a passive service greeting banner (SSH, SMTP, Redis, FTP).
      setTimeout(() => finish('open'), Math.min(180, timeoutMs))
    })
    socket.on('data', chunk => {
      banner += chunk.toString('utf8')
      if (banner.length >= 160) finish('open')
    })
    socket.once('timeout', () => finish('filtered'))
    socket.once('error', (err: NodeJS.ErrnoException) => {
      finish(err.code === 'ECONNREFUSED' ? 'closed' : 'filtered')
    })
  })
}

async function inspectTls(
  pinnedIp: string,
  host: string,
  port: number,
  timeoutMs: number,
): Promise<TlsCertificateInfo | null> {
  return new Promise(resolve => {
    let settled = false
    const done = (value: TlsCertificateInfo | null) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    const socket = tlsConnect({
      host: pinnedIp,
      port,
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: false,
      timeout: timeoutMs,
    }, () => {
      const cert = socket.getPeerCertificate()
      if (!cert || Object.keys(cert).length === 0) {
        done(null)
        return
      }
      const warnings: string[] = []
      const protocol = socket.getProtocol()
      const cipher = socket.getCipher()?.name
      const validToMs = cert.valid_to ? Date.parse(cert.valid_to) : NaN
      const daysRemaining = Number.isFinite(validToMs) ? Math.floor((validToMs - Date.now()) / 86_400_000) : undefined
      if (daysRemaining !== undefined && daysRemaining < 0) warnings.push('[CRITICAL] Certificate has expired.')
      else if (daysRemaining !== undefined && daysRemaining <= 14) warnings.push(`[MEDIUM] Certificate expires in ${daysRemaining} days.`)
      if (protocol === 'TLSv1' || protocol === 'TLSv1.1') warnings.push(`[HIGH] Deprecated TLS protocol negotiated: ${protocol}.`)
      if (!socket.authorized) {
        warnings.push(`[MEDIUM] Certificate chain not trusted by system root store (${String(socket.authorizationError || 'untrusted/self-signed')}).`)
      }
      done({
        protocol,
        cipher,
        subject: cert.subject as unknown as Record<string, string | string[]>,
        issuer: cert.issuer as unknown as Record<string, string | string[]>,
        subjectAltName: cert.subjectaltname,
        validFrom: cert.valid_from,
        validTo: cert.valid_to,
        daysRemaining,
        authorized: socket.authorized,
        authorizationError: socket.authorizationError ? String(socket.authorizationError) : undefined,
        warnings,
      })
    })
    socket.once('timeout', () => done(null))
    socket.once('error', () => done(null))
  })
}

export async function runReconProbe(options: {
  host: string
  ports?: readonly number[]
  includeDns?: boolean
  includeTls?: boolean
  tlsPort?: number
  timeoutMs?: number
  resolver?: ReconDnsResolver
}): Promise<{
  host: string
  dns?: Record<string, unknown>
  openPorts: PortProbeResult[]
  scannedPortCount: number
  tls?: TlsCertificateInfo | null
}> {
  const resolver: ReconDnsResolver =
    options.resolver ?? (hostname => dns.lookup(hostname, { all: true, verbatim: true }))
  const { host, pinnedIp } = await resolveAndPinReconHost(options.host, resolver)
  const timeoutMs = Math.max(250, Math.min(5_000, options.timeoutMs ?? 1_200))
  const ports = (options.ports?.length ? options.ports : DEFAULT_COMMON_PORTS)
    .filter(p => Number.isInteger(p) && p >= 1 && p <= 65535)
    .slice(0, 32)

  let dnsRecords: Record<string, unknown> | undefined
  if (options.includeDns !== false) {
    const safe = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
      try { return await fn() } catch { return undefined }
    }
    const [a, aaaa, cname, mx, txt, ns] = await Promise.all([
      safe(() => dns.resolve4(host)),
      safe(() => dns.resolve6(host)),
      safe(() => dns.resolveCname(host)),
      safe(() => dns.resolveMx(host)),
      safe(() => dns.resolveTxt(host)),
      safe(() => dns.resolveNs(host)),
    ])
    for (const resolvedIp of [...(a ?? []), ...(aaaa ?? [])]) {
      const ipCheck = validateTargetHost(resolvedIp)
      if (!ipCheck.allowed) {
        throw new Error(ipCheck.reason ?? `Resolved DNS address is blocked: ${resolvedIp}`)
      }
    }
    const txtFlat = txt?.map(parts => parts.join(''))
    dnsRecords = {
      ...(a?.length ? { A: a } : {}),
      ...(aaaa?.length ? { AAAA: aaaa } : {}),
      ...(cname?.length ? { CNAME: cname } : {}),
      ...(mx?.length ? { MX: mx } : {}),
      ...(ns?.length ? { NS: ns } : {}),
      ...(txtFlat?.length ? {
        TXT: txtFlat,
        emailPosture: {
          hasSpf: txtFlat.some(record => record.toLowerCase().startsWith('v=spf1')),
        },
      } : {}),
    }
  }

  // Probe ports in bounded batches of 8 against the DNS-pinned IP to prevent TOCTOU rebinding.
  const results: PortProbeResult[] = []
  for (let i = 0; i < ports.length; i += 8) {
    const batch = ports.slice(i, i + 8)
    const batchOut = await Promise.all(batch.map(port => probeSinglePort(pinnedIp, port, timeoutMs)))
    results.push(...batchOut)
  }

  const openPorts = results.filter(item => item.state === 'open')
  const tlsCandidatePort = options.tlsPort ?? (openPorts.some(p => p.port === 443) ? 443 : openPorts.find(p => p.port === 8443)?.port)
  const tls = options.includeTls !== false && tlsCandidatePort
    ? await inspectTls(pinnedIp, host, tlsCandidatePort, Math.max(timeoutMs, 2_000))
    : undefined

  return {
    host,
    ...(dnsRecords ? { dns: dnsRecords } : {}),
    openPorts,
    scannedPortCount: ports.length,
    ...(tls !== undefined ? { tls } : {}),
  }
}
