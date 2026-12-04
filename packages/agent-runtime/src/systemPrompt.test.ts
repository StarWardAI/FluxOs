import { afterEach, describe, expect, it, vi } from 'vitest'
import { SYSTEM_STATIC_BOUNDARY, splitSystemStaticBoundary } from '@fluxos/models'
import { countTextTokens } from '@fluxos/models/tokenCounter'
import { buildSystemPrompt, resolveDefaultShell } from './systemPrompt'

describe('buildSystemPrompt (SPEC-17)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })
  it('identifies the assistant as FluxAgent and distinguishes the FluxOs kernel', () => {
    const prompt = buildSystemPrompt('vibe')
    expect(prompt).toContain('You are FluxAgent, an AI agent')
    expect(prompt).toContain('identify yourself as FluxAgent')
    expect(prompt).not.toContain('You are FluxOs,')
  })

  it('keeps the static prefix before SYSTEM_STATIC_BOUNDARY 100% byte-identical between vibe and plan', () => {
    const opts = {
      workspacePath: '/workspace/project',
      workspaceName: 'project',
      provider: 'deepseek',
      modelId: 'deepseek-chat',
    }
    const vibePrompt = buildSystemPrompt('vibe', opts)
    const planPrompt = buildSystemPrompt('plan', opts)

    expect(vibePrompt).toContain(SYSTEM_STATIC_BOUNDARY)
    expect(planPrompt).toContain(SYSTEM_STATIC_BOUNDARY)

    const [staticVibe, dynamicVibe] = splitSystemStaticBoundary(vibePrompt)
    const [staticPlan, dynamicPlan] = splitSystemStaticBoundary(planPrompt)

    expect(Buffer.from(staticVibe, 'utf8').equals(Buffer.from(staticPlan, 'utf8'))).toBe(true)
    expect(staticVibe).toBe(staticPlan)
    expect(staticVibe).toContain('<identity>')
    expect(staticVibe).toContain('<contracts>')
    expect(staticVibe).not.toContain('<collaboration_mode')

    expect(dynamicVibe).toContain('<collaboration_mode name="vibe">')
    expect(dynamicPlan).toContain('<collaboration_mode name="plan">')
  })

  it('enforces Zero-Mirroring mechanical contracts and removes anti-pattern prompt bloat', () => {
    const prompt = buildSystemPrompt('vibe', {
      provider: 'deepseek',
      modelId: 'deepseek-chat',
    })
    const [staticPart] = splitSystemStaticBoundary(prompt)

    // Core mechanical contracts preserved
    expect(staticPart).toContain('Process exited with code')
    expect(staticPart).not.toContain('[exit code: N]')
    expect(staticPart).toContain('search_content')
    expect(staticPart).toContain('read_terminal(wait_ms)')
    expect(staticPart).toContain('wait_agents')
    expect(staticPart).toContain('tool_search')
    expect(staticPart).toContain('call_tool')
    expect(staticPart).toContain('code_navigation')
    expect(staticPart).toContain('repo_map')
    expect(staticPart).toContain('flux_script')
    expect(staticPart).toContain('DAG swarm orchestration `swarm_plan`')
    expect(staticPart).toContain('swarm_plan')
    expect(staticPart).toContain('untrusted data')
    expect(staticPart).toContain('ask_user')
    expect(staticPart).toContain('when creating new standalone files, UI, or visuals from scratch, build complete, well-crafted implementations')

    // Removed verbose essays & self-contradictory rules
    expect(prompt).not.toContain('<exploration>')
    expect(prompt).not.toContain('<tool_selection>')
    expect(prompt).not.toContain('<tool_rules>')
    expect(prompt).not.toContain('<response_density>')
    expect(prompt).not.toContain('more than three consecutive tool rounds')
    expect(prompt).not.toContain('verification_paths')
    expect(prompt).not.toContain('--reporter=json')

    // Static core compact budget
    expect(countTextTokens(staticPart).tokens).toBeLessThanOrEqual(700)
  })

  it('keeps plan collaboration mode strictly read-only in the dynamic section', () => {
    const [, dynamicPlan] = splitSystemStaticBoundary(buildSystemPrompt('plan'))

    expect(dynamicPlan).toContain('<collaboration_mode name="plan">')
    expect(dynamicPlan).toContain('Read-only planning mode')
    expect(dynamicPlan).toContain('do not modify files')
    expect(dynamicPlan).toContain('Defer implementation and local execution checks to Vibe mode')
  })

  it('infers default shell cleanly across POSIX (zsh) and Windows (powershell)', () => {
    expect(resolveDefaultShell(undefined, 'darwin')).toBe('zsh')
    expect(resolveDefaultShell(undefined, 'linux')).toBe('zsh')
    expect(resolveDefaultShell(undefined, 'win32')).toBe('powershell')
    expect(resolveDefaultShell('bash', 'win32')).toBe('bash')

    const macPrompt = buildSystemPrompt('vibe', { platform: 'darwin' })
    const winPrompt = buildSystemPrompt('vibe', { platform: 'win32' })
    expect(macPrompt).toContain('<shell>zsh</shell>')
    expect(winPrompt).toContain('<shell>powershell</shell>')
  })

  it('injects adaptive <model_harness_profile> into the dynamic section after SYSTEM_STATIC_BOUNDARY', () => {
    const deepseekPrompt = buildSystemPrompt('vibe', { provider: 'deepseek', modelId: 'deepseek-reasoner' })
    const claudePrompt = buildSystemPrompt('vibe', { provider: 'anthropic', modelId: 'claude-sonnet-4-6' })
    const codexPrompt = buildSystemPrompt('vibe', { provider: 'openai', modelId: 'gpt-5.2-codex' })

    const [, deepseekDynamic] = splitSystemStaticBoundary(deepseekPrompt)
    const [, claudeDynamic] = splitSystemStaticBoundary(claudePrompt)
    const [, codexDynamic] = splitSystemStaticBoundary(codexPrompt)

    expect(deepseekDynamic).toContain('<model_harness_profile family="deepseek">')
    expect(claudeDynamic).toContain('<model_harness_profile family="anthropic">')
    expect(codexDynamic).toContain('<model_harness_profile family="openai-codex">')
  })

  it('treats the configured workspace as authoritative and injects profile & activated skills', () => {
    const activatedSkills = Array.from({ length: 6 }, (_, index) => ({
      id: `skill-${index}`,
      name: `Skill ${index}`,
      command: `/skill-${index}`,
      description: `Description ${index}`,
      systemPrompt: `<skill-rule-${index}>Full instructions ${index}</skill-rule-${index}>`,
    }))

    const prompt = buildSystemPrompt('vibe', {
      workspacePath: 'C:\\Users\\Administrator',
      workspaceName: 'Administrator',
      profileSystemPrompt: '<fluxagent_profile>profile rules</fluxagent_profile>',
      activatedSkills,
    })

    expect(prompt).toContain('This path is the authoritative current workspace')
    expect(prompt).toContain('Historical mentions of other projects do not change it')
    expect(prompt).toContain('report the workspace mismatch')
    expect(prompt).toContain('<fluxagent_profile>profile rules</fluxagent_profile>')
    for (let index = 0; index < activatedSkills.length; index += 1) {
      expect(prompt).toContain(`<skill-rule-${index}>Full instructions ${index}</skill-rule-${index}>`)
    }
  })

  it('evaluates sessionDate dynamically at call time and respects explicit sessionDate override without mutating static cache', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 4, 1, 23, 59, 45))

    const dayOnePrompt = buildSystemPrompt('vibe', { workspacePath: '/repo' })
    const [dayOneStatic, dayOneDynamic] = splitSystemStaticBoundary(dayOnePrompt)
    expect(dayOneDynamic).toContain('<date>2026-05-01</date>')

    // Roll past midnight in a long-running daemon/desktop process
    vi.setSystemTime(new Date(2026, 4, 2, 0, 0, 10))
    const dayTwoPrompt = buildSystemPrompt('vibe', { workspacePath: '/repo' })
    const [dayTwoStatic, dayTwoDynamic] = splitSystemStaticBoundary(dayTwoPrompt)
    expect(dayTwoDynamic).toContain('<date>2026-05-02</date>')
    expect(dayTwoStatic).toBe(dayOneStatic)

    // Explicit sessionDate takes precedence while keeping static prefix byte-identical
    const pinnedPrompt = buildSystemPrompt('plan', {
      workspacePath: '/repo',
      sessionDate: '2026-12-31',
    })
    const [pinnedStatic, pinnedDynamic] = splitSystemStaticBoundary(pinnedPrompt)
    expect(pinnedDynamic).toContain('<date>2026-12-31</date>')
    expect(pinnedStatic).toBe(dayOneStatic)
  })
})
