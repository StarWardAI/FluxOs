import { promises as fs } from 'node:fs'
import { basename, dirname, extname, relative, resolve, sep } from 'node:path'
import type { RepoMapResult, Result } from '@fluxos/contracts/toolExecutor'
import { WorkspaceSearch } from './workspaceSearch'
import {
  getFromMemoryCache,
  getRepoMapCacheFilePath,
  loadWorkspaceDiskCache,
  saveWorkspaceDiskCacheAtomic,
  setInMemoryCache,
  type RepoMapOptions,
  type RepoSymbolEntry,
} from './repoMap/cache'
import { extractTsJsFileInfo } from './repoMap/tsSymbolExtractor'
import { extractPolyglotFileInfo, extractReferencedIdentifierSet } from './repoMap/polyglotExtractor'

export * from './polyglot/commentStringMasker'
export * from './repoMap/cache'
export * from './repoMap/tsSymbolExtractor'
export * from './repoMap/polyglotExtractor'

interface IndexedRepoFile {
  absPath: string
  relPath: string
  ext: string
  lineCount: number
  symbols: RepoSymbolEntry[]
  rawImports: string[]
  definedNames: Set<string>
  referencedTokens: Set<string>
}

export const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.pyi', '.rs', '.go', '.java', '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.cs', '.swift',
  '.rb', '.php', '.kt', '.kts', '.scala', '.dart', '.lua', '.zig', '.ex', '.exs', '.vue', '.svelte', '.sql', '.proto',
])

const RESOLVE_CANDIDATE_SUFFIXES = [
  '',
  '.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs',
  '/index.ts', '/index.tsx', '/index.js', '/index.mjs',
  '.vue', '.svelte',
  '.py', '.pyi', '/__init__.py',
  '.rs', '/mod.rs',
  '.go',
  '.java', '.kt', '.kts', '.scala', '.dart',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx',
  '.cs', '.swift',
  '.rb', '.php', '.lua', '.zig', '.ex', '.exs', '.proto', '.sql',
]

export const MAX_SCAN_FILES = 4_000
const MAX_FILE_BYTES = 384 * 1024
const DEFAULT_MAX_TOKENS = 2_000
const TS_JS_EXT_RE = /^\.[cm]?[jt]sx?$/

function estimateMapTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / 3.5)
}

function isTestPath(relPath: string): boolean {
  return (
    /(?:^|\/)(?:__tests__|tests?|spec|fixtures|benchmarks)\//i.test(relPath) ||
    /\.(?:test|spec|bench)\.[a-z0-9]+$/i.test(relPath) ||
    /_(?:test|spec)\.(?:go|py|rs|rb|ex|exs|kt|dart|zig)$/i.test(relPath)
  )
}

function isEntrypointPath(relPath: string): boolean {
  const base = basename(relPath).toLowerCase()
  return /^(?:index|main|app|mod|lib|server|cli|engine)\.[a-z0-9]+$/.test(base)
}

function runPersonalizedPageRank(
  nodeCount: number,
  outgoing: ReadonlyArray<Map<number, number>>,
  personalization: readonly number[],
  damping = 0.85,
  iterations = 20,
): number[] {
  if (nodeCount === 0) return []
  const normP = [...personalization]
  const pSum = normP.reduce((a, b) => a + b, 0)
  if (pSum > 0) {
    for (let i = 0; i < nodeCount; i += 1) normP[i]! /= pSum
  } else {
    for (let i = 0; i < nodeCount; i += 1) normP[i] = 1 / nodeCount
  }

  let ranks = [...normP]
  for (let iter = 0; iter < iterations; iter += 1) {
    const next = normP.map(p => (1 - damping) * p)
    let danglingMass = 0
    for (let u = 0; u < nodeCount; u += 1) {
      const edges = outgoing[u]!
      if (edges.size === 0) {
        danglingMass += ranks[u]!
        continue
      }
      let totalWeight = 0
      for (const w of edges.values()) totalWeight += w
      if (totalWeight <= 0) {
        danglingMass += ranks[u]!
        continue
      }
      for (const [v, w] of edges) {
        next[v]! += damping * ranks[u]! * (w / totalWeight)
      }
    }
    if (danglingMass > 0) {
      for (let i = 0; i < nodeCount; i += 1) {
        next[i]! += damping * danglingMass * normP[i]!
      }
    }
    ranks = next
  }
  return ranks
}

function trimToMaxCharsOnLineBoundary(text: string, maxChars: number): { text: string; trimmed: boolean } {
  if (text.length <= maxChars) return { text, trimmed: false }
  const slice = text.slice(0, maxChars)
  const lastNewline = slice.lastIndexOf('\n')
  if (lastNewline > 0) {
    return { text: slice.slice(0, lastNewline).trimEnd(), trimmed: true }
  }
  return { text: slice, trimmed: true }
}

export async function generateWorkspaceRepoMap(
  workspaceRoot: string,
  request: RepoMapOptions = {},
  search = new WorkspaceSearch(),
): Promise<Result<RepoMapResult>> {
  try {
    request.signal?.throwIfAborted()
    const targetDir = request.path ? resolve(workspaceRoot, request.path) : workspaceRoot
    const relScope = relative(workspaceRoot, targetDir).replace(/\\/g, '/') || '.'
    if (relScope.startsWith('..')) {
      return { success: false, errorKind: 'permission', error: 'Repo map scope must stay within the workspace' }
    }

    const normalizedMaxChars =
      request.maxChars !== undefined && Number.isFinite(request.maxChars)
        ? Math.max(1, Math.floor(request.maxChars))
        : undefined
    const charTokenBudget =
      normalizedMaxChars !== undefined ? Math.max(1, Math.floor(normalizedMaxChars / 3.8)) : undefined
    const explicitMaxTokens =
      request.maxTokens !== undefined
        ? Math.max(400, Math.min(8_000, Math.floor(request.maxTokens)))
        : undefined
    const maxTokens =
      charTokenBudget !== undefined
        ? explicitMaxTokens !== undefined
          ? Math.min(explicitMaxTokens, charTokenBudget)
          : Math.min(8_000, charTokenBudget)
        : (explicitMaxTokens ?? DEFAULT_MAX_TOKENS)

    const discovered: string[] = []
    let cursor: string | undefined
    while (discovered.length < MAX_SCAN_FILES) {
      request.signal?.throwIfAborted()
      const page = await search.files('**/*', targetDir, {
        limit: 500,
        ...(cursor ? { cursor } : {}),
        signal: request.signal,
      })
      if (!page.success || !page.data) {
        return { success: false, errorKind: page.errorKind ?? 'execution', error: page.error || 'Failed to scan workspace files' }
      }
      for (const abs of page.data.matches) {
        const ext = extname(abs).toLowerCase()
        if (SOURCE_EXTENSIONS.has(ext)) {
          discovered.push(abs)
          if (discovered.length >= MAX_SCAN_FILES) break
        }
      }
      if (!page.data.nextCursor || !page.data.truncated) break
      cursor = page.data.nextCursor
    }

    if (discovered.length === 0) {
      const rawEmpty = `# RepoMap (${relScope})\nNo supported source files found in scope.`
      const emptyTrim =
        normalizedMaxChars !== undefined
          ? trimToMaxCharsOnLineBoundary(rawEmpty, normalizedMaxChars)
          : { text: rawEmpty, trimmed: false }
      return {
        success: true,
        data: {
          scope: relScope,
          filesScanned: 0,
          filesIncluded: 0,
          symbolsExtracted: 0,
          graphEdges: 0,
          tokenEstimate: estimateMapTokens(emptyTrim.text),
          maxTokens,
          truncated: emptyTrim.trimmed,
          rendered: emptyTrim.text,
        },
      }
    }

    const cacheFilePath = getRepoMapCacheFilePath(workspaceRoot)
    const diskCacheEntries = await loadWorkspaceDiskCache(cacheFilePath)
    let diskCacheDirty = false

    const indexedFiles: IndexedRepoFile[] = []
    const byRelPath = new Map<string, number>()

    for (const absPath of discovered) {
      request.signal?.throwIfAborted()
      let stat
      try {
        stat = await fs.stat(absPath)
      } catch {
        continue
      }
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue

      let realPath: string
      try {
        realPath = await fs.realpath(absPath)
      } catch {
        realPath = absPath
      }

      const relPath = relative(workspaceRoot, absPath).split(sep).join('/')
      const ext = extname(relPath).toLowerCase()

      let cachedEntry = getFromMemoryCache(realPath, stat.size, stat.mtimeMs)
      if (!cachedEntry) {
        const diskEntry = diskCacheEntries[realPath]
        if (
          diskEntry &&
          diskEntry.size === stat.size &&
          diskEntry.mtimeMs === stat.mtimeMs &&
          Array.isArray(diskEntry.symbols) &&
          Array.isArray(diskEntry.imports) &&
          Array.isArray(diskEntry.refs)
        ) {
          cachedEntry = diskEntry
          setInMemoryCache(realPath, cachedEntry)
        }
      } else if (!diskCacheEntries[realPath] || diskCacheEntries[realPath]!.size !== stat.size || diskCacheEntries[realPath]!.mtimeMs !== stat.mtimeMs) {
        diskCacheEntries[realPath] = cachedEntry
        diskCacheDirty = true
      }

      if (!cachedEntry) {
        let content: string
        try {
          content = await fs.readFile(absPath, 'utf8')
        } catch {
          continue
        }
        const isTsJs = TS_JS_EXT_RE.test(ext)
        const parsed = isTsJs
          ? extractTsJsFileInfo(relPath, content)
          : extractPolyglotFileInfo(ext, content)
        const refSet = extractReferencedIdentifierSet(content, ext)
        cachedEntry = {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          lineCount: content.split('\n').length,
          symbols: parsed.symbols,
          imports: parsed.rawImports,
          refs: [...refSet],
        }
        setInMemoryCache(realPath, cachedEntry)
        diskCacheEntries[realPath] = cachedEntry
        diskCacheDirty = true
      }

      const definedNames = new Set(
        cachedEntry.symbols.filter(s => s.exported && s.name.length >= 4).map(s => s.name),
      )
      const referencedTokens = new Set(cachedEntry.refs)
      const idx = indexedFiles.length
      byRelPath.set(relPath, idx)
      indexedFiles.push({
        absPath,
        relPath,
        ext,
        lineCount: cachedEntry.lineCount,
        symbols: cachedEntry.symbols,
        rawImports: cachedEntry.imports,
        definedNames,
        referencedTokens,
      })
    }

    if (diskCacheDirty && !request.signal?.aborted) {
      await saveWorkspaceDiskCacheAtomic(cacheFilePath, workspaceRoot, diskCacheEntries)
    }

    const n = indexedFiles.length
    const outgoing: Array<Map<number, number>> = Array.from({ length: n }, () => new Map<number, number>())
    const incomingCount = new Array<number>(n).fill(0)
    let graphEdges = 0

    const symbolOwners = new Map<string, number[]>()
    for (let i = 0; i < n; i += 1) {
      for (const sym of indexedFiles[i]!.definedNames) {
        let owners = symbolOwners.get(sym)
        if (!owners) {
          owners = []
          symbolOwners.set(sym, owners)
        }
        if (owners.length <= 6) owners.push(i)
      }
    }

    const addEdge = (from: number, to: number, weight: number) => {
      if (from === to) return
      const prev = outgoing[from]!.get(to) ?? 0
      if (prev === 0) {
        graphEdges += 1
        incomingCount[to]! += 1
      }
      outgoing[from]!.set(to, prev + weight)
    }

    for (let i = 0; i < n; i += 1) {
      const file = indexedFiles[i]!
      const fileDir = dirname(file.relPath)
      for (const spec of file.rawImports) {
        if (spec.startsWith('.')) {
          let resolvedSpec = spec
          if ((file.ext === '.py' || file.ext === '.pyi') && /^\.+[A-Za-z0-9_]/.test(spec)) {
            const dotMatch = spec.match(/^(\.+)(.*)$/)!
            const dots = dotMatch[1]!.length
            const rest = dotMatch[2]!.replace(/\./g, '/')
            resolvedSpec = dots === 1 ? `./${rest}` : `${'../'.repeat(dots - 1)}${rest}`
          }
          const baseRel = relative(workspaceRoot, resolve(workspaceRoot, fileDir, resolvedSpec)).split(sep).join('/')
          for (const suffix of RESOLVE_CANDIDATE_SUFFIXES) {
            const targetIdx = byRelPath.get(`${baseRel}${suffix}`)
            if (targetIdx !== undefined) {
              addEdge(i, targetIdx, 3.0)
              break
            }
          }
        } else {
          const normalizedSpec = spec.replace(/::|\./g, '/')
          const tail = normalizedSpec.split('/').filter(Boolean).slice(-1)[0]
          if (tail && tail.length >= 3 && tail !== '*') {
            for (let j = 0; j < n; j += 1) {
              if (j === i) continue
              const candidateRel = indexedFiles[j]!.relPath
              const candidateExt = indexedFiles[j]!.ext
              if (candidateRel.endsWith(`/${tail}${candidateExt}`) || candidateRel === `${tail}${candidateExt}`) {
                addEdge(i, j, 2.0)
              }
            }
          }
        }
      }

      for (const tok of file.referencedTokens) {
        if (file.definedNames.has(tok)) continue
        const owners = symbolOwners.get(tok)
        if (!owners || owners.length === 0 || owners.length > 4) continue
        const weight = 1.0 / owners.length
        for (const targetIdx of owners) {
          addEdge(i, targetIdx, weight)
        }
      }
    }

    const focusSet = new Set(
      (request.focusFiles ?? []).map(p => relative(workspaceRoot, resolve(workspaceRoot, p)).split(sep).join('/')),
    )
    const queryTerms = (request.query ?? '')
      .toLowerCase()
      .split(/[^a-z0-9_\u4e00-\u9fff]+/i)
      .filter(t => t.length >= 2)

    const personalization = new Array<number>(n).fill(1.0)
    const focusIndices: number[] = []

    for (let i = 0; i < n; i += 1) {
      const file = indexedFiles[i]!
      const testFile = isTestPath(file.relPath)
      if (testFile && !focusSet.has(file.relPath)) {
        personalization[i]! *= 0.3
      } else if (isEntrypointPath(file.relPath)) {
        personalization[i]! *= 1.4
      }

      if (focusSet.has(file.relPath)) {
        personalization[i]! += 18.0
        focusIndices.push(i)
      }

      if (queryTerms.length > 0) {
        const hayPath = file.relPath.toLowerCase()
        const haySyms = file.symbols.map(s => s.name.toLowerCase()).join(' ')
        let hits = 0
        for (const term of queryTerms) {
          if (hayPath.includes(term)) hits += 2
          if (haySyms.includes(term)) hits += 2
        }
        if (hits > 0) {
          personalization[i]! += hits * 6.0
        }
      }
    }

    for (const fIdx of focusIndices) {
      for (const neighbor of outgoing[fIdx]!.keys()) {
        personalization[neighbor]! += 6.0
      }
      for (let other = 0; other < n; other += 1) {
        if (outgoing[other]!.has(fIdx)) {
          personalization[other]! += 4.5
        }
      }
    }

    const ranks = runPersonalizedPageRank(n, outgoing, personalization)
    const rankedOrder = indexedFiles
      .map((file, index) => ({
        file,
        index,
        score: ranks[index]! * (file.symbols.length > 0 ? 1.15 : 0.7),
        inDegree: incomingCount[index]!,
        outDegree: outgoing[index]!.size,
      }))
      .sort((a, b) => b.score - a.score || a.file.relPath.localeCompare(b.file.relPath))

    const totalSymbols = indexedFiles.reduce((acc, f) => acc + f.symbols.length, 0)

    const renderPrefix = (fileCount: number, maxSymsPerFile: number): string => {
      const selected = rankedOrder.slice(0, fileCount)
      const header = [
        `# RepoMap (scope=${relScope}, scanned=${n} files, showing=${selected.length} files, edges=${graphEdges})`,
      ]
      if (request.query) header.push(`Query focus: ${request.query}`)
      if (focusSet.size > 0) header.push(`Focus files: ${[...focusSet].join(', ')}`)
      const blocks: string[] = [header.join('\n')]

      for (const item of selected) {
        const { file, inDegree, outDegree } = item
        const prioritizedSyms = [
          ...file.symbols.filter(s => s.exported),
          ...file.symbols.filter(s => !s.exported),
        ].slice(0, maxSymsPerFile)
        const symLines = prioritizedSyms.map(s => `  L${s.line}: ${s.signature}`)
        const omitted = file.symbols.length - prioritizedSyms.length
        if (omitted > 0) symLines.push(`  ... (+${omitted} more symbols)`)
        blocks.push(
          `${file.relPath} (${file.lineCount}L, imported_by=${inDegree}, imports=${outDegree})` +
          (symLines.length > 0 ? `\n${symLines.join('\n')}` : ''),
        )
      }
      return blocks.join('\n\n')
    }

    let lo = 1
    let hi = rankedOrder.length
    let bestCount = 1
    let bestRendered = renderPrefix(1, 8)

    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2)
      const symsCap = mid <= 25 ? 12 : mid <= 60 ? 8 : 5
      const candidate = renderPrefix(mid, symsCap)
      const fitsTokens = estimateMapTokens(candidate) <= maxTokens
      const fitsChars = normalizedMaxChars === undefined || candidate.length <= normalizedMaxChars
      if (fitsTokens && fitsChars) {
        bestCount = mid
        bestRendered = candidate
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }

    let charTrimmed = false
    if (normalizedMaxChars !== undefined && bestRendered.length > normalizedMaxChars) {
      const trimmedRes = trimToMaxCharsOnLineBoundary(bestRendered, normalizedMaxChars)
      bestRendered = trimmedRes.text
      charTrimmed = trimmedRes.trimmed
    }

    const truncated = bestCount < rankedOrder.length || discovered.length >= MAX_SCAN_FILES || charTrimmed
    return {
      success: true,
      data: {
        scope: relScope,
        filesScanned: n,
        filesIncluded: bestCount,
        symbolsExtracted: totalSymbols,
        graphEdges,
        tokenEstimate: estimateMapTokens(bestRendered),
        maxTokens,
        truncated,
        rendered: bestRendered,
      },
    }
  } catch (error) {
    if (request.signal?.aborted) {
      return { success: false, errorKind: 'abort', error: 'Repo map cancelled' }
    }
    return {
      success: false,
      errorKind: 'execution',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
