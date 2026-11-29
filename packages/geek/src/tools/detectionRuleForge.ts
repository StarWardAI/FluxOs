import { randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { isWithinRoot, resolveWorkspaceContainedPath } from '../scopeGuard'

export type RuleFormat = 'sigma' | 'yara' | 'nuclei-safe'

export interface RuleForgeInput {
  format: RuleFormat
  title: string
  description: string
  severity?: 'low' | 'medium' | 'high' | 'critical'
  mitreTags?: readonly string[]
  indicators: readonly string[]
  logCategory?: string
  httpPath?: string
  testPath?: string
  workspacePath: string
}

function sanitizeYaraIdentifier(title: string): string {
  const cleaned = title.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^A-Za-z_]+/, '').replace(/_+/g, '_')
  return (cleaned || 'FluxAgent_RedKit_Rule').slice(0, 64)
}

function escapeYaml(value: string): string {
  return JSON.stringify(value)
}

function escapeYaraString(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('\t', '\\t')
    .replace(/[\x00-\x1f\x7f]/g, ch => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`)
}

function buildSigmaRule(input: RuleForgeInput, date: string): string {
  const level = input.severity ?? 'high'
  const tags = (input.mitreTags?.length ? input.mitreTags : ['attack.initial_access', 'attack.t1190'])
    .map(tag => {
      const normalized = tag.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_')
      return `  - ${escapeYaml(normalized.startsWith('attack.') ? normalized : `attack.${normalized}`)}`
    })
    .join('\n')
  const patterns = input.indicators.map(item => `      - ${escapeYaml(item)}`).join('\n')
  const category = (input.logCategory || 'webserver').trim() || 'webserver'

  return [
    `title: ${escapeYaml(input.title)}`,
    `id: ${randomUUID()}`,
    'status: experimental',
    `description: ${escapeYaml(input.description)}`,
    'author: FluxAgent Geek Mode (RedKit)',
    `date: ${date}`,
    'logsource:',
    `  category: ${escapeYaml(category)}`,
    'detection:',
    '  selection:',
    '    |contains:',
    patterns,
    '  condition: selection',
    'falsepositives:',
    '  - Authorized security scanner traffic',
    `level: ${level}`,
    'tags:',
    tags,
  ].join('\n')
}

function buildYaraRule(input: RuleForgeInput, date: string): string {
  const ruleName = sanitizeYaraIdentifier(input.title)
  const strings = input.indicators.map((item, idx) => {
    return `    $s${idx + 1} = "${escapeYaraString(item)}" ascii wide nocase`
  }).join('\n')

  return [
    `rule ${ruleName} {`,
    '  meta:',
    `    description = ${escapeYaml(input.description)}`,
    '    author = "FluxAgent Geek Mode (RedKit)"',
    `    severity = "${input.severity ?? 'high'}"`,
    `    date = "${date}"`,
    ...(input.mitreTags?.length ? [`    mitre_attack = "${escapeYaraString(input.mitreTags.join(', '))}"`] : []),
    '  strings:',
    strings,
    '  condition:',
    '    any of ($s*)',
    '}',
  ].join('\n')
}

function buildNucleiSafeTemplate(input: RuleForgeInput): string {
  const id = sanitizeYaraIdentifier(input.title).toLowerCase().replaceAll('_', '-')
  const severity = input.severity ?? 'medium'
  const cleanedHttpPath = (input.httpPath || '/').replace(/[\r\n\0]/g, '').trim() || '/'
  const rawPath = cleanedHttpPath.startsWith('/') ? cleanedHttpPath : `/${cleanedHttpPath}`
  const words = input.indicators.map(item => `          - ${escapeYaml(item)}`).join('\n')

  return [
    `id: ${id}`,
    'info:',
    `  name: ${escapeYaml(input.title)}`,
    '  author: fluxagent-redkit',
    `  severity: ${severity}`,
    `  description: ${escapeYaml(input.description)}`,
    '  metadata:',
    '    non-destructive: true',
    'http:',
    '  - method: GET',
    '    path:',
    `      - ${escapeYaml(`{{BaseURL}}${rawPath}`)}`,
    '    matchers-condition: or',
    '    matchers:',
    '      - type: word',
    '        words:',
    words,
  ].join('\n')
}

function testIndicatorsAgainstWorkspace(workspacePath: string, testPath: string, indicators: readonly string[]): Array<{ file: string; matches: string[] }> {
  const { root, resolved: target } = resolveWorkspaceContainedPath(workspacePath, testPath)

  const candidates: string[] = []
  const visitedDirs = new Set<string>()
  const visit = (p: string) => {
    if (candidates.length >= 150) return
    let st
    let canonical: string
    try {
      st = lstatSync(p)
      if (st.isSymbolicLink()) return
      canonical = realpathSync(p)
    } catch {
      return
    }
    if (!isWithinRoot(root, canonical)) return
    if (st.isFile() && st.size <= 512 * 1024) candidates.push(canonical)
    else if (st.isDirectory() && !visitedDirs.has(canonical)) {
      visitedDirs.add(canonical)
      let entries
      try { entries = readdirSync(canonical, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') continue
        visit(join(canonical, entry.name))
      }
    }
  }
  visit(target)

  const needles = indicators.map(ind => ind.toLowerCase())
  const hits: Array<{ file: string; matches: string[] }> = []
  for (const file of candidates) {
    let text: string
    try { text = readFileSync(file, 'utf8').toLowerCase() } catch { continue }
    const matched = indicators.filter((_, idx) => text.includes(needles[idx]!))
    if (matched.length) {
      hits.push({ file: relative(root, file).replaceAll('\\', '/') || testPath, matches: matched })
    }
  }
  return hits
}

export function runDetectionRuleForge(input: RuleForgeInput): {
  format: RuleFormat
  rule: string
  validationMatches?: Array<{ file: string; matches: string[] }>
} {
  const indicators = input.indicators.map(item => item.trim()).filter(Boolean)
  if (!indicators.length) throw new Error('Provide at least one non-empty indicator string')
  const date = new Date().toISOString().slice(0, 10)

  const rule = input.format === 'sigma'
    ? buildSigmaRule({ ...input, indicators }, date)
    : input.format === 'yara'
      ? buildYaraRule({ ...input, indicators }, date)
      : buildNucleiSafeTemplate({ ...input, indicators })

  const validationMatches = input.testPath
    ? testIndicatorsAgainstWorkspace(input.workspacePath, input.testPath, indicators)
    : undefined

  return {
    format: input.format,
    rule,
    ...(validationMatches !== undefined ? { validationMatches } : {}),
  }
}
