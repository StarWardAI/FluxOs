import ts from 'typescript'
import { maskPolyglotComments } from '../polyglot/commentStringMasker'
import type { RepoSymbolEntry } from './cache'
import { compactText, extractTsJsFileInfo, projectSingleFileComponentScript } from './tsSymbolExtractor'

const MAX_REFERENCED_IDENTIFIERS = 10_000

const CONTROL_OR_STATEMENT_KEYWORDS = new Set([
  'if', 'else', 'elsif', 'elif', 'unless', 'for', 'foreach', 'while', 'until', 'do',
  'switch', 'case', 'default', 'catch', 'try', 'finally', 'synchronized', 'lock', 'using',
  'return', 'throw', 'throws', 'new', 'delete', 'super', 'this', 'self', 'yield', 'await',
  'assert', 'static_assert', 'sizeof', 'alignof', 'decltype', 'typeof', 'nameof', 'typeid',
  'when', 'where', 'import', 'package', 'namespace', 'goto', 'break', 'continue',
])

/**
 * Collects a Python `def` or `class` header across multiple lines until the
 * colon `:` outside balanced `()` and `[]` delimiters.
 */
function collectPythonHeader(
  codeMaskedLines: readonly string[],
  commentCleanLines: readonly string[],
  startLine: number,
  maxLines = 24,
): { header: string; endLine: number } {
  let parenDepth = 0
  let bracketDepth = 0
  const limit = Math.min(codeMaskedLines.length - 1, startLine + maxLines - 1)
  const parts: string[] = []

  for (let lineIdx = startLine; lineIdx <= limit; lineIdx += 1) {
    const masked = codeMaskedLines[lineIdx]!
    const clean = commentCleanLines[lineIdx]!
    let endCol = masked.length
    let foundColon = false

    for (let c = 0; c < masked.length; c += 1) {
      const ch = masked[c]!
      if (ch === '(') parenDepth += 1
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
      else if (ch === '[') bracketDepth += 1
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
      else if (ch === ':' && parenDepth === 0 && bracketDepth === 0) {
        endCol = c
        foundColon = true
        break
      }
    }

    const slice = clean.slice(0, endCol)
    parts.push(lineIdx === startLine ? slice.trimEnd() : slice.trim())
    if (foundColon) {
      return { header: parts.join(' '), endLine: lineIdx }
    }
    if (parenDepth === 0 && bracketDepth === 0 && !masked.trimEnd().endsWith('\\')) {
      break
    }
  }

  return { header: parts.join(' '), endLine: startLine }
}

/**
 * Collects a multi-line function/method/type signature in brace/semicolon-delimited
 * languages, balancing `()` parameter lists across lines before stopping at `{` or `;`.
 */
function collectMultiLineSignature(
  codeMaskedLines: readonly string[],
  commentCleanLines: readonly string[],
  startLine: number,
  maxLines = 20,
): { signature: string; paramEndLine: number; terminatedWith: '{' | ';' | '=' | '' } {
  let parenDepth = 0
  let sawOpenParen = false
  let paramEndLine = startLine
  const limit = Math.min(codeMaskedLines.length - 1, startLine + maxLines - 1)
  const parts: string[] = []

  for (let lineIdx = startLine; lineIdx <= limit; lineIdx += 1) {
    const masked = codeMaskedLines[lineIdx]!
    const clean = commentCleanLines[lineIdx]!
    let cutCol = masked.length
    let term: '{' | ';' | '=' | '' = ''

    for (let c = 0; c < masked.length; c += 1) {
      const ch = masked[c]!
      if (ch === '(') {
        sawOpenParen = true
        parenDepth += 1
      } else if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1)
        if (parenDepth === 0) paramEndLine = lineIdx
      } else if (parenDepth === 0) {
        if (ch === '{') {
          cutCol = c
          term = '{'
          break
        }
        if (ch === ';') {
          cutCol = c
          term = ';'
          break
        }
        if (sawOpenParen && ch === '=' && masked[c + 1] !== '>') {
          const rest = masked.slice(c).trim()
          if (/^=\s*(?:0|default|delete)\s*;/.test(rest)) {
            const semiIdx = masked.indexOf(';', c)
            cutCol = semiIdx >= 0 ? semiIdx : c
            term = ';'
          } else {
            cutCol = c
            term = '='
          }
          break
        }
      }
    }

    const piece = clean.slice(0, cutCol).trim()
    if (piece) parts.push(piece)
    if (term) {
      return {
        signature: parts.join(' '),
        paramEndLine: Math.max(startLine, paramEndLine),
        terminatedWith: term,
      }
    }
    if (sawOpenParen && parenDepth === 0 && lineIdx > startLine) {
      const nextTrimmed = (codeMaskedLines[lineIdx + 1] ?? '').trim()
      if (!/^(?:\{|->|where\b|throws\b|const\b|noexcept\b|override\b|final\b|:)/.test(nextTrimmed)) {
        return {
          signature: parts.join(' '),
          paramEndLine: lineIdx,
          terminatedWith: '',
        }
      }
    }
    if (!sawOpenParen && parenDepth === 0) {
      break
    }
  }

  return {
    signature: parts.join(' '),
    paramEndLine: Math.max(startLine, paramEndLine),
    terminatedWith: '',
  }
}

type LexicalBlockKind = 'namespace' | 'type' | 'other'

interface EnclosingTypeEntry {
  depth: number
  name: string
}

function advanceLexicalBlocks(
  maskedLine: string,
  blockStack: LexicalBlockKind[],
  enclosingTypes: EnclosingTypeEntry[],
  pendingBlockKind: LexicalBlockKind,
  pendingTypeName?: string,
): LexicalBlockKind {
  let nextPending = pendingBlockKind
  let usedTypeName = false
  for (let c = 0; c < maskedLine.length; c += 1) {
    const ch = maskedLine[c]!
    if (ch === '{') {
      const pushed = nextPending
      blockStack.push(pushed)
      if (pushed === 'type' && pendingTypeName && !usedTypeName) {
        enclosingTypes.push({ depth: blockStack.length, name: pendingTypeName })
        usedTypeName = true
      }
      nextPending = 'other'
    } else if (ch === '}') {
      const closingDepth = blockStack.length
      if (closingDepth > 0) {
        blockStack.pop()
        while (enclosingTypes.length > 0 && enclosingTypes[enclosingTypes.length - 1]!.depth >= closingDepth) {
          enclosingTypes.pop()
        }
      }
      nextPending = 'other'
    } else if (ch === ';' && blockStack.length === 0 && nextPending !== 'other') {
      nextPending = 'other'
    }
  }
  return nextPending
}

function isLikelyTypedMethodOrFunctionHeader(
  trimmedCode: string,
  enclosingClassName?: string,
): { name: string; exported: boolean } | null {
  const openParen = trimmedCode.indexOf('(')
  if (openParen <= 0) return null
  const prefix = trimmedCode.slice(0, openParen).trim()
  if (!prefix || prefix.includes('=') || prefix.includes(';') || prefix.startsWith('#')) {
    return null
  }

  const cleaned = prefix
    .replace(/^(?:@[A-Za-z_][A-Za-z0-9_.]*(?:\s*\([^)]*\))?\s+)+/, '')
    .replace(/^(?:\[[^\]]*\]\s+)+/, '')
    .replace(/^template\s*<[^>]*>\s*/, '')
    .trim()
  if (!cleaned) return null

  const isPrivate = /\b(?:private|protected)\b/.test(cleaned)

  const tailMatch = cleaned.match(/(?:([A-Za-z_][A-Za-z0-9_]*)::)?(~?[A-Za-z_][A-Za-z0-9_]*)$/)
  if (!tailMatch) return null
  const rawName = tailMatch[2]!
  const bareName = rawName.startsWith('~') ? rawName.slice(1) : rawName
  if (CONTROL_OR_STATEMENT_KEYWORDS.has(bareName)) return null

  const beforeName = cleaned.slice(0, cleaned.length - tailMatch[0].length).trim()
  if (beforeName.endsWith('.') && !/\s/.test(beforeName.slice(0, -1))) {
    return null
  }

  if (!beforeName) {
    if (enclosingClassName && (bareName === enclosingClassName || rawName === `~${enclosingClassName}`)) {
      return { name: rawName, exported: !isPrivate }
    }
    if (tailMatch[1] && (bareName === tailMatch[1] || rawName === `~${tailMatch[1]}`)) {
      return { name: rawName, exported: !isPrivate }
    }
    return null
  }

  if (enclosingClassName && bareName === enclosingClassName) {
    if (/^(?:public|protected|private|internal|explicit|constexpr|inline|\s)+$/.test(beforeName)) {
      return { name: rawName, exported: !isPrivate }
    }
  }

  if (!/[A-Za-z0-9_>*&?\]\)]$/.test(beforeName)) {
    return null
  }
  const leadingFirstWord = beforeName.match(/^([A-Za-z_][A-Za-z0-9_]*)/)?.[1]
  if (leadingFirstWord && CONTROL_OR_STATEMENT_KEYWORDS.has(leadingFirstWord)) {
    return null
  }

  return { name: bareName, exported: !isPrivate }
}

export function extractPolyglotFileInfo(ext: string, content: string): {
  symbols: RepoSymbolEntry[]
  rawImports: string[]
} {
  if (ext === '.vue' || ext === '.svelte') {
    const projected = projectSingleFileComponentScript(content)
    if (!projected.hasScript) return { symbols: [], rawImports: [] }
    return extractTsJsFileInfo(`component${projected.isTsx ? '.tsx' : '.ts'}`, projected.scriptContent, {
      scriptKindOverride: projected.isTsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      includeTopLevelSetupDecls: projected.isSetup,
    })
  }

  const symbols: RepoSymbolEntry[] = []
  const rawImports: string[] = []
  const commentCleanLines = maskPolyglotComments(content, ext, false).split(/\r?\n/)
  const codeMaskedLines = maskPolyglotComments(content, ext, true).split(/\r?\n/)
  const totalLines = codeMaskedLines.length

  if (ext === '.py' || ext === '.pyi') {
    for (let i = 0; i < totalLines; i += 1) {
      const codeLine = codeMaskedLines[i]!
      const trimmed = codeLine.trim()
      if (!trimmed) continue

      const pyFrom = trimmed.match(/^from\s+([A-Za-z0-9_.]+)\s+import\b/)
      const pyImp = trimmed.match(/^import\s+([A-Za-z0-9_.]+)/)
      if (pyFrom) rawImports.push(pyFrom[1]!)
      else if (pyImp) rawImports.push(pyImp[1]!)

      const pyClass = codeLine.match(/^([ \t]{0,4})class\s+([A-Za-z_][A-Za-z0-9_]*)\b/)
      if (pyClass) {
        const indent = pyClass[1]!.replace(/\t/g, '    ')
        const className = pyClass[2]!
        const collected = collectPythonHeader(codeMaskedLines, commentCleanLines, i)
        symbols.push({
          name: className,
          kind: 'class',
          line: i + 1,
          signature: `${indent}${compactText(collected.header, 106)}`,
          exported: !className.startsWith('_'),
        })
        i = Math.max(i, collected.endLine)
        continue
      }

      const pyDef = codeLine.match(/^([ \t]{0,8})(async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
      if (pyDef) {
        const rawIndent = pyDef[1]!.replace(/\t/g, '    ')
        const indent = rawIndent.length > 4 ? '    ' : rawIndent
        const fnName = pyDef[3]!
        const collected = collectPythonHeader(codeMaskedLines, commentCleanLines, i)
        symbols.push({
          name: fnName,
          kind: 'function',
          line: i + 1,
          signature: `${indent}${compactText(collected.header, 106)}`,
          exported: !fnName.startsWith('_'),
        })
        i = Math.max(i, collected.endLine)
      }
    }
    return { symbols, rawImports }
  }

  if (ext === '.rb') {
    let rubyVisibility: 'public' | 'protected' | 'private' = 'public'
    for (let i = 0; i < totalLines; i += 1) {
      const cleanTrim = commentCleanLines[i]!.trim()
      const trimmed = codeMaskedLines[i]!.trim()
      if (!cleanTrim) continue

      const rbReq = cleanTrim.match(/^require(?:_relative)?\s*\(?\s*['"]([^'"]+)['"]/)
      if (rbReq) {
        rawImports.push(rbReq[1]!)
        continue
      }
      if (/^(?:public|protected|private)\s*$/.test(trimmed)) {
        rubyVisibility = trimmed as 'public' | 'protected' | 'private'
        continue
      }
      const rbModOrClass = trimmed.match(/^(module|class)\s+([A-Za-z_][A-Za-z0-9_:]*)/)
      if (rbModOrClass) {
        rubyVisibility = 'public'
        const rawName = rbModOrClass[2]!
        const shortName = rawName.split('::').pop()!
        symbols.push({
          name: shortName,
          kind: rbModOrClass[1] === 'module' ? 'module' : 'class',
          line: i + 1,
          signature: compactText(cleanTrim),
          exported: true,
        })
        continue
      }
      const rbDef = trimmed.match(/^def\s+(self\.)?([A-Za-z_][A-Za-z0-9_!?=]*)/)
      if (rbDef) {
        const isSelf = Boolean(rbDef[1])
        const fnName = rbDef[2]!
        let sig = cleanTrim
        if (trimmed.includes('(') && !trimmed.includes(')')) {
          const collected = collectMultiLineSignature(codeMaskedLines, commentCleanLines, i, 12)
          sig = collected.signature
          i = Math.max(i, collected.paramEndLine)
        }
        symbols.push({
          name: fnName,
          kind: 'function',
          line: i + 1,
          signature: compactText(sig),
          exported: isSelf || rubyVisibility === 'public',
        })
      }
    }
    return { symbols, rawImports }
  }

  if (ext === '.ex' || ext === '.exs') {
    for (let i = 0; i < totalLines; i += 1) {
      const cleanTrim = commentCleanLines[i]!.trim()
      const trimmed = codeMaskedLines[i]!.trim()
      if (!trimmed) continue

      const exImp = trimmed.match(/^(?:alias|import|use|require)\s+([A-Za-z0-9_.]+)/)
      if (exImp) {
        rawImports.push(exImp[1]!)
        continue
      }
      const exMod = trimmed.match(/^defmodule\s+([A-Za-z0-9_.]+)/)
      if (exMod) {
        const fullName = exMod[1]!
        const shortName = fullName.split('.').pop()!
        symbols.push({
          name: shortName,
          kind: 'module',
          line: i + 1,
          signature: compactText(cleanTrim.replace(/\s+do\s*$/, '')),
          exported: true,
        })
        continue
      }
      const exDef = trimmed.match(/^(def|defp|defmacro|defmacrop|defguard)\s+([A-Za-z_][A-Za-z0-9_?!]*)/)
      if (exDef) {
        const kw = exDef[1]!
        const fnName = exDef[2]!
        let sig = cleanTrim.replace(/,\s*do:.*$/, '').replace(/\s+do\s*$/, '')
        if (trimmed.includes('(') && !trimmed.includes(')')) {
          const collected = collectMultiLineSignature(codeMaskedLines, commentCleanLines, i, 12)
          sig = collected.signature.replace(/,\s*do:.*$/, '').replace(/\s+do\s*$/, '')
          i = Math.max(i, collected.paramEndLine)
        }
        symbols.push({
          name: fnName,
          kind: 'function',
          line: i + 1,
          signature: compactText(sig),
          exported: kw === 'def' || kw === 'defmacro' || kw === 'defguard',
        })
      }
    }
    return { symbols, rawImports }
  }

  if (ext === '.lua') {
    for (let i = 0; i < totalLines; i += 1) {
      const cleanTrim = commentCleanLines[i]!.trim()
      const trimmed = codeMaskedLines[i]!.trim()
      if (!cleanTrim) continue

      const luaReq = cleanTrim.match(/\brequire\s*\(?\s*['"]([^'"]+)['"]/)
      if (luaReq) rawImports.push(luaReq[1]!)

      const luaFn = trimmed.match(/^(local\s+)?function\s+(?:[A-Za-z_][A-Za-z0-9_]*[.:])?([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
      if (luaFn) {
        const collected = collectMultiLineSignature(codeMaskedLines, commentCleanLines, i, 10)
        symbols.push({
          name: luaFn[2]!,
          kind: 'function',
          line: i + 1,
          signature: compactText(collected.signature),
          exported: !luaFn[1],
        })
        i = Math.max(i, collected.paramEndLine)
      }
    }
    return { symbols, rawImports }
  }

  if (ext === '.sql') {
    for (let i = 0; i < totalLines; i += 1) {
      const cleanTrim = commentCleanLines[i]!.trim()
      const trimmed = codeMaskedLines[i]!.trim()
      if (!trimmed) continue

      const sqlCreate = trimmed.match(
        /^create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+|materialized\s+|unique\s+)?(table|view|function|procedure|type)\s+(?:if\s+not\s+exists\s+)?(?:[A-Za-z0-9_.]+\.)?([A-Za-z_][A-Za-z0-9_]*)/i,
      )
      if (sqlCreate) {
        const kw = sqlCreate[1]!.toLowerCase()
        const name = sqlCreate[2]!
        symbols.push({
          name,
          kind: kw === 'function' || kw === 'procedure' ? 'function' : kw === 'type' ? 'type' : 'struct',
          line: i + 1,
          signature: compactText(cleanTrim.replace(/\s*\($/, '')),
          exported: true,
        })
      }
    }
    return { symbols, rawImports }
  }

  const blockStack: LexicalBlockKind[] = []
  const enclosingTypes: EnclosingTypeEntry[] = []
  let pendingBlockKind: LexicalBlockKind = 'other'
  let pendingTypeName: string | undefined
  let inGoImportBlock = false

  for (let i = 0; i < totalLines; i += 1) {
    const cleanLine = commentCleanLines[i]!
    const cleanTrimmed = cleanLine.trim()
    const maskedLine = codeMaskedLines[i]!
    const trimmed = maskedLine.trim()

    if (!cleanTrimmed) continue

    if (ext === '.c' || ext === '.cc' || ext === '.cpp' || ext === '.cxx' || ext === '.h' || ext === '.hh' || ext === '.hpp' || ext === '.hxx') {
      const inc = cleanTrimmed.match(/^#include\s+["<]([^">]+)[">]/)
      if (inc) {
        rawImports.push(inc[1]!)
        continue
      }
    }

    if (ext === '.go') {
      if (inGoImportBlock) {
        if (trimmed.startsWith(')')) {
          inGoImportBlock = false
          continue
        }
        const goGroupedImp = cleanTrimmed.match(/^(?:[A-Za-z_.]\w*\s+)?"([^"]+)"/)
        if (goGroupedImp) rawImports.push(goGroupedImp[1]!)
        continue
      }
      if (/^import\s*\(\s*$/.test(trimmed)) {
        inGoImportBlock = true
        continue
      }
      const goSingleImp = cleanTrimmed.match(/^import\s+(?:[A-Za-z_.]\w*\s+)?"([^"]+)"/)
      if (goSingleImp) {
        rawImports.push(goSingleImp[1]!)
        continue
      }
    }

    if (!trimmed) continue

    const insideFunctionBody = blockStack.includes('other')
    let advanceToLine = i
    let linePendingKind: LexicalBlockKind = pendingBlockKind
    let linePendingTypeName: string | undefined = pendingTypeName

    if (!insideFunctionBody) {
      if (ext === '.rs') {
        const rsMod = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:use|mod)\s+([A-Za-z0-9_:]+)/)
        if (rsMod) rawImports.push(rsMod[1]!)

        if (/^(?:unsafe\s+)?impl\b/.test(trimmed)) {
          linePendingKind = 'type'
        } else {
          const rsDecl = trimmed.match(
            /^(pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern(?:\s+[^\s]+)?\s+)?(fn|struct|enum|trait|type|mod|const|static)\s+([A-Za-z_][A-Za-z0-9_]*)/,
          )
          if (rsDecl) {
            const exported = Boolean(rsDecl[1])
            const kw = rsDecl[2]!
            const name = rsDecl[3]!
            if (kw === 'struct' || kw === 'enum' || kw === 'trait') {
              linePendingKind = 'type'
              linePendingTypeName = name
            } else if (kw === 'mod') {
              linePendingKind = 'namespace'
            }
            if (kw === 'fn') {
              const startLine = i + 1
              const collected = collectMultiLineSignature(codeMaskedLines, commentCleanLines, i)
              symbols.push({
                name,
                kind: 'function',
                line: startLine,
                signature: compactText(collected.signature),
                exported,
              })
              advanceToLine = collected.paramEndLine
            } else if (kw !== 'const' && kw !== 'static' || exported) {
              symbols.push({
                name,
                kind: kw === 'struct' ? 'struct' : kw === 'trait' ? 'trait' : kw === 'enum' ? 'enum' : kw === 'mod' ? 'module' : kw === 'type' ? 'type' : 'const',
                line: i + 1,
                signature: compactText(cleanTrimmed.replace(/\{.*$/, '').replace(/;.*$/, '').trim()),
                exported,
              })
            }
          }
        }
      } else if (ext === '.go') {
        const goFunc = trimmed.match(/^func(?:\s*\([^)]*\))?\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*\(/)
        if (goFunc) {
          const name = goFunc[1]!
          const startLine = i + 1
          const collected = collectMultiLineSignature(codeMaskedLines, commentCleanLines, i)
          symbols.push({
            name,
            kind: 'function',
            line: startLine,
            signature: compactText(collected.signature),
            exported: /^[A-Z]/.test(name),
          })
          advanceToLine = collected.paramEndLine
        } else {
          const goType = trimmed.match(/^type\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[[^\]]*\])?\s+(struct|interface|[A-Za-z0-9_*[\].]+)/)
          if (goType) {
            const name = goType[1]!
            const kindKw = goType[2]!
            if (kindKw === 'struct' || kindKw === 'interface') {
              linePendingKind = 'type'
              linePendingTypeName = name
            }
            symbols.push({
              name,
              kind: kindKw === 'interface' ? 'interface' : kindKw === 'struct' ? 'struct' : 'type',
              line: i + 1,
              signature: compactText(cleanTrimmed.replace(/\{.*$/, '').trim()),
              exported: /^[A-Z]/.test(name),
            })
          }
        }
      } else if (ext === '.swift') {
        const swImp = trimmed.match(/^import\s+([A-Za-z0-9_.]+)/)
        if (swImp) rawImports.push(swImp[1]!)

        const swType = trimmed.match(
          /^(?:@[A-Za-z0-9_]+(?:\([^)]*\))?\s+)*(?:(?:public|open|internal|fileprivate|private|final|indirect)\s+)*(class|struct|enum|protocol|actor|extension)\s+([A-Za-z_][A-Za-z0-9_.]*)/,
        )
        if (swType) {
          const kw = swType[1]!
          const name = swType[2]!.split('.').pop()!
          linePendingKind = 'type'
          linePendingTypeName = name
          if (kw !== 'extension') {
            symbols.push({
              name,
              kind: kw === 'protocol' ? 'interface' : kw === 'enum' ? 'enum' : kw === 'struct' ? 'struct' : 'class',
              line: i + 1,
              signature: compactText(cleanTrimmed.replace(/\{.*$/, '').trim()),
              exported: !/\b(?:private|fileprivate)\b/.test(trimmed),
            })
          }
        } else {
          const swFunc = trimmed.match(
            /^(?:@[A-Za-z0-9_]+(?:\([^)]*\))?\s+)*(?:(?:public|open|internal|fileprivate|private|static|class|final|override|mutating|nonmutating|async|nonisolated|convenience|required)\s+)*(?:func\s+([A-Za-z_][A-Za-z0-9_]*)|(init)(?:\?|!)?\s*\()/,
          )
          if (swFunc) {
            const name = (swFunc[1] || swFunc[2])!
            const startLine = i + 1
            const collected = collectMultiLineSignature(codeMaskedLines, commentCleanLines, i)
            symbols.push({
              name,
              kind: 'function',
              line: startLine,
              signature: compactText(collected.signature),
              exported: !/\b(?:private|fileprivate)\b/.test(trimmed),
            })
            advanceToLine = collected.paramEndLine
          }
        }
      } else if (ext === '.kt' || ext === '.kts' || ext === '.scala') {
        const ktImp = trimmed.match(/^import\s+([A-Za-z0-9_.*]+)/)
        if (ktImp) rawImports.push(ktImp[1]!)

        const ktType = trimmed.match(
          /^(?:@[A-Za-z0-9_.]+\s+)*(?:(?:public|internal|protected|private|open|abstract|final|sealed|data|value|inline|inner|case|implicit|lazy|actual|expect)\s+)*(class|interface|object|trait|enum(?:\s+class)?)\s+([A-Za-z_][A-Za-z0-9_]*)/,
        )
        if (ktType) {
          const kw = ktType[1]!
          const name = ktType[2]!
          linePendingKind = 'type'
          linePendingTypeName = name
          symbols.push({
            name,
            kind: kw === 'interface' ? 'interface' : kw === 'trait' ? 'trait' : kw.startsWith('enum') ? 'enum' : 'class',
            line: i + 1,
            signature: compactText(cleanTrimmed.replace(/\{.*$/, '').trim()),
            exported: !/\bprivate\b/.test(trimmed),
          })
        } else {
          const ktFun = ext === '.scala'
            ? trimmed.match(/^(?:@[A-Za-z0-9_.]+\s+)*(?:(?:override|private|protected|final|implicit|lazy)\s+)*def\s+([A-Za-z_][A-Za-z0-9_]*)/)
            : trimmed.match(
                /^(?:@[A-Za-z0-9_.]+\s+)*(?:(?:public|internal|protected|private|override|open|abstract|final|suspend|inline|tailrec|operator|infix|external|actual|expect)\s+)*fun\s+(?:<[^>]+>\s+)?(?:[A-Za-z0-9_?<>.*]+\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
              )
          if (ktFun) {
            const name = ktFun[1]!
            const startLine = i + 1
            const collected = collectMultiLineSignature(codeMaskedLines, commentCleanLines, i)
            symbols.push({
              name,
              kind: 'function',
              line: startLine,
              signature: compactText(collected.signature),
              exported: !/\bprivate\b/.test(trimmed),
            })
            advanceToLine = collected.paramEndLine
          }
        }
      } else if (ext === '.php') {
        const phpUse = cleanTrimmed.match(/^(?:use|require(?:_once)?|include(?:_once)?)\s+\(?['"]?([A-Za-z0-9_\\./-]+)/)
        if (phpUse) rawImports.push(phpUse[1]!.replace(/\\/g, '/'))
        if (/^namespace\s+[A-Za-z0-9_\\]+/.test(trimmed)) {
          linePendingKind = 'namespace'
        }
        const phpType = trimmed.match(/^(?:(?:final|abstract|readonly)\s+)*(class|interface|trait|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/)
        if (phpType) {
          const kw = phpType[1]!
          const name = phpType[2]!
          linePendingKind = 'type'
          linePendingTypeName = name
          symbols.push({
            name,
            kind: kw === 'interface' ? 'interface' : kw === 'trait' ? 'trait' : kw === 'enum' ? 'enum' : 'class',
            line: i + 1,
            signature: compactText(cleanTrimmed.replace(/\{.*$/, '').trim()),
            exported: true,
          })
        } else {
          const phpFn = trimmed.match(/^(?:(?:public|protected|private|static|final|abstract)\s+)*function\s+&?\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
          if (phpFn) {
            const name = phpFn[1]!
            const startLine = i + 1
            const collected = collectMultiLineSignature(codeMaskedLines, commentCleanLines, i)
            symbols.push({
              name,
              kind: 'function',
              line: startLine,
              signature: compactText(collected.signature),
              exported: !/\bprivate\b/.test(trimmed),
            })
            advanceToLine = collected.paramEndLine
          }
        }
      } else if (ext === '.zig') {
        const zigImp = cleanTrimmed.match(/@import\(\s*"([^"]+)"\s*\)/)
        if (zigImp) rawImports.push(zigImp[1]!)

        const zigType = trimmed.match(/^(pub\s+)?const\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:extern\s+|packed\s+)?(struct|enum|union)\b/)
        if (zigType) {
          const name = zigType[2]!
          linePendingKind = 'type'
          linePendingTypeName = name
          symbols.push({
            name,
            kind: zigType[3] === 'enum' ? 'enum' : 'struct',
            line: i + 1,
            signature: compactText(cleanTrimmed.replace(/\{.*$/, '').trim()),
            exported: Boolean(zigType[1]),
          })
        } else {
          const zigFn = trimmed.match(/^(pub\s+)?(?:export\s+|inline\s+|noinline\s+|extern\s+)*fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
          if (zigFn) {
            const name = zigFn[2]!
            const startLine = i + 1
            const collected = collectMultiLineSignature(codeMaskedLines, commentCleanLines, i)
            symbols.push({
              name,
              kind: 'function',
              line: startLine,
              signature: compactText(collected.signature),
              exported: Boolean(zigFn[1]),
            })
            advanceToLine = collected.paramEndLine
          }
        }
      } else if (ext === '.proto') {
        const protoImp = cleanTrimmed.match(/^import\s+(?:public\s+|weak\s+)?"([^"]+)"/)
        if (protoImp) rawImports.push(protoImp[1]!)
        const protoDecl = trimmed.match(/^(service|message|enum|rpc)\s+([A-Za-z_][A-Za-z0-9_]*)/)
        if (protoDecl) {
          const kw = protoDecl[1]!
          const name = protoDecl[2]!
          if (kw !== 'rpc') {
            linePendingKind = 'type'
            linePendingTypeName = name
          }
          symbols.push({
            name,
            kind: kw === 'service' ? 'interface' : kw === 'enum' ? 'enum' : kw === 'rpc' ? 'function' : 'struct',
            line: i + 1,
            signature: compactText(cleanTrimmed.replace(/\{.*$/, '').replace(/;.*$/, '').trim()),
            exported: true,
          })
        }
      } else {
        if (ext === '.java') {
          const jImp = trimmed.match(/^import\s+(?:static\s+)?([A-Za-z0-9_.*]+)/)
          if (jImp) rawImports.push(jImp[1]!)
        } else if (ext === '.cs') {
          const csUse = trimmed.match(/^using\s+(?:static\s+)?([A-Za-z0-9_.]+)\s*;/)
          if (csUse) rawImports.push(csUse[1]!)
        } else if (ext === '.dart') {
          const dartImp = cleanTrimmed.match(/^(?:import|export|part)\s+['"]([^'"]+)['"]/)
          if (dartImp) rawImports.push(dartImp[1]!)
        }

        if (/^namespace(?:\s+[A-Za-z0-9_:.]+)?\b/.test(trimmed) && !trimmed.endsWith(';')) {
          linePendingKind = 'namespace'
        } else {
          const typeDecl = trimmed.match(
            /^(?:template\s*<[^>]*>\s*)?(?:@[A-Za-z0-9_.]+\s+)*(?:\[[^\]]*\]\s+)*(?:(?:public|protected|private|internal|export|open|final|abstract|static|sealed|partial|readonly|data|base)\s+)*(class|interface|struct|enum(?:\s+class)?|record|mixin|union)\s+(?:[A-Za-z_][A-Za-z0-9_]*_API\s+)?([A-Za-z_][A-Za-z0-9_]*)/,
          )
          const isForwardDecl = Boolean(typeDecl && /^(?:template\s*<[^>]*>\s*)?(?:class|struct|union)\s+[A-Za-z_][A-Za-z0-9_]*\s*;$/.test(trimmed))
          if (typeDecl && !isForwardDecl) {
            const kw = typeDecl[1]!
            const name = typeDecl[2]!
            linePendingKind = 'type'
            linePendingTypeName = name
            symbols.push({
              name,
              kind: kw === 'interface' || kw === 'mixin' ? 'interface' : kw.startsWith('enum') ? 'enum' : kw === 'struct' || kw === 'union' ? 'struct' : 'class',
              line: i + 1,
              signature: compactText(cleanTrimmed.replace(/\{.*$/, '').replace(/;.*$/, '').trim()),
              exported: !/\bprivate\b/.test(trimmed),
            })
          } else if (trimmed.includes('(')) {
            const currentEnclosingType = enclosingTypes.length > 0 ? enclosingTypes[enclosingTypes.length - 1]!.name : undefined
            const fnCandidate = isLikelyTypedMethodOrFunctionHeader(trimmed, currentEnclosingType)
            if (fnCandidate) {
              const startLine = i + 1
              const collected = collectMultiLineSignature(codeMaskedLines, commentCleanLines, i)
              if (collected.terminatedWith === '{' || collected.terminatedWith === ';' || collected.terminatedWith === '=') {
                symbols.push({
                  name: fnCandidate.name,
                  kind: 'function',
                  line: startLine,
                  signature: compactText(collected.signature),
                  exported: fnCandidate.exported,
                })
                advanceToLine = collected.paramEndLine
              }
            }
          }
        }
      }
    }

    pendingBlockKind = advanceLexicalBlocks(maskedLine, blockStack, enclosingTypes, linePendingKind, linePendingTypeName)
    pendingTypeName = pendingBlockKind === 'type' ? linePendingTypeName : undefined

    while (i < advanceToLine) {
      i += 1
      pendingBlockKind = advanceLexicalBlocks(codeMaskedLines[i]!, blockStack, enclosingTypes, pendingBlockKind, pendingTypeName)
      pendingTypeName = pendingBlockKind === 'type' ? pendingTypeName : undefined
    }
  }

  return { symbols, rawImports }
}

export function extractReferencedIdentifierSet(content: string, ext: string): Set<string> {
  const masked = maskPolyglotComments(content, ext, true)
  const set = new Set<string>()
  const matches = masked.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{3,}\b/g)
  let count = 0
  for (const m of matches) {
    set.add(m[0])
    count += 1
    if (count >= MAX_REFERENCED_IDENTIFIERS) break
  }
  return set
}
