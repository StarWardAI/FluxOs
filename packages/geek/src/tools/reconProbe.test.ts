import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createTlsServer } from 'node:tls'
import { describe, expect, it } from 'vitest'
import { mcpToolToAgentTool } from '@fluxos/extensions/mcp/toolBridge'
import { createRedkitServer } from '../arsenalServer'
import { runReconProbe } from './reconProbe'

function generateSelfSignedCert(): { key: string; cert: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fluxos-recon-tls-'))
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '2',
      '-subj',
      '/CN=rebind-probe.example.com',
    ],
    { stdio: 'ignore' },
  )
  return {
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(certPath, 'utf8'),
    dir,
  }
}

describe('reconProbe DNS-pinning & RedKit approval gate', () => {
  it('pins validated IP across TCP banner probe and TLS SNI handshake with zero second DNS query', async () => {
    const tcpServer = createNetServer(socket => {
      socket.write('SSH-2.0-PinnedBanner\r\n')
    })
    await new Promise<void>(r => tcpServer.listen(0, '127.0.0.1', () => r()))
    const tcpPort = (tcpServer.address() as AddressInfo).port

    const { key, cert, dir } = generateSelfSignedCert()
    let observedSni: string | undefined
    const tlsServer = createTlsServer(
      {
        key,
        cert,
        SNICallback: (servername, cb) => {
          observedSni = servername
          cb(null)
        },
      },
      socket => {
        socket.end('ok')
      },
    )
    await new Promise<void>(r => tlsServer.listen(0, '127.0.0.1', () => r()))
    const tlsPort = (tlsServer.address() as AddressInfo).port

    let dnsCalls = 0
    try {
      const result = await runReconProbe({
        host: 'rebind-probe.example.com',
        ports: [tcpPort, tlsPort],
        includeDns: false,
        includeTls: true,
        tlsPort,
        timeoutMs: 800,
        resolver: async hostname => {
          dnsCalls += 1
          expect(hostname).toBe('rebind-probe.example.com')
          if (dnsCalls > 1) {
            return [{ address: '169.254.169.254', family: 4 }]
          }
          return [{ address: '127.0.0.1', family: 4 }]
        },
      })

      expect(dnsCalls).toBe(1)
      expect(observedSni).toBe('rebind-probe.example.com')
      expect(result.openPorts.map(p => p.port)).toEqual([tcpPort, tlsPort])
      expect(result.openPorts.find(p => p.port === tcpPort)?.banner).toContain('SSH-2.0-PinnedBanner')
      expect(result.tls?.subject?.CN).toBe('rebind-probe.example.com')

      // Probing an IP literal directly omits RFC 6066 SNI servername (SNICallback is not invoked during ClientHello)
      observedSni = undefined
      const ipRes = await runReconProbe({
        host: '127.0.0.1',
        ports: [tlsPort],
        includeDns: false,
        includeTls: true,
        tlsPort,
        timeoutMs: 800,
      })
      expect(ipRes.tls).not.toBeNull()
      expect(observedSni).toBeUndefined()
    } finally {
      await new Promise<void>(r => tcpServer.close(() => r()))
      await new Promise<void>(r => tlsServer.close(() => r()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects hostnames that resolve to cloud metadata IPs before opening any socket', async () => {
    await expect(
      runReconProbe({
        host: 'evil-rebind.example.com',
        ports: [80],
        includeDns: false,
        resolver: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
    ).rejects.toThrow(/169\.254\.169\.254|blocked/i)

    await expect(
      runReconProbe({
        host: 'ipv6-rebind.example.com',
        ports: [443],
        includeDns: false,
        resolver: async () => [{ address: '::ffff:169.254.169.254', family: 6 }],
      }),
    ).rejects.toThrow(/169\.254\.169\.254|blocked/i)
  })

  it('marks http_security_audit and recon_probe as non-read-only in RedKit server so active probes require approval', () => {
    const server = createRedkitServer(tmpdir())
    const httpTool = server.tools.find(t => t.name === 'http_security_audit')!
    const reconTool = server.tools.find(t => t.name === 'recon_probe')!

    expect(httpTool.hostPolicy?.isReadOnly).toBe(false)
    expect(reconTool.hostPolicy?.isReadOnly).toBe(false)

    const bridgedHttp = mcpToolToAgentTool({
      ...httpTool,
      name: 'redkit__http_security_audit',
      originalName: 'http_security_audit',
      serverName: 'redkit',
    })
    const bridgedRecon = mcpToolToAgentTool({
      ...reconTool,
      name: 'redkit__recon_probe',
      originalName: 'recon_probe',
      serverName: 'redkit',
    })
    expect(bridgedHttp.isReadOnly).toBe(false)
    expect(bridgedRecon.isReadOnly).toBe(false)
  })
})
