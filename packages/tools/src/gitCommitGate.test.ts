import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { inspectGitCommitCommand } from './gitCommitGate'

function initTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'flux-git-commit-gate-'))
  execFileSync('git', ['init'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@fluxagent.local'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'FluxAgent Test'], { cwd: dir })
  return dir
}

describe('Live git commit Staged Credential Firewall', () => {
  it('ignores git commit substrings inside echo / grep strings without spawning blocking checks', () => {
    const dir = initTempGitRepo()
    try {
      writeFileSync(join(dir, '.env'), 'OPENAI_API_KEY=sk-proj-1234567890abcdefghijkl\n', 'utf-8')
      execFileSync('git', ['add', '.env'], { cwd: dir })

      expect(inspectGitCommitCommand('echo "git commit -m wip"', dir)).toEqual({
        invokesGitCommit: false,
        blocked: false,
        stagedFindings: [],
      })
      expect(inspectGitCommitCommand('rg "git commit" README.md', dir)).toEqual({
        invokesGitCommit: false,
        blocked: false,
        stagedFindings: [],
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('blocks staged .env and private key files while allowing .env.example / .env.sample / .env.template', () => {
    const dir = initTempGitRepo()
    try {
      // Safe templates pass cleanly
      writeFileSync(join(dir, '.env.example'), 'OPENAI_API_KEY=your_api_key_here\n', 'utf-8')
      writeFileSync(join(dir, '.env.sample'), 'DATABASE_URL=postgres://localhost/dev\n', 'utf-8')
      writeFileSync(join(dir, '.env.template'), 'PORT=3000\n', 'utf-8')
      execFileSync('git', ['add', '.env.example', '.env.sample', '.env.template'], { cwd: dir })

      const safeRes = inspectGitCommitCommand('git commit -m "chore: add env templates"', dir)
      expect(safeRes.invokesGitCommit).toBe(true)
      expect(safeRes.blocked).toBe(false)

      // Staging real `.env` + `id_ed25519` blocks with actionable remediation
      writeFileSync(join(dir, '.env'), 'OPENAI_API_KEY=sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456\n', 'utf-8')
      writeFileSync(join(dir, 'id_ed25519'), '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA...\n', 'utf-8')
      execFileSync('git', ['add', '.env', 'id_ed25519'], { cwd: dir })

      const blockedRes = inspectGitCommitCommand('git commit -m "wip"', dir)
      expect(blockedRes.invokesGitCommit).toBe(true)
      expect(blockedRes.blocked).toBe(true)
      expect(blockedRes.reason).toContain('git reset HEAD')
      expect(blockedRes.stagedFindings.map(f => f.file)).toContain('.env')
      expect(blockedRes.stagedFindings.map(f => f.file)).toContain('id_ed25519')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('blocks live AWS, Anthropic, GitHub, and PEM private keys added inside normal source files', () => {
    const dir = initTempGitRepo()
    try {
      mkdirSync(join(dir, 'src'), { recursive: true })
      const awsId = ['AKIA', '1234567890ABCDEF'].join('')
      const antKey = ['sk-ant-api03-', 'abcdefghijklmnopqrstuvwxyz123456'].join('')
      const ghPat = ['ghp_', '0123456789abcdefghijklmnopqrstuvwxyz'].join('')
      const pemHeader = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('')
      writeFileSync(
        join(dir, 'src', 'secrets.ts'),
        `export const a = "${awsId}"\nexport const b = "${antKey}"\nexport const c = "${ghPat}"\nexport const k = "${pemHeader}"\n`,
        'utf-8',
      )
      execFileSync('git', ['add', 'src/secrets.ts'], { cwd: dir })

      const res = inspectGitCommitCommand('git -C . commit -m "feat: add client"', dir)
      expect(res.blocked).toBe(true)
      const ruleIds = res.stagedFindings.map(f => f.ruleId)
      expect(ruleIds).toContain('secret-content:aws-access-key')
      expect(ruleIds).toContain('secret-content:anthropic-key')
      expect(ruleIds).toContain('secret-content:github-token')
      expect(ruleIds).toContain('secret-content:private-key-header')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('allows git rm --cached .env commits that remove a previously tracked secret file', () => {
    const dir = initTempGitRepo()
    try {
      writeFileSync(join(dir, '.env'), 'SECRET=1\n', 'utf-8')
      execFileSync('git', ['add', '.env'], { cwd: dir })
      execFileSync('git', ['commit', '-m', 'accidental commit'], { cwd: dir })

      execFileSync('git', ['rm', '--cached', '.env'], { cwd: dir })
      const cleanupRes = inspectGitCommitCommand('git commit -m "chore: untrack .env"', dir)
      expect(cleanupRes.invokesGitCommit).toBe(true)
      expect(cleanupRes.blocked).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not honor broken --allow-secret-commit CLI flag, and supports explicit FLUX_ALLOW_SECRET_COMMIT=1 override', () => {
    const dir = initTempGitRepo()
    try {
      writeFileSync(join(dir, '.env'), 'OPENAI_API_KEY=sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456\n', 'utf-8')
      execFileSync('git', ['add', '.env'], { cwd: dir })

      // Non-existent git CLI flag must NOT bypass the gate
      const flagRes = inspectGitCommitCommand('git commit --allow-secret-commit -m "wip"', dir)
      expect(flagRes.invokesGitCommit).toBe(true)
      expect(flagRes.blocked).toBe(true)

      // Inline env var override bypasses cleanly
      const inlineEnvRes = inspectGitCommitCommand('FLUX_ALLOW_SECRET_COMMIT=1 git commit -m "wip"', dir)
      expect(inlineEnvRes.invokesGitCommit).toBe(true)
      expect(inlineEnvRes.blocked).toBe(false)

      // Process/options env var override bypasses cleanly
      const optionsEnvRes = inspectGitCommitCommand('git commit -m "wip"', dir, {
        env: { FLUX_ALLOW_SECRET_COMMIT: '1' },
      })
      expect(optionsEnvRes.invokesGitCommit).toBe(true)
      expect(optionsEnvRes.blocked).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
