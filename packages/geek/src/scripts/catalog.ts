import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CapabilityProfile } from '@fluxos/contracts/agentTypes'
import { buildSanitizedChildEnv } from '@fluxos/platform/envScrubber'
import { isWithinRoot, resolveWorkspaceContainedPath } from '../scopeGuard'

const workspaceCapabilityResolvers = new Map<string, () => CapabilityProfile>()

const PROTECTED_REPORT_OUTPUT_FILENAMES = new Set([
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.envrc',
  '.mcp.json',
])

export function registerWorkspaceCapabilityResolver(
  workspacePath: string,
  resolver: () => CapabilityProfile,
): void {
  try {
    const canonical = existsSync(workspacePath) ? realpathSync(resolve(workspacePath)) : resolve(workspacePath)
    workspaceCapabilityResolvers.set(canonical, resolver)
  } catch {
    workspaceCapabilityResolvers.set(resolve(workspacePath), resolver)
  }
}

function assertWorkspaceWritePermitted(
  root: string,
  operationLabel: string,
  explicitProfile?: CapabilityProfile,
): void {
  const effectiveProfile = explicitProfile
    ?? workspaceCapabilityResolvers.get(root)?.()
    ?? (process.env.FLUXAGENT_SANDBOX_PROFILE === 'read-only' ? 'read-only' : 'workspace-write')
  if (effectiveProfile === 'read-only') {
    throw new Error(`Capability profile "read-only" does not allow ${operationLabel}`)
  }
  accessSync(root, fsConstants.W_OK)
}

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

function ensureRealSubdir(root: string, segments: readonly string[]): string {
  let current = root
  for (const seg of segments) {
    current = join(current, seg)
    if (existsSync(current)) {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Refusing to export scripts through symlink or non-directory: ${current}`)
      }
      const real = realpathSync(current)
      if (!isWithinRoot(root, real)) {
        throw new Error(`Script export directory escapes workspace root: ${current}`)
      }
    } else {
      mkdirSync(current, { mode: 0o700 })
    }
  }
  return current
}

export function exportTacticalScriptsToWorkspace(
  workspacePath: string,
  scriptId?: string,
  options?: { capabilityProfile?: CapabilityProfile },
): string[] {
  const root = realpathSync(resolve(workspacePath))
  assertWorkspaceWritePermitted(root, 'exporting tactical scripts to workspace', options?.capabilityProfile)
  const targetDir = ensureRealSubdir(root, ['.fluxagent', 'redkit', 'scripts'])
  const selected = scriptId ? [getTacticalScriptSource(scriptId).entry] : GEEK_SCRIPTS
  const written: string[] = []
  for (const item of selected) {
    const { source } = getTacticalScriptSource(item.id)
    const outPath = join(targetDir, item.filename)
    if (existsSync(outPath) && lstatSync(outPath).isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked script file: ${outPath}`)
    }
    writeFileSync(outPath, source, { encoding: 'utf8', mode: 0o755 })
    written.push(relative(root, outPath).replaceAll('\\', '/'))
  }
  return written
}

function validateTacticalScriptArgs(
  scriptId: string,
  workspacePath: string,
  rawArgs: readonly string[],
  capabilityProfile?: CapabilityProfile,
): string[] {
  const root = realpathSync(resolve(workspacePath))
  switch (scriptId) {
    case 'env-attack-surface':
    case 'sbom-dep-audit': {
      if (rawArgs.length === 0) return [root]
      if (rawArgs.length > 1) throw new Error(`${scriptId} accepts at most 1 workspace-relative directory argument`)
      const { resolved } = resolveWorkspaceContainedPath(root, rawArgs[0]!)
      return [resolved]
    }
    case 'binary-elf-macho-triage':
    case 'pcap-netflow-lite': {
      if (rawArgs.length !== 1) throw new Error(`${scriptId} requires exactly 1 workspace-relative file argument`)
      const { resolved } = resolveWorkspaceContainedPath(root, rawArgs[0]!)
      return [resolved]
    }
    case 'pentest-report-init': {
      if (rawArgs.length > 2) throw new Error('pentest-report-init accepts at most [projectName] [outputPath]')
      const out: string[] = []
      if (rawArgs.length >= 1) out.push(rawArgs[0]!)
      if (rawArgs.length === 2) {
        assertWorkspaceWritePermitted(root, `writing report file "${rawArgs[1]}"`, capabilityProfile)
        const { resolved } = resolveWorkspaceContainedPath(root, rawArgs[1]!, { allowMissing: true, disallowRoot: true })
        const rel = relative(root, resolved).replaceAll('\\', '/')
        const lowerBase = basename(resolved).toLowerCase()
        if (
          rel === '.git'
          || rel.startsWith('.git/')
          || rel === '.fluxagent/settings.json'
          || rel === '.fluxagent/settings.local.json'
          || rel.startsWith('.fluxagent/agents/')
          || rel.startsWith('.fluxagent/skills/')
          || rel.startsWith('.fluxagent/plugins/')
          || PROTECTED_REPORT_OUTPUT_FILENAMES.has(lowerBase)
        ) {
          throw new Error(`Refusing to write report to protected path: ${rawArgs[1]}`)
        }
        out.push(resolved)
      }
      return out
    }
    default:
      throw new Error(`Unsupported tactical script "${scriptId}"`)
  }
}

export function executeTacticalScript(options: {
  scriptId: string
  workspacePath: string
  args?: readonly string[]
  timeoutMs?: number
  signal?: AbortSignal
  capabilityProfile?: CapabilityProfile
}): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const { path } = getTacticalScriptSource(options.scriptId)
  const root = realpathSync(resolve(options.workspacePath))
  const finalArgs = validateTacticalScriptArgs(options.scriptId, root, options.args ?? [], options.capabilityProfile)
  const timeout = Math.max(1_000, Math.min(30_000, options.timeoutMs ?? 12_000))

  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [path, ...finalArgs],
      { cwd: root, env: buildSanitizedChildEnv({ scrubVcsTokens: true }), timeout, maxBuffer: 2 * 1024 * 1024, signal: options.signal },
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
