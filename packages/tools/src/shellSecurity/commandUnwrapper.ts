import {
  CONSERVATIVE_WRAPPERS,
  ENV_ASSIGNMENT_RE,
  MAX_WRAPPER_UNWRAP_DEPTH,
  PURE_READONLY_COMMANDS,
  SAFE_LEADING_ENV_VARS,
  WRAPPER_COMMANDS,
  XARGS_ARG_TAKING_LONG_FLAGS,
  XARGS_ARG_TAKING_SHORT_FLAGS,
  type NestedShellScriptRef,
} from './catalogs'

export function normalizeHeadBinary(rawToken: string): string {
  const strippedZshEq = rawToken.startsWith('=') && rawToken.length > 1 ? rawToken.slice(1) : rawToken
  return strippedZshEq.replace(/^.*[\\/]/, '').toLowerCase()
}

function extractXargsSubcommand(args: readonly string[]): string[] {
  let i = 0
  while (i < args.length) {
    const a = args[i]!
    if (a === '--') {
      i += 1
      break
    }
    if (!a.startsWith('-') || a === '-') {
      break
    }
    if (XARGS_ARG_TAKING_SHORT_FLAGS.has(a) || XARGS_ARG_TAKING_LONG_FLAGS.has(a)) {
      i += 2
      continue
    }
    if (/^-[IJLnPsEeda].+/.test(a)) {
      i += 1
      continue
    }
    if (a.includes('=')) {
      i += 1
      continue
    }
    i += 1
  }
  return args.slice(i)
}

function extractFindExecSubcommands(args: readonly string[]): string[][] {
  const results: string[][] = []
  let i = 0
  while (i < args.length) {
    const a = args[i]!
    if (a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir') {
      const child: string[] = []
      i += 1
      while (i < args.length) {
        const cur = args[i]!
        if (cur === ';' || cur === '+') {
          i += 1
          break
        }
        child.push(cur)
        i += 1
      }
      if (child.length > 0) results.push(child)
      continue
    }
    i += 1
  }
  return results
}

function extractFdExecSubcommands(args: readonly string[]): string[][] {
  const results: string[][] = []
  let i = 0
  while (i < args.length) {
    const a = args[i]!
    if (a === '-x' || a === '--exec' || a === '-X' || a === '--exec-batch') {
      const child: string[] = []
      i += 1
      while (i < args.length) {
        const cur = args[i]!
        if (cur === ';') {
          i += 1
          break
        }
        child.push(cur)
        i += 1
      }
      if (child.length > 0) results.push(child)
      continue
    }
    i += 1
  }
  return results
}

/**
 * Aggressive command unwrapping for `deny` and `ask` detection (max depth 8, fail-closed above 8).
 */
export function unwrapTokensAggressive(
  tokens: readonly string[],
  depth = 0,
  upstreamPipeLiteral?: string,
): {
  argv: string[]
  nestedArgvs: string[][]
  nestedShellScripts: string[]
  nestedShellRefs: NestedShellScriptRef[]
  hasEncodedCommandFlag: boolean
  hasDynamicBatchExec: boolean
  exceededDepth: boolean
} {
  if (depth > MAX_WRAPPER_UNWRAP_DEPTH) {
    return {
      argv: [...tokens],
      nestedArgvs: [],
      nestedShellScripts: [],
      nestedShellRefs: [],
      hasEncodedCommandFlag: false,
      hasDynamicBatchExec: false,
      exceededDepth: true,
    }
  }
  let idx = 0
  while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx]!)) {
    idx += 1
  }
  if (idx >= tokens.length) {
    return {
      argv: [],
      nestedArgvs: [],
      nestedShellScripts: [],
      nestedShellRefs: [],
      hasEncodedCommandFlag: false,
      hasDynamicBatchExec: false,
      exceededDepth: false,
    }
  }

  const rawHeadToken = tokens[idx]!
  const head = normalizeHeadBinary(rawHeadToken)
  if (WRAPPER_COMMANDS.has(head)) {
    idx += 1
    while (idx < tokens.length) {
      const tok = tokens[idx]!
      if (tok === '--') {
        idx += 1
        break
      }
      if (head === 'env' && ENV_ASSIGNMENT_RE.test(tok)) {
        idx += 1
        continue
      }
      if ((head === 'timeout' || head === 'nice') && /^-/.test(tok)) {
        idx += 1
        if ((tok === '-n' || tok === '-k' || tok === '-s') && idx < tokens.length) idx += 1
        continue
      }
      if (head === 'timeout' && /^\d+(?:\.\d+)?[smhd]?$/.test(tok)) {
        idx += 1
        break
      }
      if (head === 'command' && (tok === '-v' || tok === '-V')) {
        return {
          argv: ['command', tok, ...tokens.slice(idx + 1)],
          nestedArgvs: [],
          nestedShellScripts: [],
          nestedShellRefs: [],
          hasEncodedCommandFlag: false,
          hasDynamicBatchExec: false,
          exceededDepth: false,
        }
      }
      if (tok.startsWith('-')) {
        idx += 1
        continue
      }
      break
    }
    return unwrapTokensAggressive(tokens.slice(idx), depth + 1, upstreamPipeLiteral)
  }

  const normalizedHead = rawHeadToken.startsWith('=') && rawHeadToken.length > 1
    ? rawHeadToken.slice(1)
    : rawHeadToken
  const argv = [normalizedHead, ...tokens.slice(idx + 1)]
  const nestedArgvs: string[][] = []
  const nestedShellScripts: string[] = []
  const nestedShellRefs: NestedShellScriptRef[] = []
  let hasEncodedCommandFlag = false
  let hasDynamicBatchExec = false
  let exceededDepth = false

  const recurseChildArgv = (childTokens: readonly string[], childUpstream?: string) => {
    const sub = unwrapTokensAggressive(childTokens, depth + 1, childUpstream)
    if (sub.exceededDepth) exceededDepth = true
    if (sub.hasEncodedCommandFlag) hasEncodedCommandFlag = true
    if (sub.hasDynamicBatchExec) hasDynamicBatchExec = true
    if (sub.argv.length > 0) nestedArgvs.push(sub.argv)
    nestedArgvs.push(...sub.nestedArgvs)
    nestedShellScripts.push(...sub.nestedShellScripts)
    nestedShellRefs.push(...sub.nestedShellRefs)
  }

  if (['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh'].includes(head)) {
    for (let j = 1; j < argv.length; j += 1) {
      const flag = argv[j]!
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(flag) && argv[j + 1]) {
        nestedShellScripts.push(argv[j + 1]!)
        nestedShellRefs.push({ dialect: 'bash', script: argv[j + 1]! })
        break
      }
    }
  } else if (head === 'powershell' || head === 'powershell.exe' || head === 'pwsh' || head === 'pwsh.exe') {
    for (let j = 1; j < argv.length; j += 1) {
      const flag = argv[j]!.toLowerCase()
      if (/^-(?:e|ec|enc|encodedcommand)$/.test(flag)) {
        hasEncodedCommandFlag = true
      }
      if ((flag === '-c' || flag === '-command') && argv[j + 1]) {
        nestedShellScripts.push(argv[j + 1]!)
        nestedShellRefs.push({ dialect: 'powershell', script: argv[j + 1]! })
        break
      }
    }
  } else if (head === 'cmd' || head === 'cmd.exe') {
    for (let j = 1; j < argv.length; j += 1) {
      if (argv[j]!.toLowerCase() === '/c' && argv[j + 1]) {
        const joined = argv.slice(j + 1).join(' ')
        nestedShellScripts.push(joined)
        nestedShellRefs.push({ dialect: 'powershell', script: joined })
        break
      }
    }
  } else if (head === 'xargs') {
    const childTokens = extractXargsSubcommand(argv.slice(1))
    const effectiveChild = childTokens.length > 0 ? childTokens : ['echo']
    const upstreamTokens = upstreamPipeLiteral
      ? upstreamPipeLiteral.split(/[\s\0]+/).filter(Boolean)
      : []
    const withUpstream = upstreamTokens.length > 0
      ? [...effectiveChild, ...upstreamTokens]
      : effectiveChild
    recurseChildArgv(withUpstream)
    const childHead = normalizeHeadBinary(effectiveChild[0]!)
    if (!PURE_READONLY_COMMANDS.has(childHead)) {
      hasDynamicBatchExec = true
    }
  } else if (head === 'find') {
    const execChildren = extractFindExecSubcommands(argv.slice(1))
    for (const child of execChildren) {
      recurseChildArgv(child)
      const childHead = normalizeHeadBinary(child[0]!)
      if (!PURE_READONLY_COMMANDS.has(childHead)) {
        hasDynamicBatchExec = true
      }
    }
  } else if (head === 'fd' || head === 'fdfind') {
    const execChildren = extractFdExecSubcommands(argv.slice(1))
    for (const child of execChildren) {
      recurseChildArgv(child)
      const childHead = normalizeHeadBinary(child[0]!)
      if (!PURE_READONLY_COMMANDS.has(childHead)) {
        hasDynamicBatchExec = true
      }
    }
  } else if (head === 'trap') {
    const trapArgs = argv.slice(1)
    if (trapArgs.length > 0 && trapArgs[0] !== '-p' && trapArgs[0] !== '-l') {
      const actionIdx = trapArgs[0] === '--' ? 1 : 0
      const action = trapArgs[actionIdx]
      if (action && action !== '-' && !/^\d+$/.test(action)) {
        nestedShellScripts.push(action)
        nestedShellRefs.push({ dialect: 'bash', script: action })
      }
    }
  }

  return {
    argv,
    nestedArgvs,
    nestedShellScripts,
    nestedShellRefs,
    hasEncodedCommandFlag,
    hasDynamicBatchExec,
    exceededDepth,
  }
}

/**
 * Conservative command unwrapping for read-only / auto-allow checks:
 * Never strips dangerous env vars (PATH, LD_PRELOAD, NODE_OPTIONS) and never strips `FOO=bar` after `nohup`.
 */
export function unwrapTokensConservative(
  envAssignments: ReadonlyArray<{ name: string; value: string; hasDynamicPart: boolean }>,
  argvTokens: readonly string[],
): string[] | null {
  for (const asgn of envAssignments) {
    if (asgn.hasDynamicPart) return null
    if (!SAFE_LEADING_ENV_VARS.has(asgn.name.toUpperCase())) return null
  }
  let idx = 0
  while (idx < argvTokens.length) {
    const rawTok = argvTokens[idx]!
    if (rawTok.startsWith('=')) return null
    const head = rawTok.replace(/^.*[\\/]/, '').toLowerCase()
    if (!CONSERVATIVE_WRAPPERS.has(head)) break
    idx += 1
    if (head === 'timeout') {
      if (idx >= argvTokens.length || !/^\d+(?:\.\d+)?[smhd]?$/.test(argvTokens[idx]!)) return null
      idx += 1
    } else if (idx < argvTokens.length && argvTokens[idx]!.startsWith('-')) {
      return null
    }
    // Reject `nohup FOO=bar cmd` (HackerOne #3543050 differential)
    if (idx < argvTokens.length && ENV_ASSIGNMENT_RE.test(argvTokens[idx]!)) return null
  }
  return idx < argvTokens.length ? argvTokens.slice(idx) : null
}
