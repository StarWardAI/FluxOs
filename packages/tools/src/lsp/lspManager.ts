import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DEFAULT_SANDBOX_CONFIG, normalizeSandboxConfig, type SandboxConfig } from '@fluxos/contracts/sandboxTypes'
import type { CodeLocation, SupportedNavigationLanguage } from '@fluxos/contracts/toolExecutor'
import { buildSanitizedChildEnv, createProcessTerminator, SandboxManager, type PreparedSandboxInvocation } from '@fluxos/platform'
import { CapabilityBoundary } from '../capabilityBoundary'
import { JsonRpcStdioConnection } from './jsonRpcStdio'

function formatExternalDeclarationHint(originRelPath: string): string {
  return `External declaration referenced from ${originRelPath}`
}

export type PolyglotLspLanguage = 'python' | 'rust' | 'go' | 'cpp' | 'typescript'

export type PolyglotLspOperation =
  | 'definition'
  | 'references'
  | 'hover'
  | 'documentSymbols'
  | 'workspaceSymbols'
  | 'implementations'
  | 'diagnostics'

export interface LspServerCandidate {
  command: string
  args: string[]
}

export interface ResolvedLspServerSpec {
  executable: string
  args: string[]
  label: string
}

export interface LspSymbolOutline {
  name: string
  kind: string
  detail?: string
  path: string
  line: number
  column: number
  endLine: number
  endColumn: number
  containerName?: string
  children?: LspSymbolOutline[]
}

export interface ExtendedCodeLocation extends CodeLocation {
  symbolKind?: string
  detail?: string
  hoverText?: string
  externalDeclaration?: boolean
  editableWorkspaceHint?: string
  rawCode?: string | number
}

export interface PolyglotLspQueryRequest {
  operation: PolyglotLspOperation
  path: string
  line?: number
  column?: number
  query?: string
  offset?: number
  limit?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export type PolyglotLspQueryResult =
  | {
      status: 'unavailable'
      language: PolyglotLspLanguage | 'unsupported'
      reason: string
      probedCandidates: string[]
    }
  | {
      status: 'semantic'
      language: SupportedNavigationLanguage
      serverLabel: string
      serverVersion?: string
      locations: ExtendedCodeLocation[]
      symbols?: LspSymbolOutline[]
      hoverText?: string
      sourceVersion?: string
      total: number
      truncated: boolean
      nextOffset?: number
      issues: string[]
      warning: string
    }

export interface PolyglotLspManagerOptions {
  idleTtlMs?: number
  requestTimeoutMs?: number
  initializeTimeoutMs?: number
  pathEnv?: string
  baseEnv?: NodeJS.ProcessEnv
  sandboxManager?: SandboxManager
  sandboxConfig?: Partial<SandboxConfig>
  useSandbox?: boolean
  serverOverrides?: Partial<Record<PolyglotLspLanguage, LspServerCandidate[]>>
}

interface LspPosition {
  line: number
  character: number
}

interface LspRange {
  start: LspPosition
  end: LspPosition
}

interface LspLocation {
  uri: string
  range: LspRange
}

interface LspLocationLink {
  targetUri: string
  targetRange: LspRange
  targetSelectionRange?: LspRange
}

interface LspDiagnostic {
  range: LspRange
  severity?: 1 | 2 | 3 | 4
  code?: number | string
  source?: string
  message: string
}

interface LspDocumentSymbol {
  name: string
  detail?: string
  kind: number
  range: LspRange
  selectionRange: LspRange
  children?: LspDocumentSymbol[]
}

interface LspSymbolInformation {
  name: string
  kind: number
  location: LspLocation
  containerName?: string
}

interface OpenDocumentState {
  uri: string
  version: number
  sha256: string
  languageId: string
  text: string
}

interface CachedDiagnosticsRecord {
  uri: string
  diagnostics: LspDiagnostic[]
  updatedAt: number
  version?: number
}

interface DiagnosticsWaiter {
  sinceTimestamp: number
  expectedVersion: number
  resolve: (diagnostics: LspDiagnostic[]) => void
  timer: ReturnType<typeof setTimeout>
}

interface ActiveLspSession {
  key: string
  workspaceRoot: string
  language: PolyglotLspLanguage
  spec: ResolvedLspServerSpec
  serverVersion?: string
  capabilities: Record<string, unknown>
  proc: ChildProcessWithoutNullStreams
  rpc: JsonRpcStdioConnection
  terminateProcess: () => Promise<unknown>
  preparedSandbox?: PreparedSandboxInvocation
  cacheDir: string
  openDocs: Map<string, OpenDocumentState>
  diagnosticsByUri: Map<string, CachedDiagnosticsRecord>
  diagnosticsWaiters: Map<string, Set<DiagnosticsWaiter>>
  idleTimer?: ReturnType<typeof setTimeout>
  disposed: boolean
}

export const DEFAULT_LSP_IDLE_TTL_MS = 10 * 60 * 1000

const DEFAULT_SERVER_CANDIDATES: Record<PolyglotLspLanguage, LspServerCandidate[]> = {
  python: [
    { command: 'pyright-langserver', args: ['--stdio'] },
    { command: 'pylsp', args: [] },
  ],
  rust: [
    { command: 'rust-analyzer', args: [] },
  ],
  go: [
    { command: 'gopls', args: [] },
  ],
  cpp: [
    { command: 'clangd', args: ['--background-index=false'] },
  ],
  typescript: [
    { command: 'typescript-language-server', args: ['--stdio'] },
  ],
}

const EXTENSION_TO_LANGUAGE: Record<string, PolyglotLspLanguage> = {
  '.py': 'python',
  '.pyi': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.c': 'cpp',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.h': 'cpp',
  '.hh': 'cpp',
  '.hpp': 'cpp',
  '.hxx': 'cpp',
}

const LSP_SYMBOL_KIND_NAMES: Record<number, string> = {
  1: 'file',
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'field',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  15: 'string',
  16: 'number',
  17: 'boolean',
  18: 'array',
  19: 'object',
  20: 'key',
  21: 'null',
  22: 'enumMember',
  23: 'struct',
  24: 'event',
  25: 'operator',
  26: 'typeParameter',
}

const EXTERNAL_DEPENDENCY_DIR_SEGMENTS = new Set([
  'node_modules',
  'vendor',
  '.venv',
  'venv',
  'site-packages',
  'dist-packages',
  '.cargo',
  '.rustup',
])

const sha256Hex = (input: string | Buffer): string =>
  createHash('sha256').update(input).digest('hex')

function isContained(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

export function detectPolyglotLspLanguage(filePath: string): PolyglotLspLanguage | null {
  const ext = extname(filePath).toLowerCase()
  return EXTENSION_TO_LANGUAGE[ext] ?? null
}

function languageIdForPath(filePath: string, lang: PolyglotLspLanguage): string {
  const ext = extname(filePath).toLowerCase()
  if (lang === 'cpp') {
    return ext === '.c' || ext === '.h' ? 'c' : 'cpp'
  }
  if (lang === 'typescript') {
    if (ext === '.tsx') return 'typescriptreact'
    if (ext === '.jsx') return 'javascriptreact'
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'javascript'
    return 'typescript'
  }
  return lang
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return false
    if (process.platform !== 'win32') {
      accessSync(filePath, fsConstants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

export function probeExecutableOnPath(
  command: string,
  pathEnv: string | undefined = process.env.PATH,
): string | null {
  if (!command || command.includes('\0')) return null
  if (isAbsolute(command) || command.includes('/') || (process.platform === 'win32' && command.includes('\\'))) {
    const resolved = resolve(command)
    return isExecutableFile(resolved) ? resolved : null
  }
  if (!pathEnv) return null
  const dirs = pathEnv.split(delimiter).filter(Boolean)
  const suffixes = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']

  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = join(dir, process.platform === 'win32' && !command.toLowerCase().endsWith(suffix.toLowerCase()) ? `${command}${suffix}` : command)
      if (isExecutableFile(candidate)) {
        return candidate
      }
    }
  }
  return null
}

function extractHoverText(contents: unknown): string {
  if (!contents) return ''
  if (typeof contents === 'string') return contents.trim()
  if (Array.isArray(contents)) {
    return contents.map(item => extractHoverText(item)).filter(Boolean).join('\n\n').trim()
  }
  if (typeof contents === 'object') {
    const obj = contents as { kind?: string; value?: string; language?: string }
    if (typeof obj.language === 'string' && typeof obj.value === 'string') {
      return `\`\`\`${obj.language}\n${obj.value.trim()}\n\`\`\``
    }
    if (typeof obj.value === 'string') {
      return obj.value.trim()
    }
  }
  return ''
}

function safeUriToPath(uri: string): string | null {
  if (!uri || !uri.startsWith('file://')) return null
  try {
    return fileURLToPath(uri)
  } catch {
    return null
  }
}

function normalizeLspDiagnosticCategory(severity?: number): CodeLocation['category'] {
  switch (severity) {
    case 1:
      return 'error'
    case 2:
      return 'warning'
    case 4:
      return 'suggestion'
    default:
      return 'message'
  }
}

function isExternalDeclarationPath(workspaceRoot: string, canonicalFilePath: string): boolean {
  if (!isContained(workspaceRoot, canonicalFilePath)) return true
  const relParts = relative(workspaceRoot, canonicalFilePath).split(sep)
  return relParts.some(seg => EXTERNAL_DEPENDENCY_DIR_SEGMENTS.has(seg))
}

export class PolyglotLspManager {
  private readonly idleTtlMs: number
  private readonly requestTimeoutMs: number
  private readonly initializeTimeoutMs: number
  private readonly sessions = new Map<string, ActiveLspSession>()
  private readonly startingSessions = new Map<string, Promise<ActiveLspSession>>()
  private readonly resolvedBinaryCache = new Map<PolyglotLspLanguage, ResolvedLspServerSpec | null>()
  private shuttingDown = false

  constructor(private readonly options: PolyglotLspManagerOptions = {}) {
    this.idleTtlMs = Math.max(50, options.idleTtlMs ?? DEFAULT_LSP_IDLE_TTL_MS)
    this.requestTimeoutMs = Math.max(50, options.requestTimeoutMs ?? 8_000)
    this.initializeTimeoutMs = Math.max(100, options.initializeTimeoutMs ?? 10_000)
  }

  getActiveSessionCount(): number {
    return this.sessions.size
  }

  hasActiveSession(workspacePath: string, language: PolyglotLspLanguage): boolean {
    try {
      const root = realpathSync.native(workspacePath)
      return this.sessions.has(`${root}::${language}`)
    } catch {
      return false
    }
  }

  resolveServerForLanguage(language: PolyglotLspLanguage): {
    spec: ResolvedLspServerSpec | null
    probed: string[]
  } {
    const candidates = this.options.serverOverrides?.[language] ?? DEFAULT_SERVER_CANDIDATES[language] ?? []
    const probed = candidates.map(c => (c.args.length > 0 ? `${c.command} ${c.args.join(' ')}` : c.command))

    if (this.resolvedBinaryCache.has(language)) {
      return { spec: this.resolvedBinaryCache.get(language) ?? null, probed }
    }

    const pathEnv = this.options.pathEnv ?? this.options.baseEnv?.PATH ?? process.env.PATH
    for (const candidate of candidates) {
      const executable = probeExecutableOnPath(candidate.command, pathEnv)
      if (executable) {
        const spec: ResolvedLspServerSpec = {
          executable,
          args: [...candidate.args],
          label: candidate.args.length > 0 ? `${candidate.command} ${candidate.args.join(' ')}` : candidate.command,
        }
        this.resolvedBinaryCache.set(language, spec)
        return { spec, probed }
      }
    }

    this.resolvedBinaryCache.set(language, null)
    return { spec: null, probed }
  }

  clearBinaryCache(): void {
    this.resolvedBinaryCache.clear()
  }

  clearNegativeBinaryCache(): void {
    for (const [language, spec] of this.resolvedBinaryCache) {
      if (spec === null) {
        this.resolvedBinaryCache.delete(language)
      }
    }
  }

  async notifyFileEdited(
    workspacePath: string,
    filePath: string,
    options: { spawnIfIdle?: boolean; waitDiagnosticsMs?: number } = {},
  ): Promise<ExtendedCodeLocation[]> {
    const lang = detectPolyglotLspLanguage(filePath)
    if (!lang) return []

    const workspaceRoot = realpathSync.native(workspacePath)
    const boundary = new CapabilityBoundary(workspaceRoot, 'read-only', this.options.sandboxConfig ? normalizeSandboxConfig(this.options.sandboxConfig) : undefined)
    let canonicalTarget: string
    try {
      canonicalTarget = boundary.resolvePath(filePath, 'read')
    } catch {
      return []
    }
    if (!existsSync(canonicalTarget) || !statSync(canonicalTarget).isFile()) return []

    const sessionKey = `${workspaceRoot}::${lang}`
    let session = this.sessions.get(sessionKey)
    if (!session) {
      if (!options.spawnIfIdle) return []
      const resolved = this.resolveServerForLanguage(lang)
      if (!resolved.spec) return []
      try {
        session = await this.getOrStartSession(workspaceRoot, lang, resolved.spec)
      } catch {
        return []
      }
    }

    this.touchSession(session)
    const beforeNotify = Date.now()
    const synced = this.syncDocument(session, canonicalTarget)
    if (!synced) return []
    const { state: syncState, didSendSync } = synced

    try {
      session.rpc.sendNotification('textDocument/didSave', {
        textDocument: { uri: syncState.uri },
        text: syncState.text,
      })
    } catch {
      // Ignore if server exited
    }

    const waitMs = Math.max(20, options.waitDiagnosticsMs ?? 300)
    const rawDiagnostics = await this.collectUriDiagnostics(
      session,
      syncState.uri,
      syncState.version,
      didSendSync,
      beforeNotify,
      waitMs,
    )
    this.touchSession(session)
    return this.mapDiagnosticsToLocations(
      workspaceRoot,
      boundary,
      canonicalTarget,
      syncState.text,
      syncState.sha256,
      rawDiagnostics,
    )
  }

  async query(
    workspacePath: string,
    request: PolyglotLspQueryRequest,
    explicitLanguage?: PolyglotLspLanguage,
  ): Promise<PolyglotLspQueryResult> {
    if (this.shuttingDown) {
      return {
        status: 'unavailable',
        language: explicitLanguage ?? 'unsupported',
        reason: 'PolyglotLspManager is shutting down',
        probedCandidates: [],
      }
    }

    const lang = explicitLanguage ?? detectPolyglotLspLanguage(request.path)
    if (!lang) {
      return {
        status: 'unavailable',
        language: 'unsupported',
        reason: `Unsupported file extension for external LSP: ${extname(request.path) || '<none>'}`,
        probedCandidates: [],
      }
    }

    const resolved = this.resolveServerForLanguage(lang)
    if (!resolved.spec) {
      return {
        status: 'unavailable',
        language: lang,
        reason: `No language server executable found on PATH for ${lang} (tried: ${resolved.probed.join(', ')})`,
        probedCandidates: resolved.probed,
      }
    }

    const workspaceRoot = realpathSync.native(workspacePath)
    const boundary = new CapabilityBoundary(
      workspaceRoot,
      'read-only',
      this.options.sandboxConfig ? normalizeSandboxConfig(this.options.sandboxConfig) : undefined,
    )
    const canonicalTarget = boundary.resolvePath(request.path, 'read')
    if (!existsSync(canonicalTarget) || !statSync(canonicalTarget).isFile()) {
      throw new Error(`Source file is unavailable: ${request.path}`)
    }

    const session = await this.getOrStartSession(workspaceRoot, lang, resolved.spec)
    this.touchSession(session)

    const beforeSyncTs = Date.now()
    const synced = this.syncDocument(session, canonicalTarget)
    if (!synced) {
      throw new Error(`Failed to read UTF-8 source file: ${request.path}`)
    }
    const { state: docState, didSendSync } = synced

    const timeoutMs = Math.max(50, request.timeoutMs ?? this.requestTimeoutMs)
    const issues: string[] = []
    const locations: ExtendedCodeLocation[] = []
    let symbols: LspSymbolOutline[] | undefined
    let hoverText: string | undefined

    const position = request.line !== undefined && request.column !== undefined
      ? { line: Math.max(0, request.line - 1), character: Math.max(0, request.column - 1) }
      : undefined

    switch (request.operation) {
      case 'definition':
      case 'implementations': {
        if (!position) throw new Error(`${request.operation} requires 1-based line and column`)
        const method = request.operation === 'definition'
          ? 'textDocument/definition'
          : 'textDocument/implementation'
        const raw = await session.rpc.sendRequest<LspLocation | LspLocation[] | LspLocationLink[] | null>(
          method,
          { textDocument: { uri: docState.uri }, position },
          { timeoutMs, signal: request.signal },
        )
        locations.push(...this.normalizeLocations(workspaceRoot, boundary, canonicalTarget, raw, issues))
        break
      }

      case 'references': {
        if (!position) throw new Error('references requires 1-based line and column')
        const raw = await session.rpc.sendRequest<LspLocation[] | null>(
          'textDocument/references',
          {
            textDocument: { uri: docState.uri },
            position,
            context: { includeDeclaration: true },
          },
          { timeoutMs, signal: request.signal },
        )
        locations.push(...this.normalizeLocations(workspaceRoot, boundary, canonicalTarget, raw, issues))
        break
      }

      case 'hover': {
        if (!position) throw new Error('hover requires 1-based line and column')
        const raw = await session.rpc.sendRequest<{ contents?: unknown; range?: LspRange } | null>(
          'textDocument/hover',
          { textDocument: { uri: docState.uri }, position },
          { timeoutMs, signal: request.signal },
        )
        if (raw) {
          hoverText = extractHoverText(raw.contents)
          if (hoverText) {
            const range: LspRange = raw.range ?? {
              start: position,
              end: { line: position.line, character: position.character + 1 },
            }
            const loc = this.makeLocationFromFile(canonicalTarget, range, docState.text, docState.sha256)
            locations.push({
              ...loc,
              hoverText,
              preview: hoverText.slice(0, 2_000),
              message: hoverText.slice(0, 2_000),
            })
          }
        }
        break
      }

      case 'documentSymbols': {
        const raw = await session.rpc.sendRequest<Array<LspDocumentSymbol | LspSymbolInformation> | null>(
          'textDocument/documentSymbol',
          { textDocument: { uri: docState.uri } },
          { timeoutMs, signal: request.signal },
        )
        const extracted = this.normalizeDocumentSymbols(
          workspaceRoot,
          boundary,
          canonicalTarget,
          docState.text,
          docState.sha256,
          raw ?? [],
          issues,
        )
        symbols = extracted.symbols
        locations.push(...extracted.locations)
        break
      }

      case 'workspaceSymbols': {
        const raw = await session.rpc.sendRequest<LspSymbolInformation[] | null>(
          'workspace/symbol',
          { query: request.query ?? '' },
          { timeoutMs, signal: request.signal },
        )
        for (const item of raw ?? []) {
          if (!item?.location?.uri) continue
          const mapped = this.mapSingleLspLocation(workspaceRoot, boundary, canonicalTarget, item.location, issues)
          if (mapped) {
            const kindName = LSP_SYMBOL_KIND_NAMES[item.kind] ?? 'symbol'
            locations.push({
              ...mapped,
              name: item.name,
              symbolKind: kindName,
              preview: `${kindName} ${item.name}${item.containerName ? ` (in ${item.containerName})` : ''} — ${mapped.preview}`.slice(0, 1_000),
            })
          }
        }
        break
      }

      case 'diagnostics': {
        const diagnostics = await this.collectUriDiagnostics(
          session,
          docState.uri,
          docState.version,
          didSendSync,
          beforeSyncTs,
          Math.min(timeoutMs, 1_500),
        )
        this.touchSession(session)
        locations.push(
          ...this.mapDiagnosticsToLocations(
            workspaceRoot,
            boundary,
            canonicalTarget,
            docState.text,
            docState.sha256,
            diagnostics,
          ),
        )
        break
      }
    }

    const offset = request.offset ?? 0
    const limit = request.limit ?? 100
    const selected = locations.slice(offset, offset + limit)
    const nextOffset = offset + selected.length < locations.length ? offset + selected.length : undefined

    const externalCount = selected.filter(loc => loc.externalDeclaration).length
    const originLabel = relative(workspaceRoot, canonicalTarget) || basenameFromPath(canonicalTarget)
    const externalNote = externalCount > 0
      ? ` ${externalCount} external declaration location(s) referenced from ${originLabel}.`
      : ''

    return {
      status: 'semantic',
      language: lang,
      serverLabel: session.spec.label,
      ...(session.serverVersion ? { serverVersion: session.serverVersion } : {}),
      locations: selected,
      ...(symbols ? { symbols } : {}),
      ...(hoverText !== undefined ? { hoverText } : {}),
      sourceVersion: docState.sha256,
      total: locations.length,
      truncated: nextOffset !== undefined || issues.length > 0,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      issues,
      warning: `LSP semantic analysis via ${session.spec.label}${session.serverVersion ? ` (${session.serverVersion})` : ''}.${externalNote}${issues.length > 0 ? ` Issues: ${issues.join('; ')}.` : ''}`,
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    const active = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.allSettled(active.map(session => this.disposeSession(session, true)))
    this.shuttingDown = false
  }

  private async getOrStartSession(
    workspaceRoot: string,
    language: PolyglotLspLanguage,
    spec: ResolvedLspServerSpec,
  ): Promise<ActiveLspSession> {
    const key = `${workspaceRoot}::${language}`
    const existing = this.sessions.get(key)
    if (existing && !existing.disposed && !existing.rpc.isClosed) {
      return existing
    }
    if (existing) {
      this.sessions.delete(key)
      await this.disposeSession(existing, false).catch(() => undefined)
    }

    const inflight = this.startingSessions.get(key)
    if (inflight) return inflight

    const startPromise = this.spawnAndInitializeSession(key, workspaceRoot, language, spec)
    this.startingSessions.set(key, startPromise)
    try {
      const session = await startPromise
      this.sessions.set(key, session)
      return session
    } finally {
      this.startingSessions.delete(key)
    }
  }

  private async spawnAndInitializeSession(
    key: string,
    workspaceRoot: string,
    language: PolyglotLspLanguage,
    spec: ResolvedLspServerSpec,
  ): Promise<ActiveLspSession> {
    const cacheDir = mkdtempSync(join(tmpdir(), `fluxos-lsp-${language}-`))
    const cacheEnvOverrides: Record<string, string> = {
      TMPDIR: cacheDir,
      TMP: cacheDir,
      TEMP: cacheDir,
      XDG_CACHE_HOME: cacheDir,
      ...(this.options.pathEnv ? { PATH: this.options.pathEnv } : {}),
    }

    let spawnExecutable = spec.executable
    let spawnArgs = [...spec.args]
    let spawnCwd = workspaceRoot
    let spawnEnv: NodeJS.ProcessEnv
    let preparedSandbox: PreparedSandboxInvocation | undefined

    const sandboxManager = this.options.sandboxManager
    const wantsSandbox = this.options.useSandbox === true || (sandboxManager !== undefined && this.options.useSandbox !== false)

    if (wantsSandbox) {
      const manager = sandboxManager ?? new SandboxManager()
      const status = manager.getStatus(workspaceRoot)
      if (status.available) {
        const baseCfg = normalizeSandboxConfig(this.options.sandboxConfig ?? DEFAULT_SANDBOX_CONFIG)
        const lspSandboxConfig: SandboxConfig = {
          ...baseCfg,
          enabled: true,
          filesystem: {
            ...baseCfg.filesystem,
            writableRoots: [...baseCfg.filesystem.writableRoots, cacheDir],
          },
          network: {
            ...baseCfg.network,
            mode: 'isolated',
          },
        }
        preparedSandbox = await manager.prepareInvocation({
          executable: spec.executable,
          args: spec.args,
          cwd: workspaceRoot,
          workspaceRoot,
          profile: 'read-only',
          config: lspSandboxConfig,
          env: cacheEnvOverrides,
          commandLabel: `lsp:${spec.label}`,
        })
        spawnExecutable = preparedSandbox.executable
        spawnArgs = preparedSandbox.args
        spawnCwd = preparedSandbox.cwd
        spawnEnv = preparedSandbox.env
      } else {
        spawnEnv = buildSanitizedChildEnv({
          baseEnv: this.options.baseEnv,
          overrides: cacheEnvOverrides,
          scrubVcsTokens: true,
          allowDangerousOverrides: false,
        })
      }
    } else {
      spawnEnv = buildSanitizedChildEnv({
        baseEnv: this.options.baseEnv,
        overrides: cacheEnvOverrides,
        scrubVcsTokens: true,
        allowDangerousOverrides: false,
      })
    }

    const proc = spawn(spawnExecutable, spawnArgs, {
      cwd: spawnCwd,
      env: spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    // Drain stderr continuously so diagnostic logs never block child pipe buffers
    proc.stderr.on('data', () => {})
    proc.stderr.on('error', () => {})

    const terminateProcess = createProcessTerminator(
      proc.pid,
      () => proc.exitCode !== null || proc.signalCode !== null,
    )

    const rpc = new JsonRpcStdioConnection(proc.stdout, proc.stdin, {
      defaultTimeoutMs: this.requestTimeoutMs,
    })

    const session: ActiveLspSession = {
      key,
      workspaceRoot,
      language,
      spec,
      capabilities: {},
      proc,
      rpc,
      terminateProcess,
      preparedSandbox,
      cacheDir,
      openDocs: new Map(),
      diagnosticsByUri: new Map(),
      diagnosticsWaiters: new Map(),
      disposed: false,
    }

    rpc.onNotification<{ uri?: string; version?: number; diagnostics?: LspDiagnostic[] }>(
      'textDocument/publishDiagnostics',
      params => {
        if (!params || typeof params.uri !== 'string' || !Array.isArray(params.diagnostics)) return
        const now = Date.now()
        session.diagnosticsByUri.set(params.uri, {
          uri: params.uri,
          diagnostics: params.diagnostics,
          updatedAt: now,
          version: params.version,
        })
        const waiters = session.diagnosticsWaiters.get(params.uri)
        if (waiters) {
          for (const waiter of [...waiters]) {
            const versionMatches = params.version === undefined || params.version >= waiter.expectedVersion
            if (now >= waiter.sinceTimestamp && versionMatches) {
              waiters.delete(waiter)
              clearTimeout(waiter.timer)
              waiter.resolve(params.diagnostics)
            }
          }
          if (waiters.size === 0) session.diagnosticsWaiters.delete(params.uri)
        }
      },
    )

    const onUnexpectedExit = () => {
      if (session.disposed) return
      if (this.sessions.get(key) === session) {
        this.sessions.delete(key)
      }
      void this.disposeSession(session, false)
    }

    proc.once('exit', onUnexpectedExit)
    proc.once('error', onUnexpectedExit)
    rpc.onClose(onUnexpectedExit)

    try {
      const rootUri = pathToFileURL(workspaceRoot).href
      const initResult = await rpc.sendRequest<{
        capabilities?: Record<string, unknown>
        serverInfo?: { name?: string; version?: string }
      }>(
        'initialize',
        {
          processId: process.pid,
          rootPath: workspaceRoot,
          rootUri,
          workspaceFolders: [{ uri: rootUri, name: basenameFromPath(workspaceRoot) }],
          capabilities: {
            workspace: {
              workspaceFolders: true,
              configuration: true,
              symbol: { dynamicRegistration: false },
            },
            textDocument: {
              synchronization: {
                dynamicRegistration: false,
                willSave: false,
                willSaveWaitUntil: false,
                didSave: true,
              },
              definition: { dynamicRegistration: false, linkSupport: true },
              references: { dynamicRegistration: false },
              implementation: { dynamicRegistration: false, linkSupport: true },
              hover: {
                dynamicRegistration: false,
                contentFormat: ['markdown', 'plaintext'],
              },
              documentSymbol: {
                dynamicRegistration: false,
                hierarchicalDocumentSymbolSupport: true,
              },
              publishDiagnostics: {
                relatedInformation: true,
                versionSupport: true,
              },
              diagnostic: {
                dynamicRegistration: false,
              },
            },
          },
        },
        { timeoutMs: this.initializeTimeoutMs },
      )

      session.capabilities = initResult?.capabilities ?? {}
      if (initResult?.serverInfo?.version) {
        session.serverVersion = initResult.serverInfo.version
      }
      rpc.sendNotification('initialized', {})
      this.touchSession(session)
      return session
    } catch (error) {
      await this.disposeSession(session, false)
      throw error
    }
  }

  private touchSession(session: ActiveLspSession): void {
    if (session.disposed) return
    if (session.idleTimer) {
      clearTimeout(session.idleTimer)
    }
    session.idleTimer = setTimeout(() => {
      if (this.sessions.get(session.key) === session) {
        this.sessions.delete(session.key)
      }
      void this.disposeSession(session, true)
    }, this.idleTtlMs)
    session.idleTimer.unref?.()
  }

  private async disposeSession(session: ActiveLspSession, graceful: boolean): Promise<void> {
    if (session.disposed) return
    session.disposed = true
    if (session.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = undefined
    }

    for (const waiters of session.diagnosticsWaiters.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer)
        waiter.resolve([])
      }
    }
    session.diagnosticsWaiters.clear()

    if (graceful && !session.rpc.isClosed) {
      await session.rpc.shutdown(600).catch(() => undefined)
    } else {
      session.rpc.close()
    }

    try {
      await session.terminateProcess()
    } catch {
      try {
        session.proc.kill('SIGKILL')
      } catch {
        // Ignore
      }
    }

    if (session.preparedSandbox) {
      await session.preparedSandbox.finalize({
        exitCode: session.proc.exitCode,
        exitSignal: session.proc.signalCode,
      }).catch(() => undefined)
    }

    try {
      rmSync(session.cacheDir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup race
    }
  }

  private syncDocument(
    session: ActiveLspSession,
    canonicalPath: string,
  ): { state: OpenDocumentState; didSendSync: boolean } | null {
    let rawBytes: Buffer
    try {
      rawBytes = readFileSync(canonicalPath)
    } catch {
      return null
    }
    const text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(rawBytes)
    const sha256 = sha256Hex(rawBytes)
    const uri = pathToFileURL(canonicalPath).href
    const existing = session.openDocs.get(canonicalPath)

    if (!existing) {
      const languageId = languageIdForPath(canonicalPath, session.language)
      const created: OpenDocumentState = { uri, version: 1, sha256, languageId, text }
      session.openDocs.set(canonicalPath, created)
      session.rpc.sendNotification('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId,
          version: 1,
          text,
        },
      })
      return { state: created, didSendSync: true }
    }

    if (existing.sha256 !== sha256) {
      existing.version += 1
      existing.sha256 = sha256
      existing.text = text
      session.rpc.sendNotification('textDocument/didChange', {
        textDocument: { uri, version: existing.version },
        contentChanges: [{ text }],
      })
      return { state: existing, didSendSync: true }
    }
    return { state: existing, didSendSync: false }
  }

  private async collectUriDiagnostics(
    session: ActiveLspSession,
    uri: string,
    expectedVersion: number,
    didSendSync: boolean,
    sinceTimestamp: number,
    waitBudgetMs: number,
  ): Promise<LspDiagnostic[]> {
    // Prefer LSP 3.17 pull diagnostics when advertised by server capabilities
    if (session.capabilities.diagnosticProvider) {
      try {
        const pull = await session.rpc.sendRequest<{ items?: LspDiagnostic[] } | null>(
          'textDocument/diagnostic',
          { textDocument: { uri } },
          { timeoutMs: waitBudgetMs },
        )
        if (pull && Array.isArray(pull.items)) {
          return pull.items
        }
      } catch {
        // Fall through to push publishDiagnostics cache/waiter
      }
    }

    const cached = session.diagnosticsByUri.get(uri)
    if (cached) {
      if (!didSendSync && (cached.version === undefined || cached.version >= expectedVersion)) {
        return cached.diagnostics
      }
      if (cached.version !== undefined && cached.version >= expectedVersion) {
        return cached.diagnostics
      }
      if (cached.version === undefined && cached.updatedAt >= sinceTimestamp) {
        return cached.diagnostics
      }
    }

    return new Promise<LspDiagnostic[]>(resolveWait => {
      let set = session.diagnosticsWaiters.get(uri)
      if (!set) {
        set = new Set()
        session.diagnosticsWaiters.set(uri, set)
      }
      const waiter: DiagnosticsWaiter = {
        sinceTimestamp,
        expectedVersion,
        resolve: resolveWait,
        timer: setTimeout(() => {
          set?.delete(waiter)
          if (set && set.size === 0) session.diagnosticsWaiters.delete(uri)
          resolveWait(session.diagnosticsByUri.get(uri)?.diagnostics ?? [])
        }, Math.max(15, waitBudgetMs)),
      }
      waiter.timer.unref?.()
      set.add(waiter)
    })
  }

  private normalizeLocations(
    workspaceRoot: string,
    boundary: CapabilityBoundary,
    originFile: string,
    raw: LspLocation | LspLocation[] | LspLocationLink[] | null,
    issues: string[],
  ): ExtendedCodeLocation[] {
    if (!raw) return []
    const items = Array.isArray(raw) ? raw : [raw]
    const results: ExtendedCodeLocation[] = []

    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      if ('targetUri' in item) {
        const link = item as LspLocationLink
        const loc: LspLocation = {
          uri: link.targetUri,
          range: link.targetSelectionRange ?? link.targetRange,
        }
        const mapped = this.mapSingleLspLocation(workspaceRoot, boundary, originFile, loc, issues)
        if (mapped) results.push(mapped)
      } else if ('uri' in item) {
        const mapped = this.mapSingleLspLocation(workspaceRoot, boundary, originFile, item as LspLocation, issues)
        if (mapped) results.push(mapped)
      }
    }

    return results
  }

  private mapSingleLspLocation(
    workspaceRoot: string,
    boundary: CapabilityBoundary,
    originFile: string,
    loc: LspLocation,
    issues: string[],
  ): ExtendedCodeLocation | null {
    const rawPath = safeUriToPath(loc.uri)
    if (!rawPath) return null

    let canonical: string
    let outsideWorkspace = false
    try {
      canonical = boundary.resolvePath(rawPath, 'read')
    } catch {
      // Check if it's a read-allowed external stdlib file vs denied secret path:
      // Never read outside CapabilityBoundary in read-only/workspace-write; instead record
      // externalDeclaration metadata safely if not inside a sensitive home dot-directory.
      const rawNormalizedLower = rawPath.replace(/\\/g, '/').toLowerCase()
      if (
        rawNormalizedLower.includes('/.ssh/') ||
        rawNormalizedLower.includes('/.aws/') ||
        rawNormalizedLower.includes('/.gnupg/') ||
        rawNormalizedLower.includes('/.kube/') ||
        rawNormalizedLower.includes('.env')
      ) {
        issues.push('denied_external_location_omitted')
        return null
      }
      try {
        const full = realpathSync.native(rawPath)
        const lower = full.replace(/\\/g, '/').toLowerCase()
        if (
          lower.includes('/.ssh/') ||
          lower.includes('/.aws/') ||
          lower.includes('/.gnupg/') ||
          lower.includes('/.kube/') ||
          lower.includes('.env')
        ) {
          issues.push('denied_external_location_omitted')
          return null
        }
        canonical = full
        outsideWorkspace = true
      } catch {
        issues.push('unavailable_location')
        return null
      }
    }

    const externalDecl = outsideWorkspace || isExternalDeclarationPath(workspaceRoot, canonical)
    const originRel = relative(workspaceRoot, originFile) || basenameFromPath(originFile)

    if (outsideWorkspace) {
      issues.push('external_stdlib_declaration')
      const startLine = Math.max(1, (loc.range?.start?.line ?? 0) + 1)
      const startCol = Math.max(1, (loc.range?.start?.character ?? 0) + 1)
      const endLine = Math.max(startLine, (loc.range?.end?.line ?? 0) + 1)
      const endCol = Math.max(startCol + 1, (loc.range?.end?.character ?? 0) + 1)
      return {
        path: canonical,
        line: startLine,
        column: startCol,
        endLine,
        endColumn: endCol,
        sourceVersion: sha256Hex(canonical),
        preview: `[External declaration outside workspace: ${basenameFromPath(canonical)}:${startLine}]`,
        externalDeclaration: true,
        editableWorkspaceHint: formatExternalDeclarationHint(originRel),
      }
    }

    let text = ''
    let version = ''
    try {
      const bytes = readFileSync(canonical)
      text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(bytes)
      version = sha256Hex(bytes)
    } catch {
      issues.push('unavailable_location')
      return null
    }

    const baseLoc = this.makeLocationFromFile(canonical, loc.range, text, version)
    if (externalDecl) {
      return {
        ...baseLoc,
        externalDeclaration: true,
        editableWorkspaceHint: formatExternalDeclarationHint(originRel),
      }
    }
    return baseLoc
  }

  private makeLocationFromFile(
    canonicalPath: string,
    range: LspRange | undefined,
    text: string,
    sourceVersion: string,
  ): ExtendedCodeLocation {
    const lines = text.split(/\r\n|\r|\n/)
    const totalLines = Math.max(1, lines.length)
    const line = Math.max(1, Math.min(totalLines, (range?.start?.line ?? 0) + 1))
    const column = Math.max(1, (range?.start?.character ?? 0) + 1)
    const endLine = Math.max(line, Math.min(totalLines, (range?.end?.line ?? line - 1) + 1))
    const rawEndCol = (range?.end?.character ?? column) + 1
    const endColumn = endLine === line ? Math.max(column + 1, rawEndCol) : Math.max(1, rawEndCol)
    const preview = (lines[line - 1] ?? '').slice(0, 1_000)

    return {
      path: canonicalPath,
      line,
      column,
      endLine,
      endColumn,
      sourceVersion,
      preview,
    }
  }

  private normalizeDocumentSymbols(
    workspaceRoot: string,
    boundary: CapabilityBoundary,
    canonicalTarget: string,
    sourceText: string,
    sourceVersion: string,
    items: Array<LspDocumentSymbol | LspSymbolInformation>,
    issues: string[],
  ): { symbols: LspSymbolOutline[]; locations: ExtendedCodeLocation[] } {
    const symbols: LspSymbolOutline[] = []
    const locations: ExtendedCodeLocation[] = []

    const visitDocSymbol = (sym: LspDocumentSymbol, containerName?: string): LspSymbolOutline => {
      const kindName = LSP_SYMBOL_KIND_NAMES[sym.kind] ?? 'symbol'
      const selLoc = this.makeLocationFromFile(canonicalTarget, sym.selectionRange ?? sym.range, sourceText, sourceVersion)
      const fullLoc = this.makeLocationFromFile(canonicalTarget, sym.range, sourceText, sourceVersion)
      const outline: LspSymbolOutline = {
        name: sym.name,
        kind: kindName,
        ...(sym.detail ? { detail: sym.detail } : {}),
        path: canonicalTarget,
        line: selLoc.line,
        column: selLoc.column,
        endLine: fullLoc.endLine,
        endColumn: fullLoc.endColumn,
        ...(containerName ? { containerName } : {}),
      }
      locations.push({
        ...selLoc,
        endLine: fullLoc.endLine,
        endColumn: fullLoc.endColumn,
        name: sym.name,
        symbolKind: kindName,
        ...(sym.detail ? { detail: sym.detail } : {}),
        preview: `${kindName} ${sym.name}${sym.detail ? `: ${sym.detail}` : ''} [L${fullLoc.line}-L${fullLoc.endLine}] — ${selLoc.preview}`.slice(0, 1_000),
      })
      if (Array.isArray(sym.children) && sym.children.length > 0) {
        outline.children = sym.children.map(child => visitDocSymbol(child, sym.name))
      }
      return outline
    }

    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      if ('selectionRange' in item || ('range' in item && !('location' in item))) {
        symbols.push(visitDocSymbol(item as LspDocumentSymbol))
      } else if ('location' in item) {
        const info = item as LspSymbolInformation
        const mapped = this.mapSingleLspLocation(workspaceRoot, boundary, canonicalTarget, info.location, issues)
        if (mapped) {
          const kindName = LSP_SYMBOL_KIND_NAMES[info.kind] ?? 'symbol'
          symbols.push({
            name: info.name,
            kind: kindName,
            path: mapped.path,
            line: mapped.line,
            column: mapped.column,
            endLine: mapped.endLine,
            endColumn: mapped.endColumn,
            ...(info.containerName ? { containerName: info.containerName } : {}),
          })
          locations.push({
            ...mapped,
            name: info.name,
            symbolKind: kindName,
            preview: `${kindName} ${info.name}${info.containerName ? ` (in ${info.containerName})` : ''} [L${mapped.line}-L${mapped.endLine}] — ${mapped.preview}`.slice(0, 1_000),
          })
        }
      }
    }

    return { symbols, locations }
  }

  private mapDiagnosticsToLocations(
    _workspaceRoot: string,
    _boundary: CapabilityBoundary,
    canonicalTarget: string,
    sourceText: string,
    sourceVersion: string,
    diagnostics: readonly LspDiagnostic[],
  ): ExtendedCodeLocation[] {
    const out: ExtendedCodeLocation[] = []
    for (const diag of diagnostics) {
      if (!diag || typeof diag.message !== 'string') continue
      const base = this.makeLocationFromFile(canonicalTarget, diag.range, sourceText, sourceVersion)
      const numericCode = typeof diag.code === 'number'
        ? diag.code
        : typeof diag.code === 'string' && /^\d+$/.test(diag.code)
          ? Number(diag.code)
          : 1000
      out.push({
        ...base,
        code: numericCode,
        ...(diag.code !== undefined ? { rawCode: diag.code } : {}),
        category: normalizeLspDiagnosticCategory(diag.severity),
        message: diag.source ? `[${diag.source}${diag.code !== undefined ? `:${diag.code}` : ''}] ${diag.message}` : diag.message,
      })
    }
    return out
  }
}

function basenameFromPath(p: string): string {
  const normalized = p.replace(/[\\/]+$/, '')
  const idx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}
