import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { ensureDirectories, getConfigDir } from './config'
import { quarantineCorruptFileSync, withFileLockSync, writeFileAtomicSync } from '@fluxos/platform/fileIO'

export type FluxAgentInterfaceLanguage = 'zh-CN' | 'en'
export type FluxAgentAiOutputLanguage = 'follow-user' | 'zh-CN' | 'en' | 'ja' | 'ko' | 'custom'

export interface PersonaDefinition {
  id: string
  nameZh: string
  nameEn: string
  descriptionZh: string
  descriptionEn: string
  systemPrompt: string
  isCustom?: boolean
}

export type PersonaProfile = PersonaDefinition

export interface FluxAgentProfile {
  version: number
  interfaceLanguage: FluxAgentInterfaceLanguage
  aiOutputLanguage: FluxAgentAiOutputLanguage
  customAiOutputLanguage: string
  enabledPersonaIds: string[]
  defaultPersonaId: string
  customPersonaName: string
  customPersonaPrompt: string
  customInstructions: string
  updatedAt: string
}

export type UserProfile = FluxAgentProfile

export const FLUXAGENT_PROFILE_VERSION = 1
export const PROFILE_FILE_NAME = 'profile.json'

export const BUILT_IN_PERSONAS: PersonaProfile[] = []

export const PERSONA_DEFINITIONS: PersonaDefinition[] = [
  ...BUILT_IN_PERSONAS,
  {
    id: 'custom',
    nameZh: '自定义人设',
    nameEn: 'Custom Persona',
    descriptionZh: '使用你自己写的 FluxAgent 行为风格。',
    descriptionEn: 'Use your own FluxAgent behavior style.',
    systemPrompt: '',
    isCustom: true,
  },
]

const BUILTIN_PERSONA_IDS = BUILT_IN_PERSONAS.map(persona => persona.id)

export const DEFAULT_PROFILE: FluxAgentProfile = {
  version: FLUXAGENT_PROFILE_VERSION,
  interfaceLanguage: 'zh-CN',
  aiOutputLanguage: 'follow-user',
  customAiOutputLanguage: '',
  enabledPersonaIds: [],
  defaultPersonaId: '',
  customPersonaName: '',
  customPersonaPrompt: '',
  customInstructions: '',
  updatedAt: '',
}

export function getProfileFile(): string {
  return join(getConfigDir(), PROFILE_FILE_NAME)
}

function getProfileLockFile(): string {
  return join(getConfigDir(), '.profile.lock')
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeInterfaceLanguage(value: unknown): FluxAgentInterfaceLanguage {
  return value === 'en' || value === 'zh-CN' ? value : DEFAULT_PROFILE.interfaceLanguage
}

function normalizeOutputLanguage(value: unknown): FluxAgentAiOutputLanguage {
  const normalized = stringValue(value)
  const valid: FluxAgentAiOutputLanguage[] = ['follow-user', 'zh-CN', 'en', 'ja', 'ko', 'custom']
  return valid.includes(normalized as FluxAgentAiOutputLanguage)
    ? normalized as FluxAgentAiOutputLanguage
    : DEFAULT_PROFILE.aiOutputLanguage
}

function normalizePersonaIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_PROFILE.enabledPersonaIds]
  return [...new Set(value.map(stringValue).filter(id => Boolean(id) && id !== 'custom'))]
}

export function normalizeProfile(rawValue: unknown): FluxAgentProfile {
  const raw = asObject(rawValue)
  const enabledPersonaIds = normalizePersonaIds(raw.enabledPersonaIds)
  const customPersonaPrompt = stringValue(raw.customPersonaPrompt)
  let defaultPersonaId = stringValue(raw.defaultPersonaId || raw.persona || raw.outputStyle)

  if (defaultPersonaId === 'custom' && !customPersonaPrompt) {
    defaultPersonaId = DEFAULT_PROFILE.defaultPersonaId
  }
  if (defaultPersonaId !== 'custom' && defaultPersonaId && !enabledPersonaIds.includes(defaultPersonaId)) {
    defaultPersonaId = enabledPersonaIds[0] || DEFAULT_PROFILE.defaultPersonaId
  }

  return {
    version: FLUXAGENT_PROFILE_VERSION,
    interfaceLanguage: normalizeInterfaceLanguage(raw.interfaceLanguage || raw.lang || raw.preferredLang),
    aiOutputLanguage: normalizeOutputLanguage(raw.aiOutputLanguage || raw.aiOutputLang),
    customAiOutputLanguage: stringValue(raw.customAiOutputLanguage || raw.customOutputLanguage),
    enabledPersonaIds,
    defaultPersonaId,
    customPersonaName: stringValue(raw.customPersonaName),
    customPersonaPrompt,
    customInstructions: stringValue(raw.customInstructions),
    updatedAt: stringValue(raw.updatedAt),
  }
}

export function loadProfile(): FluxAgentProfile {
  ensureDirectories()
  const file = getProfileFile()
  if (!existsSync(file)) {
    const initial = normalizeProfile({ ...DEFAULT_PROFILE, updatedAt: new Date().toISOString() })
    writeFileAtomicSync(file, JSON.stringify(initial, null, 2), 0o600)
    return initial
  }

  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''))
    return normalizeProfile(raw)
  } catch (error) {
    const backupPath = quarantineCorruptFileSync(file)
    console.warn(`FluxAgent preserved an invalid profile file at ${backupPath}: ${error instanceof Error ? error.message : String(error)}`)
    const recovered = normalizeProfile({ ...DEFAULT_PROFILE, updatedAt: new Date().toISOString() })
    writeFileAtomicSync(file, JSON.stringify(recovered, null, 2), 0o600)
    return recovered
  }
}

export function saveProfile(profile: Partial<FluxAgentProfile>): FluxAgentProfile {
  ensureDirectories()
  return withFileLockSync(getProfileLockFile(), () => {
    const next = normalizeProfile({
      ...loadProfile(),
      ...profile,
      updatedAt: new Date().toISOString(),
    })
    writeFileAtomicSync(getProfileFile(), JSON.stringify(next, null, 2), 0o600)
    return next
  })
}

export function resetProfile(): FluxAgentProfile {
  return saveProfile({ ...DEFAULT_PROFILE, updatedAt: new Date().toISOString() })
}

export function getPersonaDefinition(id: string): PersonaDefinition | undefined {
  return PERSONA_DEFINITIONS.find(persona => persona.id === id)
}

export function getBuiltinPersonaIds(): string[] {
  return [...BUILTIN_PERSONA_IDS]
}

function outputLanguageInstruction(profile: FluxAgentProfile): string {
  switch (profile.aiOutputLanguage) {
    case 'zh-CN':
      return 'Respond in Simplified Chinese for all user-visible prose. Keep code identifiers, commands, API names, and file paths in their original language.'
    case 'en':
      return 'Respond in English for all user-visible prose unless the user explicitly requests another language.'
    case 'ja':
      return 'Respond in Japanese for all user-visible prose unless the user explicitly requests another language.'
    case 'ko':
      return 'Respond in Korean for all user-visible prose unless the user explicitly requests another language.'
    case 'custom':
      return profile.customAiOutputLanguage
        ? `Respond in this user-configured language/style: ${profile.customAiOutputLanguage}. Keep code identifiers, commands, API names, and file paths exact.`
        : 'Match the user language because no custom output language was provided.'
    case 'follow-user':
    default:
      return 'Match the user language. If the conversation mixes languages, follow the latest user message for user-visible prose.'
  }
}

function personaInstruction(profile: FluxAgentProfile): { id: string; name: string; prompt: string } | null {
  if (profile.defaultPersonaId === 'custom' && profile.customPersonaPrompt) {
    return {
      id: 'custom',
      name: profile.customPersonaName || 'Custom Persona',
      prompt: profile.customPersonaPrompt,
    }
  }

  const persona = getPersonaDefinition(profile.defaultPersonaId)
  if (!persona || !persona.systemPrompt.trim()) return null
  return {
    id: persona.id,
    name: persona.nameEn,
    prompt: persona.systemPrompt,
  }
}

export function buildProfileSystemPromptSection(profileValue: unknown): string {
  const profile = normalizeProfile(profileValue)
  const persona = personaInstruction(profile)
  const customInstructions = profile.customInstructions.trim()
  const lines = [
    '<fluxagent_profile>',
    `<output_language>${outputLanguageInstruction(profile)}</output_language>`,
  ]

  if (persona) {
    lines.push(
      `<persona id="${persona.id}" name="${persona.name}">`,
      persona.prompt.trim(),
      '</persona>',
    )
  }

  if (customInstructions) {
    lines.push('<custom_user_instructions>', customInstructions, '</custom_user_instructions>')
  }

  lines.push('</fluxagent_profile>')
  return lines.join('\n')
}
