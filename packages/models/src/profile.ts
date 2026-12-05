import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { ensureDirectories, getConfigDir } from './config'
import { quarantineCorruptFileSync, withFileLockSync, writeFileAtomicSync } from '@fluxos/platform/fileIO'

export type FluxAgentInterfaceLanguage = 'zh-CN' | 'en'
export type FluxAgentAiOutputLanguage = 'follow-user' | 'zh-CN' | 'en' | 'ja' | 'ko' | 'custom'

export interface FluxAgentProfile {
  version: number
  interfaceLanguage: FluxAgentInterfaceLanguage
  aiOutputLanguage: FluxAgentAiOutputLanguage
  customAiOutputLanguage: string
  enabledPersonaIds: string[]
  defaultPersonaId: string
  customPersonaPrompt: string
  customInstructions: string
  updatedAt: string
}

export const FLUXAGENT_PROFILE_VERSION = 1
export const PROFILE_FILE_NAME = 'profile.json'

export const DEFAULT_PROFILE: FluxAgentProfile = {
  version: FLUXAGENT_PROFILE_VERSION,
  interfaceLanguage: 'zh-CN',
  aiOutputLanguage: 'follow-user',
  customAiOutputLanguage: '',
  enabledPersonaIds: [],
  defaultPersonaId: '',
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

export function buildProfileSystemPromptSection(profileValue: unknown): string {
  const profile = normalizeProfile(profileValue)
  const customPersonaPrompt = profile.defaultPersonaId === 'custom' ? profile.customPersonaPrompt.trim() : ''
  const customInstructions = profile.customInstructions.trim()
  const lines = [
    '<fluxagent_profile>',
    `<output_language>${outputLanguageInstruction(profile)}</output_language>`,
  ]

  if (customPersonaPrompt) {
    lines.push('<persona id="custom">', customPersonaPrompt, '</persona>')
  }

  if (customInstructions) {
    lines.push('<custom_user_instructions>', customInstructions, '</custom_user_instructions>')
  }

  lines.push('</fluxagent_profile>')
  return lines.join('\n')
}
