import { describe, expect, it } from 'vitest'
import { normalizeWorldStateSectionContent, WorldStateDeltaTracker } from './worldStateDelta'

describe('WorldStateDeltaTracker (SPEC-21)', () => {
  it('emits <system-reminder> once on Turn 1 and 0 bytes on Turns 2..5 when state is unchanged', () => {
    const tracker = new WorldStateDeltaTracker()
    const baseInput = {
      workspaceEnv: 'workspace: /repo\nshell: zsh',
      workspaceInstructions: '<workspace_memory>\n<workspace_memory>\n# AGENTS.md\n- Keep clean\n</workspace_memory>\n</workspace_memory>',
      collaborationMode: 'mode: vibe',
      availableSkills: 'test-runner: Run targeted unit tests',
      emphasizedCapabilities: '',
    }

    const turn1 = tracker.consumeDelta(baseInput)
    expect(turn1.byteLength).toBeGreaterThan(0)
    expect(turn1.changedSections).toEqual([
      'workspace_env',
      'workspace_instructions',
      'collaboration_mode',
      'available_skills',
    ])
    expect(turn1.deltaText).toContain('<system-reminder>')
    expect(turn1.deltaText).toContain('<workspace_instructions>\n# AGENTS.md\n- Keep clean\n</workspace_instructions>')
    // Eliminates double <workspace_memory> wrapping completely
    expect(turn1.deltaText).not.toContain('<workspace_memory>')

    for (let turn = 2; turn <= 5; turn += 1) {
      const next = tracker.consumeDelta(baseInput)
      expect(next.byteLength).toBe(0)
      expect(next.deltaText).toBe('')
      expect(next.changedSections).toEqual([])
    }
  })

  it('emits ONLY the changed section delta when collaboration_mode or workspace_env changes', () => {
    const tracker = new WorldStateDeltaTracker()
    const base = {
      workspaceEnv: 'workspace: /repo-a\nshell: zsh',
      workspaceInstructions: '# Rules\nStrict typing',
      collaborationMode: 'mode: vibe',
      availableSkills: 'skill-a: A',
    }

    tracker.consumeDelta(base)

    const modeSwitch = tracker.consumeDelta({
      ...base,
      collaborationMode: 'mode: plan',
    })
    expect(modeSwitch.changedSections).toEqual(['collaboration_mode'])
    expect(modeSwitch.deltaText).toBe('<system-reminder>\n<collaboration_mode>\nmode: plan\n</collaboration_mode>\n</system-reminder>')
    expect(modeSwitch.deltaText).not.toContain('<workspace_env>')
    expect(modeSwitch.deltaText).not.toContain('<workspace_instructions>')
    expect(modeSwitch.deltaText).not.toContain('<available_skills>')

    // Subsequent turn in plan mode emits 0 bytes again
    expect(tracker.consumeDelta({ ...base, collaborationMode: 'mode: plan' }).byteLength).toBe(0)
  })

  it('rehydrates digests from persisted <system-reminder> turns so resumed turns emit 0 bytes', () => {
    const first = new WorldStateDeltaTracker()
    const input = {
      workspaceEnv: 'workspace: /repo\nshell: zsh',
      workspaceInstructions: '# AGENTS\nRule 1',
      collaborationMode: 'mode: vibe',
    }
    const delta1 = first.consumeDelta(input)

    const resumed = new WorldStateDeltaTracker()
    resumed.rehydrateFromTurns([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1 },
      {
        id: 'ws-1',
        role: 'user',
        content: delta1.deltaText,
        timestamp: 2,
        metadata: { internal: true, internalKind: 'world_state_delta' },
      },
      { id: 'a1', role: 'assistant', content: 'hello', timestamp: 3 },
    ])

    const delta2 = resumed.consumeDelta(input)
    expect(delta2.byteLength).toBe(0)
    expect(delta2.deltaText).toBe('')
  })

  it('unwraps nested <workspace_memory> and <workspace_instructions> tags cleanly', () => {
    expect(
      normalizeWorldStateSectionContent(
        'workspace_instructions',
        '<workspace_memory>\n<workspace_memory>\nRule A\n</workspace_memory>\n</workspace_memory>',
      ),
    ).toBe('Rule A')
  })
})
