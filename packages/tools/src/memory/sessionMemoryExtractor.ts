/**
 * Deterministic, zero-LLM session working memory extractor.
 *
 * Scans `AgentTurn[]` tool calls and structured `ToolResult` receipts to extract:
 * 1. `verifiedCommands` — reusable build/test/check commands that exited 0.
 * 2. `resolvedFailures` — failure -> file edit(s) -> verification success pairs.
 * 3. `activeFiles` — top 15 read/mutated files with latest `sourceVersion` and action.
 * 4. `pinnedDecisions` — explicit user instructions and hard constraints.
 */

import type { AgentTurn, ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import type {
  SessionActiveFile,
  SessionActiveFileAction,
  SessionPinnedDecision,
  SessionResolvedFailure,
  SessionVerifiedCommand,
  SessionWorkingMemorySnapshot,
} from '@fluxos/contracts/memoryTypes'
import { toolInvocationKey, toolResultExecutionStatus } from '@fluxos/contracts/toolResultData'
import { sanitizeMemoryText } from './sanitizer'

export type {
  SessionActiveFile,
  SessionActiveFileAction,
  SessionPinnedDecision,
  SessionResolvedFailure,
  SessionVerifiedCommand,
  SessionWorkingMemorySnapshot,
}

const MAX_VERIFIED_COMMANDS = 20
const MAX_RESOLVED_FAILURES = 15
const MAX_ACTIVE_FILES = 15
const MAX_PINNED_DECISIONS = 16
const DEFAULT_RENDER_MAX_CHARS = 4000

const COMMAND_TOOL_NAMES = new Set(['run_command', 'execute_command', 'bash', 'shell'])
const EDIT_TOOL_NAMES = new Set(['write_file', 'replace_file', 'edit_file', 'multi_edit', 'apply_patch', 'delete_file'])

const USER_ENVELOPE_STRIP_RE = /<(?:workspace_memory|system-reminder|conversation_recall|continuity_hints|today_rollup|think|thinking)\b[^>]*>[\s\S]*?<\/(?:workspace_memory|system-reminder|conversation_recall|continuity_hints|today_rollup|think|thinking)>/gi
const CODE_FENCE_STRIP_RE = /```[\s\S]*?```/g

const EXPLICIT_CONSTRAINT_EN_RE = /\b(?:do\s+not|don't|never|must(?:\s+not)?|mustn't|should\s+not|shouldn't|cannot|can't|always|strictly|only\s+(?:use|modify|edit|touch|allow|keep|run|write|import)|forbid(?:den)?|prohibit(?:ed)?|avoid|keep\b[^.!?\n]{0,80}\b(?:unchanged|intact|browser-safe|isolated|compatible|clean)|preserve|ensure|make\s+sure|required?\s+to|no\s+(?:external|vector|network|llm|fallback|alias|mock|any\b)|zero[- ](?:dependency|dependencies|llm|vector)|use\s+\S+\s+instead\s+of)\b/i
const EXPLICIT_CONSTRAINT_LABEL_RE = /^(?:rule|constraint|important|requirement|invariant|boundary|note|warning|注意|要求|规则|约束)\s*[:：]/i
const EXPLICIT_CONSTRAINT_ZH_RE = /(?:不要|禁止|严禁|切勿|不得|不能|必须|务必|只能|只允许|仅限|永远不要|绝对不要|保持|确保|请勿|避免|不允许|记住|优先使用|使用.+代替|零依赖)/
const DIRECTIVE_START_EN_RE = /^(?:please\s+)?(?:use|prefer|target|stick\s+to|run|write\s+all|format\s+with)\b/i

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i
const OUTPUT_SOURCE_VERSION_RE = /(?:sourceVersion|source_version)["'=:\s]+([a-f0-9]{64})\b/i
const OUTPUT_EXIT_CODE_RE = /(?:exit\s*code|exited\s+with(?:\s+code)?|return\s*code)\s*[:=]?\s*(-?\d+)/i
const ANSI_ESCAPE_RE = /\u001B\[[0-9;]*[A-Za-z]/g

interface IndexedToolCall {
  call: ToolCall
  effectiveName: string
  effectiveArgs: Record<string, unknown>
  turnId: string
  turnIndex: number
  timestamp: number
}

interface PendingCommandFailure {
  failedTool: string
  failedCommand: string
  runnerKey: string
  failureSummary: string
  failedTurnId: string
  failedTurnIndex: number
  fixingFiles: Set<string>
}

interface PendingEditFailure {
  failedTool: string
  targetPath: string
  failureSummary: string
  failedTurnId: string
  failedTurnIndex: number
}

interface TrackedActiveFile {
  path: string
  action: SessionActiveFileAction
  sourceVersion?: string
  touchCount: number
  lastTurnId: string
  lastTimestamp: number
  lastOrder: number
}

function unwrapToolCall(call: ToolCall): { name: string; args: Record<string, unknown> } {
  if (call.name === 'call_tool' && typeof call.arguments.name === 'string') {
    const targetName = call.arguments.name.trim()
    if (targetName && typeof call.arguments.arguments_json === 'string') {
      try {
        const parsed = JSON.parse(call.arguments.arguments_json)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { name: targetName, args: parsed as Record<string, unknown> }
        }
      } catch {
        // Keep envelope arguments if JSON is malformed.
      }
    }
  }
  return { name: call.name, args: call.arguments ?? {} }
}

function normalizeTrackedPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
}

function pathFromArgs(args?: Record<string, unknown>): string | undefined {
  if (!args) return undefined
  for (const key of ['path', 'file_path', 'filePath', 'target_path', 'targetPath']) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) {
      return normalizeTrackedPath(val)
    }
  }
  return undefined
}

function commandFromArgs(args?: Record<string, unknown>): string | undefined {
  if (!args) return undefined
  for (const key of ['command', 'cmd', 'script']) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) {
      return val.trim()
    }
  }
  return undefined
}

function cwdFromCommandOrArgs(command: string, args?: Record<string, unknown>, dataCwd?: string): { cleanCommand: string; cwd?: string } {
  const explicitCwd = (typeof dataCwd === 'string' && dataCwd.trim())
    || (typeof args?.cwd === 'string' && args.cwd.trim())
    || undefined
  const cdPrefix = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*&&\s*(.+)$/s.exec(command)
  if (cdPrefix) {
    const extractedCwd = (cdPrefix[1] || cdPrefix[2] || cdPrefix[3] || '').trim()
    const remainder = cdPrefix[4].trim()
    return {
      cleanCommand: remainder || command.trim(),
      cwd: extractedCwd || explicitCwd,
    }
  }
  return { cleanCommand: command.trim(), cwd: explicitCwd }
}

function stripLeadingEnvAssignments(command: string): string {
  let rest = command.trim()
  while (true) {
    const match = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]*)\s+/.exec(rest)
    if (!match) break
    rest = rest.slice(match[0].length).trimStart()
  }
  return rest
}

function classifyVerificationRunner(command: string, explicitRunner?: string): string | undefined {
  if (explicitRunner) return explicitRunner
  const stripped = stripLeadingEnvAssignments(command)
  if (!stripped) return undefined

  if (/\bvitest\b/.test(stripped)) return 'vitest'
  if (/\bpytest\b/.test(stripped)) return 'pytest'
  if (/\b(?:vue-)?tsc\b/.test(stripped)) return 'tsc'
  if (/\bcargo\s+(?:test|nextest|check|build|clippy|bench)\b/.test(stripped)) return 'cargo'
  if (/\bgo\s+(?:test|vet|build)\b/.test(stripped)) return 'go'
  if (/\bjest\b/.test(stripped)) return 'jest'
  if (/\bmocha\b/.test(stripped)) return 'mocha'
  if (/(?:^|[\s"'/\\])node(?:\.exe)?["']?\s+[^\n]*--test\b/.test(stripped)) return 'node-test'
  if (/\bpyright\b/.test(stripped)) return 'pyright'
  if (/\bmypy\b/.test(stripped)) return 'mypy'
  if (/\bruff\s+(?:check|format\s+--check)\b/.test(stripped)) return 'ruff'
  if (/\b(?:eslint|biome\s+check|oxlint)\b/.test(stripped)) return 'lint'
  if (/\b(?:playwright\s+test|cypress\s+run)\b/.test(stripped)) return 'e2e'
  if (/\b(?:dotnet\s+(?:test|build)|swift\s+(?:test|build)|mix\s+test|bundle\s+exec\s+rspec|(?:flutter|dart)\s+(?:test|analyze)|zig\s+(?:test|build)|phpunit|composer\s+test|sbt\s+(?:test|compile)|ctest|rake\s+test)\b/.test(stripped)) return 'test'
  if (/\b(?:gradle|\.?\/gradlew|mvn|\.?\/mvnw|bazel\s+(?:test|build)|cmake\s+--build|make\s+(?:test|check|build|all)|make$)\b/.test(stripped)) return 'build'
  if (/\brubocop\b/.test(stripped)) return 'lint'

  const pkgScript = /\b(npm|pnpm|yarn|bun)\s+(?:--prefix\s+\S+\s+)?(?:run\s+([A-Za-z0-9_:.-]+)|(test|build|check|typecheck|type-check|lint|verify)\b)/.exec(stripped)
  if (pkgScript) {
    const scriptName = (pkgScript[2] || pkgScript[3] || '').toLowerCase()
    if (/test|spec|vitest|jest|e2e/.test(scriptName)) return `${pkgScript[1]}:test`
    if (/typecheck|type-check|tsc|types/.test(scriptName)) return `${pkgScript[1]}:typecheck`
    if (/lint|check|verify|format/.test(scriptName)) return `${pkgScript[1]}:check`
    if (/build|compile|bundle/.test(scriptName)) return `${pkgScript[1]}:build`
    return pkgScript[1]
  }

  if (/\bpython3?\s+-m\s+unittest\b/.test(stripped)) return 'unittest'
  return undefined
}

function normalizeCommandSignature(command: string): string {
  return stripLeadingEnvAssignments(command).replace(/\s+/g, ' ').trim().toLowerCase()
}

function commandsShareVerificationScope(pending: PendingCommandFailure, passingRunner: string | undefined, passingCommand: string): boolean {
  const passingSig = normalizeCommandSignature(passingCommand)
  const failedSig = normalizeCommandSignature(pending.failedCommand)
  if (passingSig === failedSig) return true
  if (pending.runnerKey && passingRunner && pending.runnerKey === passingRunner) return true
  if (pending.runnerKey && passingRunner) {
    // e.g. `npm:test` and `vitest` or `npm:typecheck` and `tsc`
    const isTestA = /vitest|pytest|jest|mocha|node-test|:test$|^test$/.test(pending.runnerKey)
    const isTestB = /vitest|pytest|jest|mocha|node-test|:test$|^test$/.test(passingRunner)
    if (isTestA && isTestB) return true
    const isTypeA = /tsc|pyright|mypy|:typecheck$/.test(pending.runnerKey)
    const isTypeB = /tsc|pyright|mypy|:typecheck$/.test(passingRunner)
    if (isTypeA && isTypeB) return true
  }
  return false
}

function extractFailureSummary(result: ToolResult): string {
  if (result.data?.kind === 'command') {
    const verFailures = result.data.verification?.failures
    if (verFailures && verFailures.length > 0) {
      const first = verFailures[0]
      const loc = first.path ? `${first.path}${first.line ? `:${first.line}` : ''}` : ''
      const detail = [loc, first.name, first.message].filter(Boolean).join(' — ')
      if (detail) return sanitizeSingleLine(detail, 220)
    }
    const candidates = [result.data.error, result.data.stderr, result.data.stdout, result.output]
    for (const raw of candidates) {
      const picked = pickSalientErrorLine(raw)
      if (picked) return picked
    }
    if (result.data.process.state === 'exited') {
      return `Command exited with code ${result.data.process.exitCode}`
    }
  }
  if (result.data?.kind === 'patch' && result.data.failure) {
    const f = result.data.failure
    return sanitizeSingleLine(`${f.stage}${f.path ? ` (${f.path})` : ''}: ${f.message}`, 220)
  }
  return pickSalientErrorLine(result.output) || `Tool ${result.name} failed`
}

function pickSalientErrorLine(raw?: string): string | undefined {
  if (!raw) return undefined
  const cleaned = raw.replace(ANSI_ESCAPE_RE, '')
  const lines = cleaned
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0)
  if (lines.length === 0) return undefined

  const highSignal = lines.find(line =>
    /(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error:|Exception:|Traceback|error TS\d+|FAIL\b|FAILED\b|E\s+assert\b|panic:|cannot find|mismatch|not found)/i.test(line),
  )
  return sanitizeSingleLine(highSignal ?? lines[0], 220)
}

function sanitizeSingleLine(text: string, maxLength: number): string {
  return sanitizeMemoryText(text, { maxLength }).replace(/\s*\n+\s*/g, ' ').trim()
}

function extractPatchPathsFallback(patchText: string): Array<{ path: string; action: SessionActiveFileAction }> {
  const effects: Array<{ path: string; action: SessionActiveFileAction }> = []
  for (const line of patchText.split(/\r?\n/)) {
    const addMatch = /^\*\*\*\s+Add File:\s+(.+)$/.exec(line.trim())
    if (addMatch) {
      effects.push({ path: normalizeTrackedPath(addMatch[1]), action: 'created' })
      continue
    }
    const updateMatch = /^\*\*\*\s+Update File:\s+(.+)$/.exec(line.trim())
    if (updateMatch) {
      effects.push({ path: normalizeTrackedPath(updateMatch[1]), action: 'edited' })
      continue
    }
    const deleteMatch = /^\*\*\*\s+Delete File:\s+(.+)$/.exec(line.trim())
    if (deleteMatch) {
      effects.push({ path: normalizeTrackedPath(deleteMatch[1]), action: 'deleted' })
    }
  }
  return effects
}

function extractSourceVersionFallback(args?: Record<string, unknown>, output?: string): string | undefined {
  if (output) {
    const outMatch = OUTPUT_SOURCE_VERSION_RE.exec(output)
    if (outMatch && SHA256_HEX_RE.test(outMatch[1])) return outMatch[1].toLowerCase()
  }
  const argVer = args?.source_version ?? args?.sourceVersion
  if (typeof argVer === 'string' && SHA256_HEX_RE.test(argVer.trim())) {
    return argVer.trim().toLowerCase()
  }
  return undefined
}

function extractPinnedConstraintsFromUserText(content: string): string[] {
  const withoutEnvelopes = content
    .replace(USER_ENVELOPE_STRIP_RE, '\n')
    .replace(CODE_FENCE_STRIP_RE, '\n')
  if (!withoutEnvelopes.trim()) return []

  const extracted: string[] = []
  for (const rawLine of withoutEnvelopes.split(/\r?\n/)) {
    const strippedBullet = rawLine.trim().replace(/^(?:[-*+•]|\d+[.)])\s+/, '').trim()
    if (!strippedBullet) continue

    const clauses = strippedBullet.length > 180
      ? strippedBullet.split(/(?<=[.!?。！？；;])\s+/)
      : [strippedBullet]

    for (const rawClause of clauses) {
      const clause = rawClause.trim()
      if (clause.length < 6) continue
      const isConstraint =
        EXPLICIT_CONSTRAINT_LABEL_RE.test(clause)
        || EXPLICIT_CONSTRAINT_EN_RE.test(clause)
        || EXPLICIT_CONSTRAINT_ZH_RE.test(clause)
        || (clause.length <= 180 && DIRECTIVE_START_EN_RE.test(clause))
      if (!isConstraint) continue
      const sanitized = sanitizeSingleLine(clause, 240)
      if (sanitized.length >= 6) {
        extracted.push(sanitized)
      }
    }
  }
  return extracted
}

/**
 * Pure, deterministic, zero-network scan of `AgentTurn[]` extracting reusable
 * verified commands, resolved failure->fix pairs, active files, and user constraints.
 */
export function extractSessionWorkingMemory(turns: readonly AgentTurn[]): SessionWorkingMemorySnapshot {
  const callIndex = new Map<string, IndexedToolCall>()
  let latestTimestamp = 0

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]
    if (typeof turn.timestamp === 'number' && Number.isFinite(turn.timestamp) && turn.timestamp > latestTimestamp) {
      latestTimestamp = turn.timestamp
    }
    for (const call of turn.toolCalls ?? []) {
      const { name, args } = unwrapToolCall(call)
      const entry: IndexedToolCall = {
        call,
        effectiveName: name,
        effectiveArgs: args,
        turnId: turn.id,
        turnIndex: i,
        timestamp: turn.timestamp || 0,
      }
      callIndex.set(toolInvocationKey(call.id, call.operationIdentity), entry)
      if (!callIndex.has(call.id)) {
        callIndex.set(call.id, entry)
      }
    }
  }

  const verifiedCommandsMap = new Map<string, SessionVerifiedCommand>()
  const resolvedFailures: SessionResolvedFailure[] = []
  const unverifiedEditResolutions: SessionResolvedFailure[] = []
  const pendingCommandFailures = new Map<string, PendingCommandFailure>()
  const pendingEditFailures = new Map<string, PendingEditFailure>()
  const activeFilesMap = new Map<string, TrackedActiveFile>()
  const pinnedDecisionsMap = new Map<string, SessionPinnedDecision>()
  let fileTouchOrder = 0

  const recordFileTouch = (
    rawPath: string,
    action: SessionActiveFileAction,
    sourceVersion: string | undefined,
    turnId: string,
    timestamp: number,
  ): string | undefined => {
    const cleanPath = normalizeTrackedPath(rawPath)
    if (!cleanPath) return undefined
    fileTouchOrder += 1
    const key = cleanPath.toLowerCase()
    const existing = activeFilesMap.get(key)

    let nextAction: SessionActiveFileAction = action
    let nextVersion: string | undefined = sourceVersion
    if (action === 'deleted') {
      nextAction = 'deleted'
      nextVersion = undefined
    } else if (existing) {
      if (action === 'read' && existing.action !== 'read') {
        // Reading a file after creating/editing it in this session preserves its mutated status
        // while refreshing the observed sourceVersion.
        nextAction = existing.action === 'deleted' ? 'read' : existing.action
      }
      if (!nextVersion && action !== 'edited' && action !== 'created') {
        nextVersion = existing.sourceVersion
      } else if (!nextVersion) {
        nextVersion = existing.sourceVersion
      }
    }

    activeFilesMap.set(key, {
      path: existing?.path ?? cleanPath,
      action: nextAction,
      ...(nextVersion ? { sourceVersion: nextVersion } : {}),
      touchCount: (existing?.touchCount ?? 0) + 1,
      lastTurnId: turnId,
      lastTimestamp: timestamp,
      lastOrder: fileTouchOrder,
    })
    return cleanPath
  }

  const recordMutatedFilesForFailures = (mutatedPaths: readonly string[], turn: AgentTurn, turnIndex: number): void => {
    for (const mutatedPath of mutatedPaths) {
      for (const pending of pendingCommandFailures.values()) {
        if (pending.failedTurnIndex <= turnIndex) {
          pending.fixingFiles.add(mutatedPath)
        }
      }
      const editKey = mutatedPath.toLowerCase()
      const pendingEdit = pendingEditFailures.get(editKey)
      if (pendingEdit && pendingEdit.failedTurnIndex < turnIndex) {
        const resolved: SessionResolvedFailure = {
          failedTool: pendingEdit.failedTool,
          failureSummary: pendingEdit.failureSummary,
          fixingFiles: [mutatedPath],
          failedTurnId: pendingEdit.failedTurnId,
          resolvedTurnId: turn.id,
        }
        resolvedFailures.push(resolved)
        unverifiedEditResolutions.push(resolved)
        pendingEditFailures.delete(editKey)
      }
    }
  }

  for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
    const turn = turns[turnIndex]
    const timestamp = turn.timestamp || 0

    if (turn.role === 'user' && !turn.metadata?.internal && typeof turn.content === 'string' && turn.content.trim()) {
      for (const constraint of extractPinnedConstraintsFromUserText(turn.content)) {
        const dedupKey = constraint.toLowerCase()
        if (pinnedDecisionsMap.has(dedupKey)) pinnedDecisionsMap.delete(dedupKey)
        pinnedDecisionsMap.set(dedupKey, {
          text: constraint,
          turnId: turn.id,
          timestamp,
        })
      }
    }

    for (const result of turn.toolResults ?? []) {
      const paired = callIndex.get(toolInvocationKey(result.toolCallId, result.operationIdentity))
        ?? callIndex.get(result.toolCallId)
      const toolName = paired?.effectiveName || result.name
      const args = paired?.effectiveArgs
      const execStatus = toolResultExecutionStatus(result)

      // 1) File read & mutation tracking
      const mutatedThisResult: string[] = []
      let handledStructuredFile = false

      if (result.data?.kind === 'patch') {
        handledStructuredFile = true
        for (const eff of result.data.committed) {
          const targetPath = eff.displayPath || eff.path
          const action: SessionActiveFileAction = eff.action === 'delete'
            ? 'deleted'
            : !eff.beforeVersion
              ? 'created'
              : 'edited'
          const recorded = recordFileTouch(targetPath, action, eff.afterVersion, turn.id, timestamp)
          if (recorded) mutatedThisResult.push(recorded)
        }
        if (result.data.status === 'failed' || result.data.status === 'partial') {
          const failedPath = result.data.failure?.path || pathFromArgs(args)
          if (failedPath) {
            const cleanFailed = normalizeTrackedPath(failedPath)
            pendingEditFailures.set(cleanFailed.toLowerCase(), {
              failedTool: toolName,
              targetPath: cleanFailed,
              failureSummary: extractFailureSummary(result),
              failedTurnId: turn.id,
              failedTurnIndex: turnIndex,
            })
          }
        }
      }

      if (result.changeSummary?.path && execStatus === 'completed') {
        handledStructuredFile = true
        const cs = result.changeSummary
        const action: SessionActiveFileAction = cs.operation === 'delete'
          ? 'deleted'
          : cs.operation === 'write'
            ? (cs.createdNewFile ? 'created' : 'edited')
            : 'edited'
        const recorded = recordFileTouch(cs.path, action, cs.afterVersion, turn.id, timestamp)
        if (recorded) mutatedThisResult.push(recorded)
      }

      if (result.retrieval && execStatus === 'completed') {
        if (result.retrieval.operation === 'read_file' || result.retrieval.operation === 'code_navigation') {
          handledStructuredFile = true
          for (const res of result.retrieval.resources) {
            if (res.kind === 'file' && res.path) {
              recordFileTouch(res.path, 'read', res.sourceVersion, turn.id, timestamp)
            }
          }
        }
      }

      if (!handledStructuredFile) {
        const argPath = pathFromArgs(args)
        if (execStatus === 'completed') {
          const fallbackVersion = extractSourceVersionFallback(args, result.output)
          if (toolName === 'read_file' && argPath) {
            recordFileTouch(argPath, 'read', fallbackVersion, turn.id, timestamp)
          } else if (toolName === 'write_file' && argPath) {
            const existedBefore = activeFilesMap.has(argPath.toLowerCase())
              && activeFilesMap.get(argPath.toLowerCase())!.action !== 'deleted'
            const recorded = recordFileTouch(argPath, existedBefore ? 'edited' : 'created', fallbackVersion, turn.id, timestamp)
            if (recorded) mutatedThisResult.push(recorded)
          } else if ((toolName === 'edit_file' || toolName === 'multi_edit' || toolName === 'replace_file') && argPath) {
            const recorded = recordFileTouch(argPath, 'edited', fallbackVersion, turn.id, timestamp)
            if (recorded) mutatedThisResult.push(recorded)
          } else if (toolName === 'delete_file' && argPath) {
            const recorded = recordFileTouch(argPath, 'deleted', undefined, turn.id, timestamp)
            if (recorded) mutatedThisResult.push(recorded)
          } else if (toolName === 'apply_patch' && typeof args?.patch === 'string') {
            for (const eff of extractPatchPathsFallback(args.patch)) {
              const recorded = recordFileTouch(eff.path, eff.action, undefined, turn.id, timestamp)
              if (recorded) mutatedThisResult.push(recorded)
            }
          }
        } else if (execStatus === 'failed' && EDIT_TOOL_NAMES.has(toolName) && argPath) {
          pendingEditFailures.set(argPath.toLowerCase(), {
            failedTool: toolName,
            targetPath: argPath,
            failureSummary: extractFailureSummary(result),
            failedTurnId: turn.id,
            failedTurnIndex: turnIndex,
          })
        }
      }

      if (mutatedThisResult.length > 0) {
        recordMutatedFilesForFailures(mutatedThisResult, turn, turnIndex)
      }

      // 2) Command verification & failure->fix resolution
      const isCommandResult = result.data?.kind === 'command' || COMMAND_TOOL_NAMES.has(toolName)
      if (!isCommandResult) continue

      const cmdData = result.data?.kind === 'command' ? result.data : undefined
      const rawCommand = cmdData?.command || commandFromArgs(args)
      if (!rawCommand) continue

      const { cleanCommand, cwd } = cwdFromCommandOrArgs(rawCommand, args, cmdData?.cwd)
      const runner = classifyVerificationRunner(cleanCommand, cmdData?.verification?.runner)

      let isZeroExit = false
      let didFail = false
      if (cmdData) {
        isZeroExit =
          !result.isError
          && !result.interruption
          && cmdData.process.state === 'exited'
          && cmdData.process.exitCode === 0
          && (!cmdData.verification || cmdData.verification.status === 'passed')
        didFail =
          result.isError
          || (cmdData.process.state === 'exited' && cmdData.process.exitCode !== 0)
          || cmdData.process.state === 'execution_failed'
          || (cmdData.verification !== undefined && cmdData.verification.status === 'failed')
      } else {
        const exitMatch = OUTPUT_EXIT_CODE_RE.exec(result.output || '')
        if (exitMatch) {
          const parsedCode = Number(exitMatch[1])
          isZeroExit = !result.isError && !result.interruption && parsedCode === 0
          didFail = result.isError || parsedCode !== 0
        } else {
          isZeroExit = !result.isError && !result.interruption
          didFail = result.isError
        }
      }

      const sanitizedCommand = sanitizeSingleLine(cleanCommand, 300)

      if (isZeroExit) {
        if (runner) {
          const cmdKey = `${cwd ?? ''}::${normalizeCommandSignature(cleanCommand)}`
          if (verifiedCommandsMap.has(cmdKey)) verifiedCommandsMap.delete(cmdKey)
          verifiedCommandsMap.set(cmdKey, {
            command: sanitizedCommand,
            ...(cwd ? { cwd: sanitizeSingleLine(cwd, 180) } : {}),
            runner,
            turnId: turn.id,
            timestamp,
          })

          for (const editRes of unverifiedEditResolutions) {
            if (!editRes.verifiedByCommand) {
              editRes.verifiedByCommand = sanitizedCommand
            }
          }
          unverifiedEditResolutions.length = 0
        }

        for (const [failKey, pending] of [...pendingCommandFailures.entries()]) {
          if (
            pending.failedTurnIndex < turnIndex
            && pending.fixingFiles.size > 0
            && commandsShareVerificationScope(pending, runner, cleanCommand)
          ) {
            resolvedFailures.push({
              failedTool: pending.failedTool,
              failedCommand: pending.failedCommand,
              failureSummary: pending.failureSummary,
              fixingFiles: Array.from(pending.fixingFiles),
              verifiedByCommand: sanitizedCommand,
              failedTurnId: pending.failedTurnId,
              resolvedTurnId: turn.id,
            })
            pendingCommandFailures.delete(failKey)
          }
        }
      } else if (didFail) {
        const runnerKey = runner ?? normalizeCommandSignature(cleanCommand)
        const existingPending = pendingCommandFailures.get(runnerKey)
        if (existingPending) {
          existingPending.failureSummary = extractFailureSummary(result)
          existingPending.failedCommand = sanitizedCommand
        } else {
          pendingCommandFailures.set(runnerKey, {
            failedTool: toolName,
            failedCommand: sanitizedCommand,
            runnerKey,
            failureSummary: extractFailureSummary(result),
            failedTurnId: turn.id,
            failedTurnIndex: turnIndex,
            fixingFiles: new Set(),
          })
        }
      }
    }
  }

  const actionPriority = (action: SessionActiveFileAction): number => {
    if (action === 'edited' || action === 'created') return 2
    if (action === 'deleted') return 1
    return 0
  }

  const activeFiles: SessionActiveFile[] = Array.from(activeFilesMap.values())
    .sort((a, b) => {
      const aPri = actionPriority(a.action)
      const bPri = actionPriority(b.action)
      if (bPri !== aPri) return bPri - aPri
      if (b.touchCount !== a.touchCount) return b.touchCount - a.touchCount
      return b.lastOrder - a.lastOrder
    })
    .slice(0, MAX_ACTIVE_FILES)
    .map(({ lastOrder: _order, ...entry }) => entry)

  return {
    verifiedCommands: Array.from(verifiedCommandsMap.values()).slice(-MAX_VERIFIED_COMMANDS),
    resolvedFailures: resolvedFailures.slice(-MAX_RESOLVED_FAILURES),
    activeFiles,
    pinnedDecisions: Array.from(pinnedDecisionsMap.values()).slice(-MAX_PINNED_DECISIONS),
    turnCount: turns.length,
    updatedAt: latestTimestamp,
  }
}

/**
 * Renders a deterministic, compact Markdown block from a `SessionWorkingMemorySnapshot`
 * within a strict character budget (`maxChars`, default 4000).
 */
export function renderSessionWorkingMemoryMarkdown(
  snapshot: SessionWorkingMemorySnapshot,
  maxChars: number = DEFAULT_RENDER_MAX_CHARS,
): string {
  const budget = Math.max(0, Math.floor(maxChars))
  if (budget === 0) return ''
  if (
    snapshot.pinnedDecisions.length === 0
    && snapshot.verifiedCommands.length === 0
    && snapshot.resolvedFailures.length === 0
    && snapshot.activeFiles.length === 0
  ) {
    return ''
  }

  const sections: Array<{ heading: string; bullets: string[] }> = []

  if (snapshot.pinnedDecisions.length > 0) {
    sections.push({
      heading: '### Pinned User Constraints',
      bullets: snapshot.pinnedDecisions.map(item => `- ${item.text}`),
    })
  }

  if (snapshot.verifiedCommands.length > 0) {
    sections.push({
      heading: '### Verified Commands (exit 0)',
      bullets: snapshot.verifiedCommands.map(item =>
        `- \`${item.command.replace(/`/g, "'")}\`${item.cwd ? ` (cwd: \`${item.cwd}\`)` : ''}`,
      ),
    })
  }

  if (snapshot.resolvedFailures.length > 0) {
    sections.push({
      heading: '### Resolved Failures',
      bullets: snapshot.resolvedFailures.map(item => {
        const files = item.fixingFiles.map(f => `\`${f}\``).join(', ')
        const verified = item.verifiedByCommand ? ` -> verified by \`${item.verifiedByCommand.replace(/`/g, "'")}\`` : ''
        return `- ${item.failureSummary} -> fixed in ${files}${verified}`
      }),
    })
  }

  if (snapshot.activeFiles.length > 0) {
    sections.push({
      heading: '### Active Files',
      bullets: snapshot.activeFiles.map(item => {
        const ver = item.sourceVersion ? ` @ \`${item.sourceVersion.slice(0, 12)}\`` : ''
        return `- \`${item.path}\` (${item.action}${ver})`
      }),
    })
  }

  const title = '## Session Working Memory'
  if (title.length > budget) {
    return title.slice(0, budget)
  }

  const lines: string[] = [title]
  let currentLen = title.length
  const truncationNotice = '\n… (truncated)'

  for (const section of sections) {
    const sectionHeader = `\n\n${section.heading}`
    if (currentLen + sectionHeader.length >= budget) break
    let addedBullet = false
    for (const bullet of section.bullets) {
      const candidateAddition = addedBullet ? `\n${bullet}` : `${sectionHeader}\n${bullet}`
      if (currentLen + candidateAddition.length > budget) {
        if (currentLen + truncationNotice.length <= budget) {
          lines.push(truncationNotice.slice(1))
          currentLen += truncationNotice.length
        }
        return lines.join('\n').slice(0, budget)
      }
      if (!addedBullet) {
        lines.push('', section.heading, bullet)
        addedBullet = true
      } else {
        lines.push(bullet)
      }
      currentLen += candidateAddition.length
    }
  }

  return lines.join('\n').slice(0, budget)
}

export interface WorkingMemoryContinuumPayload {
  summary: string
  dailyDetails: string[]
  entitySummary: string
  entityEvents: string[]
}

/**
 * Formats deterministic, zero-LLM Continuum rollup details and entity dossier
 * timeline events from `verifiedCommands` and `resolvedFailures`.
 */
export function buildWorkingMemoryContinuumPayload(
  snapshot: SessionWorkingMemorySnapshot,
): WorkingMemoryContinuumPayload {
  if (snapshot.verifiedCommands.length === 0 && snapshot.resolvedFailures.length === 0) {
    return { summary: '', dailyDetails: [], entitySummary: '', entityEvents: [] }
  }

  const dailyDetails: string[] = []
  const entityEvents: string[] = []

  for (const cmd of snapshot.verifiedCommands) {
    const cleanCmd = cmd.command.replace(/`/g, "'")
    const cwdPart = cmd.cwd ? ` (cwd: \`${cmd.cwd}\`)` : ''
    const runnerTag = cmd.runner ? ` [${cmd.runner}]` : ''
    const line = `Verified command${runnerTag}: \`${cleanCmd}\`${cwdPart}`
    dailyDetails.push(sanitizeSingleLine(line, 240))
    entityEvents.push(sanitizeSingleLine(line, 380))
  }

  for (const rf of snapshot.resolvedFailures) {
    const files = rf.fixingFiles.join(', ')
    const verified = rf.verifiedByCommand ? ` -> verified by \`${rf.verifiedByCommand.replace(/`/g, "'")}\`` : ''
    const failedCmd = rf.failedCommand ? ` (\`${rf.failedCommand.replace(/`/g, "'")}\`)` : ''
    const line = `Resolved failure (${rf.failedTool})${failedCmd}: ${rf.failureSummary} -> fixed in ${files}${verified}`
    dailyDetails.push(sanitizeSingleLine(line, 240))
    entityEvents.push(sanitizeSingleLine(line, 380))
  }

  const summaryParts: string[] = []
  if (snapshot.verifiedCommands.length > 0) {
    const cmdList = snapshot.verifiedCommands
      .slice(-5)
      .map(c => `\`${c.command.replace(/`/g, "'")}\``)
      .join(', ')
    summaryParts.push(`Verified ${snapshot.verifiedCommands.length} command(s) (${cmdList}).`)
  }
  if (snapshot.resolvedFailures.length > 0) {
    summaryParts.push(`Resolved ${snapshot.resolvedFailures.length} failure->fix cycle(s).`)
  }
  const summary = sanitizeSingleLine(summaryParts.join(' '), 900)

  return {
    summary,
    dailyDetails,
    entitySummary: summary,
    entityEvents,
  }
}
