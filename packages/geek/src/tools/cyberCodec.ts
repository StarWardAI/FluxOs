import { createHash, createHmac } from 'node:crypto'

export type CodecOperation =
  | 'base64_encode'
  | 'base64_decode'
  | 'base64url_decode'
  | 'hex_encode'
  | 'hex_decode'
  | 'url_encode'
  | 'url_decode'
  | 'html_encode'
  | 'html_decode'
  | 'rot13'
  | 'xor_hex'
  | 'jwt_inspect'
  | 'hash_md5'
  | 'hash_sha1'
  | 'hash_sha256'
  | 'hash_sha512'
  | 'hmac_sha256'
  | 'entropy_analyze'

export interface CodecStep {
  operation: CodecOperation
  key?: string
}

function shannonEntropy(bytes: Uint8Array): number {
  if (!bytes.length) return 0
  const counts = new Uint32Array(256)
  for (const byte of bytes) counts[byte]! += 1
  let entropy = 0
  for (let i = 0; i < 256; i++) {
    const count = counts[i]!
    if (!count) continue
    const p = count / bytes.length
    entropy -= p * Math.log2(p)
  }
  return Number(entropy.toFixed(4))
}

function detectFormatHints(input: string): string[] {
  const trimmed = input.trim()
  const hints: string[] = []
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(trimmed)) hints.push('JWT / JWS Compact Token')
  if (/^(?:[0-9a-fA-F]{2}){4,}$/.test(trimmed)) {
    hints.push(`Hex-encoded (${trimmed.length / 2} bytes)`)
    if (trimmed.length === 32) hints.push('Possible MD5 / UUID128 digest')
    if (trimmed.length === 40) hints.push('Possible SHA-1 digest')
    if (trimmed.length === 64) hints.push('Possible SHA-256 digest / 256-bit key')
  }
  if (/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(trimmed) && trimmed.length >= 8) {
    hints.push('Base64 candidate')
  }
  if (/%[0-9A-Fa-f]{2}/.test(trimmed)) hints.push('URL percent-encoded')
  if (/&(?:lt|gt|amp|quot|#x?[0-9a-fA-F]+);/.test(trimmed)) hints.push('HTML entity-encoded')
  if (trimmed.startsWith('-----BEGIN ')) hints.push('PEM armor block')
  return hints
}

function inspectJwt(token: string): string {
  const parts = token.trim().split('.')
  if (parts.length < 2 || parts.length > 3) {
    throw new Error('Invalid JWT format: expected 2 or 3 dot-separated segments')
  }
  const decodePart = (segment: string, label: string) => {
    try {
      return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>
    } catch {
      throw new Error(`Failed to decode JWT ${label} segment as base64url JSON`)
    }
  }
  const header = decodePart(parts[0]!, 'header')
  const payload = decodePart(parts[1]!, 'payload')
  const signatureHex = parts[2] ? Buffer.from(parts[2], 'base64url').toString('hex') : ''
  const warnings: string[] = []

  const alg = String(header.alg ?? '').toLowerCase()
  if (!alg || alg === 'none') {
    warnings.push('[CRITICAL] CWE-347: Algorithm is "none" — unverified token acceptance vulnerability if server trusts alg header.')
  } else if (alg.startsWith('hs')) {
    warnings.push('[INFO] Symmetric HMAC algorithm (' + String(header.alg) + ') — audit for weak/default shared secret & RS256->HS256 algorithm confusion.')
  }
  if (header.jku || header.x5u) {
    warnings.push('[HIGH] CWE-918/CWE-347: Header contains external key URL (jku/x5u) — test for SSRF and attacker-controlled JWKS injection.')
  }
  if (typeof header.kid === 'string' && /[./\\'"`;$]/.test(header.kid)) {
    warnings.push('[HIGH] Suspicious characters in "kid" header — audit for Path Traversal / SQLi / Command Injection in key lookup.')
  }
  if (payload.exp === undefined) {
    warnings.push('[MEDIUM] CWE-613: Missing "exp" (expiration) claim — token may never expire.')
  } else if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) {
    warnings.push(`[INFO] Token expired at ${new Date(payload.exp * 1000).toISOString()}.`)
  }
  if (!parts[2]) {
    warnings.push('[HIGH] Empty signature segment — token is unsigned.')
  }

  return JSON.stringify({
    header,
    payload,
    signaturePresent: Boolean(parts[2]),
    signatureByteLength: signatureHex.length / 2,
    signaturePreviewHex: signatureHex.slice(0, 32) + (signatureHex.length > 32 ? '…' : ''),
    securityFindings: warnings,
  }, null, 2)
}

function applySingleOperation(input: string, step: CodecStep): string {
  switch (step.operation) {
    case 'base64_encode':
      return Buffer.from(input, 'utf8').toString('base64')
    case 'base64_decode':
      return Buffer.from(input.trim(), 'base64').toString('utf8')
    case 'base64url_decode':
      return Buffer.from(input.trim(), 'base64url').toString('utf8')
    case 'hex_encode':
      return Buffer.from(input, 'utf8').toString('hex')
    case 'hex_decode': {
      const cleaned = input.replace(/\s+/g, '').replace(/^0x/i, '')
      if (cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(cleaned)) {
        throw new Error('Invalid hex input: must contain an even number of hexadecimal digits')
      }
      return Buffer.from(cleaned, 'hex').toString('utf8')
    }
    case 'url_encode':
      return encodeURIComponent(input)
    case 'url_decode':
      return decodeURIComponent(input)
    case 'html_encode':
      return input
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;')
    case 'html_decode':
      return input.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(quot|apos|#39|lt|gt|amp));/g, (full, hex?: string, dec?: string, named?: string) => {
        if (hex !== undefined || dec !== undefined) {
          const cp = hex !== undefined ? parseInt(hex, 16) : parseInt(dec!, 10)
          if (!Number.isSafeInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return full
          return String.fromCodePoint(cp)
        }
        switch (named) {
          case 'quot': return '"'
          case 'apos':
          case '#39': return "'"
          case 'lt': return '<'
          case 'gt': return '>'
          case 'amp': return '&'
          default: return full
        }
      })
    case 'rot13':
      return input.replace(/[A-Za-z]/g, ch => {
        const base = ch <= 'Z' ? 65 : 97
        return String.fromCharCode(((ch.charCodeAt(0) - base + 13) % 26) + base)
      })
    case 'xor_hex': {
      const keyHex = (step.key ?? '').replace(/\s+/g, '').replace(/^0x/i, '')
      if (!keyHex || keyHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(keyHex)) {
        throw new Error('xor_hex requires a non-empty hexadecimal "key" (e.g. "41" or "deadbeef")')
      }
      const keyBytes = Buffer.from(keyHex, 'hex')
      const dataHex = input.replace(/\s+/g, '').replace(/^0x/i, '')
      const inputBytes = /^[0-9a-fA-F]+$/.test(dataHex) && dataHex.length % 2 === 0
        ? Buffer.from(dataHex, 'hex')
        : Buffer.from(input, 'utf8')
      const out = Buffer.alloc(inputBytes.length)
      for (let i = 0; i < inputBytes.length; i++) {
        out[i] = inputBytes[i]! ^ keyBytes[i % keyBytes.length]!
      }
      const utf8 = out.toString('utf8')
      const printable = /^[\x09\x0a\x0d\x20-\x7e]*$/.test(utf8)
      return JSON.stringify({ hex: out.toString('hex'), utf8: printable ? utf8 : undefined }, null, 2)
    }
    case 'jwt_inspect':
      return inspectJwt(input)
    case 'hash_md5':
      return createHash('md5').update(input, 'utf8').digest('hex')
    case 'hash_sha1':
      return createHash('sha1').update(input, 'utf8').digest('hex')
    case 'hash_sha256':
      return createHash('sha256').update(input, 'utf8').digest('hex')
    case 'hash_sha512':
      return createHash('sha512').update(input, 'utf8').digest('hex')
    case 'hmac_sha256': {
      if (!step.key) throw new Error('hmac_sha256 requires a "key" parameter')
      return createHmac('sha256', step.key).update(input, 'utf8').digest('hex')
    }
    case 'entropy_analyze': {
      const bytes = Buffer.from(input, 'utf8')
      const entropy = shannonEntropy(bytes)
      const assessment = entropy >= 7.5
        ? 'Encrypted / compressed / CSPRNG high-entropy stream'
        : entropy >= 5.5
          ? 'Encoded (Base64/Hex) or high-randomness token/secret'
          : entropy >= 3.5
            ? 'Natural language / structured source or configuration text'
            : 'Low-entropy repetitive data'
      return JSON.stringify({
        byteLength: bytes.length,
        shannonEntropyBitsPerByte: entropy,
        assessment,
        detectedFormats: detectFormatHints(input),
      }, null, 2)
    }
  }
}

const MAX_CODEC_STEPS = 16
const MAX_CODEC_INTERMEDIATE_CHARS = 4 * 1024 * 1024

export function runCyberCodec(input: string, steps: readonly CodecStep[]): {
  output: string
  trace: Array<{ step: number; operation: CodecOperation; preview: string }>
} {
  if (!steps.length) throw new Error('At least one codec operation is required')
  if (steps.length > MAX_CODEC_STEPS) {
    throw new Error(`Codec pipeline exceeds maximum step limit (${MAX_CODEC_STEPS})`)
  }
  if (input.length > MAX_CODEC_INTERMEDIATE_CHARS) {
    throw new Error('Codec input exceeds 4 MB in-memory limit')
  }
  let current = input
  const trace: Array<{ step: number; operation: CodecOperation; preview: string }> = []
  steps.forEach((step, index) => {
    current = applySingleOperation(current, step)
    if (current.length > MAX_CODEC_INTERMEDIATE_CHARS) {
      throw new Error(`Codec step ${index + 1} (${step.operation}) exceeded 4 MB output cap`)
    }
    trace.push({
      step: index + 1,
      operation: step.operation,
      preview: current.length > 180 ? `${current.slice(0, 180)}…` : current,
    })
  })
  return { output: current, trace }
}
