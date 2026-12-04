import type { ExtractedShellCommand, ExtractedShellRedirection } from '../shellAst'
import {
  EVAL_AND_DANGEROUS_BUILTINS,
  INLINE_PROTECTED_PATH_LITERAL_RE,
  INLINE_ROOT_WIPE_RE,
  MUTATING_FILE_COMMANDS,
  NETWORK_EGRESS_COMMANDS,
  PRIVILEGE_OR_SYSTEM_COMMANDS,
  PROTECTED_PATH_SEGMENT_RE,
  PURE_READONLY_COMMANDS,
  PURE_READONLY_POWERSHELL_CMDLETS,
  SHELL_INTERPRETERS,
  type InlineInterpreterHit,
} from './catalogs'
import { normalizeHeadBinary, unwrapTokensConservative } from './commandUnwrapper'
import { isRelativeContainedGitPath, parseGitCliInvocation } from './gitAndSegments'

function isRootOrHomeWipeTarget(arg: string): boolean {
  const cleaned = arg.trim().replace(/^['"]|['"]$/g, '')
  if (cleaned === '/' || cleaned === '/*' || cleaned === '//') return true
  if (cleaned === '~' || cleaned === '~/' || cleaned === '~/*' || cleaned === '$HOME' || cleaned === '${HOME}') {
    return true
  }
  if (/^[A-Za-z]:[\\/]?(\*)?$/.test(cleaned)) return true
  return false
}

function checkSelfKillPidGuard(cmd: string, args: readonly string[]): string | null {
  const selfPid = String(process.pid)
  const parentPid = process.ppid > 1 ? String(process.ppid) : ''

  const matchesProtectedPid = (token: string): boolean => {
    const cleaned = token.trim()
    if (cleaned === selfPid || (parentPid && cleaned === parentPid)) return true
    if (Number(selfPid) > 64 && cleaned === `-${selfPid}`) return true
    if (parentPid && Number(parentPid) > 64 && cleaned === `-${parentPid}`) return true
    return false
  }

  if (cmd === 'kill') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      if (a === '-s' || a === '-n' || a === '-q') {
        i += 1
        continue
      }
      if (a === '--') {
        for (const rest of args.slice(i + 1)) {
          if (matchesProtectedPid(rest)) return 'Cannot terminate FluxAgent host process'
        }
        break
      }
      if (matchesProtectedPid(a)) {
        return 'Cannot terminate FluxAgent host process'
      }
    }
  }

  if (cmd === 'pkill') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      if ((a === '-P' || a === '--parent') && args[i + 1] && matchesProtectedPid(args[i + 1]!)) {
        return 'Cannot terminate FluxAgent host process'
      }
      if (!a.startsWith('-') && matchesProtectedPid(a)) {
        return 'Cannot terminate FluxAgent host process'
      }
    }
  }

  if (cmd === 'taskkill' || cmd === 'taskkill.exe') {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i]!.toLowerCase() === '/pid' && args[i + 1] && matchesProtectedPid(args[i + 1]!)) {
        return 'Cannot terminate FluxAgent host process'
      }
    }
  }

  if (cmd === 'stop-process' || cmd === 'spps') {
    for (let i = 0; i < args.length; i += 1) {
      if (/^-(?:id)\b/i.test(args[i]!) && args[i + 1] && matchesProtectedPid(args[i + 1]!)) {
        return 'Cannot terminate FluxAgent host process'
      }
    }
  }

  return null
}

export function detectInlineCodeInterpreter(argv: readonly string[]): InlineInterpreterHit | null {
  if (argv.length < 2) return null
  const cmd = normalizeHeadBinary(argv[0]!)
  const args = argv.slice(1)

  if (/^python(?:\d+(?:\.\d+)?)?$/.test(cmd)) {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      if (a === '--') break
      if (a === '-c') {
        return { interpreter: cmd, codePayloads: args[i + 1] ? [args[i + 1]!] : [] }
      }
      if (a.startsWith('-c') && a.length > 2) {
        return { interpreter: cmd, codePayloads: [a.slice(2)] }
      }
    }
    return null
  }

  if (cmd === 'node' || cmd === 'nodejs' || cmd === 'bun' || cmd === 'tsx') {
    const payloads: string[] = []
    let matched = false
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      if (a === '--') break
      if (a === '-e' || a === '-p' || a === '--eval' || a === '--print') {
        matched = true
        if (args[i + 1]) payloads.push(args[i + 1]!)
        i += 1
        continue
      }
      if (a.startsWith('--eval=') || a.startsWith('--print=')) {
        matched = true
        payloads.push(a.slice(a.indexOf('=') + 1))
        continue
      }
      if ((a.startsWith('-e') || a.startsWith('-p')) && a.length > 2 && !a.startsWith('--')) {
        matched = true
        payloads.push(a.slice(2))
      }
    }
    return matched ? { interpreter: cmd, codePayloads: payloads } : null
  }

  if (cmd === 'deno') {
    const subIdx = args.findIndex(a => !a.startsWith('-'))
    if (subIdx >= 0 && args[subIdx]!.toLowerCase() === 'eval') {
      return { interpreter: 'deno', codePayloads: args.slice(subIdx + 1).filter(a => !a.startsWith('-')) }
    }
    return null
  }

  if (cmd === 'perl') {
    const payloads: string[] = []
    let matched = false
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      if (a === '--') break
      if (a === '-e' || a === '-E' || /^-[A-Za-z]*[eE]$/.test(a)) {
        matched = true
        if (args[i + 1]) payloads.push(args[i + 1]!)
        i += 1
        continue
      }
      if ((a.startsWith('-e') || a.startsWith('-E')) && a.length > 2 && !a.startsWith('--')) {
        matched = true
        payloads.push(a.slice(2))
      }
    }
    return matched ? { interpreter: 'perl', codePayloads: payloads } : null
  }

  if (cmd === 'ruby' || cmd === 'lua' || cmd === 'luajit' || cmd === 'rscript' || cmd === 'osascript') {
    const payloads: string[] = []
    let matched = false
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      if (a === '--') break
      if (a === '-e') {
        matched = true
        if (args[i + 1]) payloads.push(args[i + 1]!)
        i += 1
        continue
      }
      if (a.startsWith('-e') && a.length > 2 && !a.startsWith('--')) {
        matched = true
        payloads.push(a.slice(2))
      }
    }
    return matched ? { interpreter: cmd, codePayloads: payloads } : null
  }

  if (cmd === 'php') {
    const payloads: string[] = []
    let matched = false
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      if (a === '--') break
      if (a === '-r' || a === '--run') {
        matched = true
        if (args[i + 1]) payloads.push(args[i + 1]!)
        i += 1
        continue
      }
      if (a.startsWith('-r') && a.length > 2 && !a.startsWith('--')) {
        matched = true
        payloads.push(a.slice(2))
      }
    }
    return matched ? { interpreter: 'php', codePayloads: payloads } : null
  }

  return null
}

export function checkDestructiveDenyTokens(argv: readonly string[], rawCommand: string): string | null {
  if (/:\(\)\s*\{.*:\|:.*&\s*\}\s*;?\s*:/.test(rawCommand)) {
    return 'Destructive: fork bomb'
  }
  if (/>\s*\/dev\/(?:r?disk\d+|sd[a-z]\d*|hd[a-z]\d*|nvme\d+n\d+)/i.test(rawCommand)) {
    return 'Destructive: redirect to raw block device'
  }

  if (!argv.length) return null
  const cmd = normalizeHeadBinary(argv[0]!)
  const args = argv.slice(1)

  const pidDeny = checkSelfKillPidGuard(cmd, args)
  if (pidDeny) return pidDeny

  if (cmd === 'rm') {
    for (const arg of args) {
      if (arg === '--no-preserve-root') return 'Destructive: rm --no-preserve-root'
      if (!arg.startsWith('-') && isRootOrHomeWipeTarget(arg)) {
        return 'Destructive: removes filesystem root or home directory'
      }
    }
  }

  if (cmd === 'find' && args.includes('-delete')) {
    if (args.some(a => !a.startsWith('-') && isRootOrHomeWipeTarget(a))) {
      return 'Destructive: find -delete on filesystem root or home directory'
    }
  }

  if (cmd === 'del' || cmd === 'erase' || cmd === 'rmdir' || cmd === 'rd') {
    for (const arg of args) {
      if (!arg.startsWith('/') && !arg.startsWith('-') && isRootOrHomeWipeTarget(arg)) {
        return 'Destructive: deletes drive root'
      }
    }
  }

  if (cmd === 'remove-item' || cmd === 'ri') {
    const hasRecurse = args.some(a => /^-(?:recurse|r)\b/i.test(a))
    if (hasRecurse && args.some(a => !a.startsWith('-') && isRootOrHomeWipeTarget(a))) {
      return 'Destructive: recursively deletes filesystem root'
    }
  }

  if (cmd === 'format' && args.some(a => /^[A-Za-z]:$/i.test(a))) {
    return 'Destructive: formats entire drive'
  }

  if (cmd === 'format-volume' || cmd === 'clear-disk' || cmd === 'initialize-disk' || cmd === 'remove-partition') {
    return `Destructive: disk/partition erase via "${cmd}"`
  }

  if (cmd === 'mkfs' || cmd.startsWith('mkfs.')) {
    return 'Destructive: creates filesystem (erases partition)'
  }

  if (cmd === 'dd' && args.some(a => /^of=\/dev\/(?:r?disk|sd|hd|nvme)/i.test(a))) {
    return 'Destructive: raw disk write'
  }

  const inlineHit = detectInlineCodeInterpreter(argv)
  if (inlineHit) {
    for (const code of inlineHit.codePayloads) {
      if (INLINE_ROOT_WIPE_RE.test(code)) {
        return `Destructive: inline ${inlineHit.interpreter} script wipes filesystem root`
      }
    }
  }

  return null
}

export function checkHighRiskAskTokens(argv: readonly string[]): { reason: string; patternKey: string } | null {
  if (!argv.length) return null
  const cmd = normalizeHeadBinary(argv[0]!)
  const args = argv.slice(1)

  const inlineHit = detectInlineCodeInterpreter(argv)
  if (inlineHit) {
    return {
      reason: `Inline code execution via "${inlineHit.interpreter}" requires confirmation`,
      patternKey: `interpreter:${inlineHit.interpreter}`,
    }
  }

  if (EVAL_AND_DANGEROUS_BUILTINS.has(cmd)) {
    return { reason: `High-risk shell builtin or dynamic invoker "${cmd}" requires confirmation`, patternKey: `builtin:${cmd}` }
  }

  if (cmd === 'enable' && args.includes('-f')) {
    return { reason: 'High-risk: bash enable -f loads native shared objects', patternKey: 'builtin:enable-f' }
  }

  if (PRIVILEGE_OR_SYSTEM_COMMANDS.has(cmd)) {
    return { reason: `High-risk privilege or system command "${cmd}"`, patternKey: `system:${cmd}` }
  }

  if (NETWORK_EGRESS_COMMANDS.has(cmd)) {
    return { reason: `External network action via "${cmd}"`, patternKey: `network:${cmd}` }
  }

  if (cmd === 'rsync' && args.some(a => !a.startsWith('-') && (a.includes('://') || /^[A-Za-z0-9._@-]+:/.test(a)))) {
    return { reason: 'External network transfer via "rsync"', patternKey: 'network:rsync' }
  }

  if (cmd === 'find' && args.some(a => a === '-delete' || a === '-fprint' || a === '-fprintf' || a === '-fls' || a === '-fprint0')) {
    return { reason: 'High-risk: find mutates or writes files directly', patternKey: 'find:mutate' }
  }

  if (cmd === 'chmod' && args.some(a => a === '777' || a === 'a+rwx') && args.some(a => /^-.*R/i.test(a) || a === '--recursive')) {
    return { reason: 'High-risk: recursive world-writable permissions', patternKey: 'chmod:777' }
  }

  if (cmd === 'rm') {
    const hasRecursive = args.some(a => a === '--recursive' || (/^-[A-Za-z]+$/.test(a) && /[rR]/.test(a)))
    const hasForce = args.some(a => a === '--force' || (/^-[A-Za-z]+$/.test(a) && /f/.test(a)))
    if (hasRecursive && hasForce) {
      return { reason: 'High-risk: recursive force delete', patternKey: 'rm:rf' }
    }
  }

  if ((cmd === 'remove-item' || cmd === 'ri') && args.some(a => /^-(?:recurse|r|force|fo)\b/i.test(a))) {
    return { reason: 'High-risk: recursive or forced deletion (PowerShell)', patternKey: 'pwsh:remove-item-recurse' }
  }

  if (cmd === 'git') {
    const gitParsed = parseGitCliInvocation(args)
    if (gitParsed.hasDangerousConfigOrExecFlag) {
      return { reason: 'High-risk: inline Git configuration or helper override may execute arbitrary commands', patternKey: 'git:config-override' }
    }
    if (gitParsed.gitDirTargets.length > 0 || gitParsed.workTreeTargets.length > 0) {
      const allExternal = [...gitParsed.gitDirTargets, ...gitParsed.workTreeTargets]
      if (allExternal.some(p => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('~') || p.split(/[\\/]+/).includes('..'))) {
        return { reason: 'High-risk: Git --git-dir or --work-tree targets an external path', patternKey: 'git:external-dir' }
      }
    }
    const sub = gitParsed.subcommand
    const subArgs = gitParsed.subArgs
    if (sub === 'push') {
      const force = subArgs.some(a => a === '-f' || a === '--force' || a.startsWith('--force-with-lease'))
      return force
        ? { reason: 'High-risk: force push may overwrite remote history', patternKey: 'git:push-force' }
        : { reason: 'External action: pushes local changes to a remote repository', patternKey: 'git:push' }
    }
    if (sub === 'commit') {
      return { reason: 'Repository state change: use git_commit for isolated, auditable commits', patternKey: 'git:commit' }
    }
    if (['switch', 'checkout', 'merge', 'rebase', 'stash', 'restore'].includes(sub)) {
      return { reason: 'Repository state change: raw Git command may change the working tree or history', patternKey: `git:${sub}` }
    }
    if (sub === 'reset') {
      return subArgs.includes('--hard')
        ? { reason: 'High-risk: discards uncommitted changes', patternKey: 'git:reset-hard' }
        : { reason: 'Repository state change: reset may alter the index, working tree, or history', patternKey: 'git:reset' }
    }
    if (sub === 'branch' && subArgs.some(a => a === '-d' || a === '-D' || a === '--delete')) {
      return { reason: 'Repository state change: deletes a Git branch', patternKey: 'git:branch-delete' }
    }
    if (sub === 'clean' && subArgs.some(a => /^-[A-Za-z]*f/.test(a) || a === '--force')) {
      return { reason: 'High-risk: removes untracked files', patternKey: 'git:clean' }
    }
    if (sub === 'config') {
      const isRead = subArgs.some(a => a === '--get' || a === '--get-all' || a === '--list' || a === '-l')
      if (!isRead) {
        return { reason: 'High-risk: mutating Git configuration may register execution hooks', patternKey: 'git:config-write' }
      }
    }
  }

  if ((cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun' || cmd === 'cargo') && args.includes('publish')) {
    return { reason: 'High-risk: publishes package to registry', patternKey: `${cmd}:publish` }
  }

  if (cmd === 'twine' && args.includes('upload')) {
    return { reason: 'High-risk: uploads package to PyPI registry', patternKey: 'twine:upload' }
  }

  if (cmd === 'docker' && args.includes('run') && args.some(a => a === '--privileged' || a.startsWith('-v') || a.startsWith('--volume'))) {
    return { reason: 'High-risk: privileged or host-mounted container execution', patternKey: 'docker:privileged' }
  }

  return null
}

export function isAstCommandStrictlyReadOnly(cmdObj: ExtractedShellCommand, platform: NodeJS.Platform): boolean {
  if (
    cmdObj.hasOutputRedirect
    || cmdObj.hasCommandSubstitution
    || cmdObj.hasProcessSubstitution
    || cmdObj.inSubshell
    || cmdObj.inBackground
    || cmdObj.inFunctionDef
    || cmdObj.hasDynamicCommandName
    || cmdObj.hasDynamicFlagExpansion
    || cmdObj.hasUncertainVarExpansion
    || cmdObj.hasAnyVarExpansion
    || cmdObj.hasDynamicExpansion
    || cmdObj.hasBacktickObfuscation
    || cmdObj.hasCallOperator
  ) {
    return false
  }

  const argv = unwrapTokensConservative(cmdObj.envAssignments, cmdObj.argv)
  if (!argv || argv.length === 0) return false
  const cmd = argv[0]!.replace(/^.*[\\/]/, '').toLowerCase()
  const args = argv.slice(1)

  if (SHELL_INTERPRETERS.has(cmd)) return false
  if (detectInlineCodeInterpreter(argv)) return false

  if (platform === 'win32' && PURE_READONLY_POWERSHELL_CMDLETS.has(cmd)) {
    return true
  }

  if (cmd === 'test' || cmd === '[' || cmd === '[[') {
    return !args.includes('-v')
  }
  if (cmd === 'command') {
    return args.length >= 2 && (args[0] === '-v' || args[0] === '-V')
  }
  if (cmd === 'printf') {
    return !args.includes('-v')
  }
  if (cmd === 'find') {
    return !args.some(a => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fls', '-fprint0'].includes(a))
  }
  if (cmd === 'fd' || cmd === 'fdfind') {
    return !args.some(a => a === '-x' || a === '-X' || a === '--exec' || a === '--exec-batch')
  }
  if (cmd === 'sed') {
    if (args.some(a => a === '-i' || a.startsWith('-i') || a === '--in-place')) return false
    return args.includes('-n') || args.includes('--quiet') || args.includes('--silent')
  }
  if (cmd === 'git') {
    const gitParsed = parseGitCliInvocation(args)
    if (gitParsed.hasDangerousConfigOrExecFlag) return false
    if (gitParsed.gitDirTargets.length > 0 || gitParsed.workTreeTargets.length > 0) return false
    if (gitParsed.chdirTargets.some(t => !isRelativeContainedGitPath(t))) return false
    if (args.some(a => a === '--output' || a.startsWith('--output='))) return false

    const sub = gitParsed.subcommand
    const subArgs = gitParsed.subArgs
    if (['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'shortlog', 'describe'].includes(sub)) {
      return !subArgs.some(a => a === '--output' || a.startsWith('--output='))
    }
    if (sub === 'branch') {
      return subArgs.length === 0 || subArgs.every(a => ['--show-current', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--list'].includes(a))
    }
    if (sub === 'remote') {
      return subArgs.length === 0 || (subArgs.length === 1 && subArgs[0] === '-v')
    }
    return false
  }
  if (
    cmd === 'node'
    || cmd === 'python'
    || cmd === 'python3'
    || cmd === 'npm'
    || cmd === 'pnpm'
    || cmd === 'yarn'
    || cmd === 'bun'
    || cmd === 'cargo'
    || cmd === 'go'
    || cmd === 'rustc'
    || cmd === 'tsc'
  ) {
    return args.length === 1 && (args[0] === '-v' || args[0] === '--version' || args[0] === 'version')
  }
  return PURE_READONLY_COMMANDS.has(cmd)
}

export function findProtectedMutationTargetFromAst(
  redirections: readonly ExtractedShellRedirection[],
  argv: readonly string[],
): string | undefined {
  for (const redir of redirections) {
    if (redir.isOutput && PROTECTED_PATH_SEGMENT_RE.test(redir.target)) {
      return redir.target
    }
  }
  if (!argv.length) return undefined
  const cmd = normalizeHeadBinary(argv[0]!)
  const args = argv.slice(1)

  if (cmd === 'dd') {
    for (const arg of args) {
      if (arg.toLowerCase().startsWith('of=')) {
        const ofTarget = arg.slice(3)
        if (PROTECTED_PATH_SEGMENT_RE.test(ofTarget)) return ofTarget
      }
    }
  }

  if (cmd === 'find') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      if ((a === '-fprint' || a === '-fprintf' || a === '-fls' || a === '-fprint0') && args[i + 1]) {
        if (PROTECTED_PATH_SEGMENT_RE.test(args[i + 1]!)) return args[i + 1]!
      }
      if (a === '-delete') {
        for (const p of args) {
          if (!p.startsWith('-') && PROTECTED_PATH_SEGMENT_RE.test(p)) return p
        }
      }
    }
  }

  const inlineHit = detectInlineCodeInterpreter(argv)
  if (inlineHit) {
    for (const code of inlineHit.codePayloads) {
      const m = INLINE_PROTECTED_PATH_LITERAL_RE.exec(code)
      if (m?.[1]) return m[1]
    }
  }

  if (MUTATING_FILE_COMMANDS.has(cmd)) {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!
      if (cmd === 'tar') {
        if ((arg === '-C' || arg === '--directory') && args[i + 1] && PROTECTED_PATH_SEGMENT_RE.test(args[i + 1]!)) {
          return args[i + 1]!
        }
        if (arg.startsWith('-C') && arg.length > 2 && PROTECTED_PATH_SEGMENT_RE.test(arg.slice(2))) {
          return arg.slice(2)
        }
        if (arg.startsWith('--directory=') && PROTECTED_PATH_SEGMENT_RE.test(arg.slice('--directory='.length))) {
          return arg.slice('--directory='.length)
        }
      }
      if (cmd === 'unzip') {
        if (arg === '-d' && args[i + 1] && PROTECTED_PATH_SEGMENT_RE.test(args[i + 1]!)) {
          return args[i + 1]!
        }
        if (arg.startsWith('-d') && arg.length > 2 && PROTECTED_PATH_SEGMENT_RE.test(arg.slice(2))) {
          return arg.slice(2)
        }
      }
      if (cmd === 'patch') {
        if ((arg === '-o' || arg === '--output' || arg === '-d' || arg === '--directory') && args[i + 1] && PROTECTED_PATH_SEGMENT_RE.test(args[i + 1]!)) {
          return args[i + 1]!
        }
        if (arg.startsWith('--output=') && PROTECTED_PATH_SEGMENT_RE.test(arg.slice('--output='.length))) {
          return arg.slice('--output='.length)
        }
      }
      if ((arg === '-t' || arg === '--target-directory') && args[i + 1] && PROTECTED_PATH_SEGMENT_RE.test(args[i + 1]!)) {
        return args[i + 1]!
      }
      if (arg.startsWith('--target-directory=') && PROTECTED_PATH_SEGMENT_RE.test(arg.slice('--target-directory='.length))) {
        return arg.slice('--target-directory='.length)
      }
      if (arg.startsWith('-')) continue
      if (PROTECTED_PATH_SEGMENT_RE.test(arg)) return arg
    }
  }
  return undefined
}
