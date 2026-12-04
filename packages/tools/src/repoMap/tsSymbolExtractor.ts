import { extname } from 'node:path'
import ts from 'typescript'
import type { RepoSymbolEntry } from './cache'

export function compactText(text: string, maxChars = 110): string {
  const single = text
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s*\)/g, ')')
    .replace(/,\)/g, ')')
    .trim()
  return single.length <= maxChars ? single : `${single.slice(0, maxChars - 3)}...`
}

export function extractTsJsFileInfo(
  relPath: string,
  content: string,
  options?: { scriptKindOverride?: ts.ScriptKind; includeTopLevelSetupDecls?: boolean },
): {
  symbols: RepoSymbolEntry[]
  rawImports: string[]
} {
  const ext = extname(relPath).toLowerCase()
  const scriptKind = options?.scriptKindOverride
    ?? (ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX : ts.ScriptKind.TS)
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, false, scriptKind)
  const symbols: RepoSymbolEntry[] = []
  const rawImports: string[] = []

  const hasExportModifier = (node: ts.Node): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined
    return Boolean(mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
  }

  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      rawImports.push(stmt.moduleSpecifier.text)
      continue
    }
    if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      rawImports.push(stmt.moduleSpecifier.text)
      continue
    }

    const exported = hasExportModifier(stmt) || Boolean(options?.includeTopLevelSetupDecls)
    const hasLiteralExport = hasExportModifier(stmt)
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const params = stmt.parameters.map(p => p.name.getText(sf)).join(', ')
      const ret = stmt.type ? `: ${compactText(stmt.type.getText(sf), 36)}` : ''
      symbols.push({
        name: stmt.name.text,
        kind: 'function',
        line: lineOf(stmt.getStart(sf)),
        signature: `${hasLiteralExport ? 'export ' : ''}function ${stmt.name.text}(${compactText(params, 52)})${ret}`,
        exported,
      })
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const methods: string[] = []
      for (const member of stmt.members) {
        if (methods.length >= 6) break
        const memberMods = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined
        if (memberMods?.some(m => m.kind === ts.SyntaxKind.PrivateKeyword)) continue
        if (ts.isMethodDeclaration(member) && member.name) {
          methods.push(`${member.name.getText(sf)}()`)
        } else if (ts.isConstructorDeclaration(member)) {
          methods.push('constructor()')
        }
      }
      const methodSuffix = methods.length > 0 ? ` { ${methods.join('; ')} }` : ''
      symbols.push({
        name: stmt.name.text,
        kind: 'class',
        line: lineOf(stmt.getStart(sf)),
        signature: `${hasLiteralExport ? 'export ' : ''}class ${stmt.name.text}${compactText(methodSuffix, 75)}`,
        exported,
      })
    } else if (ts.isInterfaceDeclaration(stmt)) {
      symbols.push({
        name: stmt.name.text,
        kind: 'interface',
        line: lineOf(stmt.getStart(sf)),
        signature: `${hasLiteralExport ? 'export ' : ''}interface ${stmt.name.text}`,
        exported,
      })
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      symbols.push({
        name: stmt.name.text,
        kind: 'type',
        line: lineOf(stmt.getStart(sf)),
        signature: `${hasLiteralExport ? 'export ' : ''}type ${stmt.name.text}`,
        exported,
      })
    } else if (ts.isEnumDeclaration(stmt)) {
      symbols.push({
        name: stmt.name.text,
        kind: 'enum',
        line: lineOf(stmt.getStart(sf)),
        signature: `${hasLiteralExport ? 'export ' : ''}enum ${stmt.name.text}`,
        exported,
      })
    } else if (ts.isVariableStatement(stmt) && (hasLiteralExport || options?.includeTopLevelSetupDecls)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          const isFuncConst = Boolean(decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)))
          if (!hasLiteralExport && !isFuncConst && decl.name.text.length < 3) continue
          symbols.push({
            name: decl.name.text,
            kind: isFuncConst ? 'function' : 'const',
            line: lineOf(decl.getStart(sf)),
            signature: `${hasLiteralExport ? 'export ' : ''}const ${decl.name.text}`,
            exported: true,
          })
        }
      }
    }
  }

  return { symbols, rawImports }
}

/**
 * Projects `<script>` blocks from `.vue` / `.svelte` single-file components while
 * replacing template/style markup with spaces and preserving exact line numbers.
 */
export function projectSingleFileComponentScript(content: string): {
  scriptContent: string
  hasScript: boolean
  isTsx: boolean
  isSetup: boolean
} {
  const chars = content.split('')
  for (let i = 0; i < chars.length; i += 1) {
    if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' '
  }
  let hasScript = false
  let isTsx = false
  let isSetup = false
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  let match: RegExpExecArray | null
  while ((match = scriptRe.exec(content)) !== null) {
    hasScript = true
    const attrs = match[1] ?? ''
    if (/\blang\s*=\s*['"]tsx['"]/i.test(attrs)) isTsx = true
    if (/\bsetup\b/i.test(attrs)) isSetup = true
    const bodyStart = match.index + match[0].indexOf('>') + 1
    const body = match[2] ?? ''
    for (let k = 0; k < body.length; k += 1) {
      chars[bodyStart + k] = body[k]!
    }
  }
  return { scriptContent: chars.join(''), hasScript, isTsx, isSetup }
}
