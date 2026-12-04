import { spawn } from 'node:child_process'
import { basename, extname } from 'node:path'
import ts from 'typescript'

export interface PostEditFileInput {
  path: string
  content: string
}

export interface PostEditDiagnosticEntry {
  path: string
  line: number
  column: number
  code?: string
  message: string
}

const TS_JS_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
])

const JSONC_EXACT_BASENAMES = new Set([
  'devcontainer.json',
  '.devcontainer.json',
  'settings.json',
  'launch.json',
  'tasks.json',
  'extensions.json',
  'keybindings.json',
])

const MAX_DIAGNOSTICS_PER_FILE = 6
const MAX_TOTAL_DIAGNOSTICS = 12
const MAX_CONTENT_BYTES_FOR_SYNTAX_CHECK = 512 * 1024
const PYTHON_AST_TIMEOUT_MS = 250

function scriptKindForExtension(ext: string): ts.ScriptKind {
  switch (ext) {
    case '.tsx':
      return ts.ScriptKind.TSX
    case '.jsx':
      return ts.ScriptKind.JSX
    case '.js':
    case '.mjs':
    case '.cjs':
      return ts.ScriptKind.JS
    default:
      return ts.ScriptKind.TS
  }
}

function diagnoseTypeScriptOrJavaScriptSyntax(
  displayPath: string,
  content: string,
  ext: string,
): PostEditDiagnosticEntry[] {
  const sourceFile = ts.createSourceFile(
    displayPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForExtension(ext),
  )
  const rawDiagnostics = (
    sourceFile as ts.SourceFile & { parseDiagnostics?: readonly ts.DiagnosticWithLocation[] }
  ).parseDiagnostics ?? []

  const entries: PostEditDiagnosticEntry[] = []
  for (const diag of rawDiagnostics) {
    if (diag.category !== ts.DiagnosticCategory.Error) continue
    if (entries.length >= MAX_DIAGNOSTICS_PER_FILE) break
    const pos = typeof diag.start === 'number'
      ? sourceFile.getLineAndCharacterOfPosition(diag.start)
      : { line: 0, character: 0 }
    entries.push({
      path: displayPath,
      line: pos.line + 1,
      column: pos.character + 1,
      code: `TS${diag.code}`,
      message: ts.flattenDiagnosticMessageText(diag.messageText, ' '),
    })
  }
  return entries
}

export function isJsonWithCommentsFile(filePath: string): boolean {
  const lowerBase = basename(filePath).toLowerCase()
  const ext = extname(lowerBase)
  if (ext === '.jsonc' || ext === '.json5') return true
  if (ext !== '.json') return false
  if (JSONC_EXACT_BASENAMES.has(lowerBase)) return true
  if (lowerBase.includes('tsconfig') || lowerBase.includes('jsconfig')) return true
  return /^\..+rc\.json$/.test(lowerBase)
}

function offsetToLineColumn(content: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(content.length, offset))
  let line = 1
  let lastNewline = -1
  for (let i = 0; i < clamped; i += 1) {
    if (content.charCodeAt(i) === 10) {
      line += 1
      lastNewline = i
    }
  }
  return { line, column: clamped - lastNewline }
}

function diagnoseJsonSyntax(displayPath: string, content: string): PostEditDiagnosticEntry[] {
  if (isJsonWithCommentsFile(displayPath)) {
    const jsonSource = ts.parseJsonText(displayPath, content)
    const rawDiagnostics = (
      jsonSource as ts.JsonSourceFile & { parseDiagnostics?: readonly ts.DiagnosticWithLocation[] }
    ).parseDiagnostics ?? []
    const entries: PostEditDiagnosticEntry[] = []
    for (const diag of rawDiagnostics) {
      if (diag.category !== ts.DiagnosticCategory.Error) continue
      if (entries.length >= MAX_DIAGNOSTICS_PER_FILE) break
      const pos = typeof diag.start === 'number'
        ? jsonSource.getLineAndCharacterOfPosition(diag.start)
        : { line: 0, character: 0 }
      entries.push({
        path: displayPath,
        line: pos.line + 1,
        column: pos.character + 1,
        code: `JSON${diag.code}`,
        message: ts.flattenDiagnosticMessageText(diag.messageText, ' '),
      })
    }
    return entries
  }

  try {
    JSON.parse(content)
    return []
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const posMatch = message.match(/position\s+(\d+)/i)
    const lineColMatch = message.match(/line\s+(\d+)\s+column\s+(\d+)/i)
    let line = 1
    let column = 1
    if (lineColMatch) {
      line = Number(lineColMatch[1]) || 1
      column = Number(lineColMatch[2]) || 1
    } else if (posMatch) {
      const lc = offsetToLineColumn(content, Number(posMatch[1]) || 0)
      line = lc.line
      column = lc.column
    }
    return [{
      path: displayPath,
      line,
      column,
      code: 'JSON',
      message,
    }]
  }
}

function diagnosePythonSyntaxAsync(displayPath: string, content: string): Promise<PostEditDiagnosticEntry[]> {
  return new Promise(resolve => {
    let settled = false
    const finish = (entries: PostEditDiagnosticEntry[]) => {
      if (settled) return
      settled = true
      resolve(entries)
    }

    let child
    try {
      child = spawn(
        'python3',
        [
          '-I',
          '-c',
          'import ast, json, sys\nsrc = sys.stdin.read()\ntry:\n  ast.parse(src, filename=sys.argv[1])\nexcept SyntaxError as e:\n  print(json.dumps({"line": e.lineno or 1, "col": e.offset or 1, "msg": e.msg or "SyntaxError"}))',
          displayPath,
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      )
    } catch {
      finish([])
      return
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      finish([])
    }, PYTHON_AST_TIMEOUT_MS)

    let stdout = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < 4096) stdout += chunk
    })
    child.on('error', () => {
      clearTimeout(timer)
      finish([])
    })
    child.on('close', () => {
      clearTimeout(timer)
      const trimmed = stdout.trim()
      if (!trimmed) {
        finish([])
        return
      }
      try {
        const parsed = JSON.parse(trimmed) as { line?: number; col?: number; msg?: string }
        finish([{
          path: displayPath,
          line: parsed.line ?? 1,
          column: parsed.col ?? 1,
          code: 'PY_SYNTAX',
          message: parsed.msg ?? 'Python syntax error',
        }])
      } catch {
        finish([])
      }
    })

    try {
      child.stdin.end(content, 'utf8')
    } catch {
      clearTimeout(timer)
      finish([])
    }
  })
}

export function diagnoseEditedFilesSync(files: readonly PostEditFileInput[]): PostEditDiagnosticEntry[] {
  const results: PostEditDiagnosticEntry[] = []
  for (const file of files) {
    if (results.length >= MAX_TOTAL_DIAGNOSTICS) break
    if (!file.content || Buffer.byteLength(file.content, 'utf8') > MAX_CONTENT_BYTES_FOR_SYNTAX_CHECK) {
      continue
    }
    const ext = extname(file.path).toLowerCase()
    if (TS_JS_EXTENSIONS.has(ext)) {
      results.push(...diagnoseTypeScriptOrJavaScriptSyntax(file.path, file.content, ext))
    } else if (ext === '.json' || ext === '.jsonc' || ext === '.json5') {
      results.push(...diagnoseJsonSyntax(file.path, file.content))
    }
  }
  return results.slice(0, MAX_TOTAL_DIAGNOSTICS)
}

export async function diagnoseEditedFiles(
  files: readonly PostEditFileInput[],
  options?: { enablePythonAst?: boolean },
): Promise<PostEditDiagnosticEntry[]> {
  const results = diagnoseEditedFilesSync(files)
  for (const file of files) {
    if (results.length >= MAX_TOTAL_DIAGNOSTICS) break
    if (!file.content || Buffer.byteLength(file.content, 'utf8') > MAX_CONTENT_BYTES_FOR_SYNTAX_CHECK) {
      continue
    }
    const ext = extname(file.path).toLowerCase()
    if (ext === '.py' && options?.enablePythonAst !== false) {
      const pyEntries = await diagnosePythonSyntaxAsync(file.path, file.content)
      results.push(...pyEntries)
    }
  }
  return results.slice(0, MAX_TOTAL_DIAGNOSTICS)
}

export function formatPostEditDiagnosticsBlock(entries: readonly PostEditDiagnosticEntry[]): string {
  if (entries.length === 0) return ''
  const lines = entries.map(
    entry => `  - ${entry.path}:${entry.line}:${entry.column}${entry.code ? ` [${entry.code}]` : ''}: ${entry.message}`,
  )
  return [
    '<post_edit_diagnostics>',
    `Syntax errors detected immediately after write (${entries.length}):`,
    ...lines,
    'Fix these syntax errors before running builds/tests or proceeding to downstream edits.',
    '</post_edit_diagnostics>',
  ].join('\n')
}
