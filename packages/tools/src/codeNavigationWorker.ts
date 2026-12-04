import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, realpathSync, statSync, type Stats } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { Minimatch } from 'minimatch'
import ts from 'typescript'
import type { CodeLocation, CodeNavigationRequest, CodeNavigationResult, Result } from '@fluxos/contracts/toolExecutor'

type WorkerNavigationOperation =
  | CodeNavigationRequest['operation']
  | 'hover'
  | 'documentSymbols'
  | 'workspaceSymbols'
  | 'implementations'

interface WorkerSymbolOutline {
  name: string
  kind: string
  detail?: string
  path: string
  line: number
  column: number
  endLine: number
  endColumn: number
  containerName?: string
  children?: WorkerSymbolOutline[]
}

interface WorkerCodeLocation extends CodeLocation {
  symbolKind?: string
  detail?: string
  hoverText?: string
  externalDeclaration?: boolean
  editableWorkspaceHint?: string
}

interface WorkerNavigationRequest extends Omit<CodeNavigationRequest, 'operation'> {
  operation: WorkerNavigationOperation
  query?: string
}

interface WorkerNavigationResult extends Omit<CodeNavigationResult, 'operation' | 'locations'> {
  operation: WorkerNavigationOperation
  locations: WorkerCodeLocation[]
  symbols?: WorkerSymbolOutline[]
  hoverText?: string
}

class NavigationError extends Error {
  readonly kind: 'validation' | 'environment' | 'permission'
  constructor(message: string, kind: 'validation' | 'environment' | 'permission') {
    super(message)
    this.kind = kind
  }
}
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const contained = (root: string, path: string) => { const rel = relative(root, path); return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) }
const signature = (stat: Stats) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
const extensions = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const internalDirectories = new Set(['.git', '.hg', '.svn', '.fluxagent'])
const require = createRequire(import.meta.url)
const { formatExternalDeclarationHint, maskCommentsAndStringsByLanguage } = (
  import.meta.url.endsWith('.ts')
    ? require('./polyglot/commentStringMasker.ts')
    : require('./polyglot/commentStringMasker.js')
) as typeof import('./polyglot/commentStringMasker')

interface Source { text: string; version: string; signature: string; size: number }

const MAX_PROJECT_FILES = 12_000
const MAX_DIRECTORY_ENTRIES = 150_000
const MAX_FILE_READ_BYTES = 2 * 1024 * 1024
const MAX_TOTAL_READ_BYTES = 64 * 1024 * 1024
const MAX_CACHED_FILES = 12_000
const MAX_CACHED_BYTES = 64 * 1024 * 1024
const MAX_CACHED_SERVICES = 4
const LARGE_PROJECT_LAZY_ROOT_THRESHOLD = 128
const fileContentCache = new Map<string, Source>()
let fileContentCacheBytes = 0
const sharedDocumentRegistry = ts.createDocumentRegistry(ts.sys.useCaseSensitiveFileNames)

interface CachedLanguageServiceEntry {
  key: string
  service: ts.LanguageService
  options: ts.CompilerOptions
  files: string[]
  fullProjectLoaded: boolean
  sources: ProjectSources
  currentDir: string
}
const serviceCache = new Map<string, CachedLanguageServiceEntry>()

function obtainLanguageService(
  key: string,
  options: ts.CompilerOptions,
  allProjectFiles: string[],
  targetFile: string,
  requireAllRoots: boolean,
  sources: ProjectSources,
  currentDir: string,
): ts.LanguageService {
  const existing = serviceCache.get(key)
  const useLazyRoots =
    !requireAllRoots &&
    allProjectFiles.length > LARGE_PROJECT_LAZY_ROOT_THRESHOLD &&
    !existing?.fullProjectLoaded
  let activeFiles: string[]
  if (useLazyRoots) {
    const projectSet = new Set(allProjectFiles)
    const seeded = new Set<string>(
      existing
        ? existing.files.filter(f => projectSet.has(f))
        : allProjectFiles.filter(f => f.endsWith('.d.ts')),
    )
    seeded.add(targetFile)
    activeFiles = [...seeded].sort()
  } else {
    activeFiles = allProjectFiles
  }

  if (existing) {
    existing.options = options
    existing.files = activeFiles
    existing.fullProjectLoaded = !useLazyRoots
    existing.sources = sources
    existing.currentDir = currentDir
    serviceCache.delete(key)
    serviceCache.set(key, existing)
    return existing.service
  }
  if (serviceCache.size >= MAX_CACHED_SERVICES) {
    const oldestKey = serviceCache.keys().next().value!
    const oldest = serviceCache.get(oldestKey)
    serviceCache.delete(oldestKey)
    oldest?.service.dispose()
  }
  const entry: CachedLanguageServiceEntry = {
    key,
    options,
    files: activeFiles,
    fullProjectLoaded: !useLazyRoots,
    sources,
    currentDir,
    service: null as unknown as ts.LanguageService,
  }
  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => entry.options,
    getScriptFileNames: () => entry.files,
    getScriptVersion: file => entry.sources.scriptVersion(file),
    getScriptSnapshot: file => {
      const text = entry.sources.readFile(file)
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text)
    },
    getCurrentDirectory: () => entry.currentDir,
    getDefaultLibFileName: settings => ts.getDefaultLibFilePath(settings),
    fileExists: path => entry.sources.fileExists(path),
    readFile: path => entry.sources.readFile(path),
    readDirectory: (path, ext, exc, inc, depth) => entry.sources.readDirectory(path, ext, exc, inc, depth),
    directoryExists: path => entry.sources.directoryExists(path),
    getDirectories: path => entry.sources.directories(path),
    realpath: path => entry.sources.path(path, true) ?? path,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
  }
  entry.service = ts.createLanguageService(host, sharedDocumentRegistry)
  serviceCache.set(key, entry)
  return entry.service
}

/** All compiler filesystem callbacks pass through this finite, canonical workspace. */
class ProjectSources {
  readonly sources = new Map<string, Source>()
  readonly issues = new Set<string>()
  readonly libRoot = realpathSync.native(dirname(require.resolve('typescript')))
  readonly root: string
  private bytes = 0
  private directoryEntries = 0
  constructor(root: string) {
    this.root = root
  }

  path(input: string, libraryDirectory = false): string | undefined {
    const full = resolve(input)
    const library = contained(this.libRoot, full) && (libraryDirectory || /^lib(?:\..+)?\.d\.ts$/.test(basename(full)))
    if (!contained(this.root, full) && !library) return undefined
    if (contained(this.root, full) && relative(this.root, full).split(sep).some(part => internalDirectories.has(part) || part.toLowerCase().startsWith('.env'))) return undefined
    try {
      const canonical = realpathSync.native(full)
      if (contained(this.root, canonical) || (library && contained(this.libRoot, canonical))) return canonical
      this.issues.add('dependency_outside_workspace')
    } catch { /* A missing module candidate is an ordinary resolution miss. */ }
    return undefined
  }

  fileExists = (path: string): boolean => { const canonical = this.path(path); return !!canonical && statSync(canonical).isFile() }
  directoryExists = (path: string): boolean => { const canonical = this.path(path, true); return !!canonical && statSync(canonical).isDirectory() }

  scriptVersion = (input: string): string => {
    const canonical = this.path(input)
    if (!canonical) return '0'
    const loaded = this.sources.get(canonical)
    if (loaded) return loaded.signature
    try {
      const st = statSync(canonical)
      return st.isFile() ? signature(st) : '0'
    } catch {
      return '0'
    }
  }

  sourceVersion = (canonicalPath: string): string => {
    const loaded = this.sources.get(canonicalPath)
    if (loaded) return loaded.version
    this.readFile(canonicalPath)
    return this.sources.get(canonicalPath)?.version ?? '0'
  }

  readFile = (path: string): string | undefined => {
    const canonical = this.path(path)
    if (!canonical) return undefined
    const existing = this.sources.get(canonical)
    if (existing) return existing.text
    let fd: number | undefined
    try {
      fd = openSync(canonical, 'r')
      const before = fstatSync(fd)
      if (!before.isFile()) return undefined
      if (before.size > MAX_FILE_READ_BYTES || this.bytes + before.size > MAX_TOTAL_READ_BYTES || this.sources.size >= MAX_PROJECT_FILES) {
        throw new NavigationError(`Project source budget exceeded (${MAX_PROJECT_FILES} files, 2 MiB/file, 64 MiB total); narrow the project`, 'environment')
      }
      const beforeSig = signature(before)
      const warm = fileContentCache.get(canonical)
      if (warm && warm.signature === beforeSig && this.path(path) === canonical && signature(statSync(canonical)) === beforeSig) {
        fileContentCache.delete(canonical)
        fileContentCache.set(canonical, warm)
        this.bytes += warm.size
        this.sources.set(canonical, warm)
        return warm.text
      }
      const bytes = readFileSync(fd)
      if (bytes.length !== before.size || beforeSig !== signature(fstatSync(fd)) || this.path(path) !== canonical || beforeSig !== signature(statSync(canonical))) {
        throw new NavigationError('Source changed while it was read; retry the query', 'environment')
      }
      // Preserve BOM and reject undecodable data rather than inventing character positions.
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      const record: Source = { text, version: hash(bytes), signature: beforeSig, size: bytes.length }
      this.bytes += bytes.length
      this.sources.set(canonical, record)
      const existingCached = fileContentCache.get(canonical)
      if (existingCached) {
        fileContentCacheBytes = Math.max(0, fileContentCacheBytes - existingCached.size)
        fileContentCache.delete(canonical)
      }
      while (
        fileContentCache.size > 0 &&
        (fileContentCache.size >= MAX_CACHED_FILES || fileContentCacheBytes + record.size > MAX_CACHED_BYTES)
      ) {
        const oldestKey = fileContentCache.keys().next().value!
        const oldest = fileContentCache.get(oldestKey)
        fileContentCache.delete(oldestKey)
        if (oldest) fileContentCacheBytes = Math.max(0, fileContentCacheBytes - oldest.size)
      }
      if (record.size <= MAX_CACHED_BYTES) {
        fileContentCache.set(canonical, record)
        fileContentCacheBytes += record.size
      }
      return text
    } finally { if (fd !== undefined) closeSync(fd) }
  }

  directories = (input: string): string[] => {
    const path = this.path(input, true)
    if (!path) return []
    return readdirSync(path, { withFileTypes: true }).filter(item => item.isDirectory() && !internalDirectories.has(item.name)).map(item => item.name)
  }

  readDirectory = (input: string, supported?: readonly string[], excludes?: readonly string[], includes?: readonly string[], depth?: number): string[] => {
    const start = this.path(input, true)
    if (!start || !contained(this.root, start)) return []
    const glob = (pattern: string) => {
      const normalized = relative(start, resolve(start, pattern)).replace(/\\/g, '/')
      const matcher = new Minimatch(normalized, { dot: true, nocase: !ts.sys.useCaseSensitiveFileNames })
      return (path: string) => matcher.match(path) || matcher.match(`${path}/`) || (!matcher.hasMagic() && path.startsWith(`${normalized}/`))
    }
    const includePatterns = includes?.length ? includes : ['**/*']
    const include = includePatterns.map(glob)
    const exclude = (excludes ?? []).map(glob)
    const files: string[] = []
    const visit = (directory: string, level: number) => {
      for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
        if (++this.directoryEntries > MAX_DIRECTORY_ENTRIES) throw new NavigationError(`Project inventory exceeds ${MAX_DIRECTORY_ENTRIES} entries; narrow the project`, 'environment')
        const full = join(directory, entry.name); const rel = relative(start, full).replace(/\\/g, '/')
        if (internalDirectories.has(entry.name) || entry.name.toLowerCase().startsWith('.env') || exclude.some(match => match(rel))) continue
        // Dependencies are resolved on demand, not treated as project root scripts.
        if (entry.isDirectory()) {
          if (entry.name !== 'node_modules' && (depth === undefined || level < depth)) visit(full, level + 1)
        } else if (entry.isFile() && (!supported || supported.some(extension => full.endsWith(extension))) && include.some(match => match(rel))) {
          files.push(full)
          if (files.length > MAX_PROJECT_FILES) throw new NavigationError(`Project inventory exceeds ${MAX_PROJECT_FILES} scripts; narrow the project`, 'environment')
        } else if (entry.isSymbolicLink()) this.issues.add('symlink_roots_excluded')
      }
    }
    // TS configs can explicitly include siblings (for example ../shared/**/*.ts).
    // Visit their literal base as well; never expand a root outside the workspace.
    const bases = new Set([start])
    for (const pattern of includePatterns) {
      const parts = pattern.replace(/\\/g, '/').split('/')
      const magic = parts.findIndex(part => /[*?\[\]{}]/.test(part))
      let base = resolve(start, ...(magic < 0 ? parts : parts.slice(0, magic)))
      if (!contained(this.root, base)) throw new NavigationError('Project include escapes the workspace', 'permission')
      const canonical = this.path(base, true)
      if (!canonical) continue
      base = statSync(canonical).isDirectory() ? canonical : dirname(canonical)
      bases.add(base)
    }
    for (const base of [...bases].filter(path => ![...bases].some(other => other !== path && contained(other, path)))) visit(base, 0)
    return files
  }

  verify(): void {
    for (const [path, source] of this.sources) {
      if (this.path(path) !== path || !existsSync(path) || signature(statSync(path)) !== source.signature) throw new NavigationError('Project changed during analysis; rerun to refresh locations', 'environment')
    }
  }
}

const STRUCTURAL_EXT_TO_LANG: Record<string, Exclude<CodeNavigationResult['language'], 'typescript' | 'javascript' | 'unsupported'>> = {
  '.py': 'python',
  '.pyi': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.c': 'cpp',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.h': 'cpp',
  '.hh': 'cpp',
  '.hpp': 'cpp',
  '.hxx': 'cpp',
  '.cs': 'csharp',
  '.swift': 'swift',
}

const LANG_EXTENSIONS: Record<Exclude<CodeNavigationResult['language'], 'typescript' | 'javascript' | 'unsupported'>, string[]> = {
  python: ['.py', '.pyi'],
  rust: ['.rs'],
  go: ['.go'],
  java: ['.java'],
  cpp: ['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx'],
  csharp: ['.cs'],
  swift: ['.swift'],
}

function language(path: string): CodeNavigationResult['language'] {
  const extension = extname(path).toLowerCase()
  if (extensions.has(extension)) {
    return /\.[cm]?jsx?$/.test(extension) ? 'javascript' : 'typescript'
  }
  return STRUCTURAL_EXT_TO_LANG[extension] ?? 'unsupported'
}

function maskCommentsAndStrings(
  code: string,
  lang: Exclude<CodeNavigationResult['language'], 'typescript' | 'javascript' | 'unsupported'>,
): string {
  return maskCommentsAndStringsByLanguage(code, lang)
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isStructuralDeclarationLine(
  maskedLine: string,
  symbol: string,
  lang: Exclude<CodeNavigationResult['language'], 'typescript' | 'javascript' | 'unsupported'>,
): { kind: 'definition' | 'import' } | null {
  const esc = escapeRegExp(symbol)
  switch (lang) {
    case 'python': {
      if (new RegExp(`^\\s*(?:async\\s+)?def\\s+${esc}\\b`).test(maskedLine)) return { kind: 'definition' }
      if (new RegExp(`^\\s*class\\s+${esc}\\b`).test(maskedLine)) return { kind: 'definition' }
      if (new RegExp(`^[A-Za-z_0-9\\s]*\\b${esc}\\s*(?::[^=]+)?=(?!=)`).test(maskedLine) && /^\s{0,4}\S/.test(maskedLine)) {
        return { kind: 'definition' }
      }
      if (new RegExp(`^\\s*(?:from\\s+\\S+\\s+)?import\\s+.*\\b${esc}\\b`).test(maskedLine)) return { kind: 'import' }
      return null
    }
    case 'rust': {
      if (new RegExp(`\\b(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+|unsafe\\s+|const\\s+)*(?:fn|struct|enum|trait|type|const|static|mod)\\s+${esc}\\b`).test(maskedLine)) {
        return { kind: 'definition' }
      }
      if (new RegExp(`\\bmacro_rules!\\s+${esc}\\b`).test(maskedLine)) return { kind: 'definition' }
      if (new RegExp(`^\\s*(?:pub\\s+)?use\\s+.*\\b${esc}\\b`).test(maskedLine)) return { kind: 'import' }
      return null
    }
    case 'go': {
      if (new RegExp(`^\\s*(?:func(?:\\s*\\([^)]*\\))?\\s+${esc}\\b|type\\s+${esc}\\b|(?:var|const)\\s+${esc}\\b)`).test(maskedLine)) {
        return { kind: 'definition' }
      }
      return null
    }
    case 'java':
    case 'csharp': {
      if (new RegExp(`\\b(?:class|interface|enum|record|struct)\\s+${esc}\\b`).test(maskedLine)) return { kind: 'definition' }
      if (new RegExp(`^\\s*(?:(?:public|private|protected|internal|static|final|abstract|virtual|override|async|synchronized)\\s+)+[\\w<>\\[\\],?\\s]+\\s+${esc}\\s*[(;=]`).test(maskedLine)) {
        return { kind: 'definition' }
      }
      if (new RegExp(`^\\s*(?:import|using)\\s+.*\\b${esc}\\b`).test(maskedLine)) return { kind: 'import' }
      return null
    }
    case 'cpp': {
      if (new RegExp(`^\\s*#\\s*define\\s+${esc}\\b`).test(maskedLine)) return { kind: 'definition' }
      if (new RegExp(`\\b(?:class|struct|enum|namespace|using)\\s+${esc}\\b`).test(maskedLine)) return { kind: 'definition' }
      if (new RegExp(`^\\s*(?:[\\w:<>~*&]+\\s+)+(?:\\w+::)?${esc}\\s*\\(`).test(maskedLine) && !/^\s*(?:return|if|while|for|switch)\b/.test(maskedLine)) {
        return { kind: 'definition' }
      }
      return null
    }
    case 'swift': {
      if (new RegExp(`\\b(?:func|class|struct|enum|protocol|actor|typealias|let|var)\\s+${esc}\\b`).test(maskedLine)) {
        return { kind: 'definition' }
      }
      return null
    }
  }
}

function collectPythonSyntaxDiagnostics(target: string, sourceText: string, sourceVersion: string, rawLines: string[]): CodeLocation[] {
  try {
    const proc = spawnSync(
      'python3',
      [
        '-I',
        '-c',
        'import ast, json, sys\nsrc = sys.stdin.read()\ntry:\n  ast.parse(src, filename=sys.argv[1])\nexcept SyntaxError as e:\n  print(json.dumps({"line": e.lineno or 1, "col": e.offset or 1, "endLine": getattr(e, "end_lineno", None) or e.lineno or 1, "endCol": getattr(e, "end_offset", None) or ((e.offset or 1) + 1), "msg": e.msg or "SyntaxError"}))',
        target,
      ],
      { input: sourceText, encoding: 'utf8', timeout: 1_500 },
    )
    const out = (proc.stdout || '').trim()
    if (!out) return []
    const parsed = JSON.parse(out) as { line: number; col: number; endLine: number; endCol: number; msg: string }
    const line = Math.max(1, Math.min(rawLines.length || 1, parsed.line))
    const preview = (rawLines[line - 1] ?? '').slice(0, 1000)
    return [{
      path: target,
      line,
      column: Math.max(1, parsed.col),
      endLine: Math.max(line, parsed.endLine),
      endColumn: Math.max(parsed.col + 1, parsed.endCol),
      sourceVersion,
      preview,
      code: 1001,
      category: 'error',
      message: parsed.msg,
    }]
  } catch {
    return []
  }
}

function extractStructuralDocumentSymbols(
  filePath: string,
  sourceText: string,
  sourceVersion: string,
  lang: Exclude<CodeNavigationResult['language'], 'typescript' | 'javascript' | 'unsupported'>,
): { symbols: WorkerSymbolOutline[]; locations: WorkerCodeLocation[] } {
  const rawLines = sourceText.split(/\r\n|\r|\n/)
  const maskedLines = maskCommentsAndStrings(sourceText, lang).split(/\r\n|\r|\n/)
  const symbols: WorkerSymbolOutline[] = []
  const locations: WorkerCodeLocation[] = []

  const patterns: Array<{ kind: string; re: RegExp; nameGroup: number }> =
    lang === 'python'
      ? [
          { kind: 'class', re: /^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)\b/, nameGroup: 1 },
          { kind: 'function', re: /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\b/, nameGroup: 1 },
        ]
      : lang === 'rust'
        ? [
            { kind: 'struct', re: /\b(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_][A-Za-z0-9_]*)\b/, nameGroup: 1 },
            { kind: 'enum', re: /\b(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_][A-Za-z0-9_]*)\b/, nameGroup: 1 },
            { kind: 'trait', re: /\b(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_][A-Za-z0-9_]*)\b/, nameGroup: 1 },
            { kind: 'function', re: /\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+|unsafe\s+|const\s+)*fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/, nameGroup: 1 },
            { kind: 'type', re: /\b(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_][A-Za-z0-9_]*)\b/, nameGroup: 1 },
          ]
        : lang === 'go'
          ? [
              { kind: 'function', re: /^\s*func(?:\s*\([^)]*\))?\s+([A-Za-z_][A-Za-z0-9_]*)\b/, nameGroup: 1 },
              { kind: 'type', re: /^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\b/, nameGroup: 1 },
            ]
          : [
              { kind: 'class', re: /\b(class|struct|interface|enum|namespace|protocol|actor)\s+([A-Za-z_][A-Za-z0-9_]*)\b/, nameGroup: 2 },
            ]

  for (let ln = 0; ln < maskedLines.length; ln += 1) {
    const mLine = maskedLines[ln]!
    for (const pat of patterns) {
      const m = pat.re.exec(mLine)
      if (!m) continue
      const name = m[pat.nameGroup]!
      const colIdx = mLine.indexOf(name, m.index)
      const col = (colIdx >= 0 ? colIdx : m.index) + 1
      const endCol = col + name.length
      const previewLine = (rawLines[ln] ?? '').slice(0, 1000)
      symbols.push({
        name,
        kind: pat.kind,
        path: filePath,
        line: ln + 1,
        column: col,
        endLine: ln + 1,
        endColumn: endCol,
      })
      locations.push({
        path: filePath,
        line: ln + 1,
        column: col,
        endLine: ln + 1,
        endColumn: endCol,
        sourceVersion,
        name,
        symbolKind: pat.kind,
        preview: `${pat.kind} ${name} [L${ln + 1}] — ${previewLine}`.slice(0, 1000),
      })
      break
    }
  }

  return { symbols, locations }
}

function structuralNavigation(
  root: string,
  sources: ProjectSources,
  target: string,
  targetLanguage: Exclude<CodeNavigationResult['language'], 'typescript' | 'javascript' | 'unsupported'>,
  request: WorkerNavigationRequest,
  capturedAt: string,
): WorkerNavigationResult {
  const sourceText = sources.readFile(target)
  if (sourceText === undefined) throw new NavigationError('Source file is unavailable', 'environment')
  const sourceVersion = sources.sources.get(target)!.version
  if (request.sourceVersion && request.sourceVersion !== sourceVersion) {
    throw new NavigationError('source_version changed; rerun without the old version to refresh the position', 'validation')
  }

  if (request.operation === 'hover' || request.operation === 'implementations') {
    return {
      operation: request.operation,
      status: 'unavailable',
      language: targetLanguage,
      path: target,
      workspaceRoot: root,
      locations: [],
      inferredProject: true,
      sourceVersion,
      capturedAt,
      filesAnalyzed: 0,
      total: 0,
      totalIsExact: false,
      truncated: false,
      issues: ['lsp_unavailable'],
      warning: `Semantic ${request.operation} requires a language server for ${targetLanguage}, which is unavailable in structural fallback mode.`,
    }
  }

  const singleFileStructural =
    request.operation === 'documentSymbols' || request.operation === 'diagnostics'
  const supportedExts = LANG_EXTENSIONS[targetLanguage]
  const discovered = singleFileStructural
    ? []
    : sources.readDirectory(
        root,
        supportedExts,
        ['node_modules', 'dist', 'build', 'coverage', 'target', '.venv', 'venv', 'vendor', 'out'],
        ['**/*'],
      )
  const files = [...new Set([target, ...discovered].map(f => sources.path(f)).filter((f): f is string => !!f && contained(root, f)))].sort()

  const rawTargetLines = sourceText.split(/\r\n|\r|\n/)
  const locations: WorkerCodeLocation[] = []
  let symbols: WorkerSymbolOutline[] | undefined

  if (request.operation === 'documentSymbols') {
    const extracted = extractStructuralDocumentSymbols(target, sourceText, sourceVersion, targetLanguage)
    symbols = extracted.symbols
    locations.push(...extracted.locations)
  } else if (request.operation === 'workspaceSymbols') {
    const q = (request.query ?? '').toLowerCase()
    for (const file of files) {
      const fText = sources.readFile(file)
      const fVer = sources.sources.get(file)?.version
      if (fText === undefined || !fVer) continue
      const extracted = extractStructuralDocumentSymbols(file, fText, fVer, targetLanguage)
      for (const loc of extracted.locations) {
        if (!q || (loc.name ?? '').toLowerCase().includes(q)) {
          locations.push(loc)
        }
      }
    }
  } else if (request.operation === 'diagnostics') {
    if (targetLanguage === 'python') {
      locations.push(...collectPythonSyntaxDiagnostics(target, sourceText, sourceVersion, rawTargetLines))
    } else {
      const masked = maskCommentsAndStrings(sourceText, targetLanguage)
      const maskedLines = masked.split(/\r\n|\r|\n/)
      const stack: Array<{ ch: string; line: number; col: number }> = []
      const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
      for (let ln = 0; ln < maskedLines.length; ln += 1) {
        const lText = maskedLines[ln]!
        for (let col = 0; col < lText.length; col += 1) {
          const c = lText[col]!
          if (c === '(' || c === '[' || c === '{') {
            stack.push({ ch: c, line: ln + 1, col: col + 1 })
          } else if (c === ')' || c === ']' || c === '}') {
            const top = stack.pop()
            if (!top || top.ch !== pairs[c]) {
              locations.push({
                path: target,
                line: ln + 1,
                column: col + 1,
                endLine: ln + 1,
                endColumn: col + 2,
                sourceVersion,
                preview: (rawTargetLines[ln] ?? '').slice(0, 1000),
                code: 1002,
                category: 'error',
                message: `Unmatched closing '${c}'`,
              })
              break
            }
          }
        }
      }
      if (locations.length === 0 && stack.length > 0) {
        const unclosed = stack[stack.length - 1]!
        locations.push({
          path: target,
          line: unclosed.line,
          column: unclosed.col,
          endLine: unclosed.line,
          endColumn: unclosed.col + 1,
          sourceVersion,
          preview: (rawTargetLines[unclosed.line - 1] ?? '').slice(0, 1000),
          code: 1003,
          category: 'error',
          message: `Unclosed '${unclosed.ch}'`,
        })
      }
    }
  } else {
    const lineIndex = request.line! - 1
    const columnIndex = request.column! - 1
    if (lineIndex < 0 || lineIndex >= rawTargetLines.length) {
      throw new NavigationError('Line is outside the source file', 'validation')
    }
    const rawLine = rawTargetLines[lineIndex]!
    if (columnIndex > rawLine.length) {
      throw new NavigationError('Column is outside the source line (UTF-16 units)', 'validation')
    }
    if (columnIndex && /[\uDC00-\uDFFF]/.test(rawLine[columnIndex] ?? '') && /[\uD800-\uDBFF]/.test(rawLine[columnIndex - 1]!)) {
      throw new NavigationError('Column splits a UTF-16 surrogate pair', 'validation')
    }

    const maskedTarget = maskCommentsAndStrings(sourceText, targetLanguage)
    const maskedTargetLine = maskedTarget.split(/\r\n|\r|\n/)[lineIndex] ?? ''
    const isIdentChar = (c: string | undefined) => !!c && /[A-Za-z0-9_$]/.test(c)
    let symStart = columnIndex
    if (!isIdentChar(maskedTargetLine[symStart]) && symStart > 0 && isIdentChar(maskedTargetLine[symStart - 1])) {
      symStart -= 1
    }
    if (isIdentChar(maskedTargetLine[symStart])) {
      while (symStart > 0 && isIdentChar(maskedTargetLine[symStart - 1])) symStart -= 1
      let symEnd = symStart
      while (symEnd < maskedTargetLine.length && isIdentChar(maskedTargetLine[symEnd])) symEnd += 1
      const symbol = maskedTargetLine.slice(symStart, symEnd)

      if (/^[A-Za-z_$]/.test(symbol)) {
        const tokenRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(symbol)}(?![A-Za-z0-9_$])`, 'g')
        const primaryDefinitions: CodeLocation[] = []
        const importBindings: CodeLocation[] = []

        for (const file of files) {
          const text = sources.readFile(file)
          const ver = sources.sources.get(file)?.version
          if (text === undefined || !ver) continue
          const fileRawLines = text.split(/\r\n|\r|\n/)
          const fileMaskedLines = maskCommentsAndStrings(text, targetLanguage).split(/\r\n|\r|\n/)

          for (let ln = 0; ln < fileMaskedLines.length; ln += 1) {
            const mLine = fileMaskedLines[ln]!
            if (!mLine.includes(symbol)) continue

            if (request.operation === 'definition') {
              const decl = isStructuralDeclarationLine(mLine, symbol, targetLanguage)
              if (!decl) continue
              tokenRe.lastIndex = 0
              const match = tokenRe.exec(mLine)
              if (!match) continue
              const loc: CodeLocation = {
                path: file,
                line: ln + 1,
                column: match.index + 1,
                endLine: ln + 1,
                endColumn: match.index + 1 + symbol.length,
                sourceVersion: ver,
                preview: (fileRawLines[ln] ?? '').slice(0, 1000),
                name: symbol,
              }
              if (decl.kind === 'definition') primaryDefinitions.push(loc)
              else importBindings.push(loc)
            } else if (request.operation === 'references') {
              tokenRe.lastIndex = 0
              let match: RegExpExecArray | null
              while ((match = tokenRe.exec(mLine)) !== null) {
                const after = mLine.slice(match.index + symbol.length).trimStart()
                const isWriteAccess = /^=(?![=>])/.test(after)
                locations.push({
                  path: file,
                  line: ln + 1,
                  column: match.index + 1,
                  endLine: ln + 1,
                  endColumn: match.index + 1 + symbol.length,
                  sourceVersion: ver,
                  preview: (fileRawLines[ln] ?? '').slice(0, 1000),
                  name: symbol,
                  isWriteAccess,
                })
              }
            }
          }
        }

        if (request.operation === 'definition') {
          locations.push(...(primaryDefinitions.length > 0 ? primaryDefinitions : importBindings))
        }
      }
    }
  }

  sources.verify()
  const projectVersion = hash(JSON.stringify({
    analyzer: `structural:${targetLanguage}:v1`,
    inputs: [...sources.sources].map(([p, rec]) => [p, rec.version]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  }))
  if (request.projectVersion && request.projectVersion !== projectVersion) {
    throw new NavigationError('project_version changed; rerun without the old version to refresh all locations', 'validation')
  }

  const ordered = [...new Map(locations.map(item => [JSON.stringify([item.path, item.line, item.column, item.endLine, item.endColumn, item.code]), item])).values()]
    .sort((a, b) => {
      if (request.operation === 'definition') {
        const aTarget = a.path === target ? 0 : 1
        const bTarget = b.path === target ? 0 : 1
        if (aTarget !== bTarget) return aTarget - bTarget
      }
      return a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || a.column - b.column
    })

  const offset = request.offset ?? 0
  const limit = request.limit ?? 100
  const selected: WorkerCodeLocation[] = []
  let chars = 0
  for (const location of ordered.slice(offset, offset + limit)) {
    const size = JSON.stringify(location).length
    if (selected.length && chars + size > 24_000) break
    selected.push(location)
    chars += size
  }
  const next = offset + selected.length
  const issues = [...sources.issues]
  return {
    operation: request.operation,
    status: 'structural',
    language: targetLanguage,
    path: target,
    workspaceRoot: root,
    locations: selected,
    ...(symbols ? { symbols } : {}),
    inferredProject: true,
    sourceVersion,
    projectVersion,
    capturedAt,
    filesAnalyzed: files.length,
    total: ordered.length,
    totalIsExact: false,
    truncated: next < ordered.length || issues.length > 0,
    ...(next < ordered.length ? { nextOffset: next } : {}),
    issues,
    warning: `Structural ${targetLanguage} analyzer (comment/string-masked AST/declaration index across ${files.length} files, not a full typechecker). Inspect returned previews to confirm overloaded symbols.`,
  }
}

interface DiscoveredWorkspacePackage {
  name: string
  dir: string
  pkgJson: Record<string, unknown>
}

function extractFirstExportTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    for (const key of ['source', 'types', 'import', 'default', 'require']) {
      if (key in obj) {
        const found = extractFirstExportTarget(obj[key])
        if (found) return found
      }
    }
  }
  return undefined
}

function mapDistRelToSrcCandidates(pkgDir: string, relTarget: string): string[] {
  const normalized = relTarget.replace(/^\.\//, '')
  const candidates: string[] = []
  if (/^(?:dist|build|lib|out)\//.test(normalized)) {
    const stem = normalized
      .replace(/^(?:dist|build|lib|out)\//, 'src/')
      .replace(/(?:\.d)?\.(?:[cm]?[jt]sx?)$/, '')
    for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs']) {
      candidates.push(join(pkgDir, `${stem}${ext}`))
    }
  }
  candidates.push(resolve(pkgDir, normalized))
  return candidates
}

function discoverWorkspacePackages(root: string, sources: ProjectSources): DiscoveredWorkspacePackage[] {
  const containerPatterns = new Set<string>(['packages/*', 'apps/*', 'libs/*'])
  const rootPkgPath = sources.path(join(root, 'package.json'))
  if (rootPkgPath) {
    try {
      const raw = readFileSync(rootPkgPath, 'utf8')
      const parsed = JSON.parse(raw) as { workspaces?: unknown }
      const wsList = Array.isArray(parsed.workspaces)
        ? parsed.workspaces
        : parsed.workspaces && typeof parsed.workspaces === 'object' && Array.isArray((parsed.workspaces as { packages?: unknown }).packages)
          ? (parsed.workspaces as { packages: unknown[] }).packages
          : []
      for (const entry of wsList) {
        if (typeof entry === 'string' && entry.trim()) {
          containerPatterns.add(entry.trim().replace(/\/+$/, ''))
        }
      }
    } catch {
      // Ignore malformed root package.json
    }
  }

  const candidatePkgDirs = new Set<string>()
  for (const pattern of containerPatterns) {
    const clean = pattern.replace(/\\/g, '/')
    if (clean.endsWith('/*') || clean.endsWith('/**')) {
      const parentRel = clean.replace(/\/\*\*?$/, '')
      const parentAbs = sources.path(resolve(root, parentRel), true)
      if (!parentAbs || !contained(root, parentAbs)) continue
      try {
        for (const dirent of readdirSync(parentAbs, { withFileTypes: true })) {
          if (!dirent.isDirectory() || internalDirectories.has(dirent.name) || dirent.name === 'node_modules') continue
          const child = sources.path(join(parentAbs, dirent.name), true)
          if (child && contained(root, child)) candidatePkgDirs.add(child)
        }
      } catch {
        continue
      }
    } else if (!/[*?[\]{}]/.test(clean)) {
      const exact = sources.path(resolve(root, clean), true)
      if (exact && contained(root, exact)) candidatePkgDirs.add(exact)
    }
  }

  const discovered: DiscoveredWorkspacePackage[] = []
  for (const dir of [...candidatePkgDirs].sort()) {
    const pkgJsonPath = sources.path(join(dir, 'package.json'))
    if (!pkgJsonPath) continue
    try {
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as Record<string, unknown>
      if (typeof pkgJson.name === 'string' && pkgJson.name.trim()) {
        discovered.push({ name: pkgJson.name.trim(), dir, pkgJson })
      }
    } catch {
      continue
    }
  }
  return discovered
}

function augmentWorkspacePackagePaths(
  root: string,
  currentDir: string,
  options: ts.CompilerOptions,
  sources: ProjectSources,
): ts.CompilerOptions {
  const packages = discoverWorkspacePackages(root, sources)
  if (packages.length === 0) return options

  const existingPaths = options.paths ?? {}
  const pathsBase = options.baseUrl ? resolve(currentDir, options.baseUrl) : currentDir
  const toRelPattern = (absTarget: string): string => {
    const rel = relative(pathsBase, absTarget).split(sep).join('/')
    return rel.startsWith('.') ? rel : `./${rel}`
  }

  const nextPaths: ts.MapLike<string[]> = { ...existingPaths }
  let addedAny = false

  for (const pkg of packages) {
    if (!(pkg.name in nextPaths)) {
      const entryCandidates: string[] = []
      const exportsField = pkg.pkgJson.exports
      const dotTarget =
        exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField) && '.' in (exportsField as Record<string, unknown>)
          ? extractFirstExportTarget((exportsField as Record<string, unknown>)['.'])
          : extractFirstExportTarget(exportsField)
      if (dotTarget) {
        entryCandidates.push(...mapDistRelToSrcCandidates(pkg.dir, dotTarget))
      }
      for (const field of ['source', 'types', 'typings', 'module', 'main']) {
        const val = pkg.pkgJson[field]
        if (typeof val === 'string' && val.trim()) {
          entryCandidates.push(...mapDistRelToSrcCandidates(pkg.dir, val.trim()))
        }
      }
      entryCandidates.push(
        join(pkg.dir, 'src', 'index.ts'),
        join(pkg.dir, 'src', 'index.tsx'),
        join(pkg.dir, 'src', 'index.mts'),
        join(pkg.dir, 'index.ts'),
        join(pkg.dir, 'index.tsx'),
      )
      const validEntries = [...new Set(entryCandidates)]
        .filter(candidate => contained(root, candidate) && sources.fileExists(candidate))
        .map(toRelPattern)
      if (validEntries.length > 0) {
        nextPaths[pkg.name] = validEntries
        addedAny = true
      }
    }

    const exportsObj =
      pkg.pkgJson.exports && typeof pkg.pkgJson.exports === 'object' && !Array.isArray(pkg.pkgJson.exports)
        ? (pkg.pkgJson.exports as Record<string, unknown>)
        : undefined
    if (exportsObj) {
      for (const [subKey, subVal] of Object.entries(exportsObj)) {
        if (!subKey.startsWith('./') || subKey === '.' || subKey.includes('*')) continue
        const specKey = `${pkg.name}/${subKey.slice(2)}`
        if (specKey in nextPaths) continue
        const targetRel = extractFirstExportTarget(subVal)
        if (!targetRel) continue
        const validTargets = [...new Set(mapDistRelToSrcCandidates(pkg.dir, targetRel))]
          .filter(candidate => contained(root, candidate) && sources.fileExists(candidate))
          .map(toRelPattern)
        if (validTargets.length > 0) {
          nextPaths[specKey] = validTargets
          addedAny = true
        }
      }
    }

    const wildcardKey = `${pkg.name}/*`
    if (!(wildcardKey in nextPaths)) {
      const wildcardTargets: string[] = []
      if (sources.directoryExists(join(pkg.dir, 'src'))) {
        wildcardTargets.push(toRelPattern(join(pkg.dir, 'src', '*')))
      }
      wildcardTargets.push(toRelPattern(join(pkg.dir, '*')))
      nextPaths[wildcardKey] = wildcardTargets
      addedAny = true
    }
  }

  if (!addedAny) return options
  const augmented: ts.CompilerOptions & { pathsBasePath?: string } = {
    ...options,
    paths: nextPaths,
  }
  if (!augmented.baseUrl && !augmented.pathsBasePath) {
    augmented.pathsBasePath = pathsBase
  }
  return augmented
}

function navigation(workspace: string, request: WorkerNavigationRequest): WorkerNavigationResult {
  const root = realpathSync.native(workspace); const sources = new ProjectSources(root)
  const requestedRoot = resolve(workspace)
  const withinRequestedRoot = (path: string) => {
    const absolute = resolve(requestedRoot, path)
    return contained(requestedRoot, absolute) ? resolve(root, relative(requestedRoot, absolute)) : absolute
  }
  request = { ...request, path: withinRequestedRoot(request.path), ...(request.projectPath ? { projectPath: withinRequestedRoot(request.projectPath) } : {}) }
  const target = sources.path(request.path)
  if (!target || !contained(root, target)) throw new NavigationError('Source file is outside the canonical workspace or unavailable', 'permission')
  const capturedAt = new Date().toISOString(); const targetLanguage = language(target)
  if (targetLanguage === 'unsupported') return { operation: request.operation, status: 'unsupported', language: 'unsupported', path: target, workspaceRoot: root,
    locations: [], inferredProject: false, capturedAt, filesAnalyzed: 0, total: 0, totalIsExact: false, truncated: false,
    issues: ['unsupported_language'], warning: 'Navigation supports TS/JS (semantic) and Python/Rust/Go/Java/C++/C#/Swift (structural). Use search_content with a literal query for text evidence.',
    fallback: { tool: 'search_content', path: target, semantic: false } }
  if (targetLanguage !== 'typescript' && targetLanguage !== 'javascript') {
    return structuralNavigation(root, sources, target, targetLanguage, request, capturedAt)
  }
  const sourceText = sources.readFile(target)
  if (sourceText === undefined) throw new NavigationError('Source file is unavailable', 'environment')
  const sourceVersion = sources.sources.get(target)!.version
  if (request.sourceVersion && request.sourceVersion !== sourceVersion) throw new NavigationError('source_version changed; rerun without the old version to refresh the position', 'validation')

  let projectPath: string | undefined
  if (request.projectPath) {
    projectPath = sources.path(request.projectPath)
    if (!projectPath || !contained(root, projectPath) || !projectPath.endsWith('.json')) throw new NavigationError('project_path must be a JSON config inside the workspace', 'permission')
  } else {
    let directory = dirname(target)
    while (contained(root, directory)) {
      projectPath = ['tsconfig.json', 'jsconfig.json'].map(name => sources.path(join(directory, name))).find(Boolean)
      if (projectPath || directory === root) break
      directory = dirname(directory)
    }
  }
  let options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true, checkJs: true, strict: true, jsx: ts.JsxEmit.Preserve, noEmit: true }
  let files: string[]
  if (projectPath) {
    const config = ts.readConfigFile(projectPath, sources.readFile)
    if (config.error) throw new NavigationError(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'), 'validation')
    const parsed = ts.parseJsonConfigFileContent(config.config, { useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
      readDirectory: sources.readDirectory, fileExists: sources.fileExists, readFile: sources.readFile }, dirname(projectPath), undefined, projectPath)
    if (parsed.errors.length) throw new NavigationError(parsed.errors.map(error => ts.flattenDiagnosticMessageText(error.messageText, '\n')).join('\n'), 'validation')
    options = { ...parsed.options, noEmit: true }
    // No tsserver/plugin loader is used; project settings remain data only.
    if (parsed.projectReferences?.length) sources.issues.add('project_references_not_built')
    files = parsed.fileNames
  } else {
    files = sources.readDirectory(root, [...extensions], ['node_modules', 'dist', 'build', 'coverage'], ['**/*'])
  }
  files = [...new Set(files.map(file => {
    const path = sources.path(file)
    if (!path || !contained(root, path)) sources.issues.add('project_root_unavailable_or_outside_workspace')
    return path
  }).filter((file): file is string => !!file && contained(root, file)))].sort()
  if (!files.includes(target)) {
    if (request.projectPath) {
      throw new NavigationError('Source is not included by this project configuration; choose a project_path that includes it', 'validation')
    }
    files = [...files, target].sort()
  }
  const currentDir = projectPath ? dirname(projectPath) : root
  options = augmentWorkspacePackagePaths(root, currentDir, options, sources)
  const requireAllRoots =
    request.operation === 'references' ||
    request.operation === 'implementations' ||
    request.operation === 'workspaceSymbols'
  const serviceKey = `${root}::${projectPath ?? '<inferred>'}`
  const service = obtainLanguageService(serviceKey, options, files, target, requireAllRoots, sources, currentDir)
  try {
    const program = service.getProgram()!
    const source = program.getSourceFile(target)
    if (!source) throw new NavigationError('Compiler did not include the source file', 'environment')
    const makeLocation = (fileName: string, span: ts.TextSpan): WorkerCodeLocation | undefined => {
      const path = sources.path(fileName)
      if (!path || !contained(root, path)) { sources.issues.add('external_locations_omitted'); return undefined }
      const file = program.getSourceFile(fileName)
      if (!file) { sources.issues.add('unavailable_location'); return undefined }
      const start = file.getLineAndCharacterOfPosition(span.start)
      const end = file.getLineAndCharacterOfPosition(span.start + span.length)
      const lineStart = file.getPositionOfLineAndCharacter(start.line, 0)
      const nextStart = start.line + 1 < file.getLineStarts().length ? file.getPositionOfLineAndCharacter(start.line + 1, 0) : file.text.length
      const relParts = relative(root, path).split(sep)
      const isExternalDep = relParts.includes('node_modules') || relParts.includes('vendor')
      return {
        path,
        line: start.line + 1,
        column: start.character + 1,
        endLine: end.line + 1,
        endColumn: end.character + 1,
        sourceVersion: sources.sourceVersion(path),
        preview: file.text.slice(lineStart, nextStart).replace(/[\r\n]+$/, '').slice(0, 1000),
        ...(isExternalDep
          ? {
              externalDeclaration: true,
              editableWorkspaceHint: formatExternalDeclarationHint(relative(root, target)),
            }
          : {}),
      }
    }
    const locations: WorkerCodeLocation[] = []
    let symbols: WorkerSymbolOutline[] | undefined
    let hoverText: string | undefined

    const semanticDiagnostics = service.getSemanticDiagnostics(target)
    for (const diagnostic of semanticDiagnostics) if ([2307, 2688, 2792, 7016].includes(diagnostic.code)) sources.issues.add(`unresolved_dependency_${diagnostic.code}`)

    if (request.operation === 'diagnostics') {
      for (const diagnostic of [...service.getSyntacticDiagnostics(target), ...semanticDiagnostics]) {
        if (!diagnostic.file || diagnostic.start === undefined) { sources.issues.add('diagnostic_without_location'); continue }
        const location = makeLocation(diagnostic.file.fileName, { start: diagnostic.start, length: diagnostic.length ?? 0 })
        if (location) locations.push({ ...location, code: diagnostic.code,
          category: ts.DiagnosticCategory[diagnostic.category].toLowerCase() as CodeLocation['category'],
          message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n') })
      }
      if (targetLanguage === 'javascript' && !options.checkJs && !/^\s*\/\/\s*@ts-check/m.test(sourceText)) sources.issues.add('javascript_checking_disabled_by_project')
    } else if (request.operation === 'documentSymbols') {
      const navTree = service.getNavigationTree(target)
      const collectedSymbols: WorkerSymbolOutline[] = []
      const visitTree = (node: ts.NavigationTree, containerName?: string): WorkerSymbolOutline | null => {
        if (node.kind === ts.ScriptElementKind.moduleElement && node.text.startsWith('"')) return null
        const span = node.nameSpan ?? node.spans[0]
        const fullSpan = node.spans[0] ?? span
        if (!span || !fullSpan) return null
        const nameLoc = makeLocation(target, span)
        const rangeLoc = makeLocation(target, fullSpan)
        if (!nameLoc || !rangeLoc) return null
        const outline: WorkerSymbolOutline = {
          name: node.text,
          kind: node.kind,
          ...(node.kindModifiers ? { detail: node.kindModifiers } : {}),
          path: target,
          line: nameLoc.line,
          column: nameLoc.column,
          endLine: rangeLoc.endLine,
          endColumn: rangeLoc.endColumn,
          ...(containerName ? { containerName } : {}),
        }
        locations.push({
          ...nameLoc,
          endLine: rangeLoc.endLine,
          endColumn: rangeLoc.endColumn,
          name: node.text,
          symbolKind: node.kind,
          ...(node.kindModifiers ? { detail: node.kindModifiers } : {}),
          preview: `${node.kind} ${node.text} [L${rangeLoc.line}-L${rangeLoc.endLine}] — ${nameLoc.preview}`.slice(0, 1000),
        })
        if (node.childItems && node.childItems.length > 0) {
          const children = node.childItems.map(c => visitTree(c, node.text)).filter((c): c is WorkerSymbolOutline => c !== null)
          if (children.length > 0) outline.children = children
        }
        return outline
      }
      for (const child of navTree.childItems ?? []) {
        const mapped = visitTree(child)
        if (mapped) collectedSymbols.push(mapped)
      }
      symbols = collectedSymbols
    } else if (request.operation === 'workspaceSymbols') {
      const items = service.getNavigateToItems(request.query ?? '', request.limit ?? 100)
      for (const item of items) {
        const location = makeLocation(item.fileName, item.textSpan)
        if (location) {
          locations.push({
            ...location,
            name: item.name,
            symbolKind: item.kind,
            ...(item.kindModifiers ? { detail: item.kindModifiers } : {}),
            preview: `${item.kind} ${item.name}${item.containerName ? ` (in ${item.containerName})` : ''} — ${location.preview}`.slice(0, 1000),
          })
        }
      }
    } else {
      const lineIndex = request.line! - 1; const columnIndex = request.column! - 1
      const starts = source.getLineStarts()
      if (lineIndex >= starts.length) throw new NavigationError('Line is outside the source file', 'validation')
      const lineEnd = lineIndex + 1 < starts.length ? starts[lineIndex + 1] : source.text.length
      const lineText = source.text.slice(starts[lineIndex], lineEnd).replace(/[\r\n]+$/, '')
      if (columnIndex > lineText.length) throw new NavigationError('Column is outside the source line (UTF-16 units)', 'validation')
      const position = starts[lineIndex] + columnIndex
      if (columnIndex && /[\uDC00-\uDFFF]/.test(lineText[columnIndex] ?? '') && /[\uD800-\uDBFF]/.test(lineText[columnIndex - 1])) throw new NavigationError('Column splits a UTF-16 surrogate pair', 'validation')

      if (request.operation === 'hover') {
        const quickInfo = service.getQuickInfoAtPosition(target, position)
        if (quickInfo) {
          const display = ts.displayPartsToString(quickInfo.displayParts)
          const docs = ts.displayPartsToString(quickInfo.documentation)
          const tags = (quickInfo.tags ?? [])
            .map(tag => `@${tag.name}${tag.text ? ` ${ts.displayPartsToString(tag.text)}` : ''}`)
            .join('\n')
          const parts = [display ? `\`\`\`ts\n${display}\n\`\`\`` : '', docs, tags].filter(Boolean)
          hoverText = parts.join('\n\n')
          const location = makeLocation(target, quickInfo.textSpan)
          if (location && hoverText) {
            locations.push({
              ...location,
              symbolKind: quickInfo.kind,
              hoverText,
              preview: hoverText.slice(0, 2000),
              message: hoverText.slice(0, 2000),
            })
          }
        }
      } else if (request.operation === 'implementations') {
        const impls = service.getImplementationAtPosition(target, position)
        for (const item of impls ?? []) {
          const location = makeLocation(item.fileName, item.textSpan)
          if (location) locations.push(location)
        }
      } else {
        const results = request.operation === 'definition' ? service.getDefinitionAtPosition(target, position) : service.getReferencesAtPosition(target, position)
        for (const item of results ?? []) {
          const location = makeLocation(item.fileName, item.textSpan)
          if (location) locations.push({ ...location, ...('name' in item ? { name: item.name } : {}), ...('isWriteAccess' in item ? { isWriteAccess: item.isWriteAccess } : {}) })
        }
      }
    }
    // Configuration/global failures affect the scope, not fabricated source ranges.
    for (const diagnostic of service.getCompilerOptionsDiagnostics()) sources.issues.add(`compiler_option_${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`)
    // Sync all workspace SourceFiles in the active TS program into `sources` (reusing warm RAM cache)
    // so `verify()` and `projectVersion` stay identical across warm queries without reading unloaded files.
    for (const sf of program.getSourceFiles()) {
      if (contained(root, sf.fileName)) {
        sources.readFile(sf.fileName)
      }
    }
    sources.verify()
    const projectVersion = hash(JSON.stringify({ compiler: ts.version, options,
      inputs: [...sources.sources].filter(([path]) => contained(root, path)).map(([path, record]) => [path, record.version]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) }))
    if (request.projectVersion && request.projectVersion !== projectVersion) throw new NavigationError('project_version changed; rerun without the old version to refresh all locations', 'validation')
    const ordered = [...new Map(locations.map(item => [JSON.stringify([item.path, item.line, item.column, item.endLine, item.endColumn, item.code, item.name]), item])).values()]
      .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || a.column - b.column || (a.code ?? 0) - (b.code ?? 0))
    const offset = request.offset ?? 0; const limit = request.limit ?? 100
    const selected: WorkerCodeLocation[] = []; let chars = 0
    for (const location of ordered.slice(offset, offset + limit)) {
      const size = JSON.stringify(location).length
      if (selected.length && chars + size > 24_000) break
      selected.push(location); chars += size
    }
    const next = offset + selected.length; const issues = [...sources.issues]
    return {
      operation: request.operation,
      status: 'semantic',
      language: targetLanguage,
      path: target,
      workspaceRoot: root,
      locations: selected,
      ...(symbols ? { symbols } : {}),
      ...(hoverText !== undefined ? { hoverText } : {}),
      compilerVersion: ts.version,
      projectPath,
      inferredProject: !projectPath,
      sourceVersion,
      projectVersion,
      capturedAt,
      filesAnalyzed: program.getSourceFiles().filter(file => contained(root, file.fileName)).length,
      total: ordered.length,
      totalIsExact: issues.length === 0,
      truncated: next < ordered.length || issues.length > 0,
      ...(next < ordered.length ? { nextOffset: next } : {}),
      issues,
      warning: `TypeScript ${ts.version}; ${projectPath ? 'configured project' : 'inferred project (strict TS and checked JS)'}. Captured source positions may change after edits.${issues.length ? ` Scope limitations: ${issues.join('; ')}.` : ''}`,
    }
  } catch (error) {
    const cached = serviceCache.get(serviceKey)
    if (cached) {
      serviceCache.delete(serviceKey)
      cached.service.dispose()
    }
    throw error
  }
}

function executeQuery(workspace: string, request: WorkerNavigationRequest): Result<WorkerNavigationResult> {
  try {
    return { success: true, data: navigation(workspace, request) }
  } catch (error) {
    return {
      success: false,
      errorKind: error instanceof NavigationError ? error.kind : 'environment',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

if (parentPort) {
  if (workerData?.workspace && workerData?.request) {
    parentPort.postMessage(executeQuery(workerData.workspace, workerData.request))
  } else {
    parentPort.on('message', (message: { id: number; workspace: string; request: WorkerNavigationRequest }) => {
      parentPort!.postMessage({ id: message.id, result: executeQuery(message.workspace, message.request) })
    })
  }
}
