import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PROFILE,
  buildProfileSystemPromptSection,
  normalizeProfile,
} from './profile'

describe('FluxOs profile', () => {
  it('normalizes empty profile input to clean defaults without built-in personas', () => {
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

  it('includes custom persona prompt only when configured', () => {
    const section = buildProfileSystemPromptSection({
      defaultPersonaId: 'custom',
      customPersonaPrompt: 'Review every claim carefully.',
    })

    expect(section).toContain('<persona id="custom">')
    expect(section).toContain('Review every claim carefully.')
  })
})
