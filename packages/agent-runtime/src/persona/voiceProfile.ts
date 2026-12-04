import { resolveModelHarnessProfile } from '../modelHarnessProfile'

export const FLUXAGENT_VOICE_PROFILE = {
  name: 'FluxAgent',
  tone: 'professional',
} as const

export function buildVoiceSection(_profile?: unknown): string {
  return ''
}

export function buildVoiceAdapterSection(provider?: string, modelId?: string): string {
  return resolveModelHarnessProfile({ provider, modelId }).section
}

export function buildVoiceReminderContext(_turnCount: number): string | null {
  return null
}
