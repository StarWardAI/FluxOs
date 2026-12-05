import { hasDangerousExecEnvOverride } from '@fluxos/platform/envScrubber'
import {
  deobfuscateShellCommand,
  parseBashAst,
  parsePowerShellAst,
  type ExtractedShellCommand,
  type ExtractedShellRedirection,
} from './shellAst'
import {
  DYNAMIC_ARG_SENSITIVE_COMMANDS,
  DYNAMIC_OUTSIDE_PATH_RE,
  MAX_WRAPPER_UNWRAP_DEPTH,
  SHELL_INTERPRETERS,
  type NestedShellScriptRef,
  type ShellSecurityAnalysis,
  type ShellSecurityOptions,
} from './shellSecurity/catalogs'
import {
  checkDestructiveDenyTokens,
  checkHighRiskAskTokens,
  findProtectedMutationTargetFromAst,
  isAstCommandStrictlyReadOnly,
} from './shellSecurity/classifiers'
import { normalizeHeadBinary, unwrapTokensAggressive } from './shellSecurity/commandUnwrapper'
import {
  detectParserDifferentialIssues,
  parseGitCliInvocation,
  shellDialectForInterpreter,
  stripSafeSingleQuotedHeredocs,
} from './shellSecurity/gitAndSegments'

const DROP_SQL_RE = /\bDROP\s+(?:TABLE|DATABASE)\b/i
const TRUNCATE_SQL_RE = /\bTRUNCATE\s+TABLE\b/i
const TILDE_PATH_TOKEN_RE = /^~(?:[\\/]|$)/

const INERT_TEXT_PRINT_COMMANDS = new Set([
  'echo',
  'printf',
  'write-output',
])

const INERT_TEXT_SEARCH_COMMANDS = new Set([
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'ag',
  'ack',
  'select-string',
  'sls',
])

const INERT_GIT_TEXT_SUBCOMMANDS = new Set([
  'commit',
  'log',
  'grep',
  'show',
  'diff',
  'tag',
  'status',
  'branch',
])

function isInertTextArgCommand(argv: readonly string[]): boolean {
  if (argv.length === 0) return false
  const cmd = normalizeHeadBinary(argv[0]!)
  if (INERT_TEXT_PRINT_COMMANDS.has(cmd) || INERT_TEXT_SEARCH_COMMANDS.has(cmd)) return true
  if (cmd === 'git') {
    const gitParsed = parseGitCliInvocation(argv.slice(1))
    return INERT_GIT_TEXT_SUBCOMMANDS.has(gitParsed.subcommand)
  }
  return false
}

function detectSqlMutationFromAst(
  extractedCommands: readonly (readonly string[])[],
  astCommands: readonly ExtractedShellCommand[],
  effectiveRawText: string,
  astParsedCleanly: boolean,
): 'drop' | 'truncate' | null {
  if (!astParsedCleanly) {
    if (DROP_SQL_RE.test(effectiveRawText)) return 'drop'
    if (TRUNCATE_SQL_RE.test(effectiveRawText)) return 'truncate'
    return null
  }

  for (const argv of extractedCommands) {
    if (argv.length <= 1 || isInertTextArgCommand(argv)) continue
    const argText = argv.slice(1).join(' ')
    if (DROP_SQL_RE.test(argText)) return 'drop'
    if (TRUNCATE_SQL_RE.test(argText)) return 'truncate'
  }

  for (const cmdObj of astCommands) {
    if (!cmdObj.upstreamPipeLiteral || cmdObj.argv.length === 0) continue
    const unwrapped = unwrapTokensAggressive(cmdObj.argv, 0, cmdObj.upstreamPipeLiteral).argv
    if (unwrapped.length === 0 || isInertTextArgCommand(unwrapped)) continue
    if (DROP_SQL_RE.test(cmdObj.upstreamPipeLiteral)) return 'drop'
    if (TRUNCATE_SQL_RE.test(cmdObj.upstreamPipeLiteral)) return 'truncate'
  }

  return null
}

function hasDynamicOutsidePathFromAst(
  extractedCommands: readonly (readonly string[])[],
  astCommands: readonly ExtractedShellCommand[],
  allRedirections: readonly ExtractedShellRedirection[],
  effectiveRawText: string,
  astParsedCleanly: boolean,
): boolean {
  if (!astParsedCleanly) {
    return DYNAMIC_OUTSIDE_PATH_RE.test(effectiveRawText)
  }

  if (allRedirections.some(r => DYNAMIC_OUTSIDE_PATH_RE.test(r.target))) {
    return true
  }

  for (const cmdObj of astCommands) {
    const argv = unwrapTokensAggressive(cmdObj.argv, 0, cmdObj.upstreamPipeLiteral).argv
    if (argv.length <= 1) continue
    const cmd = normalizeHeadBinary(argv[0]!)
    if (INERT_TEXT_PRINT_COMMANDS.has(cmd)) continue
    if (cmd === 'git') {
      const gitParsed = parseGitCliInvocation(argv.slice(1))
      if (INERT_GIT_TEXT_SUBCOMMANDS.has(gitParsed.subcommand)) continue
    }
    if (INERT_TEXT_SEARCH_COMMANDS.has(cmd)) {
      // Only flag search commands when an argument actually expands a home var or targets ~/...
      const args = argv.slice(1)
      if (args.some(arg => TILDE_PATH_TOKEN_RE.test(arg))) return true
      if (cmdObj.hasAnyVarExpansion && args.some(arg => DYNAMIC_OUTSIDE_PATH_RE.test(arg))) return true
      continue
    }
    if (argv.slice(1).some(arg => DYNAMIC_OUTSIDE_PATH_RE.test(arg))) {
      return true
    }
  }

  for (const argv of extractedCommands) {
    if (argv.length <= 1 || isInertTextArgCommand(argv)) continue
    if (argv.slice(1).some(arg => DYNAMIC_OUTSIDE_PATH_RE.test(arg))) {
      return true
    }
  }

  return false
}

export * from './shellAst'
export * from './shellSecurity/catalogs'
export * from './shellSecurity/gitAndSegments'
export * from './shellSecurity/commandUnwrapper'
export * from './shellSecurity/classifiers'

function analyzeSingleShellCommandView(
  trimmed: string,
  options: ShellSecurityOptions,
  platform: NodeJS.Platform,
): ShellSecurityAnalysis {
  const heredocStripped = platform === 'win32'
    ? { text: trimmed, hadUnsafeHeredoc: false }
    : stripSafeSingleQuotedHeredocs(trimmed)
  const effectiveRawText = heredocStripped.hadUnsafeHeredoc ? trimmed : heredocStripped.text

  const rootAst = platform === 'win32'
    ? parsePowerShellAst(trimmed, options.astBudgets)
    : parseBashAst(trimmed, options.astBudgets)

  const astCommands: ExtractedShellCommand[] = rootAst.kind === 'ok'
    ? [...rootAst.commands]
    : [...rootAst.partialCommands]
  const allRedirections: ExtractedShellRedirection[] = rootAst.kind === 'ok'
    ? [...rootAst.allRedirections]
    : astCommands.flatMap(c => c.redirections)

  const extractedCommands: string[][] = []
  let exceededDepth = false
  let nestedTooComplexReason: string | undefined
  let hasEncodedPowerShellFlag = false
  let hasDotNetStaticInvoke = 'hasDotNetStaticInvoke' in rootAst ? rootAst.hasDotNetStaticInvoke : false
  let hasStdinShellExec = false
  let hasDynamicBatchExec = false

  const collectAndUnwrap = (cmds: readonly ExtractedShellCommand[], depth: number) => {
    for (const cmdObj of cmds) {
      const unwrapped = unwrapTokensAggressive(cmdObj.argv, depth, cmdObj.upstreamPipeLiteral)
      if (unwrapped.exceededDepth) exceededDepth = true
      if (unwrapped.hasEncodedCommandFlag) hasEncodedPowerShellFlag = true
      if (unwrapped.hasDynamicBatchExec) hasDynamicBatchExec = true
      if (unwrapped.argv.length > 0) {
        extractedCommands.push(unwrapped.argv)
      }
      for (const childArgv of unwrapped.nestedArgvs) {
        if (childArgv.length > 0) {
          extractedCommands.push(childArgv)
        }
      }

      const nestedRefs: NestedShellScriptRef[] = [...unwrapped.nestedShellRefs]

      const headBin = unwrapped.argv[0] ? normalizeHeadBinary(unwrapped.argv[0]) : ''
      if (SHELL_INTERPRETERS.has(headBin) && unwrapped.nestedShellRefs.length === 0) {
        const dialect = shellDialectForInterpreter(headBin)
        const inputRedirs = cmdObj.redirections.filter(r => !r.isOutput)
        if (cmdObj.receivesPipeInput || inputRedirs.length > 0 || cmdObj.hasProcessSubstitution) {
          hasStdinShellExec = true
        }
        if (cmdObj.upstreamPipeLiteral && cmdObj.upstreamPipeLiteral.trim().length > 0) {
          nestedRefs.push({ dialect, script: cmdObj.upstreamPipeLiteral })
        }
        for (const ir of inputRedirs) {
          if (ir.op === '<<<' && ir.target.trim().length > 0) {
            nestedRefs.push({ dialect, script: ir.target })
          } else if ((ir.op === '<<' || ir.op === '<<-') && ir.heredocBody && ir.heredocBody.trim().length > 0) {
            nestedRefs.push({ dialect, script: ir.heredocBody })
          }
        }
      }

      for (const nestedRef of nestedRefs) {
        if (depth >= MAX_WRAPPER_UNWRAP_DEPTH) {
          exceededDepth = true
          continue
        }
        if (nestedRef.dialect === 'powershell') {
          const innerPs = parsePowerShellAst(nestedRef.script, options.astBudgets)
          if (innerPs.hasDotNetStaticInvoke) hasDotNetStaticInvoke = true
          if (innerPs.kind === 'too-complex') {
            nestedTooComplexReason ??= innerPs.reason
            collectAndUnwrap(innerPs.partialCommands, depth + 1)
          } else {
            allRedirections.push(...innerPs.allRedirections)
            astCommands.push(...innerPs.commands)
            collectAndUnwrap(innerPs.commands, depth + 1)
          }
        } else {
          const innerBash = parseBashAst(nestedRef.script, options.astBudgets)
          if (innerBash.kind === 'too-complex') {
            nestedTooComplexReason ??= innerBash.reason
            collectAndUnwrap(innerBash.partialCommands, depth + 1)
          } else {
            if (innerBash.hadUnsafeHeredoc) {
              nestedTooComplexReason ??= 'Nested command uses unquoted heredoc expansion'
            }
            allRedirections.push(...innerBash.allRedirections)
            astCommands.push(...innerBash.commands)
            collectAndUnwrap(innerBash.commands, depth + 1)
          }
        }
      }
    }
  }
  collectAndUnwrap([...astCommands], 0)

  const hasDangerousEnv = astCommands.some(c =>
    c.envAssignments.length > 0
    && hasDangerousExecEnvOverride(Object.fromEntries(c.envAssignments.map(a => [a.name, a.value]))),
  )

  const astParsedCleanly = rootAst.kind === 'ok'
    && !nestedTooComplexReason
    && extractedCommands.length > 0

  const allInertTextCommands = extractedCommands.length > 0
    && extractedCommands.every(argv => isInertTextArgCommand(argv))

  if (!astParsedCleanly || astCommands.some(c => c.inFunctionDef) || !allInertTextCommands) {
    if (!astParsedCleanly || astCommands.some(c => c.inFunctionDef)) {
      const rawDeny = checkDestructiveDenyTokens([], effectiveRawText)
      if (rawDeny) {
        return {
          verdict: 'deny',
          reason: rawDeny,
          isReadOnly: false,
          misparsingSuspected: false,
          hasDangerousEnv,
          extractedCommands,
        }
      }
    } else if (/:\(\)\s*\{.*:\|:.*&\s*\}\s*;?\s*:/.test(effectiveRawText)) {
      return {
        verdict: 'deny',
        reason: 'Destructive: fork bomb',
        isReadOnly: false,
        misparsingSuspected: false,
        hasDangerousEnv,
        extractedCommands,
      }
    }
  }

  // On POSIX hosts, Bash AST treats trailing backslash before space (e.g. `Remove-Item C:\ -Recurse`)
  // as an escaped space rather than a Windows path separator. Re-check Windows deletion commands with
  // the PowerShell AST so Windows-targeted destructive commands are denied consistently cross-platform.
  if (platform !== 'win32' && extractedCommands.some(argv => {
    const bin = argv[0] ? normalizeHeadBinary(argv[0]) : ''
    return bin === 'remove-item' || bin === 'ri' || bin === 'del' || bin === 'erase' || bin === 'rmdir' || bin === 'rd'
  })) {
    const psAst = parsePowerShellAst(trimmed, options.astBudgets)
    const psCommands = psAst.kind === 'ok' ? psAst.commands : psAst.partialCommands
    for (const psCmd of psCommands) {
      const denyReason = checkDestructiveDenyTokens(psCmd.argv, '')
      if (denyReason) {
        return {
          verdict: 'deny',
          reason: denyReason,
          isReadOnly: false,
          misparsingSuspected: false,
          hasDangerousEnv,
          extractedCommands,
        }
      }
    }
  }

  if (!astParsedCleanly && (
    /\brm\s+(?:(?:--|--[a-z-]+|-[a-z]+)\s+)*(?:"\/"|'\/'|\/)(?:\*|(?=\s|$|[;&|]))/i.test(effectiveRawText)
    || /\b(?:del|erase|rmdir|rd)\s+(?:(?:\/[a-z]+|-[a-z]+)\s+)*(?:"[A-Z]:\\(?:\*)?"|'[A-Z]:\\(?:\*)?'|[A-Z]:\\(?:\*)?)(?:\s|$|[;&|])/i.test(effectiveRawText)
    || /\b(?:Remove-Item|ri)\b(?=[^\r\n;&|]*-(?:Recurse|r)\b)[^\r\n;&|]*(?:"[A-Z]:\\(?:\*)?"|'[A-Z]:\\(?:\*)?'|[A-Z]:\\(?:\*)?|"\/(?:\*)?"|'\/(?:\*)?'|\/(?:\*)?)(?:\s|$|[;&|])/i.test(effectiveRawText)
    || /\bformat\s+[A-Z]:/i.test(effectiveRawText)
    || /\bmkfs(?:\.[A-Za-z0-9_-]+)?\b/.test(effectiveRawText)
    || /\bdd\s+if=.*\s+of=\/dev\/(?:r?disk|[sh]d|nvme)/i.test(effectiveRawText)
  )) {
    return {
      verdict: 'deny',
      reason: 'Destructive root or raw disk operation blocked by kernel safety policy',
      isReadOnly: false,
      misparsingSuspected: false,
      hasDangerousEnv,
      extractedCommands,
    }
  }

  for (const r of allRedirections) {
    if (r.isOutput && /^\/dev\/(?:r?disk\d+|sd[a-z]\d*|hd[a-z]\d*|nvme\d+n\d+)/i.test(r.target)) {
      return {
        verdict: 'deny',
        reason: 'Destructive: redirect to raw block device',
        isReadOnly: false,
        misparsingSuspected: false,
        hasDangerousEnv,
        extractedCommands,
      }
    }
  }

  for (const argv of extractedCommands) {
    const denyReason = checkDestructiveDenyTokens(argv, astParsedCleanly ? '' : effectiveRawText)
    if (denyReason) {
      return {
        verdict: 'deny',
        reason: denyReason,
        isReadOnly: false,
        misparsingSuspected: false,
        hasDangerousEnv,
        extractedCommands,
      }
    }
  }

  let detectedProtectedTarget = findProtectedMutationTargetFromAst(allRedirections, [])
  if (!detectedProtectedTarget) {
    for (const cmdObj of astCommands) {
      const hit = findProtectedMutationTargetFromAst(cmdObj.redirections, cmdObj.argv)
      if (hit) {
        detectedProtectedTarget = hit
        break
      }
    }
  }
  if (!detectedProtectedTarget) {
    for (const argv of extractedCommands) {
      const hit = findProtectedMutationTargetFromAst([], argv)
      if (hit) {
        detectedProtectedTarget = hit
        break
      }
    }
  }

  const differentialIssue = detectParserDifferentialIssues(trimmed, platform)
  const hadUnsafeHeredoc = heredocStripped.hadUnsafeHeredoc
    || (rootAst.kind === 'ok' && 'hadUnsafeHeredoc' in rootAst && rootAst.hadUnsafeHeredoc)
  const backtickObfuscated = astCommands.some(c => c.hasBacktickObfuscation)
  const dynamicBraceExpansion = astCommands.some(c => c.hasDynamicExpansion)

  if (
    differentialIssue
    || rootAst.kind === 'too-complex'
    || nestedTooComplexReason
    || hadUnsafeHeredoc
    || exceededDepth
    || backtickObfuscated
    || dynamicBraceExpansion
  ) {
    const reason = differentialIssue
      || (rootAst.kind === 'too-complex' ? rootAst.reason : undefined)
      || nestedTooComplexReason
      || (dynamicBraceExpansion ? 'Command contains unbounded or dynamic brace expansion' : undefined)
      || (backtickObfuscated ? 'PowerShell command uses backtick token obfuscation' : undefined)
      || (exceededDepth ? 'Command wrapper nesting exceeds static safety depth' : 'Command uses unquoted heredoc expansion')
    return {
      verdict: 'ask',
      reason,
      patternKey: 'shell:parser-differential',
      isReadOnly: false,
      misparsingSuspected: true,
      hasDangerousEnv,
      ...(detectedProtectedTarget ? { touchesProtectedPath: detectedProtectedTarget } : {}),
      extractedCommands,
    }
  }

  const excludedList = (options.excludedCommands ?? []).map(item => item.trim().toLowerCase()).filter(Boolean)
  let matchedExcludedCommand: string | undefined
  if (excludedList.length > 0) {
    for (const argv of extractedCommands) {
      const cmdLine = argv.join(' ').toLowerCase()
      const bin = normalizeHeadBinary(argv[0]!)
      const hit = excludedList.find(pattern => bin === pattern || cmdLine.startsWith(`${pattern} `))
      if (hit) {
        matchedExcludedCommand = hit
        break
      }
    }
  }

  if (detectedProtectedTarget) {
    return {
      verdict: 'ask',
      reason: `Protected path safety check: command mutates "${detectedProtectedTarget}"`,
      patternKey: `protected:${detectedProtectedTarget}`,
      isReadOnly: false,
      misparsingSuspected: false,
      hasDangerousEnv,
      touchesProtectedPath: detectedProtectedTarget,
      matchedExcludedCommand,
      extractedCommands,
    }
  }

  if (hasDangerousEnv) {
    return {
      verdict: 'ask',
      reason: 'Inline environment assignment alters dynamic loader, interpreter, or execution hooks',
      patternKey: 'env:dangerous-inline',
      isReadOnly: false,
      misparsingSuspected: false,
      hasDangerousEnv: true,
      matchedExcludedCommand,
      extractedCommands,
    }
  }

  if (hasEncodedPowerShellFlag) {
    return {
      verdict: 'ask',
      reason: 'High-risk: PowerShell -EncodedCommand obscures executed script payload',
      patternKey: 'pwsh:encoded-command',
      isReadOnly: false,
      misparsingSuspected: true,
      hasDangerousEnv,
      matchedExcludedCommand,
      extractedCommands,
    }
  }

  if (hasDotNetStaticInvoke) {
    return {
      verdict: 'ask',
      reason: 'High-risk: PowerShell .NET static method invocation requires confirmation',
      patternKey: 'pwsh:dotnet-static',
      isReadOnly: false,
      misparsingSuspected: false,
      hasDangerousEnv,
      matchedExcludedCommand,
      extractedCommands,
    }
  }

  const sqlMutation = detectSqlMutationFromAst(extractedCommands, astCommands, effectiveRawText, astParsedCleanly)
  if (sqlMutation === 'drop') {
    return {
      verdict: 'ask',
      reason: 'High-risk: drops database objects',
      patternKey: 'sql:drop',
      isReadOnly: false,
      misparsingSuspected: false,
      hasDangerousEnv,
      matchedExcludedCommand,
      extractedCommands,
    }
  }
  if (sqlMutation === 'truncate') {
    return {
      verdict: 'ask',
      reason: 'High-risk: truncates table data',
      patternKey: 'sql:truncate',
      isReadOnly: false,
      misparsingSuspected: false,
      hasDangerousEnv,
      matchedExcludedCommand,
      extractedCommands,
    }
  }

  for (const argv of extractedCommands) {
    const askHit = checkHighRiskAskTokens(argv)
    if (askHit) {
      return {
        verdict: 'ask',
        reason: askHit.reason,
        patternKey: askHit.patternKey,
        isReadOnly: false,
        misparsingSuspected: false,
        hasDangerousEnv,
        matchedExcludedCommand,
        extractedCommands,
      }
    }
  }

  if (hasStdinShellExec) {
    return {
      verdict: 'ask',
      reason: 'Piped or stdin-redirected shell execution requires confirmation',
      patternKey: 'shell:stdin-exec',
      isReadOnly: false,
      misparsingSuspected: false,
      hasDangerousEnv,
      matchedExcludedCommand,
      extractedCommands,
    }
  }

  if (hasDynamicBatchExec) {
    return {
      verdict: 'ask',
      reason: 'Batch command invoker (xargs/find/fd) executing a non-read-only subcommand requires confirmation',
      patternKey: 'shell:batch-exec',
      isReadOnly: false,
      misparsingSuspected: false,
      hasDangerousEnv,
      matchedExcludedCommand,
      extractedCommands,
    }
  }

  for (const cmdObj of astCommands) {
    if (cmdObj.hasDynamicCommandName) {
      return {
        verdict: 'ask',
        reason: 'Dynamic command name via variable or command substitution requires confirmation',
        patternKey: 'shell:dynamic-command',
        isReadOnly: false,
        misparsingSuspected: true,
        hasDangerousEnv,
        matchedExcludedCommand,
        extractedCommands,
      }
    }
    if (cmdObj.hasCallOperator) {
      return {
        verdict: 'ask',
        reason: 'PowerShell call/dot-source operator (& or .) requires confirmation',
        patternKey: 'pwsh:call-operator',
        isReadOnly: false,
        misparsingSuspected: false,
        hasDangerousEnv,
        matchedExcludedCommand,
        extractedCommands,
      }
    }
    if (cmdObj.hasDynamicFlagExpansion) {
      return {
        verdict: 'ask',
        reason: 'Dynamic flag expansion from shell variable requires confirmation',
        patternKey: 'shell:dynamic-flag',
        isReadOnly: false,
        misparsingSuspected: true,
        hasDangerousEnv,
        matchedExcludedCommand,
        extractedCommands,
      }
    }
    if (cmdObj.hasUncertainVarExpansion && cmdObj.argv.length > 0) {
      const head = unwrapTokensAggressive(cmdObj.argv).argv[0]
      const normHead = head ? normalizeHeadBinary(head) : ''
      if (DYNAMIC_ARG_SENSITIVE_COMMANDS.has(normHead)) {
        return {
          verdict: 'ask',
          reason: `Uncertain or branch-reset variable expansion passed to "${normHead}" requires confirmation`,
          patternKey: `shell:uncertain-var:${normHead}`,
          isReadOnly: false,
          misparsingSuspected: false,
          hasDangerousEnv,
          matchedExcludedCommand,
          extractedCommands,
        }
      }
    }
  }

  if (hasDynamicOutsidePathFromAst(extractedCommands, astCommands, allRedirections, effectiveRawText, astParsedCleanly)) {
    return {
      verdict: 'ask',
      reason: 'Dynamic path: command may access files outside the active workspace',
      patternKey: 'path:dynamic-home',
      isReadOnly: false,
      misparsingSuspected: false,
      hasDangerousEnv,
      matchedExcludedCommand,
      extractedCommands,
    }
  }

  const isReadOnly = astCommands.length > 0
    && !hasStdinShellExec
    && !hasDynamicBatchExec
    && allRedirections.every(r => !r.isOutput && !r.hasDynamicTarget)
    && astCommands.every(c => isAstCommandStrictlyReadOnly(c, platform))

  return {
    verdict: 'allow',
    isReadOnly,
    misparsingSuspected: false,
    hasDangerousEnv,
    matchedExcludedCommand,
    extractedCommands,
  }
}

function verdictRank(v: 'allow' | 'ask' | 'deny'): number {
  if (v === 'deny') return 2
  if (v === 'ask') return 1
  return 0
}

function mergeDualViewAnalyses(
  primary: ShellSecurityAnalysis,
  secondary: ShellSecurityAnalysis,
  wasObfuscated: boolean,
): ShellSecurityAnalysis {
  const seenCmds = new Set<string>()
  const mergedExtracted: string[][] = []
  for (const list of [primary.extractedCommands, secondary.extractedCommands]) {
    for (const argv of list) {
      const key = JSON.stringify(argv)
      if (!seenCmds.has(key)) {
        seenCmds.add(key)
        mergedExtracted.push(argv)
      }
    }
  }

  const stronger = verdictRank(secondary.verdict) > verdictRank(primary.verdict) ? secondary : primary
  let finalVerdict = stronger.verdict
  let finalReason = stronger.reason ?? primary.reason ?? secondary.reason
  let finalPatternKey = stronger.patternKey ?? primary.patternKey ?? secondary.patternKey
  let misparsingSuspected = primary.misparsingSuspected || secondary.misparsingSuspected

  if (wasObfuscated && finalVerdict === 'allow') {
    finalVerdict = 'ask'
    finalReason = 'Command uses quote-concatenation, backslash, or IFS token obfuscation'
    finalPatternKey = 'shell:deobfuscated-differential'
    misparsingSuspected = true
  } else if (wasObfuscated) {
    misparsingSuspected = finalVerdict !== 'deny' ? true : false
  }

  const touchesProtectedPath = primary.touchesProtectedPath ?? secondary.touchesProtectedPath

  return {
    verdict: finalVerdict,
    ...(finalReason ? { reason: finalReason } : {}),
    ...(finalPatternKey ? { patternKey: finalPatternKey } : {}),
    isReadOnly: finalVerdict === 'allow' && !wasObfuscated && primary.isReadOnly && secondary.isReadOnly,
    misparsingSuspected,
    hasDangerousEnv: primary.hasDangerousEnv || secondary.hasDangerousEnv,
    ...(touchesProtectedPath ? { touchesProtectedPath } : {}),
    ...(primary.matchedExcludedCommand ?? secondary.matchedExcludedCommand
      ? { matchedExcludedCommand: primary.matchedExcludedCommand ?? secondary.matchedExcludedCommand }
      : {}),
    extractedCommands: mergedExtracted,
  }
}

export function analyzeShellCommandSecurity(
  command: string,
  options: ShellSecurityOptions = {},
): ShellSecurityAnalysis {
  const trimmed = command.trim()
  const platform = options.platform ?? process.platform
  if (!trimmed) {
    return {
      verdict: 'allow',
      isReadOnly: true,
      misparsingSuspected: false,
      hasDangerousEnv: false,
      extractedCommands: [],
    }
  }

  const primary = analyzeSingleShellCommandView(trimmed, options, platform)
  if (primary.verdict === 'deny') {
    return primary
  }

  if (platform !== 'win32') {
    const deob = deobfuscateShellCommand(trimmed)
    if (deob.normalized !== trimmed || deob.wasObfuscated) {
      const secondary = analyzeSingleShellCommandView(deob.normalized.trim(), options, platform)
      return mergeDualViewAnalyses(primary, secondary, deob.wasObfuscated)
    }
  }

  return primary
}
