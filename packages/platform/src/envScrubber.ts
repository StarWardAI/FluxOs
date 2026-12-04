export const DANGEROUS_EXEC_ENV_PATTERN = /^(?:NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|RUBYOPT|PERL5OPT|JAVA_TOOL_OPTIONS|DOTNET_STARTUP_HOOKS|ZDOTDIR|BASH_ENV|ENV|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_[A-Z0-9_]+|GIT_SSH_COMMAND|GIT_SSH|GIT_EXEC_PATH|GIT_CONFIG_[A-Z0-9_]+|GIT_EXTERNAL_DIFF|GIT_ASKPASS|SSH_ASKPASS|PATH|COMSPEC|SHELL|EXEC_WRAPPER)$/i

export const NON_INHERITABLE_ENV_PREFIXES: readonly string[] = [
  'DYLD_',
  'LD_',
  'FLUXAGENT_ACCOUNT_',
  'FLUXAGENT_CLOUD_',
  'FLUXAGENT_MANAGED_',
]

export const SCRUBBED_SECRET_ENV_NAMES = new Set<string>([
  'ELECTRON_RUN_AS_NODE',
  'NODE_REPL_AUTH_TOKEN',
  'FLUXAGENT_API_KEY',
  'FLUXAGENT_CLOUD_SECRET',
  'FLUXAGENT_MANAGED_SECRET',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'DEEPSEEK_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'OPENROUTER_API_KEY',
  'DASHSCOPE_API_KEY',
  'MOONSHOT_API_KEY',
  'ZHIPU_API_KEY',
  'TAVILY_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AZURE_CLIENT_SECRET',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_RUNTIME_TOKEN',
  'NPM_TOKEN',
  'PYPI_API_TOKEN',
])

export const VCS_TOKEN_ENV_NAMES = new Set<string>([
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'GL_TOKEN',
  'BITBUCKET_TOKEN',
])

export interface SanitizeChildEnvOptions {
  baseEnv?: NodeJS.ProcessEnv
  overrides?: Record<string, string | undefined>
  /** Strip GITHUB_TOKEN / GH_TOKEN / GITLAB_TOKEN (enabled by default in read-only and isolated sandboxes). */
  scrubVcsTokens?: boolean
  /** Permit dangerous interpreter/loader overrides (LD_PRELOAD, DYLD_*, NODE_OPTIONS, BASH_ENV, etc.). */
  allowDangerousOverrides?: boolean
  platform?: NodeJS.Platform
}

export function isDangerousExecEnvKey(key: string): boolean {
  const trimmed = key.trim()
  if (!trimmed) return false
  return DANGEROUS_EXEC_ENV_PATTERN.test(trimmed)
}

export function hasDangerousExecEnvOverride(envValue: unknown): boolean {
  if (!envValue) return false
  if (Array.isArray(envValue)) {
    return envValue.some(entry => {
      if (!entry || typeof entry !== 'object') return false
      const name = typeof (entry as { name?: unknown }).name === 'string'
        ? (entry as { name: string }).name.trim()
        : ''
      return Boolean(name && isDangerousExecEnvKey(name))
    })
  }
  if (typeof envValue === 'object') {
    return Object.keys(envValue as Record<string, unknown>).some(key => isDangerousExecEnvKey(key))
  }
  return false
}

function isNonInheritableKey(upperKey: string, scrubVcsTokens: boolean): boolean {
  if (SCRUBBED_SECRET_ENV_NAMES.has(upperKey)) return true
  if (scrubVcsTokens && VCS_TOKEN_ENV_NAMES.has(upperKey)) return true
  return NON_INHERITABLE_ENV_PREFIXES.some(prefix => upperKey.startsWith(prefix))
}

export function buildSanitizedChildEnv(options: SanitizeChildEnvOptions = {}): NodeJS.ProcessEnv {
  const baseEnv = options.baseEnv ?? process.env
  const platform = options.platform ?? process.platform
  const scrubVcsTokens = options.scrubVcsTokens ?? false
  const allowDangerousOverrides = options.allowDangerousOverrides ?? false
  const sanitized: NodeJS.ProcessEnv = {}
  const canonicalKeys = new Map<string, string>()

  const assign = (key: string, value: string | undefined, isOverride: boolean) => {
    if (value === undefined || key.includes('\0') || value.includes('\0')) return
    const upper = key.toUpperCase()
    if (upper === 'ELECTRON_RUN_AS_NODE') return
    if (upper.startsWith('DYLD_') || upper.startsWith('LD_')) {
      if (!isOverride || !allowDangerousOverrides) return
    }
    if (!isOverride && isNonInheritableKey(upper, scrubVcsTokens)) {
      return
    }
    if (isOverride && !allowDangerousOverrides && isDangerousExecEnvKey(key)) {
      return
    }
    if (platform === 'win32') {
      const existing = canonicalKeys.get(upper)
      if (existing && existing !== key) delete sanitized[existing]
      canonicalKeys.set(upper, key)
    }
    sanitized[key] = value
  }

  for (const [key, value] of Object.entries(baseEnv)) {
    assign(key, value, false)
  }
  if (options.overrides) {
    for (const [key, value] of Object.entries(options.overrides)) {
      assign(key, value, true)
    }
  }
  return sanitized
}
