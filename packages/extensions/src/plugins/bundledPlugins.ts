import type { PluginManifest } from '@fluxos/contracts/pluginTypes'

export interface BundledPlugin {
  manifest: PluginManifest
  enabledByDefault: boolean
  promptFiles?: Record<string, string>
}

export const BUNDLED_PLUGINS: BundledPlugin[] = []

export function getBundledPlugins(): BundledPlugin[] {
  return [...BUNDLED_PLUGINS]
}
