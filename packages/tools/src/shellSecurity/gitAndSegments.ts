import { parseBashAst } from '../shellAst'
import {
  ANSI_C_OR_LOCALE_QUOTE_RE,
  ARRAY_SUBSCRIPT_EXEC_RE,
  CONTROL_CHAR_RE,
  IFS_INJECTION_RE,
  INLINE_CARRIAGE_RETURN_RE,
  MIDWORD_BACKSLASH_NEWLINE_RE,
  QUOTE_SPLIT_OBFUSCATION_RE,
  UNICODE_WHITESPACE_RE,
  ZSH_DYNAMIC_DIR_RE,
  ZSH_EQUALS_EXPANSION_RE,
  type ParsedGitCliInvocation,
  type ParsedShellSegment,
} from './catalogs'

/**
 * Parses `git <global-flags> <subcommand> <sub-args>` accurately, catching attached
 * `-c<key>=<val>`, `--config-env=...`, `--exec-path=...`, `--upload-pack=...`, and
 * skipping `-C <dir>` / `--no-pager` cleanly when identifying the subcommand.
 */
export function parseGitCliInvocation(args: readonly string[]): ParsedGitCliInvocation {
  let hasDangerousConfigOrExecFlag = false
  const chdirTargets: string[] = []
  const gitDirTargets: string[] = []
  const workTreeTargets: string[] = []

  let i = 0
  let subcommand = ''
  let subArgs: string[] = []

  while (i < args.length) {
    const a = args[i]!
    if (a === '--') {
      i += 1
      if (i < args.length) {
        subcommand = args[i]!.toLowerCase()
        subArgs = args.slice(i + 1)
      }
      break
    }

    if (
      a === '-c'
      || a === '--config-env'
      || a === '--exec-path'
      || a === '--upload-pack'
      || a === '--receive-pack'
    ) {
      hasDangerousConfigOrExecFlag = true
      i += 2
      continue
    }

    if (
      a.startsWith('-c')
      || a.startsWith('--config-env=')
      || a.startsWith('--exec-path=')
      || a.startsWith('--upload-pack=')
      || a.startsWith('--receive-pack=')
    ) {
      hasDangerousConfigOrExecFlag = true
      i += 1
      continue
    }

    if (a === '-C') {
      if (args[i + 1] !== undefined) chdirTargets.push(args[i + 1]!)
      i += 2
      continue
    }
    if (a.startsWith('-C') && a.length > 2) {
      chdirTargets.push(a.slice(2))
      i += 1
      continue
    }

    if (a === '--git-dir') {
      if (args[i + 1] !== undefined) gitDirTargets.push(args[i + 1]!)
      i += 2
      continue
    }
    if (a.startsWith('--git-dir=')) {
      gitDirTargets.push(a.slice('--git-dir='.length))
      i += 1
      continue
    }

    if (a === '--work-tree') {
      if (args[i + 1] !== undefined) workTreeTargets.push(args[i + 1]!)
      i += 2
      continue
    }
    if (a.startsWith('--work-tree=')) {
      workTreeTargets.push(a.slice('--work-tree='.length))
      i += 1
      continue
    }

    if (a === '--namespace' || a === '--super-prefix') {
      i += 2
      continue
    }

    if (a.startsWith('-')) {
      i += 1
      continue
    }

    subcommand = a.toLowerCase()
    subArgs = args.slice(i + 1)
    break
  }

  for (let j = 0; j < subArgs.length; j += 1) {
    const sa = subArgs[j]!
    if (sa === '--') break
    if (
      sa === '--config-env'
      || sa.startsWith('--config-env=')
      || sa === '--exec-path'
      || sa.startsWith('--exec-path=')
      || sa === '--upload-pack'
      || sa.startsWith('--upload-pack=')
      || sa === '--receive-pack'
      || sa.startsWith('--receive-pack=')
      || (['fetch', 'clone', 'pull', 'ls-remote', 'archive', 'push'].includes(subcommand) && (sa === '-u' || sa.startsWith('--exec=')))
    ) {
      hasDangerousConfigOrExecFlag = true
    }
  }

  return {
    subcommand,
    subArgs,
    hasDangerousConfigOrExecFlag,
    chdirTargets,
    gitDirTargets,
    workTreeTargets,
  }
}

export function detectParserDifferentialIssues(
  command: string,
  platform: NodeJS.Platform = 'linux',
): string | null {
  if (CONTROL_CHAR_RE.test(command)) {
    return 'Command contains control characters that cause shell parser differentials'
  }
  if (INLINE_CARRIAGE_RETURN_RE.test(command)) {
    return 'Command contains inline carriage-return characters that split tokens differently across parsers'
  }
  if (UNICODE_WHITESPACE_RE.test(command)) {
    return 'Command contains non-ASCII Unicode whitespace'
  }
  if (QUOTE_SPLIT_OBFUSCATION_RE.test(command)) {
    return 'Command uses empty-quote token concatenation that obscures command or flag names'
  }
  if (platform !== 'win32') {
    if (ANSI_C_OR_LOCALE_QUOTE_RE.test(command)) {
      return 'Command uses ANSI-C ($\'...\') or locale ($"...") quoting obfuscation'
    }
    if (ZSH_EQUALS_EXPANSION_RE.test(command)) {
      return 'Command uses Zsh =command path expansion'
    }
    if (ZSH_DYNAMIC_DIR_RE.test(command)) {
      return 'Command uses Zsh ~[...] dynamic directory expansion'
    }
    if (IFS_INJECTION_RE.test(command)) {
      return 'Command references $IFS token-splitting variables'
    }
    if (MIDWORD_BACKSLASH_NEWLINE_RE.test(command)) {
      return 'Command splits an identifier across a backslash-newline continuation'
    }
    if (ARRAY_SUBSCRIPT_EXEC_RE.test(command)) {
      return 'Command contains a shell array subscript with embedded command substitution'
    }
  }
  return null
}

/**
 * Strips safe single-quoted heredoc bodies (`<<'EOF' ... EOF` or `<<-'EOF' ... EOF`)
 * so multi-line literal commit messages do not trip line-oriented checks.
 */
export function stripSafeSingleQuotedHeredocs(command: string): { text: string; hadUnsafeHeredoc: boolean } {
  if (!command.includes('<<')) return { text: command, hadUnsafeHeredoc: false }
  const lines = command.split('\n')
  const out: string[] = []
  let activeDelimiter: string | null = null
  let allowLeadingTabs = false
  let hadUnsafeHeredoc = false

  for (const line of lines) {
    if (activeDelimiter !== null) {
      const candidate = allowLeadingTabs ? line.replace(/^\t+/, '') : line
      if (candidate === activeDelimiter) {
        activeDelimiter = null
      }
      continue
    }
    const heredocMatch = /<<(-?)\s*(?:'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)"|([A-Za-z0-9_]+))/.exec(line)
    if (heredocMatch) {
      allowLeadingTabs = heredocMatch[1] === '-'
      const singleQuoted = heredocMatch[2]
      if (singleQuoted) {
        activeDelimiter = singleQuoted
        out.push(line.replace(heredocMatch[0], '__HEREDOC_LITERAL__'))
        continue
      }
      hadUnsafeHeredoc = true
    }
    out.push(line)
  }

  if (activeDelimiter !== null) {
    hadUnsafeHeredoc = true
  }
  return { text: out.join('\n'), hadUnsafeHeredoc }
}

export function parseShellSegments(command: string): {
  segments: ParsedShellSegment[]
  unbalancedQuotes: boolean
  hadUnsafeHeredoc: boolean
} {
  const { text, hadUnsafeHeredoc } = stripSafeSingleQuotedHeredocs(command)
  const ast = parseBashAst(command)
  if (ast.kind === 'ok') {
    const segments: ParsedShellSegment[] = ast.commands.map(cmd => ({
      raw: cmd.rawArgv.join(' '),
      tokens: [
        ...cmd.envAssignments.map(a => `${a.name}=${a.value}`),
        ...cmd.argv,
      ],
      hasOutputRedirect: cmd.hasOutputRedirect,
      redirectTargets: cmd.redirections.filter(r => r.isOutput).map(r => r.target),
      hasSubstitution: cmd.hasCommandSubstitution || cmd.hasProcessSubstitution,
      hasSubshell: cmd.inSubshell,
      hasBackground: cmd.inBackground,
    }))
    return {
      segments,
      unbalancedQuotes: false,
      hadUnsafeHeredoc: hadUnsafeHeredoc || ast.hadUnsafeHeredoc,
    }
  }

  return {
    segments: ast.partialCommands.map(cmd => ({
      raw: text,
      tokens: cmd.argv,
      hasOutputRedirect: cmd.hasOutputRedirect,
      redirectTargets: cmd.redirections.filter(r => r.isOutput).map(r => r.target),
      hasSubstitution: true,
      hasSubshell: cmd.inSubshell,
      hasBackground: cmd.inBackground,
    })),
    unbalancedQuotes: /unbalanced|unclosed|unterminated/i.test(ast.reason),
    hadUnsafeHeredoc,
  }
}

export function isRelativeContainedGitPath(target: string): boolean {
  const trimmed = target.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('~')) return false
  const parts = trimmed.split(/[\\/]+/)
  return !parts.includes('..')
}

export function shellDialectForInterpreter(bin: string): 'bash' | 'powershell' {
  if (
    bin === 'pwsh'
    || bin === 'pwsh.exe'
    || bin === 'powershell'
    || bin === 'powershell.exe'
    || bin === 'cmd'
    || bin === 'cmd.exe'
  ) {
    return 'powershell'
  }
  return 'bash'
}
