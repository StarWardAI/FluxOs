import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, extname, join, relative, sep } from 'node:path'
import { isWithinRoot, resolveWorkspaceContainedPath } from '../scopeGuard'

export type FindingSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'
export type RuleCategory = 'secrets' | 'injection' | 'web' | 'crypto' | 'ai-agent'

export interface CodeSecFinding {
  ruleId: string
  severity: FindingSeverity
  category: RuleCategory
  cwe: string
  owasp: string
  title: string
  file: string
  line: number
  snippet: string
  remediation: string
}

interface SecRule {
  id: string
  severity: FindingSeverity
  category: RuleCategory
  cwe: string
  owasp: string
  title: string
  pattern: RegExp
  extensions?: ReadonlySet<string>
  remediation: string
}

const JS_TS_PY_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rb', '.php', '.go', '.java'])
const JS_TS_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'])
const PY_EXT = new Set(['.py'])

const RULES: readonly SecRule[] = [
  {
    id: 'SEC-SECRET-001',
    severity: 'CRITICAL',
    category: 'secrets',
    cwe: 'CWE-798',
    owasp: 'A07:2021-Identification and Authentication Failures',
    title: 'Hardcoded Private Key Material (PEM)',
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/,
    remediation: 'Remove private keys from source control immediately, rotate compromised keys, and load key material from a vault or secret manager.',
  },
  {
    id: 'SEC-SECRET-002',
    severity: 'CRITICAL',
    category: 'secrets',
    cwe: 'CWE-798',
    owasp: 'A07:2021-Identification and Authentication Failures',
    title: 'Hardcoded Cloud / API Access Token',
    pattern: /\b(?:AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50,}|sk-(?:live|proj)-[A-Za-z0-9_-]{24,}|xox[baprs]-[A-Za-z0-9-]{20,})\b/,
    remediation: 'Revoke the exposed token immediately and inject credentials via environment variables or OS keychain.',
  },
  {
    id: 'SEC-INJ-001',
    severity: 'CRITICAL',
    category: 'injection',
    cwe: 'CWE-78',
    owasp: 'A03:2021-Injection',
    title: 'OS Command Injection Sink via Shell Interpolation',
    pattern: /\b(?:exec|execSync)\s*\(\s*`[^`]*\$\{|subprocess\.(?:Popen|call|run)\s*\([^)]*shell\s*=\s*True|os\.system\s*\(\s*f['"]/,
    extensions: JS_TS_PY_EXT,
    remediation: 'Use argument-array APIs (execFile / spawn without shell / subprocess.run([...], shell=False)) instead of shell string interpolation.',
  },
  {
    id: 'SEC-INJ-002',
    severity: 'HIGH',
    category: 'injection',
    cwe: 'CWE-94',
    owasp: 'A03:2021-Injection',
    title: 'Dynamic Code Execution (eval / new Function)',
    pattern: /\b(?:eval\s*\(|new\s+Function\s*\()/,
    extensions: JS_TS_EXT,
    remediation: 'Eliminate eval/new Function; use JSON.parse or a strict AST/schema interpreter.',
  },
  {
    id: 'SEC-INJ-003',
    severity: 'CRITICAL',
    category: 'injection',
    cwe: 'CWE-502',
    owasp: 'A08:2021-Software and Data Integrity Failures',
    title: 'Unsafe Deserialization (pickle / unsafe yaml.load)',
    pattern: /\b(?:pickle\.loads?\s*\(|yaml\.load\s*\((?![^)]*SafeLoader)[^)]*\))/,
    extensions: PY_EXT,
    remediation: 'Use yaml.safe_load() or JSON/msgpack with strict schema validation; never unpickle untrusted bytes.',
  },
  {
    id: 'SEC-INJ-004',
    severity: 'HIGH',
    category: 'injection',
    cwe: 'CWE-89',
    owasp: 'A03:2021-Injection',
    title: 'Potential SQL Injection via String Interpolation',
    pattern: /\b(?:query|execute|raw)\s*\(\s*(?:`SELECT\b[^`]*\$\{|`INSERT\b[^`]*\$\{|`UPDATE\b[^`]*\$\{|`DELETE\b[^`]*\$\{|f['"]SELECT\b[^'"]*\{)/i,
    extensions: JS_TS_PY_EXT,
    remediation: 'Use parameterized queries / prepared statements ($1, ?, :param) instead of template interpolation.',
  },
  {
    id: 'SEC-WEB-001',
    severity: 'HIGH',
    category: 'web',
    cwe: 'CWE-79',
    owasp: 'A03:2021-Injection',
    title: 'Unescaped DOM HTML Sink (XSS Surface)',
    pattern: /\bdangerouslySetInnerHTML\b|\.innerHTML\s*=\s*(?!['"`]\s*['"`])/,
    extensions: JS_TS_EXT,
    remediation: 'Render text nodes directly or sanitize untrusted HTML with DOMPurify and enforce a strict Content-Security-Policy.',
  },
  {
    id: 'SEC-WEB-002',
    severity: 'HIGH',
    category: 'web',
    cwe: 'CWE-295',
    owasp: 'A02:2021-Cryptographic Failures',
    title: 'TLS Certificate Verification Disabled',
    pattern: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|verify\s*=\s*False/,
    extensions: JS_TS_PY_EXT,
    remediation: 'Keep TLS certificate validation enabled and pin custom internal CA roots explicitly.',
  },
  {
    id: 'SEC-WEB-003',
    severity: 'MEDIUM',
    category: 'web',
    cwe: 'CWE-942',
    owasp: 'A05:2021-Security Misconfiguration',
    title: 'Permissive Wildcard CORS Policy',
    pattern: /Access-Control-Allow-Origin['"]?\s*[,:]\s*['"]\*['"]/,
    extensions: JS_TS_PY_EXT,
    remediation: 'Restrict Access-Control-Allow-Origin to an explicit allowlist of trusted origins, especially when credentials are used.',
  },
  {
    id: 'SEC-CRYPTO-001',
    severity: 'MEDIUM',
    category: 'crypto',
    cwe: 'CWE-328',
    owasp: 'A02:2021-Cryptographic Failures',
    title: 'Weak Cryptographic Hash (MD5 / SHA-1)',
    pattern: /createHash\s*\(\s*['"](?:md5|sha1)['"]\s*\)|hashlib\.(?:md5|sha1)\s*\(/,
    extensions: JS_TS_PY_EXT,
    remediation: 'Use SHA-256/SHA-512 for integrity digests and Argon2id/scrypt/bcrypt for password hashing.',
  },
  {
    id: 'SEC-CRYPTO-002',
    severity: 'MEDIUM',
    category: 'crypto',
    cwe: 'CWE-338',
    owasp: 'A02:2021-Cryptographic Failures',
    title: 'Non-Cryptographic PRNG Near Token/Secret Logic',
    pattern: /(?:token|secret|nonce|password|apiKey|sessionId)[^\n]{0,40}Math\.random\s*\(/i,
    extensions: JS_TS_EXT,
    remediation: 'Use crypto.randomBytes() or crypto.randomUUID() for security-sensitive identifiers and tokens.',
  },
  {
    id: 'SEC-AI-001',
    severity: 'HIGH',
    category: 'ai-agent',
    cwe: 'CWE-77',
    owasp: 'LLM01:2025-Prompt Injection / LLM06:Excessive Agency',
    title: 'Unvalidated Prompt / External Content Routed Directly to System Role or Tool Shell',
    pattern: /role\s*:\s*['"]system['"][^\n]{0,80}(?:req\.(?:body|query)|searchParams|untrusted)/i,
    extensions: JS_TS_PY_EXT,
    remediation: 'Isolate untrusted user/web inputs in delimited user/data blocks and enforce host-side capability policies on tool calls.',
  },
]

const SKIPPED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'dist-desktop', 'build', 'coverage', '.next', '.turbo', 'vendor', 'venv', '.venv', 'target', 'release',
  '.ssh', '.gnupg', '.aws', '.kube', '.azure', '.gcloud', '.fluxagent',
])

const SAFE_ENV_TEMPLATE_NAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.defaults',
])

const SENSITIVE_CREDENTIAL_FILENAMES = new Set([
  'connections.secrets.json',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.vault-token',
])

const SENSITIVE_KEY_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.kdbx',
])

const SCANNABLE_EXT = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rb', '.php', '.go', '.java', '.json', '.yml', '.yaml', '.env', '.toml', '.sh',
])

function isSensitiveSecretPath(workspaceRoot: string, candidatePath: string): boolean {
  const rel = relative(workspaceRoot, candidatePath)
  const segments = (rel ? rel.split(sep) : [basename(candidatePath)]).map(s => s.toLowerCase())
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (SKIPPED_DIRS.has(segments[i]!)) return true
  }
  const lowerBase = basename(candidatePath).toLowerCase()
  if (SENSITIVE_CREDENTIAL_FILENAMES.has(lowerBase)) return true
  if (lowerBase.startsWith('.env') && !SAFE_ENV_TEMPLATE_NAMES.has(lowerBase)) return true
  if (SENSITIVE_KEY_EXTENSIONS.has(extname(lowerBase))) return true
  return false
}

export function redactSecretsInSnippet(rawLine: string): string {
  return rawLine
    .trim()
    .replace(
      /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----[^\r\n]*/g,
      '-----BEGIN PRIVATE KEY----- [REDACTED]',
    )
    .replace(
      /\b(AKIA|ghp_|github_pat_|sk-live-|sk-proj-|xox[baprs]-)[A-Za-z0-9_-]{8,}\b/g,
      (_full, prefix: string) => `${prefix}****[REDACTED]`,
    )
    .replace(
      /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
      '$1****[REDACTED]',
    )
    .replace(
      /((?:password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key)\s*[:=]\s*['"])([^'"]{6,})(['"])/gi,
      '$1****[REDACTED]$3',
    )
    .slice(0, 180)
}

function collectFiles(
  targetPath: string,
  workspaceRoot: string,
  maxFiles: number,
  out: string[] = [],
  visitedDirs = new Set<string>(),
): string[] {
  if (out.length >= maxFiles || !existsSync(targetPath)) return out
  let stat
  let canonical: string
  try {
    stat = lstatSync(targetPath)
    if (stat.isSymbolicLink()) return out
    canonical = realpathSync(targetPath)
  } catch {
    return out
  }
  if (!isWithinRoot(workspaceRoot, canonical)) return out
  if (isSensitiveSecretPath(workspaceRoot, canonical)) return out
  if (stat.isFile()) {
    if (stat.size <= 512 * 1024) out.push(canonical)
    return out
  }
  if (!stat.isDirectory() || visitedDirs.has(canonical)) return out
  visitedDirs.add(canonical)
  let entries
  try { entries = readdirSync(canonical, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (out.length >= maxFiles) break
    if (SKIPPED_DIRS.has(entry.name) || SKIPPED_DIRS.has(entry.name.toLowerCase()) || entry.isSymbolicLink()) continue
    const full = join(canonical, entry.name)
    if (entry.isDirectory()) collectFiles(full, workspaceRoot, maxFiles, out, visitedDirs)
    else if (entry.isFile()) {
      if (isSensitiveSecretPath(workspaceRoot, full)) continue
      const ext = extname(entry.name).toLowerCase()
      const lowerName = entry.name.toLowerCase()
      if (
        (SCANNABLE_EXT.has(ext) || SAFE_ENV_TEMPLATE_NAMES.has(lowerName))
        && !lowerName.endsWith('.test.ts')
        && !lowerName.endsWith('.spec.ts')
      ) {
        try {
          if (lstatSync(full).size <= 512 * 1024) out.push(full)
        } catch {}
      }
    }
  }
  return out
}

export interface CodeSecScanOptions {
  workspacePath: string
  target?: string
  categories?: readonly RuleCategory[]
  minSeverity?: FindingSeverity
  maxFiles?: number
  maxFindings?: number
}

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  CRITICAL: 4,
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
}

export function runCodeSecScan(options: CodeSecScanOptions): {
  scannedFiles: number
  totalFindings: number
  bySeverity: Record<FindingSeverity, number>
  findings: CodeSecFinding[]
} {
  const { root, resolved: target } = resolveWorkspaceContainedPath(
    options.workspacePath,
    options.target ?? '.',
  )

  const maxFiles = Math.max(1, Math.min(2_000, options.maxFiles ?? 400))
  const maxFindings = Math.max(1, Math.min(200, options.maxFindings ?? 60))
  const minRank = SEVERITY_RANK[options.minSeverity ?? 'LOW']
  const categorySet = options.categories?.length ? new Set(options.categories) : null
  const activeRules = RULES.filter(rule => SEVERITY_RANK[rule.severity] >= minRank && (!categorySet || categorySet.has(rule.category)))

  const files = collectFiles(target, root, maxFiles)
  const findings: CodeSecFinding[] = []
  const bySeverity: Record<FindingSeverity, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 }

  for (const file of files) {
    if (findings.length >= maxFindings) break
    let text: string
    try { text = readFileSync(file, 'utf8') } catch { continue }
    if (text.includes('\0')) continue
    const ext = extname(file).toLowerCase()
    const rel = relative(root, file).replaceAll('\\', '/') || file
    const lines = text.split('\n')

    for (let index = 0; index < lines.length; index++) {
      if (findings.length >= maxFindings) break
      const line = lines[index]!
      if (line.length > 1_000) continue
      for (const rule of activeRules) {
        if (rule.extensions && !rule.extensions.has(ext)) continue
        if (rule.pattern.test(line)) {
          bySeverity[rule.severity] += 1
          findings.push({
            ruleId: rule.id,
            severity: rule.severity,
            category: rule.category,
            cwe: rule.cwe,
            owasp: rule.owasp,
            title: rule.title,
            file: rel,
            line: index + 1,
            snippet: redactSecretsInSnippet(line),
            remediation: rule.remediation,
          })
          if (findings.length >= maxFindings) break
        }
      }
    }
  }

  findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.file.localeCompare(b.file) || a.line - b.line)
  return {
    scannedFiles: files.length,
    totalFindings: findings.length,
    bySeverity,
    findings,
  }
}
