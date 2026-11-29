#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const workspace = resolve(process.argv[2] || process.cwd())
const findings = []
const manifests = []

const LIFECYCLE_HOOKS = ['preinstall', 'install', 'postinstall', 'preuninstall', 'prepare']

const pkgPath = join(workspace, 'package.json')
if (existsSync(pkgPath)) {
  manifests.push('package.json')
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const scripts = pkg.scripts || {}
    for (const hook of LIFECYCLE_HOOKS) {
      if (typeof scripts[hook] === 'string' && scripts[hook].trim()) {
        findings.push({
          severity: /(?:curl|wget|nc|bash\s+-c|powershell|eval)/i.test(scripts[hook]) ? 'HIGH' : 'LOW',
          ecosystem: 'npm',
          target: `package.json#scripts.${hook}`,
          detail: `Lifecycle hook "${hook}" executes automatically during install: ${scripts[hook].slice(0, 140)}`,
        })
      }
    }
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies }
    for (const [name, spec] of Object.entries(allDeps)) {
      const ver = String(spec)
      if (/^(?:http:|git\+http:)/i.test(ver)) {
        findings.push({
          severity: 'HIGH',
          ecosystem: 'npm',
          target: `${name}@${ver}`,
          detail: 'Unencrypted HTTP dependency transport susceptible to MITM tampering.',
        })
      } else if (ver === '*' || ver === 'latest') {
        findings.push({
          severity: 'MEDIUM',
          ecosystem: 'npm',
          target: `${name}@${ver}`,
          detail: 'Unpinned wildcard dependency version increases supply-chain takeover exposure.',
        })
      } else if (/^(?:git\+|github:|https?:)/i.test(ver) && !/#[0-9a-f]{7,40}$/i.test(ver)) {
        findings.push({
          severity: 'MEDIUM',
          ecosystem: 'npm',
          target: `${name}@${ver}`,
          detail: 'Remote/Git dependency is not pinned to an immutable commit SHA.',
        })
      }
    }
  } catch (err) {
    findings.push({ severity: 'LOW', ecosystem: 'npm', target: 'package.json', detail: `Parse error: ${String(err)}` })
  }
}

const reqPath = join(workspace, 'requirements.txt')
if (existsSync(reqPath)) {
  manifests.push('requirements.txt')
  const lines = readFileSync(reqPath, 'utf8').split('\n')
  lines.forEach((raw, index) => {
    const line = raw.split('#')[0].trim()
    if (!line) return
    if (/--extra-index-url|--trusted-host/i.test(line)) {
      findings.push({
        severity: 'HIGH',
        ecosystem: 'pypi',
        target: `requirements.txt:${index + 1}`,
        detail: `Dependency confusion / TLS bypass flag detected: ${line}`,
      })
    } else if (!/==|@/.test(line) && !line.startsWith('-')) {
      findings.push({
        severity: 'LOW',
        ecosystem: 'pypi',
        target: `requirements.txt:${index + 1} (${line})`,
        detail: 'Python dependency is not pinned with exact == version.',
      })
    }
  })
}

for (const lockName of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'go.sum', 'poetry.lock']) {
  if (existsSync(join(workspace, lockName))) manifests.push(lockName)
}

process.stdout.write(JSON.stringify({
  tool: 'sbom-dep-audit',
  workspace,
  detectedManifests: manifests,
  hasLockfile: manifests.some(m => m.includes('lock') || m === 'go.sum'),
  findingCount: findings.length,
  findings,
}, null, 2) + '\n')
