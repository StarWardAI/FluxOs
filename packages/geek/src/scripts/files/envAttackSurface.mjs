#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'

const workspace = resolve(process.argv[2] || process.cwd())
const findings = []

// 1. Audit PATH directories for world-writable permissions (privilege escalation / hijacking vector)
const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean)
const checkedPathDirs = []
for (const dir of pathDirs.slice(0, 40)) {
  try {
    const st = statSync(dir)
    checkedPathDirs.push(dir)
    if (process.platform !== 'win32' && (st.mode & 0o002) !== 0) {
      findings.push({
        severity: 'HIGH',
        category: 'PATH Hijacking',
        target: dir,
        detail: `PATH directory is world-writable (mode 0${(st.mode & 0o777).toString(8)}).`,
      })
    }
  } catch {}
}

// 2. Audit workspace Git hooks & config for untrusted execution triggers
const gitDir = join(workspace, '.git')
if (existsSync(gitDir)) {
  const hooksDir = join(gitDir, 'hooks')
  if (existsSync(hooksDir)) {
    try {
      for (const hook of readdirSync(hooksDir)) {
        if (hook.endsWith('.sample')) continue
        const full = join(hooksDir, hook)
        const st = statSync(full)
        if (st.isFile() && (process.platform === 'win32' || (st.mode & 0o111) !== 0)) {
          findings.push({
            severity: 'MEDIUM',
            category: 'Active Git Hook',
            target: `.git/hooks/${hook}`,
            detail: 'Executable Git hook present; review content before running git operations in untrusted repos.',
          })
        }
      }
    } catch {}
  }
  const gitConfig = join(gitDir, 'config')
  if (existsSync(gitConfig)) {
    try {
      const cfg = readFileSync(gitConfig, 'utf8')
      if (/^\s*(?:fsmonitor|sshCommand|core\.pager|credential\.helper)\s*=/im.test(cfg)) {
        findings.push({
          severity: 'HIGH',
          category: 'Git Config Command Hook',
          target: '.git/config',
          detail: 'Repository .git/config defines custom command directives (fsmonitor / sshCommand / pager / credential.helper).',
        })
      }
    } catch {}
  }
}

// 3. Audit sensitive credential/key files in workspace root & immediate subdirectories
const sensitivePattern = /^(?:\.env(?:\..+)?|.*\.(?:pem|key|p12|pfx|kdbx)|id_(?:rsa|ed25519|ecdsa))$/i
const safeTemplates = new Set(['.env.example', '.env.sample', '.env.template', '.env.defaults'])
try {
  for (const entry of readdirSync(workspace, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    if (!sensitivePattern.test(entry.name) || safeTemplates.has(entry.name.toLowerCase())) continue
    const full = join(workspace, entry.name)
    const st = statSync(full)
    const worldReadable = process.platform !== 'win32' && (st.mode & 0o044) !== 0
    findings.push({
      severity: worldReadable ? 'HIGH' : 'INFO',
      category: 'Sensitive Credential Artifact',
      target: entry.name,
      detail: worldReadable
        ? `Sensitive file has group/world-readable permissions (0${(st.mode & 0o777).toString(8)}); tighten with chmod 600.`
        : 'Sensitive credential/environment file present in workspace root; verify .gitignore coverage.',
    })
  }
} catch {}

// 4. Container / Socket exposure checks
for (const sock of ['/var/run/docker.sock', '/run/containerd/containerd.sock']) {
  if (existsSync(sock)) {
    findings.push({
      severity: 'INFO',
      category: 'Container Runtime Socket',
      target: sock,
      detail: 'Container runtime socket exists on host; verify group membership and container breakout boundaries.',
    })
  }
}

process.stdout.write(JSON.stringify({
  tool: 'env-attack-surface',
  workspace,
  platform: process.platform,
  arch: process.arch,
  checkedPathDirectoryCount: checkedPathDirs.length,
  findingCount: findings.length,
  findings,
}, null, 2) + '\n')
