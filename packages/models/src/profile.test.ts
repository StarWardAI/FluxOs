import { describe, expect, it } from 'vitest'
import {
  BUILT_IN_PERSONAS,
  DEFAULT_PROFILE,
  buildProfileSystemPromptSection,
  getBuiltinPersonaIds,
  normalizeProfile,
} from './profile'

describe('FluxOs profile', () => {
  it('defaults the interface to Simplified Chinese without built-in roleplay personas', () => {
    expect(BUILT_IN_PERSONAS).toEqual([])
    expect(getBuiltinPersonaIds()).toEqual([])
    expect(DEFAULT_PROFILE.interfaceLanguage).toBe('zh-CN')
    expect(DEFAULT_PROFILE.enabledPersonaIds).toEqual([])
    expect(DEFAULT_PROFILE.defaultPersonaId).toBe('')
    expect(normalizeProfile({}).interfaceLanguage).toBe('zh-CN')
    expect(normalizeProfile({}).enabledPersonaIds).toEqual([])
  })

  it('clears unselected or unconfigured default persona ids cleanly', () => {
    const profile = normalizeProfile({
      interfaceLanguage: 'zh-CN',
      aiOutputLanguage: 'zh-CN',
      defaultPersonaId: 'missing-style',
    })

    expect(profile.enabledPersonaIds).toEqual([])
    expect(profile.defaultPersonaId).toBe('')
  })

  it('builds a prompt section from output language and custom instructions without injecting built-in personas', () => {
    const section = buildProfileSystemPromptSection({
      aiOutputLanguage: 'zh-CN',
      customInstructions: 'Prefer release-ready answers.',
    })

    expect(section).toContain('<fluxagent_profile>')
    expect(section).toContain('Respond in Simplified Chinese')
    expect(section).toContain('Prefer release-ready answers.')
    expect(section).not.toContain('<persona')
  })

  it('uses custom persona text only when configured', () => {
    const section = buildProfileSystemPromptSection({
      defaultPersonaId: 'custom',
      customPersonaName: 'Strict Reviewer',
      customPersonaPrompt: 'Review every claim carefully.',
    })

    expect(section).toContain('<persona id="custom" name="Strict Reviewer">')
    expect(section).toContain('Review every claim carefully.')
  })
})
