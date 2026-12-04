import { basename } from 'node:path'

/**
 * Safe `.env` documentation/template filenames that do not store live secrets
 * (e.g. `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.schema`,
 * `.env.defaults`, `app.example.env`, `app.sample.env`, `app.template.env`).
 */
export const SAFE_ENV_TEMPLATE_BASENAME_RE =
  /^(?:\.env\.(?:example|sample|template|dist|schema|defaults)|.+\.(?:example|sample|template)\.env)$/i

export const DOTENV_SECRET_BASENAME_RE = /^(?:\.env(?:\..+)?|.+\.env)$/i

export const SAFE_ENV_TEMPLATE_NAMES: ReadonlySet<string> = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  '.env.schema',
  '.env.defaults',
])

export function isSafeEnvTemplateFileName(pathOrName: string): boolean {
  const base = basename(pathOrName)
  return SAFE_ENV_TEMPLATE_BASENAME_RE.test(base)
}

export function isSensitiveEnvFileName(pathOrName: string): boolean {
  const base = basename(pathOrName)
  if (!base || isSafeEnvTemplateFileName(base)) {
    return false
  }
  return DOTENV_SECRET_BASENAME_RE.test(base)
}

/**
 * Core build, VCS, cache, and virtual-environment directory names skipped during
 * workspace tree listing, typo suggestion scans, and shadow checkpointing.
 */
export const COMMON_IGNORED_WORKSPACE_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  '.claude',
  '.fluxagent',
  '.vscode',
  '.cache',
  '.next',
  '.turbo',
  'node_modules',
  'vendor',
  'venv',
  '.venv',
  '__pycache__',
  'dist',
  'dist-desktop',
  'build',
  'out',
  'coverage',
  'target',
  'tmp',
  'temp',
])

/**
 * Extended directory skip set for filesystem tree & suggestion traversal
 * (adds OS/package-manager cache roots).
 */
export const WORKSPACE_TRAVERSAL_SKIPPED_DIRS: ReadonlySet<string> = new Set([
  ...COMMON_IGNORED_WORKSPACE_DIRS,
  '.gradle',
  '.m2',
  '.npm',
  '.pnpm-store',
  '.rustup',
  'appdata',
  'library',
])

export function shouldSkipWorkspaceTraversalEntry(entryName: string): boolean {
  if (WORKSPACE_TRAVERSAL_SKIPPED_DIRS.has(entryName.toLowerCase())) {
    return true
  }
  return isSensitiveEnvFileName(entryName)
}

/**
 * Git `info/exclude` patterns written into external shadow checkpoint repositories.
 */
export const SHADOW_CHECKPOINT_EXCLUDE_PATTERNS = [
  '.git',
  '.git/',
  '**/.git',
  '**/.git/',
  '.hg/',
  '.svn/',
  '.fluxagent/',
  'node_modules/',
  '**/node_modules/',
  'dist/',
  'dist-desktop/',
  'build/',
  'out/',
  'target/',
  '.next/',
  '.turbo/',
  '.venv/',
  'venv/',
  '__pycache__/',
  'coverage/',
  '*.fluxagent-write.lock',
  '*.pack',
  '*.asar',
].join('\n') + '\n'
