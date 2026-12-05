import type { FluxAgentProvider } from '@fluxos/contracts/modelConfigTypes'

/**
 * Normalize an OpenAI-compatible base URL.
 *
 * Many users paste URLs like `https://api.example.com` or
 * `https://api.example.com/` without the `/v1` suffix. This function
 * ensures the URL ends with `/v1` so callers can simply append
 * `/models`, `/chat/completions`, etc.
 *
 * Rules:
 * - Strips trailing slash
 * - If the path already contains a version segment (e.g. `/v1`, `/v2`),
 *   leaves it as-is
 * - Otherwise appends `/v1`
 *
 * Examples:
 *   https://api.example.com       → https://api.example.com/v1
 *   https://api.example.com/      → https://api.example.com/v1
 *   https://api.openai.com/v1     → https://api.openai.com/v1
 *   https://proxy.com/api/v1      → https://proxy.com/api/v1
 *   https://proxy.com/custom-path → https://proxy.com/custom-path/v1
 */
export function normalizeBaseUrl(url: string): string {
  // Strip trailing slashes
  const cleaned = url.trim().replace(/\/+$/, '')

  // Normalize /v1/anthropic → /anthropic/v1 for Anthropic-compatible gateways (e.g. DeepSeek)
  if (/\/v\d+\/anthropic$/i.test(cleaned)) {
    return `${cleaned.replace(/\/v\d+\/anthropic$/i, '')}/anthropic/v1`
  }

  // Normalize bare .../anthropic → .../anthropic/v1
  if (/\/anthropic$/i.test(cleaned)) {
    return `${cleaned}/v1`
  }

  // If it already ends with a version path like /v1, /v2, etc. — leave it
  if (/\/v\d+$/i.test(cleaned)) return cleaned

  // If the URL contains /v1/ somewhere in the middle (e.g. https://x.com/v1/extra) — leave it
  // This handles cases where someone already has a versioned path
  if (/\/v\d+\//i.test(cleaned)) return cleaned

  // Otherwise, append /v1
  return `${cleaned}/v1`
}

/**
 * Returns true when baseUrl explicitly targets an `/anthropic` compatible route
 * (e.g. `https://api.deepseek.com/anthropic` or `https://gateway.example.com/anthropic/v1`).
 */
export function isAnthropicEndpointUrl(baseUrl?: string): boolean {
  if (!baseUrl?.trim()) return false
  try {
    const parsed = new URL(baseUrl.trim())
    return /(?:^|\/)anthropic(?:\/|$)/i.test(parsed.pathname)
  } catch {
    return /(?:^|\/)anthropic(?:\/|$)/i.test(baseUrl.trim())
  }
}

const FIRST_PARTY_PROVIDER_HOSTS: ReadonlyMap<string, FluxAgentProvider> = new Map([
  ['api.deepseek.com', 'deepseek'],
  ['api.openai.com', 'openai'],
  ['api.anthropic.com', 'anthropic'],
  ['openrouter.ai', 'openrouter'],
  ['api.moonshot.cn', 'kimi'],
  ['api.moonshot.ai', 'kimi'],
  ['api.kimi.com', 'kimi'],
  ['open.bigmodel.cn', 'glm'],
  ['api.z.ai', 'glm'],
])

/**
 * Infer a known first-party provider identifier from an explicit API URL host
 * when the connection would otherwise be stored as generic `custom`.
 */
export function inferProviderFromBaseUrl(
  baseUrl: string,
  fallback: FluxAgentProvider = 'custom',
): FluxAgentProvider {
  if (!baseUrl?.trim()) return fallback
  let host = ''
  try {
    host = new URL(baseUrl.trim()).hostname.toLowerCase()
  } catch {
    return fallback
  }
  const exact = FIRST_PARTY_PROVIDER_HOSTS.get(host)
  if (exact) return exact
  if (host.endsWith('.deepseek.com')) return 'deepseek'
  if (host.endsWith('.openrouter.ai')) return 'openrouter'
  return fallback
}
