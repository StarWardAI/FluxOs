import { readFileSync, statSync } from 'node:fs'
import { resolveWorkspaceContainedPath } from '../scopeGuard'

export interface ThreatDetection {
  ruleId: string
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'
  mitreAttack: string
  category: string
  line: number
  evidence: string
}

interface LogSignature {
  id: string
  severity: ThreatDetection['severity']
  mitre: string
  category: string
  pattern: RegExp
}

const SIGNATURES: readonly LogSignature[] = [
  {
    id: 'HUNT-SQLI-001',
    severity: 'HIGH',
    mitre: 'T1190 (Exploit Public-Facing Application)',
    category: 'SQL Injection Probe',
    pattern: /(?:union\s+(?:all\s+)?select|(?:'|%27)\s*(?:or|and)\s+['"]?\d+['"]?\s*=\s*['"]?\d+|sleep\s*\(\s*\d+\s*\)|information_schema\.tables|benchmark\s*\()/i,
  },
  {
    id: 'HUNT-XSS-001',
    severity: 'MEDIUM',
    mitre: 'T1189 / T1059.007',
    category: 'Cross-Site Scripting Payload',
    pattern: /(?:<script\b|%3cscript|javascript:|onerror\s*=|onload\s*=|<svg[^>]+onload)/i,
  },
  {
    id: 'HUNT-LFI-001',
    severity: 'HIGH',
    mitre: 'T1083 / T1190',
    category: 'Path Traversal / Local File Inclusion',
    pattern: /(?:\.\.\/|\.\.%2f|%2e%2e%2f){2,}|\/etc\/(?:passwd|shadow)|\/proc\/self\/environ|win\.ini/i,
  },
  {
    id: 'HUNT-RCE-001',
    severity: 'CRITICAL',
    mitre: 'T1059 (Command and Scripting Interpreter)',
    category: 'Command Injection / Webshell Execution',
    pattern: /(?:;\s*(?:cat|whoami|id|uname|curl|wget|bash|sh|nc)\b|\$\((?:whoami|id|curl|wget)|cmd\.exe\s*\/c|\bpowershell\b[^;\n]*-enc)/i,
  },
  {
    id: 'HUNT-LOG4J-001',
    severity: 'CRITICAL',
    mitre: 'T1190 (CVE-2021-44228 Log4Shell)',
    category: 'JNDI Lookup Injection',
    pattern: /\$\{(?:jndi|lower|upper):[^}]*(?:ldap|rmi|dns|nis|iiop):/i,
  },
  {
    id: 'HUNT-SSRF-001',
    severity: 'HIGH',
    mitre: 'T1552.005 (Cloud Instance Metadata API)',
    category: 'SSRF Cloud Metadata Probe',
    pattern: /169\.254\.169\.254|metadata\.google\.internal|latest\/meta-data/i,
  },
  {
    id: 'HUNT-AUTH-001',
    severity: 'MEDIUM',
    mitre: 'T1110 (Brute Force)',
    category: 'Authentication Failure / Brute-Force Event',
    pattern: /(?:Failed password for (?:invalid user )?|authentication failure;|Invalid credentials|status[=:\s]+401\b)/i,
  },
  {
    id: 'HUNT-RECON-001',
    severity: 'LOW',
    mitre: 'T1595.002 (Vulnerability Scanning)',
    category: 'Automated Security Scanner Fingerprint',
    pattern: /\b(?:sqlmap|nikto|nuclei|masscan|zgrab|gobuster|ffuf|dirbuster|acunetix|nmap\s+scripting)\b/i,
  },
]

export function runLogThreatHunt(options: {
  workspacePath: string
  path?: string
  rawLog?: string
  maxDetections?: number
}): {
  linesAnalyzed: number
  totalDetections: number
  iocs: {
    ipv4: string[]
    cves: string[]
    sha256: string[]
  }
  topSourceIps: Array<{ ip: string; hits: number }>
  detections: ThreatDetection[]
} {
  let content = options.rawLog ?? ''
  if (content.length > 8 * 1024 * 1024) {
    throw new Error('rawLog exceeds 8 MB in-memory triage cap; slice or filter first')
  }
  if (options.path) {
    const { resolved: full } = resolveWorkspaceContainedPath(options.workspacePath, options.path)
    const stat = statSync(full)
    if (!stat.isFile()) {
      throw new Error(`Log file not found: ${options.path}`)
    }
    if (stat.size > 8 * 1024 * 1024) {
      throw new Error(`Log file exceeds 8 MB in-memory triage cap; slice or filter first: ${options.path}`)
    }
    content = readFileSync(full, 'utf8')
  }
  if (!content.trim()) throw new Error('Provide either "path" (workspace-relative log file) or non-empty "rawLog"')

  const maxDetections = Math.max(1, Math.min(200, options.maxDetections ?? 80))
  const lines = content.split('\n')
  const detections: ThreatDetection[] = []
  const ipCounts = new Map<string, number>()
  const cves = new Set<string>()
  const hashes = new Set<string>()

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!
    if (!rawLine.trim()) continue
    const line = rawLine.length > 4_096 ? rawLine.slice(0, 4_096) : rawLine

    for (const ipMatch of line.matchAll(/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g)) {
      const ip = ipMatch[0]
      ipCounts.set(ip, (ipCounts.get(ip) ?? 0) + 1)
    }
    for (const cveMatch of line.matchAll(/\bCVE-\d{4}-\d{4,7}\b/gi)) {
      cves.add(cveMatch[0].toUpperCase())
    }
    for (const hashMatch of line.matchAll(/\b[a-fA-F0-9]{64}\b/g)) {
      hashes.add(hashMatch[0].toLowerCase())
    }

    if (detections.length >= maxDetections) continue
    for (const sig of SIGNATURES) {
      if (sig.pattern.test(line)) {
        detections.push({
          ruleId: sig.id,
          severity: sig.severity,
          mitreAttack: sig.mitre,
          category: sig.category,
          line: i + 1,
          evidence: line.trim().slice(0, 220),
        })
        if (detections.length >= maxDetections) break
      }
    }
  }

  const topSourceIps = [...ipCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([ip, hits]) => ({ ip, hits }))

  return {
    linesAnalyzed: lines.length,
    totalDetections: detections.length,
    iocs: {
      ipv4: topSourceIps.map(entry => entry.ip),
      cves: [...cves].sort(),
      sha256: [...hashes].slice(0, 25),
    },
    topSourceIps,
    detections,
  }
}
