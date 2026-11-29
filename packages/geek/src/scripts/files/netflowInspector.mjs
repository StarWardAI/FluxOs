#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

const targetArg = process.argv[2]
if (!targetArg) {
  process.stderr.write('Usage: netflowInspector.mjs <har-or-http-capture-file>\n')
  process.exit(2)
}

const filePath = resolve(targetArg)
let fileStat
try { fileStat = statSync(filePath) } catch {}
if (!fileStat || !fileStat.isFile()) {
  process.stderr.write(`Capture file not found: ${filePath}\n`)
  process.exit(1)
}
if (fileStat.size > 32 * 1024 * 1024) {
  process.stderr.write(`Capture file exceeds 32 MB size limit (${fileStat.size} bytes): ${filePath}\n`)
  process.exit(1)
}

const raw = readFileSync(filePath, 'utf8')
const endpoints = []
const leakedArtifacts = []

try {
  const parsed = JSON.parse(raw)
  const entries = parsed?.log?.entries
  if (Array.isArray(entries)) {
    for (const entry of entries.slice(0, 300)) {
      const req = entry.request || {}
      const res = entry.response || {}
      const url = String(req.url || '')
      endpoints.push({ method: req.method || 'GET', url: url.slice(0, 160), status: res.status || 0 })
      for (const hdr of [...(req.headers || []), ...(res.headers || [])]) {
        const name = String(hdr.name || '').toLowerCase()
        const val = String(hdr.value || '')
        if (['authorization', 'x-api-key', 'cookie', 'set-cookie'].includes(name) && val) {
          leakedArtifacts.push({
            kind: `Header:${name}`,
            url: url.slice(0, 100),
            preview: val.slice(0, 48) + (val.length > 48 ? '…[REDACTED_TAIL]' : ''),
          })
        }
      }
      if (url.startsWith('http://') && /login|auth|token|session|key/i.test(url)) {
        leakedArtifacts.push({ kind: 'Cleartext-HTTP-Auth-Endpoint', url: url.slice(0, 140), preview: 'Sensitive endpoint over unencrypted HTTP' })
      }
    }
  }
} catch {
  // Fallback: raw HTTP stream / tcpdump ASCII text capture
  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const reqMatch = /^(GET|POST|PUT|DELETE|PATCH|OPTIONS|HEAD)\s+(\S+)\s+HTTP\/[\d.]+/i.exec(line)
    if (reqMatch) endpoints.push({ method: reqMatch[1].toUpperCase(), url: reqMatch[2], line: i + 1 })
    const authMatch = /^(Authorization|X-API-Key|Cookie|Set-Cookie):\s*(.+)$/i.exec(line)
    if (authMatch) {
      leakedArtifacts.push({
        kind: `RawHeader:${authMatch[1]}`,
        line: i + 1,
        preview: authMatch[2].trim().slice(0, 48) + '…',
      })
    }
  }
}

process.stdout.write(JSON.stringify({
  tool: 'pcap-netflow-lite',
  file: filePath,
  endpointCount: endpoints.length,
  sensitiveArtifactCount: leakedArtifacts.length,
  sampleEndpoints: endpoints.slice(0, 40),
  sensitiveArtifacts: leakedArtifacts.slice(0, 40),
}, null, 2) + '\n')
