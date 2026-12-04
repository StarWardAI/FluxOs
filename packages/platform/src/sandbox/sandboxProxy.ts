import { lookup } from 'node:dns/promises'
import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { createConnection, createServer as createNetServer, isIPv4, isIPv6, type AddressInfo, type Server as NetServer, type Socket } from 'node:net'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import type { PlatformSandboxBackendId, PlatformSandboxViolation } from './types'

export const DEFAULT_INNER_HTTP_PROXY_PORT = 43128
export const DEFAULT_INNER_SOCKS_PROXY_PORT = 41080

export function isNonPublicIpAddress(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase()
  if (!trimmed) return true

  // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (trimmed.startsWith('::ffff:')) {
    const tail = trimmed.slice('::ffff:'.length)
    if (isIPv4(tail)) return isNonPublicIpAddress(tail)
    const hexParts = tail.split(':')
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0]!, 16)
      const lo = Number.parseInt(hexParts[1]!, 16)
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
        return isNonPublicIpAddress(ipv4)
      }
    }
    return true
  }

  if (isIPv4(trimmed)) {
    const octets = trimmed.split('.').map(part => Number.parseInt(part, 10))
    if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
    const [a, b, c] = octets as [number, number, number, number]
    if (a === 0) return true // 0.0.0.0/8 current network
    if (a === 10) return true // 10.0.0.0/8 RFC1918
    if (a === 127) return true // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud IMDS
    if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 168) return true // 192.168.0.0/16 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT / Alibaba IMDS
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // IETF / TEST-NET-1
    if (a === 198 && (b === 18 || b === 19)) return true // benchmarking
    if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
    if (a >= 224) return true // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
    return false
  }

  if (isIPv6(trimmed)) {
    if (trimmed === '::' || trimmed === '::1') return true
    if (trimmed.startsWith('fc') || trimmed.startsWith('fd')) return true // fc00::/7 ULA
    if (/^fe[89ab]/i.test(trimmed)) return true // fe80::/10 link-local
    if (trimmed.startsWith('ff')) return true // ff00::/8 multicast
    if (trimmed.startsWith('64:ff9b:')) return true // NAT64 well-known prefix
    if (trimmed.startsWith('2001:db8:')) return true // documentation
    if (trimmed.startsWith('2001:0:') || trimmed.startsWith('2001::')) return true // Teredo
    return false
  }

  return true
}

export function matchesDomainPattern(hostname: string, pattern: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '')
  const pat = pattern.trim().toLowerCase().replace(/\.$/, '')
  if (!host || !pat || pat === '*' || pat === '**') return false
  if (pat.startsWith('**.')) {
    const suffix = pat.slice(3)
    return host === suffix || host.endsWith(`.${suffix}`)
  }
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(2)
    return host.endsWith(`.${suffix}`) && host.length > suffix.length + 1
  }
  return host === pat
}

export function evaluateDomainPolicy(
  hostname: string,
  allowedDomains: readonly string[],
  deniedDomains: readonly string[],
): { allowed: boolean; reason: string } {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!normalized) {
    return { allowed: false, reason: 'Empty target hostname' }
  }
  for (const denied of deniedDomains) {
    if (matchesDomainPattern(normalized, denied)) {
      return { allowed: false, reason: `Blocked by sandbox network denylist (${denied})` }
    }
  }
  for (const allowed of allowedDomains) {
    if (matchesDomainPattern(normalized, allowed)) {
      return { allowed: true, reason: `Allowed by sandbox domain rule (${allowed})` }
    }
  }
  return { allowed: false, reason: `Domain "${normalized}" is not in sandbox allowedDomains` }
}

export interface SandboxNetworkProxyOptions {
  allowedDomains: readonly string[]
  deniedDomains: readonly string[]
  allowLocalBinding: boolean
  backend: PlatformSandboxBackendId
  /** Optional directory (`0o700`) where `http.sock` and `socks.sock` (`0o600`) will be created for Linux UDS bridging. */
  unixSocketsDir?: string
  /** Whether to also open `127.0.0.1` loopback TCP listeners. Defaults to `!unixSocketsDir`. */
  listenTcp?: boolean
  onViolation?: (violation: PlatformSandboxViolation) => void
}

export interface SandboxNetworkProxyStartResult {
  httpPort: number
  socksPort: number
  httpSocketPath?: string
  socksSocketPath?: string
}

async function resolveAndValidateTargetIp(
  host: string,
  allowLocalBinding: boolean,
): Promise<{ ok: true; ip: string } | { ok: false; reason: string }> {
  const cleanHost = host.trim().replace(/^\[|\]$/g, '')
  const isLoopbackLiteral = cleanHost === 'localhost' || cleanHost === '127.0.0.1' || cleanHost === '::1'
  if (isLoopbackLiteral) {
    return allowLocalBinding
      ? { ok: true, ip: cleanHost === '::1' ? '::1' : '127.0.0.1' }
      : { ok: false, reason: 'Loopback target blocked when allowLocalBinding is false' }
  }
  if (isIPv4(cleanHost) || isIPv6(cleanHost)) {
    if (isNonPublicIpAddress(cleanHost)) {
      return { ok: false, reason: `Non-public IP target blocked (${cleanHost})` }
    }
    return { ok: true, ip: cleanHost }
  }

  const records = await lookup(cleanHost, { all: true, verbatim: true })
  if (!records.length) {
    return { ok: false, reason: `DNS resolution returned no records for ${cleanHost}` }
  }
  for (const record of records) {
    if (isNonPublicIpAddress(record.address)) {
      return {
        ok: false,
        reason: `DNS rebinding / SSRF blocked: ${cleanHost} resolved to non-public IP ${record.address}`,
      }
    }
  }
  return { ok: true, ip: records[0]!.address }
}

export interface BlockedProxyRequestRecord {
  seq: number
  timestamp: number
  host: string
  port: number
  operation: string
  reason: string
}

const MAX_BLOCKED_PROXY_RING_BUFFER = 256

export class SandboxNetworkProxy {
  private httpServer: HttpServer | null = null
  private socksServer: NetServer | null = null
  private unixHttpServer: HttpServer | null = null
  private unixSocksServer: NetServer | null = null
  private httpPortNumber = 0
  private socksPortNumber = 0
  private httpSocketFilePath: string | null = null
  private socksSocketFilePath: string | null = null
  private options: SandboxNetworkProxyOptions
  private readonly activeSockets = new Set<Socket>()
  private readonly blockedRequests: BlockedProxyRequestRecord[] = []
  private nextBlockedSeq = 1

  constructor(options: SandboxNetworkProxyOptions) {
    this.options = { ...options }
  }

  updatePolicy(options: Partial<SandboxNetworkProxyOptions>): void {
    this.options = { ...this.options, ...options }
  }

  get httpPort(): number {
    return this.httpPortNumber
  }

  get socksPort(): number {
    return this.socksPortNumber
  }

  get httpSocketPath(): string | null {
    return this.httpSocketFilePath
  }

  get socksSocketPath(): string | null {
    return this.socksSocketFilePath
  }

  getBlockedRequestCursor(): number {
    return this.nextBlockedSeq
  }

  getBlockedRequests(sinceSeq = 0): BlockedProxyRequestRecord[] {
    if (sinceSeq <= 0) return [...this.blockedRequests]
    return this.blockedRequests.filter(entry => entry.seq >= sinceSeq)
  }

  drainBlockedRequests(): BlockedProxyRequestRecord[] {
    return this.blockedRequests.splice(0)
  }

  private recordBlockedDomain(host: string, port: number, operation: string, reason: string): void {
    const cleanHost = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '') || host.trim()
    const timestamp = Date.now()
    this.blockedRequests.push({
      seq: this.nextBlockedSeq++,
      timestamp,
      host: cleanHost,
      port,
      operation,
      reason,
    })
    if (this.blockedRequests.length > MAX_BLOCKED_PROXY_RING_BUFFER) {
      this.blockedRequests.shift()
    }
    this.options.onViolation?.({
      timestamp,
      backend: this.options.backend,
      kind: 'network',
      operation,
      target: `${cleanHost}:${port}`,
      raw: reason,
    })
  }

  private async authorizeAndDial(
    host: string,
    port: number,
    operation: string,
  ): Promise<{ ok: true; socket: Socket } | { ok: false; reason: string }> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      const reason = `Invalid target port: ${port}`
      this.recordBlockedDomain(host, port, operation, reason)
      return { ok: false, reason }
    }

    const cleanHost = host.trim().replace(/^\[|\]$/g, '')
    const isLoopback = cleanHost === 'localhost' || cleanHost === '127.0.0.1' || cleanHost === '::1'
    if (!isLoopback) {
      const policyCheck = evaluateDomainPolicy(
        cleanHost,
        this.options.allowedDomains,
        this.options.deniedDomains,
      )
      if (!policyCheck.allowed) {
        this.recordBlockedDomain(cleanHost, port, operation, policyCheck.reason)
        return { ok: false, reason: policyCheck.reason }
      }
    } else if (!this.options.allowLocalBinding) {
      const reason = 'Localhost connections are disabled by sandbox network policy'
      this.recordBlockedDomain(cleanHost, port, operation, reason)
      return { ok: false, reason }
    }

    let resolved: { ok: true; ip: string } | { ok: false; reason: string }
    try {
      resolved = await resolveAndValidateTargetIp(cleanHost, this.options.allowLocalBinding)
    } catch (error) {
      const reason = `DNS lookup failed for ${cleanHost}: ${error instanceof Error ? error.message : String(error)}`
      this.recordBlockedDomain(cleanHost, port, operation, reason)
      return { ok: false, reason }
    }
    if (!resolved.ok) {
      this.recordBlockedDomain(cleanHost, port, operation, resolved.reason)
      return { ok: false, reason: resolved.reason }
    }

    return new Promise(resolveDial => {
      // Connect directly to the DNS-validated IP to prevent DNS rebinding TOCTOU
      const upstream = createConnection({ host: resolved.ip, port, timeout: 15_000 })
      this.trackSocket(upstream)
      const onError = (err: Error) => {
        upstream.destroy()
        resolveDial({ ok: false, reason: err.message })
      }
      upstream.once('error', onError)
      upstream.once('timeout', () => {
        upstream.destroy()
        resolveDial({ ok: false, reason: 'Upstream connection timed out' })
      })
      upstream.once('connect', () => {
        upstream.removeListener('error', onError)
        upstream.setTimeout(0)
        resolveDial({ ok: true, socket: upstream })
      })
    })
  }

  private trackSocket(socket: Socket): void {
    this.activeSockets.add(socket)
    socket.once('close', () => this.activeSockets.delete(socket))
  }

  private createHttpProxyServerInstance(): HttpServer {
    const server = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const rawUrl = req.url || ''
        if (!rawUrl.startsWith('http://')) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('FluxOs Sandbox Proxy: only absolute http:// proxy requests or CONNECT tunnels are supported.\n')
          return
        }
        const parsed = new URL(rawUrl)
        const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80
        const dialed = await this.authorizeAndDial(parsed.hostname, port, 'http-proxy')
        if (!dialed.ok) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end(`Connection blocked by FluxOs OS sandbox network policy: ${dialed.reason}\n`)
          return
        }
        const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: parsed.host }
        delete headers['proxy-connection']
        delete headers['proxy-authorization']
        const proxyReq = httpRequest(
          {
            method: req.method,
            path: `${parsed.pathname}${parsed.search}`,
            headers,
            createConnection: () => dialed.socket,
          },
          proxyRes => {
            res.writeHead(proxyRes.statusCode || 502, proxyRes.headers)
            proxyRes.pipe(res)
          },
        )
        proxyReq.on('error', err => {
          dialed.socket.destroy()
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
          }
          res.end(`Upstream proxy error: ${err.message}\n`)
        })
        req.pipe(proxyReq)
      } catch (error) {
        if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(`Invalid proxy request: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    })

    server.on('connection', socket => this.trackSocket(socket))

    server.on('connect', async (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
      const socket = clientSocket as Socket
      this.trackSocket(socket)
      socket.on('error', () => socket.destroy())
      const authority = req.url || ''
      const colonIdx = authority.lastIndexOf(':')
      const host = colonIdx > 0 ? authority.slice(0, colonIdx) : authority
      const port = colonIdx > 0 ? Number.parseInt(authority.slice(colonIdx + 1), 10) : 443
      const dialed = await this.authorizeAndDial(host, port, 'https-connect')
      if (!dialed.ok) {
        socket.write(
          `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nConnection blocked by FluxOs OS sandbox network policy: ${dialed.reason}\n`,
        )
        socket.end()
        return
      }
      const upstream = dialed.socket
      upstream.on('error', () => socket.destroy())
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.length > 0) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })

    return server
  }

  private createSocksProxyServerInstance(): NetServer {
    return createNetServer(client => {
      this.trackSocket(client)
      this.handleSocks5Connection(client)
    })
  }

  async start(): Promise<SandboxNetworkProxyStartResult> {
    const shouldListenTcp = this.options.listenTcp ?? !this.options.unixSocketsDir
    const wantsUds = Boolean(this.options.unixSocketsDir)

    const tcpReady = !shouldListenTcp || Boolean(this.httpServer && this.socksServer)
    const udsReady = !wantsUds || Boolean(this.unixHttpServer && this.unixSocksServer)
    if (tcpReady && udsReady) {
      return {
        httpPort: this.httpPortNumber,
        socksPort: this.socksPortNumber,
        ...(this.httpSocketFilePath ? { httpSocketPath: this.httpSocketFilePath } : {}),
        ...(this.socksSocketFilePath ? { socksSocketPath: this.socksSocketFilePath } : {}),
      }
    }

    if (shouldListenTcp && (!this.httpServer || !this.socksServer)) {
      const httpServer = this.createHttpProxyServerInstance()
      const socksServer = this.createSocksProxyServerInstance()

      await new Promise<void>((resolveHttp, rejectHttp) => {
        httpServer.once('error', rejectHttp)
        httpServer.listen(0, '127.0.0.1', () => {
          httpServer.removeListener('error', rejectHttp)
          resolveHttp()
        })
      })

      await new Promise<void>((resolveSocks, rejectSocks) => {
        socksServer.once('error', rejectSocks)
        socksServer.listen(0, '127.0.0.1', () => {
          socksServer.removeListener('error', rejectSocks)
          resolveSocks()
        })
      })

      this.httpServer = httpServer
      this.socksServer = socksServer
      this.httpPortNumber = (httpServer.address() as AddressInfo).port
      this.socksPortNumber = (socksServer.address() as AddressInfo).port
    }

    if (wantsUds && this.options.unixSocketsDir && (!this.unixHttpServer || !this.unixSocksServer)) {
      const sockDir = this.options.unixSocketsDir
      mkdirSync(sockDir, { recursive: true, mode: 0o700 })
      chmodSync(sockDir, 0o700)

      const httpSock = join(sockDir, 'http.sock')
      const socksSock = join(sockDir, 'socks.sock')
      rmSync(httpSock, { force: true })
      rmSync(socksSock, { force: true })

      const unixHttpServer = this.createHttpProxyServerInstance()
      const unixSocksServer = this.createSocksProxyServerInstance()

      try {
        await new Promise<void>((resolveHttp, rejectHttp) => {
          unixHttpServer.once('error', rejectHttp)
          unixHttpServer.listen(httpSock, () => {
            unixHttpServer.removeListener('error', rejectHttp)
            resolveHttp()
          })
        })
        chmodSync(httpSock, 0o600)

        await new Promise<void>((resolveSocks, rejectSocks) => {
          unixSocksServer.once('error', rejectSocks)
          unixSocksServer.listen(socksSock, () => {
            unixSocksServer.removeListener('error', rejectSocks)
            resolveSocks()
          })
        })
        chmodSync(socksSock, 0o600)
      } catch (error) {
        unixHttpServer.close()
        unixSocksServer.close()
        try { rmSync(httpSock, { force: true }) } catch {}
        try { rmSync(socksSock, { force: true }) } catch {}
        throw error
      }

      this.unixHttpServer = unixHttpServer
      this.unixSocksServer = unixSocksServer
      this.httpSocketFilePath = httpSock
      this.socksSocketFilePath = socksSock
    }

    return {
      httpPort: this.httpPortNumber,
      socksPort: this.socksPortNumber,
      ...(this.httpSocketFilePath ? { httpSocketPath: this.httpSocketFilePath } : {}),
      ...(this.socksSocketFilePath ? { socksSocketPath: this.socksSocketFilePath } : {}),
    }
  }

  private handleSocks5Connection(client: Socket): void {
    let stage: 'greeting' | 'request' | 'streaming' = 'greeting'
    let buffer = Buffer.alloc(0)
    client.on('error', () => client.destroy())

    const onData = async (chunk: Buffer) => {
      if (stage === 'streaming') return
      buffer = Buffer.concat([buffer, chunk])

      if (stage === 'greeting') {
        if (buffer.length < 2) return
        const version = buffer[0]!
        const nmethods = buffer[1]!
        if (version !== 0x05) {
          client.destroy()
          return
        }
        if (buffer.length < 2 + nmethods) return
        const methods = buffer.subarray(2, 2 + nmethods)
        buffer = buffer.subarray(2 + nmethods)
        if (!methods.includes(0x00)) {
          client.write(Buffer.from([0x05, 0xff]))
          client.end()
          return
        }
        client.write(Buffer.from([0x05, 0x00]))
        stage = 'request'
      }

      if (stage === 'request') {
        if (buffer.length < 4) return
        const version = buffer[0]!
        const cmd = buffer[1]!
        const atyp = buffer[3]!
        if (version !== 0x05 || cmd !== 0x01) {
          // Command not supported (only CONNECT 0x01 is permitted)
          client.write(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          client.end()
          return
        }

        let targetHost = ''
        let offset = 4
        if (atyp === 0x01) {
          if (buffer.length < 4 + 4 + 2) return
          targetHost = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`
          offset = 8
        } else if (atyp === 0x03) {
          if (buffer.length < 5) return
          const domainLen = buffer[4]!
          if (buffer.length < 5 + domainLen + 2) return
          targetHost = buffer.subarray(5, 5 + domainLen).toString('utf8')
          offset = 5 + domainLen
        } else if (atyp === 0x04) {
          if (buffer.length < 4 + 16 + 2) return
          const groups: string[] = []
          for (let i = 0; i < 16; i += 2) {
            groups.push(buffer.readUInt16BE(4 + i).toString(16))
          }
          targetHost = groups.join(':')
          offset = 20
        } else {
          client.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          client.end()
          return
        }

        const targetPort = buffer.readUInt16BE(offset)
        const remaining = buffer.subarray(offset + 2)
        stage = 'streaming'
        client.removeListener('data', onData)

        const dialed = await this.authorizeAndDial(targetHost, targetPort, 'socks5-connect')
        if (!dialed.ok) {
          // 0x02 = connection not allowed by ruleset
          client.write(Buffer.from([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          client.end()
          return
        }

        const upstream = dialed.socket
        upstream.on('error', () => client.destroy())
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
        if (remaining.length > 0) upstream.write(remaining)
        upstream.pipe(client)
        client.pipe(upstream)
      }
    }

    client.on('data', onData)
  }

  buildProxyEnvironment(overridePorts?: {
    httpPort?: number
    socksPort?: number
    platform?: NodeJS.Platform
    ncPath?: string | null
    existingGitSshCommand?: string
  }): Record<string, string> {
    const effectiveHttpPort = overridePorts?.httpPort ?? (this.httpPortNumber || DEFAULT_INNER_HTTP_PROXY_PORT)
    const effectiveSocksPort = overridePorts?.socksPort ?? (this.socksPortNumber || DEFAULT_INNER_SOCKS_PROXY_PORT)
    const effectivePlatform = overridePorts?.platform ?? (this.options.backend === 'windows-restricted' ? 'win32' : process.platform)
    const httpUrl = `http://127.0.0.1:${effectiveHttpPort}`
    const socksUrl = `socks5h://127.0.0.1:${effectiveSocksPort}`
    const env: Record<string, string> = {
      HTTP_PROXY: httpUrl,
      HTTPS_PROXY: httpUrl,
      http_proxy: httpUrl,
      https_proxy: httpUrl,
      ALL_PROXY: socksUrl,
      all_proxy: socksUrl,
      WS_PROXY: httpUrl,
      WSS_PROXY: httpUrl,
      NODE_USE_ENV_PROXY: '1',
      NODE_NO_WARNINGS: '1',
      NPM_CONFIG_PROXY: httpUrl,
      NPM_CONFIG_HTTPS_PROXY: httpUrl,
      YARN_HTTP_PROXY: httpUrl,
      YARN_HTTPS_PROXY: httpUrl,
      PIP_PROXY: httpUrl,
      NO_PROXY: this.options.allowLocalBinding ? 'localhost,127.0.0.1,::1' : '',
      no_proxy: this.options.allowLocalBinding ? 'localhost,127.0.0.1,::1' : '',
    }

    if (effectivePlatform !== 'win32' && effectiveSocksPort > 0 && !overridePorts?.existingGitSshCommand) {
      const ncBinary = overridePorts?.ncPath !== undefined
        ? overridePorts.ncPath
        : (existsSync('/usr/bin/nc') ? '/usr/bin/nc' : null)
      if (ncBinary) {
        env.GIT_SSH_COMMAND = `ssh -o ProxyCommand='${ncBinary} -X 5 -x 127.0.0.1:${effectiveSocksPort} %h %p'`
      }
    }

    return env
  }

  async stop(): Promise<void> {
    for (const socket of this.activeSockets) {
      socket.destroy()
    }
    this.activeSockets.clear()
    const closers: Promise<void>[] = []
    if (this.httpServer) {
      const srv = this.httpServer
      this.httpServer = null
      closers.push(new Promise(resolveClose => srv.close(() => resolveClose())))
    }
    if (this.socksServer) {
      const srv = this.socksServer
      this.socksServer = null
      closers.push(new Promise(resolveClose => srv.close(() => resolveClose())))
    }
    if (this.unixHttpServer) {
      const srv = this.unixHttpServer
      this.unixHttpServer = null
      closers.push(new Promise(resolveClose => srv.close(() => resolveClose())))
    }
    if (this.unixSocksServer) {
      const srv = this.unixSocksServer
      this.unixSocksServer = null
      closers.push(new Promise(resolveClose => srv.close(() => resolveClose())))
    }
    await Promise.allSettled(closers)
    if (this.httpSocketFilePath) {
      try { rmSync(this.httpSocketFilePath, { force: true }) } catch {}
      this.httpSocketFilePath = null
    }
    if (this.socksSocketFilePath) {
      try { rmSync(this.socksSocketFilePath, { force: true }) } catch {}
      this.socksSocketFilePath = null
    }
    this.httpPortNumber = 0
    this.socksPortNumber = 0
  }
}
