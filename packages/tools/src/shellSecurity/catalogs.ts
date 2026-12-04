import type { ShellAstBudgetOptions } from '../shellAst'

export const MAX_WRAPPER_UNWRAP_DEPTH = 8

export const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/
export const INLINE_CARRIAGE_RETURN_RE = /\r(?!\n|$)/
export const UNICODE_WHITESPACE_RE = /[\u00A0\u1680\u2000-\u200F\u2028-\u202F\u205F\u3000\uFEFF]/
export const ANSI_C_OR_LOCALE_QUOTE_RE = /(?:^|[\s;&|()])\$['"]/
export const QUOTE_SPLIT_OBFUSCATION_RE = /[A-Za-z0-9_-](?:""|'')[A-Za-z0-9_-]|(?:^|\s)(?:"-"|'-')(?:""|'')?[A-Za-z]/
export const ZSH_EQUALS_EXPANSION_RE = /(?:^|[;&|(\s])=[A-Za-z0-9_.-]+/
export const ZSH_DYNAMIC_DIR_RE = /~\[[^\]]*\]/
export const IFS_INJECTION_RE = /\$\{?IFS(?:\b|[:#%/?+-])/
export const MIDWORD_BACKSLASH_NEWLINE_RE = /[A-Za-z0-9_.-]\\\n[A-Za-z0-9_.-]/
export const ARRAY_SUBSCRIPT_EXEC_RE = /\b(?:test|\[|\[\[|read|printf|unset|declare|typeset|local|export|readonly|wait)\b[^\n;|&]*\[[^\]]*(?:\$\(|`)/

export const SAFE_LEADING_ENV_VARS = new Set([
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'NODE_ENV',
  'RUST_LOG',
  'RUST_BACKTRACE',
  'PYTHONDONTWRITEBYTECODE',
  'PYTHONUNBUFFERED',
])

export const WRAPPER_COMMANDS = new Set([
  'sudo',
  'env',
  'nohup',
  'timeout',
  'time',
  'nice',
  'stdbuf',
  'command',
  'builtin',
  'noglob',
  'nocorrect',
  'exec',
])

export const CONSERVATIVE_WRAPPERS = new Set(['timeout', 'time', 'nice', 'nohup', 'stdbuf'])

export const SHELL_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
  'cmd',
  'cmd.exe',
])

export const EVAL_AND_DANGEROUS_BUILTINS = new Set([
  'eval',
  'source',
  '.',
  'alias',
  'unalias',
  'fc',
  'coproc',
  'trap',
  'zmodload',
  'zpty',
  'ztcp',
  'zsocket',
  'sysopen',
  'sysread',
  'syswrite',
  'syserror',
  'zf_rm',
  'zf_mv',
  'zf_ln',
  'zf_chmod',
  'zf_chown',
  'invoke-expression',
  'iex',
  'invoke-command',
  'icm',
  'invoke-item',
  'ii',
  'add-type',
  'new-object',
  'invoke-wmimethod',
  'iwmi',
  'invoke-cimmethod',
])

export const PRIVILEGE_OR_SYSTEM_COMMANDS = new Set([
  'sudo',
  'su',
  'doas',
  'pkexec',
  'launchctl',
  'systemctl',
  'csrutil',
  'spctl',
  'diskutil',
  'osascript',
  'crontab',
  'chown',
  'chgrp',
  'mount',
  'umount',
  'insmod',
  'modprobe',
  'pfctl',
  'iptables',
  'nft',
  'start-process',
  'saps',
  'set-mppreference',
  'add-mppreference',
  'set-executionpolicy',
  'stop-process',
  'spps',
  'stop-service',
  'spsv',
  'set-service',
  'new-service',
  'sc.exe',
  'reg',
  'reg.exe',
  'schtasks',
  'schtasks.exe',
  'bcdedit',
  'vssadmin',
  'wbadmin',
  'takeown',
  'icacls',
])

export const NETWORK_EGRESS_COMMANDS = new Set([
  'curl',
  'wget',
  'invoke-webrequest',
  'invoke-restmethod',
  'iwr',
  'irm',
  'start-bitstransfer',
  'ssh',
  'scp',
  'sftp',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'telnet',
  'ftp',
])

export const PURE_READONLY_COMMANDS = new Set([
  'pwd',
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'stat',
  'file',
  'which',
  'whoami',
  'id',
  'uname',
  'date',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'echo',
  'true',
  'false',
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'sort',
  'uniq',
  'cut',
  'tr',
  'diff',
  'comm',
  'du',
  'df',
  'ps',
  'printenv',
])

export const PURE_READONLY_POWERSHELL_CMDLETS = new Set([
  'get-childitem',
  'gci',
  'dir',
  'ls',
  'get-content',
  'gc',
  'cat',
  'type',
  'get-location',
  'gl',
  'pwd',
  'select-string',
  'sls',
  'measure-object',
  'measure',
  'get-item',
  'gi',
  'test-path',
  'write-output',
  'echo',
  'get-date',
  'get-filehash',
])

export const DYNAMIC_ARG_SENSITIVE_COMMANDS = new Set([
  'rm',
  'remove-item',
  'ri',
  'del',
  'erase',
  'rd',
  'rmdir',
  'mv',
  'move-item',
  'cp',
  'copy-item',
  'chmod',
  'chown',
  'dd',
  'install',
  'patch',
  'tar',
  'unzip',
  'rsync',
  'git',
  'find',
  'fd',
  'fdfind',
  'sed',
  'ln',
  'xargs',
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
  'cmd',
  'cmd.exe',
  'docker',
  'kubectl',
])

export const MUTATING_FILE_COMMANDS = new Set([
  'rm',
  'remove-item',
  'ri',
  'del',
  'erase',
  'mv',
  'move-item',
  'mi',
  'cp',
  'copy-item',
  'ci',
  'touch',
  'new-item',
  'ni',
  'set-content',
  'sc',
  'add-content',
  'ac',
  'out-file',
  'clear-content',
  'clc',
  'mkdir',
  'rmdir',
  'rd',
  'ln',
  'chmod',
  'chown',
  'truncate',
  'tee',
  'tee-object',
  'sed',
  'dd',
  'install',
  'patch',
  'tar',
  'unzip',
  'rsync',
])

export const PROTECTED_PATH_SEGMENT_RE =
  /(?:^|[\\/])(?:\.git|\.hg|\.svn|\.fluxagent|\.claude|\.codex|\.agents|\.husky|\.githooks|\.direnv|\.vscode|\.idea|\.ssh|\.gnupg|\.aws)(?:$|[\\/])|(?:^|[\\/])(?:\.gitconfig|\.gitmodules|\.bashrc|\.bash_profile|\.bash_login|\.bash_aliases|\.zshrc|\.zprofile|\.zshenv|\.zlogin|\.zlogout|\.profile|\.envrc|\.npmrc|\.yarnrc\.yml|\.mcp\.json|connections\.secrets\.json)$/i

export const DYNAMIC_OUTSIDE_PATH_RE =
  /(?:\$(?:env:)?(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)\b|\$\{(?:env:)?(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)\}|%(?:USERPROFILE|APPDATA|LOCALAPPDATA)%|(?:^|\s)~(?:[\\/]|$))/i

export const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

export const XARGS_ARG_TAKING_SHORT_FLAGS = new Set(['-I', '-J', '-L', '-n', '-P', '-s', '-E', '-e', '-d', '-a'])
export const XARGS_ARG_TAKING_LONG_FLAGS = new Set([
  '--arg-file',
  '--delimiter',
  '--eof',
  '--replace',
  '--max-lines',
  '--max-args',
  '--max-procs',
  '--max-chars',
  '--process-slot-var',
])

export const INLINE_PROTECTED_PATH_LITERAL_RE =
  /(?:['"`]|^|[\\/\s])((?:\.git|\.hg|\.svn|\.fluxagent|\.claude|\.codex|\.agents|\.husky|\.githooks|\.ssh|\.gnupg|\.aws)(?:[\\/][^'"`\s)]*)?|\.gitconfig|\.gitmodules|\.bashrc|\.bash_profile|\.bash_login|\.bash_aliases|\.zshrc|\.zprofile|\.zshenv|\.zlogin|\.zlogout|\.profile|\.envrc|\.npmrc|\.yarnrc\.yml|\.mcp\.json|connections\.secrets\.json)(?=['"`]|$|[\\/\s)])/i

export const INLINE_ROOT_WIPE_RE =
  /\b(?:shutil\.rmtree\s*\(\s*['"]\/['"]|fs\.(?:rmSync|rmdirSync)\s*\(\s*['"]\/['"][^)]*recursive\s*:\s*true|FileUtils\.rm_rf\s*\(\s*['"]\/['"]|(?:os\.system|execSync|spawnSync)\s*\([^)]*\brm\s+-[rRf]+\s+\/(?:['"\s*]|$))/

export interface ParsedShellSegment {
  raw: string
  tokens: string[]
  hasOutputRedirect: boolean
  redirectTargets: string[]
  hasSubstitution: boolean
  hasSubshell: boolean
  hasBackground: boolean
}

export interface ShellSecurityAnalysis {
  verdict: 'allow' | 'ask' | 'deny'
  reason?: string
  patternKey?: string
  isReadOnly: boolean
  misparsingSuspected: boolean
  hasDangerousEnv: boolean
  touchesProtectedPath?: string
  matchedExcludedCommand?: string
  extractedCommands: string[][]
}

export interface ShellSecurityOptions {
  excludedCommands?: readonly string[]
  platform?: NodeJS.Platform
  astBudgets?: ShellAstBudgetOptions
}

export interface ParsedGitCliInvocation {
  subcommand: string
  subArgs: string[]
  hasDangerousConfigOrExecFlag: boolean
  chdirTargets: string[]
  gitDirTargets: string[]
  workTreeTargets: string[]
}

export interface NestedShellScriptRef {
  dialect: 'bash' | 'powershell'
  script: string
}

export interface InlineInterpreterHit {
  interpreter: string
  codePayloads: string[]
}
