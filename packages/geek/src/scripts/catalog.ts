import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface TacticalScriptEntry {
  id: string
  filename: string
  title: string
  category: 'recon' | 'supply-chain' | 'reverse' | 'forensics' | 'reporting'
  description: string
  argsHint: string
}

export const GEEK_SCRIPTS: readonly TacticalScriptEntry[] = [
  {
    id: 'env-attack-surface',
    filename: 'envAttackSurface.mjs',
    title: 'Environment & Host Attack Surface Auditor',
    category: 'recon',
    description: 'Audits writable PATH entries, active Git hooks/config commands, credential file permissions, and exposed runtime sockets.',
    argsHint: '[workspacePath]',
  },
  {
    id: 'sbom-dep-audit',
    filename: 'sbomDepAudit.mjs',
    title: 'Supply-Chain & Dependency Lockfile Auditor',
    category: 'supply-chain',
    description: 'Inspects npm/PyPI/Cargo/Go manifests for lifecycle install hooks, cleartext HTTP URLs, unpinned git refs, and dependency confusion flags.',
    argsHint: '[workspacePath]',
  },
  {
    id: 'binary-elf-macho-triage',
    filename: 'binaryTriage.mjs',
    title: 'ELF / Mach-O / PE Binary Security Triage',
    category: 'reverse',
    description: 'Extracts binary format headers, architecture, PIE/Canary/Fortify indicators, URLs, CTF flag hints, and dangerous imported sinks.',
    argsHint: '<binaryFilePath>',
  },
  {
    id: 'pcap-netflow-lite',
    filename: 'netflowInspector.mjs',
    title: 'HAR & Raw HTTP Traffic Credential/Flow Inspector',
    category: 'forensics',
    description: 'Reconstructs HTTP endpoints from HAR or raw captures and flags exposed Authorization/Cookie/API-Key headers and cleartext auth flows.',
    argsHint: '<captureFilePath>',
  },
  {
    id: 'pentest-report-init',
    filename: 'reportScaffold.mjs',
    title: 'CVSS v3.1 & OWASP Security Report Generator',
    category: 'reporting',
    description: 'Generates a structured Markdown security audit / pentest report template with CVSS matrix, Source->Sink proof blocks, and remediation SLA.',
    argsHint: '[projectName] [outputPath]',
  },
]

function resolveBundledScriptPath(filename: string): string {
  return fileURLToPath(new URL(`./files/${filename}`, import.meta.url))
}

export function getTacticalScriptSource(scriptId: string): { entry: TacticalScriptEntry; source: string; path: string } {
  const entry = GEEK_SCRIPTS.find(item => item.id === scriptId)
  if (!entry) {
    throw new Error(`Unknown tactical script "${scriptId}". Available: ${GEEK_SCRIPTS.map(s => s.id).join(', ')}`)
  }
  const path = resolveBundledScriptPath(entry.filename)
  if (!existsSync(path)) {
    throw new Error(`Bundled script asset missing at ${path}`)
  }
  return { entry, source: readFileSync(path, 'utf8'), path }
}

export function exportTacticalScriptsToWorkspace(workspacePath: string, scriptId?: string): string[] {
  const root = resolve(workspacePath)
  const targetDir = join(root, '.fluxagent', 'redkit', 'scripts')
  mkdirSync(targetDir, { recursive: true })
  const selected = scriptId ? [getTacticalScriptSource(scriptId).entry] : GEEK_SCRIPTS
  const written: string[] = []
  for (const item of selected) {
    const { source } = getTacticalScriptSource(item.id)
    const outPath = join(targetDir, item.filename)
    writeFileSync(outPath, source, { encoding: 'utf8', mode: 0o755 })
    written.push(relative(root, outPath).replaceAll('\\', '/'))
  }
  return written
}

export function executeTacticalScript(options: {
  scriptId: string
  workspacePath: string
  args?: readonly string[]
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const { path } = getTacticalScriptSource(options.scriptId)
  const root = resolve(options.workspacePath)
  const safeArgs = (options.args ?? []).map(arg => {
    // Resolve relative file arguments inside the workspace cleanly.
    if (!arg.startsWith('-') && (arg.includes('/') || arg.includes('\\') || arg.includes('.'))) {
      const candidate = resolve(root, arg)
      const rel = relative(root, candidate)
      if (!rel.startsWith('..') && !isAbsolute(rel)) return candidate
    }
    return arg
  })
  const finalArgs = safeArgs.length > 0 ? safeArgs : (
    options.scriptId === 'env-attack-surface' || options.scriptId === 'sbom-dep-audit' ? [root] : []
  )
  const timeout = Math.max(1_000, Math.min(30_000, options.timeoutMs ?? 12_000))

  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [path, ...finalArgs],
      { cwd: root, timeout, maxBuffer: 2 * 1024 * 1024, signal: options.signal },
      (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === 'ABORT_ERR') {
          rejectPromise(new Error('Tactical script execution aborted'))
          return
        }
        const exitCode = error && typeof (error as { code?: unknown }).code === 'number'
          ? (error as { code: number }).code
          : error ? 1 : 0
        resolvePromise({ exitCode, stdout, stderr })
      },
    )
  })
}
