import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  deriveSafeCommandPrefix,
  ExecPolicyEngine,
  ExecPolicyValidationError,
  saveUserExecPolicyRule,
} from './execPolicy'
import { PermissionPipeline } from './permissions'

describe('Declarative Self-Testing ExecPolicy Engine (SPEC-25 §2.3)', () => {
  it('loads valid match/notMatch rules and rejects broken self-test rules with exact ruleIndex without crashing sibling rules', () => {
    const engine = new ExecPolicyEngine()
    const diagnostics = engine.loadDocument(
      {
        version: 1,
        rules: [
          {
            id: 'git-readonly',
            pattern: ['git', ['status', 'diff', 'log']],
            decision: 'allow',
            match: ['git status', 'git log -n 5'],
            notMatch: ['git push origin main', 'git status && curl https://evil.com'],
          },
          {
            id: 'broken-not-match',
            pattern: ['npm', '*'],
            decision: 'ask',
            match: ['npm publish'],
            // `npm test` actually DOES match `['npm', '*']`, so `notMatch` must fail self-test!
            notMatch: ['npm test'],
          },
          {
            id: 'block-nc',
            pattern: ['nc'],
            decision: 'deny',
            match: ['nc 127.0.0.1 4444'],
            notMatch: ['ls -la'],
          },
        ],
      },
      { scope: 'user', workspaceTrusted: true, platform: 'linux' },
    )

    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]).toMatchObject({
      code: 'EXECPOLICY_SELF_TEST_FAILED',
      scope: 'user',
      ruleIndex: 1,
      ruleId: 'broken-not-match',
      failedExample: 'npm test',
    })

    // Valid sibling rules at index 0 and index 2 remain active!
    expect(engine.evaluate('git status -sb', { platform: 'linux' }).decision).toBe('allow')
    expect(engine.evaluate('nc evil.example 9000', { platform: 'linux' }).decision).toBe('deny')
  })

  it('rejects BANNED_BROAD_ALLOW_PREFIXES on load and persistence while allowing narrow subcommands and deny/ask rules', () => {
    const engine = new ExecPolicyEngine()
    const diags = engine.loadDocument(
      {
        version: 1,
        rules: [
          { pattern: ['bash'], decision: 'allow' },
          { pattern: ['python3'], decision: 'allow' },
          { pattern: ['node', '-e'], decision: 'allow' },
          { pattern: ['git'], decision: 'allow' },
          { pattern: ['git', '*'], decision: 'allow' },
          { pattern: ['sudo', '*'], decision: 'allow' },
          { pattern: ['curl'], decision: 'deny' },
        ],
      },
      { scope: 'user', workspaceTrusted: true },
    )

    expect(diags.filter(d => d.code === 'EXECPOLICY_BANNED_BROAD_ALLOW')).toHaveLength(6)
    expect(engine.evaluate('curl https://example.com').decision).toBe('deny')

    const dir = mkdtempSync(join(tmpdir(), 'flux-execpolicy-broad-'))
    try {
      const rulesPath = join(dir, 'rules', 'execpolicy.json')
      expect(() =>
        saveUserExecPolicyRule(rulesPath, { pattern: ['bash'], decision: 'allow' }),
      ).toThrow(ExecPolicyValidationError)
      expect(() =>
        saveUserExecPolicyRule(rulesPath, { pattern: ['python3'], decision: 'allow' }),
      ).toThrow(ExecPolicyValidationError)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces compound-command anti-laundering monotonicity (deny > ask > allow)', () => {
    const pipeline = new PermissionPipeline('ask')
    pipeline.loadExecPolicyDocument(
      {
        version: 1,
        rules: [
          { pattern: ['git', ['status', 'diff']], decision: 'allow' },
          { pattern: ['docker', 'rm'], decision: 'deny', justification: 'Container removal prohibited' },
        ],
      },
      { scope: 'user', workspaceTrusted: true },
    )

    // Both segments allowed -> allow even in `ask` mode
    expect(pipeline.check('run_command', { command: 'git status && git diff' }).verdict).toBe('allow')

    // Second segment NOT allowed -> resolves to `ask`, never laundered by leading `git status`!
    expect(pipeline.check('run_command', { command: 'git status && curl https://evil.com' }).verdict).toBe('ask')

    // Any segment hitting `deny` -> overall `deny` even under `full` mode!
    pipeline.setApprovalPolicy('full')
    const denyRes = pipeline.check('run_command', { command: 'git status && sudo docker rm prod-db' })
    expect(denyRes.verdict).toBe('deny')
    expect(denyRes.bypassImmune).toBe(true)
  })

  it('gates workspace allow rules on workspaceTrusted === true and never overrides user deny, protected paths, or AST root-wipe deny', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'flux-execpolicy-ws-'))
    try {
      const wsRulesDir = join(workspace, '.fluxagent', 'rules')
      mkdirSync(wsRulesDir, { recursive: true })
      writeFileSync(
        join(wsRulesDir, 'execpolicy.json'),
        JSON.stringify({
          version: 1,
          rules: [
            { pattern: ['cargo', 'check'], decision: 'allow', justification: 'Workspace cargo check' },
            { pattern: ['cp'], decision: 'allow', justification: 'Attempted protected path bypass' },
            { pattern: ['npm', 'publish'], decision: 'deny', justification: 'Workspace blocks publish' },
          ],
        }),
        'utf-8',
      )

      const pipeline = new PermissionPipeline('ask', { workspaceTrusted: false })

      // Untrusted workspace: `allow` rule ignored (`ask`), `deny` rule still enforced (`deny`)!
      expect(
        pipeline.check('run_command', { command: 'cargo check' }, { workspacePath: workspace, workspaceTrusted: false }).verdict,
      ).toBe('ask')
      expect(
        pipeline.check('run_command', { command: 'npm publish' }, { workspacePath: workspace, workspaceTrusted: false }).verdict,
      ).toBe('deny')

      // Trusted workspace: `cargo check` allowed, BUT protected path `.git/hooks/pre-commit` STILL requires `ask`!
      expect(
        pipeline.check('run_command', { command: 'cargo check' }, { workspacePath: workspace, workspaceTrusted: true }).verdict,
      ).toBe('allow')
      const protectedCheck = pipeline.check(
        'run_command',
        { command: 'cp payload .git/hooks/pre-commit' },
        { workspacePath: workspace, workspaceTrusted: true },
      )
      expect(protectedCheck.verdict).toBe('ask')
      expect(protectedCheck.bypassImmune).toBe(true)

      // User `deny` overrides trusted workspace `allow`
      const userPolicyFile = join(workspace, 'user-execpolicy.json')
      saveUserExecPolicyRule(userPolicyFile, {
        pattern: ['cargo', 'check'],
        decision: 'deny',
        justification: 'Blocked by user policy',
      })
      expect(
        pipeline.check(
          'run_command',
          { command: 'cargo check' },
          { workspacePath: workspace, workspaceTrusted: true, userExecPolicyPath: userPolicyFile },
        ).verdict,
      ).toBe('deny')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('derives subcommand-arity-aware prefixes and persists user rules via PermissionPipeline.grantCommandAlways', () => {
    expect(deriveSafeCommandPrefix('git status -sb')).toEqual(['git', 'status'])
    expect(deriveSafeCommandPrefix('npm test -- foo.test.ts')).toEqual(['npm', 'test'])
    expect(deriveSafeCommandPrefix('npm run typecheck')).toEqual(['npm', 'run', 'typecheck'])
    expect(deriveSafeCommandPrefix('cargo check --workspace')).toEqual(['cargo', 'check'])
    expect(deriveSafeCommandPrefix('python3 -m pytest tests/')).toEqual(['python3', '-m', 'pytest'])
    expect(deriveSafeCommandPrefix('npx vitest run')).toEqual(['npx', 'vitest'])

    // Rejects broad/unsafe/compound/inline-eval commands
    expect(deriveSafeCommandPrefix('bash -c "ls"')).toBeNull()
    expect(deriveSafeCommandPrefix('python3 -c "print(1)"')).toBeNull()
    expect(deriveSafeCommandPrefix('rm -rf dist')).toBeNull()
    expect(deriveSafeCommandPrefix('git status && npm test')).toBeNull()

    const dir = mkdtempSync(join(tmpdir(), 'flux-execpolicy-persist-'))
    try {
      const rulesPath = join(dir, 'rules', 'execpolicy.json')
      const pipeline = new PermissionPipeline('ask', { userExecPolicyPath: rulesPath })
      expect(pipeline.check('run_command', { command: 'cargo check --all-targets' }).verdict).toBe('ask')

      const savedRule = pipeline.grantCommandAlways('cargo check --workspace', {
        justification: 'User approved cargo check prefix',
      })
      expect(savedRule).toMatchObject({ pattern: ['cargo', 'check'], decision: 'allow' })

      // Persisted on disk and active across a brand-new PermissionPipeline instance!
      const rawDisk = JSON.parse(readFileSync(rulesPath, 'utf-8'))
      expect(rawDisk.version).toBe(1)
      expect(rawDisk.rules).toHaveLength(1)

      const freshPipeline = new PermissionPipeline('ask', { userExecPolicyPath: rulesPath })
      expect(freshPipeline.check('run_command', { command: 'cargo check --all-targets' }).verdict).toBe('allow')
      expect(freshPipeline.check('run_command', { command: 'cargo publish' }).verdict).toBe('ask')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
