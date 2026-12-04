import { existsSync, statSync } from 'node:fs'
import { readFile as fsReadFile, readdir as fsReaddir, realpath, stat as fsStat } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  AgentConfig,
  AgentSession,
  AgentTool,
  AgentTurn,
  ChangeSummary,
  ToolCall,
  ToolResult,
} from '@fluxos/contracts/agentTypes'
import type { HookEventName } from '@fluxos/contracts/hookTypes'
import type { RetrievalResult, RetrievedResource } from '@fluxos/contracts/retrievalTypes'
import type { AgentStateProvider } from '@fluxos/contracts/stateTypes'
import type { ToolExecutor, SearchContentHit, SearchContentPage, CodeNavigationRequest } from '@fluxos/contracts/toolExecutor'
import type { ToolResultData } from '@fluxos/contracts/toolResultData'
import type { TreeNode } from '@fluxos/contracts/types'
import type { HookEngine } from '@fluxos/extensions/hooks/hookEngine'
import type { ModelSurface } from '@fluxos/models/modelSurface'
import { hashText } from '@fluxos/platform/fileIO'
import { resolvePath, toWorkspaceRelative } from '@fluxos/platform/pathUtils'
import { canComputeDiff, computeHunks, summarizeHunks } from '@fluxos/presentation/diffCompute'
import { parseApplyPatch } from '@fluxos/tools/applyPatch'
import { applyEdit, stripLineNumberPrefix } from '@fluxos/tools/editHelpers'
import { diagnoseEditedFiles } from '@fluxos/tools/postEditDiagnostics'
import {
  codeNavigationResult,
  contentSearchResult,
  fileSearchResult,
  formatCodeNavigation,
  formatRetrievalResult,
} from '@fluxos/tools/retrievalResults'
import type { ObservedFileRegistry } from './observedFileRegistry'
import { executePatch, mergePostEditDiagnosticsBlocks } from './patchExecution'
import { discoverTests } from './testDiscovery'
import { checkVerificationSources } from './testVerification'
import { fileMutationOutput, toolFailure, type ToolDispatchOutput } from './toolDispatchResult'
import { isFluxOsSpillPath, ToolOutputReadError, type ToolOutputStore } from './toolOutputStore'
import type { WorkspaceCasStoreLike } from './workspaceCasStore'

const DEFAULT_MODEL_READ_LINES = 2_000
const MODEL_READ_MAX_LINES = 2_000
const MODEL_READ_MAX_BYTES = 48 * 1024

const WORKSPACE_FILE_TOOL_NAMES = new Set([
  'read_tool_result',
  'read_file',
  'write_file',
  'replace_file',
  'edit_file',
  'multi_edit',
  'apply_patch',
  'delete_file',
  'list_directory',
  'search_files',
  'discover_tests',
  'code_navigation',
  'repo_map',
  'search_content',
])

export interface WorkspaceFileToolsHost {
  getConfig(): AgentConfig
  getSession(): AgentSession
  getStateProvider(): AgentStateProvider
  getToolExecutor(): ToolExecutor
  getConversationId(): string | undefined
  getCurrentRunId(): string | null
  isRunning(): boolean
  getStrictReadBeforeWrite(): boolean | undefined
  getCasStore(): WorkspaceCasStoreLike | undefined
  getObservedFiles(): ObservedFileRegistry
  getFileBeforeSnapshots(): Map<string, string | null>
  getToolOutputStore(): ToolOutputStore
  getModelSurface(): ModelSurface
  getHookEngine(): HookEngine | null
  hasHookRulesForEvent(event: HookEventName): boolean
  getFullConversationTurns(): AgentTurn[]
  resolveToolDefinition(name: string): AgentTool | undefined
  validateToolCall(toolCall: ToolCall, tool: AgentTool): ToolResult | undefined
  currentTurnIdForCas(): string
  outputSourceScope(): string
}

export class WorkspaceFileTools {
  constructor(private readonly host: WorkspaceFileToolsHost) {}

  handles(name: string): boolean {
    return WORKSPACE_FILE_TOOL_NAMES.has(name)
  }

  async captureBeforeSnapshot(filePath: string, observedContent?: string | null): Promise<void> {
    const snapshots = this.host.getFileBeforeSnapshots()
    if (snapshots.has(filePath)) return
    if (observedContent !== undefined) {
      snapshots.set(filePath, observedContent)
      return
    }
    try {
      const readResult = await this.host.getToolExecutor().readFile(filePath)
      snapshots.set(filePath, readResult.success ? (readResult.data ?? null) : null)
    } catch {
      snapshots.set(filePath, null)
    }
  }

  buildDiffSnapshot(before: string, after: string): Partial<ChangeSummary> {
    if (!canComputeDiff(before, after)) {
      return {
        diffStatus: 'snapshot-too-large',
        beforeBytes: before.length,
        afterBytes: after.length,
      }
    }
    const stats = summarizeHunks(computeHunks(before, after))
    return {
      diffStatus: 'complete',
      beforeBytes: before.length,
      afterBytes: after.length,
      addedLines: stats.added,
      removedLines: stats.removed,
      before,
      after,
    }
  }

  captureCasBeforeMutation(basePath: string, targetPaths: readonly string[]): void {
    const casStore = this.host.getCasStore()
    if (!casStore || !basePath || !existsSync(basePath)) return
    const turnId = this.host.currentTurnIdForCas()
    for (const targetPath of targetPaths) {
      try {
        casStore.captureBeforeWrite(turnId, basePath, targetPath)
      } catch {
        // Ignore out-of-workspace or synthetic paths; executor enforces path sandbox
      }
    }
  }

  shouldEnforceReadBeforeWrite(basePath: string, filePath: string): boolean {
    const strict = this.host.getStrictReadBeforeWrite()
    if (strict === false) return false
    if (typeof this.host.getToolExecutor().readFileRange !== 'function') return false
    if (!basePath || !existsSync(basePath)) return false
    try {
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) return false
    } catch {
      return false
    }
    return strict === true
      || this.host.getObservedFiles().isActiveInSession()
      || this.host.isRunning()
  }

  async emitFileChangedHook(
    filePath: string,
    toolName: string,
    workspacePath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.host.hasHookRulesForEvent('FileChanged')) return
    const hookEngine = this.host.getHookEngine()
    if (!hookEngine) return
    const config = this.host.getConfig()
    try {
      await hookEngine.evaluate({
        event: 'FileChanged',
        timestamp: Date.now(),
        sessionId: this.host.getSession().id,
        conversationId: config.conversationId,
        runId: this.host.getCurrentRunId() || undefined,
        workspacePath: workspacePath || config.workspacePath,
        mode: config.mode,
        filePath,
        toolName,
        metadata: {
          toolName,
          relativePath: workspacePath ? toWorkspaceRelative(workspacePath, filePath) : filePath,
        },
      }, { signal })
    } catch {
      // Non-fatal lifecycle hook evaluation
    }
  }

  async collectPostWriteDiagnosticsBlock(displayPath: string, absPath: string, content: string): Promise<string> {
    const executor = this.host.getToolExecutor()
    const [syntactic, semantic] = await Promise.all([
      diagnoseEditedFiles([{ path: displayPath, content }]),
      executor.collectPostEditDiagnostics
        ? executor.collectPostEditDiagnostics([absPath], 450).catch(() => ({ formatted: '' }))
        : Promise.resolve({ formatted: '' }),
    ])
    return mergePostEditDiagnosticsBlocks(syntactic, semantic)
  }

  hasLiveUnprunedReadInContext(
    relPath: string,
    sourceVersion: string,
    startLine: number,
    endLine: number,
  ): boolean {
    if (!sourceVersion || !/^[a-f0-9]{64}$/i.test(sourceVersion)) return false
    const targetSha = sourceVersion.toLowerCase()
    const projectedTurns = this.host.getModelSurface().projectTurns()
    const projectedByTurnId = new Map<string, AgentTurn>()
    for (const pt of projectedTurns) {
      projectedByTurnId.set(pt.id, pt)
    }

    const turns = this.host.getSession().turns
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i]!
      if (turn.role !== 'tool_result' || !turn.toolResults?.length) continue
      const projectedTurn = projectedByTurnId.get(turn.id)
      const effectiveResults = projectedTurn?.toolResults ?? turn.toolResults

      for (let rIdx = effectiveResults.length - 1; rIdx >= 0; rIdx -= 1) {
        const res = effectiveResults[rIdx]!
        if (res.name !== 'read_file' || res.isError) continue
        if (
          !res.output
          || res.output.startsWith('[File ')
          || res.output.startsWith('[older ')
          || res.output.startsWith('[superseded ')
        ) {
          continue
        }
        if (res.retrieval?.operation !== 'read_file' || !res.retrieval.resources?.[0]) continue
        const resource = res.retrieval.resources[0]
        if (resource.path !== relPath) continue
        if (!resource.sourceVersion || resource.sourceVersion.toLowerCase() !== targetSha) continue
        if (resource.textTruncated) continue

        const prevStart = resource.line ?? 1
        const prevEnd = resource.endLine ?? prevStart
        const prevFull = !res.retrieval.truncated && prevStart === 1
        if (prevFull || (prevStart <= startLine && prevEnd >= endLine)) {
          return true
        }
      }
    }
    return false
  }

  private async readVerifiedSpillFile(filePath: string): Promise<string> {
    const st = await fsStat(filePath)
    if (!st.isFile()) throw new Error('Spill path is not a regular file')
    return await fsReadFile(filePath, 'utf8')
  }

  private matchesSimpleGlob(filename: string, glob: string): boolean {
    const escaped = glob
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')
    return new RegExp(`^${escaped}$`, 'i').test(filename)
  }

  private async searchVerifiedSpillPath(
    pattern: string,
    targetPath: string,
    filePattern: string | undefined,
    caseInsensitive: boolean,
    options: {
      offset?: number
      limit?: number
      contextBefore?: number
      contextAfter?: number
      fixedStrings?: boolean
      outputMode?: 'content' | 'files' | 'count'
      signal?: AbortSignal
    },
  ): Promise<SearchContentPage> {
    options.signal?.throwIfAborted()
    const st = await fsStat(targetPath)
    const candidateFiles: string[] = []
    if (st.isFile()) {
      candidateFiles.push(targetPath)
    } else if (st.isDirectory()) {
      const collectDir = async (dir: string, depth: number): Promise<void> => {
        if (depth > 3) return
        const entries = await fsReaddir(dir, { withFileTypes: true })
        for (const entry of entries) {
          const full = join(dir, entry.name)
          if (!isFluxOsSpillPath(full)) continue
          if (entry.isDirectory()) {
            await collectDir(full, depth + 1)
          } else if (entry.isFile()) {
            if (filePattern && !this.matchesSimpleGlob(entry.name, filePattern)) continue
            candidateFiles.push(full)
          }
        }
      }
      await collectDir(targetPath, 0)
    }

    const flags = caseInsensitive ? 'i' : ''
    const regex = options.fixedStrings
      ? new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags)
      : new RegExp(pattern, flags)

    const limit = Math.max(1, Math.min(500, options.limit ?? 50))
    const offset = Math.max(0, options.offset ?? 0)
    const before = Math.max(0, Math.min(20, options.contextBefore ?? 0))
    const after = Math.max(0, Math.min(20, options.contextAfter ?? 0))
    const outputMode = options.outputMode ?? 'content'

    const allHits: SearchContentHit[] = []
    const fileCounts: Array<{ file: string; count: number }> = []

    for (const file of candidateFiles) {
      options.signal?.throwIfAborted()
      const raw = await fsReadFile(file, 'utf8')
      const lines = raw.split(/\r?\n/)
      let countInFile = 0
      for (let idx = 0; idx < lines.length; idx += 1) {
        const lineText = lines[idx]!
        if (!regex.test(lineText)) continue
        countInFile += 1
        if (outputMode === 'content') {
          const ctxLines: Array<{ line: number; text: string }> = []
          for (let c = Math.max(0, idx - before); c <= Math.min(lines.length - 1, idx + after); c += 1) {
            if (c === idx) continue
            ctxLines.push({ line: c + 1, text: lines[c]! })
          }
          allHits.push({
            file,
            line: idx + 1,
            text: lineText,
            ...(ctxLines.length > 0 ? { contextLines: ctxLines } : {}),
          })
        }
      }
      if (countInFile > 0) {
        fileCounts.push({ file, count: countInFile })
      }
    }

    if (outputMode === 'files' || outputMode === 'count') {
      const slicedFiles = fileCounts.slice(offset, offset + limit)
      const truncated = offset + slicedFiles.length < fileCounts.length
      return {
        hits: [],
        files: slicedFiles,
        outputMode,
        offset,
        limit,
        totalMatches: fileCounts.length,
        totalIsExact: true,
        truncated,
        ...(truncated ? { nextOffset: offset + slicedFiles.length } : {}),
      }
    }

    const slicedHits = allHits.slice(offset, offset + limit)
    const truncated = offset + slicedHits.length < allHits.length
    return {
      hits: slicedHits,
      outputMode: 'content',
      offset,
      limit,
      totalMatches: allHits.length,
      totalIsExact: true,
      truncated,
      ...(truncated ? { nextOffset: offset + slicedHits.length } : {}),
    }
  }

  async syncObservedFilesAfterCommand(basePath: string, signal?: AbortSignal): Promise<string[]> {
    const executor = this.host.getToolExecutor()
    const observedFiles = this.host.getObservedFiles()
    if (!basePath || typeof executor.readFile !== 'function') return []
    const tracked = observedFiles.list()
    if (tracked.length === 0) return []

    const recentTracked = tracked
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 64)

    const updatedPaths: string[] = []
    for (const entry of recentTracked) {
      if (signal?.aborted) break
      if (isFluxOsSpillPath(entry.canonicalPath)) continue
      try {
        if (existsSync(basePath) && !existsSync(entry.canonicalPath)) {
          observedFiles.recordDeleted(entry.canonicalPath, basePath)
          continue
        }
        const readRes = await executor.readFile(entry.canonicalPath, { maxBytes: 8 * 1024 * 1024 })
        if (!readRes.success || typeof readRes.data !== 'string') continue
        const diskSha = hashText(readRes.data)
        if (entry.observedSha256 && diskSha.toLowerCase() !== entry.observedSha256.toLowerCase()) {
          observedFiles.recordMutation(entry.canonicalPath, diskSha, { workspaceRoot: basePath })
          updatedPaths.push(toWorkspaceRelative(basePath, entry.canonicalPath))
        }
      } catch {
        // Ignore transient or sandboxed non-readable paths
      }
    }
    return updatedPaths
  }

  async dispatch(
    name: string,
    args: Record<string, unknown>,
    toolCallId: string,
    basePath: string,
    operationSignal?: AbortSignal,
  ): Promise<ToolDispatchOutput> {
    const executor = this.host.getToolExecutor()
    const observedFiles = this.host.getObservedFiles()

    switch (name) {
      case 'read_tool_result': {
        try {
          const sourceId = String(args.source_id)
          const offset = Number(args.offset ?? 0)
          const limit = Number(args.limit ?? 12_000)
          const authorize = (sourceCall: ToolCall) => {
            const sourceTool = this.host.resolveToolDefinition(sourceCall.name)
            if (!sourceTool) throw new ToolOutputReadError('permission', 'The source tool is no longer available')
            const denied = this.host.validateToolCall(sourceCall, sourceTool)
            if (denied) throw new ToolOutputReadError(denied.errorKind ?? 'permission', denied.output)
          }
          const commandLog = /^command-log\/([a-zA-Z0-9_-]{1,96})$/.exec(sourceId)
          if (commandLog) {
            const conversationId = this.host.getConversationId()
            const result = conversationId
              ? executor.readCommandLog?.(
                  commandLog[1]!,
                  conversationId,
                  offset,
                  limit,
                  (command, cwd) => authorize({ id: toolCallId, name: 'run_command', arguments: { command, cwd } }),
                )
              : undefined
            const page = result?.data
            if (!result?.success || !page) {
              return toolFailure(result?.error ?? 'Command log is unavailable', result?.errorKind ?? 'environment', 'none')
            }
            const range = `Command log JSONL, UTF-8 bytes ${page.offset}..${page.nextOffset}`
            const continuation = page.eof ? 'end of retained log' : `nextOffset=${page.nextOffset}`
            const omitted = page.omittedBytes ? `; ${page.omittedBytes} earlier bytes have expired` : ''
            let data: ToolResultData | undefined
            if (offset === 0) {
              data = { kind: 'verification_check', logSource: sourceId, status: 'unconfirmed', changedPaths: [], unavailablePaths: [] }
              const turns = this.host.getFullConversationTurns()
              for (let index = turns.length - 1; index >= 0; index--) {
                const origin = turns[index]!.toolResults?.find(tool => tool.data?.kind === 'command' && tool.data.verification?.logSource === sourceId)
                if (origin?.data?.kind !== 'command' || !origin.data.verification) continue
                const fileTool = this.host.resolveToolDefinition('read_file')
                if (
                  !fileTool
                  || origin.data.verification.sources?.some(({ path }) =>
                    this.host.validateToolCall({ id: toolCallId, name: 'read_file', arguments: { path } }, fileTool),
                  )
                ) {
                  break
                }
                const root = await realpath(basePath).catch(() => '')
                data = await checkVerificationSources(executor, root, { ...origin.data.verification, logSource: sourceId }, operationSignal)
                break
              }
            }
            const verificationNote = data?.kind === 'verification_check'
              ? `; verification=${data.status}${data.recordedStatus ? ` (recorded=${data.recordedStatus})` : ''}${data.changedPaths.length ? `; changed=${data.changedPaths.join(',')}` : ''}`
              : ''
            return { isError: false, ...(data ? { data } : {}), output: `[${range}; ${continuation}${omitted}${verificationNote}]\n${page.content}` }
          }
          const page = this.host.getToolOutputStore().read(sourceId, offset, limit, this.host.outputSourceScope(), authorize)
          return { ...page, isError: false }
        } catch (error) {
          if (error instanceof ToolOutputReadError) return toolFailure(error.message, error.errorKind, 'none')
          throw error
        }
      }

      case 'read_file': {
        const rawPathArg = String(args.path ?? '')
        const filePath = isFluxOsSpillPath(rawPathArg) ? rawPathArg : resolvePath(basePath, rawPathArg)
        const readingSpillFile = isFluxOsSpillPath(filePath)
        if (args.byte_offset != null) {
          if (readingSpillFile) {
            try {
              const fullText = await this.readVerifiedSpillFile(filePath)
              const buf = Buffer.from(fullText, 'utf8')
              const byteOffset = Math.max(0, Math.floor(Number(args.byte_offset)))
              const maxBytes = Math.max(1, Math.min(256 * 1024, Math.floor(Number(args.byte_limit ?? 16 * 1024))))
              const version = hashText(fullText)
              if (args.source_version != null && String(args.source_version) !== version) {
                return toolFailure('Source version mismatch on spill file', 'validation', 'none')
              }
              const endOffset = Math.min(buf.length, byteOffset + maxBytes)
              const content = buf.subarray(byteOffset, endOffset).toString('utf8')
              const nextOffset = endOffset < buf.length ? endOffset : undefined
              return {
                isError: false,
                output: `[UTF-8 bytes ${byteOffset}..${endOffset} of ${buf.length}; end exclusive; source_version=${version}${nextOffset === undefined ? '; end of source' : `; continue read_file byte_offset=${nextOffset}`}]\n${content}`,
              }
            } catch (err) {
              return toolFailure(err instanceof Error ? err.message : String(err), 'execution', 'none')
            }
          }
          if (!executor.readFileBytes) return toolFailure('This executor does not support bounded byte reads', 'environment', 'none')
          const result = await executor.readFileBytes(filePath, {
            offset: Number(args.byte_offset),
            maxBytes: Number(args.byte_limit ?? 16 * 1024),
            ...(args.source_version != null ? { version: String(args.source_version) } : {}),
            signal: operationSignal,
          })
          if (!result.success || !result.data) {
            return toolFailure(result.error || 'Unable to read byte range', result.errorKind ?? 'environment', 'none')
          }
          const { content, ...byteRange } = result.data
          observedFiles.recordRead(
            filePath,
            {
              sha256: byteRange.version,
              fullFileRead: byteRange.offset === 0 && byteRange.nextOffset === undefined,
            },
            basePath,
          )
          const scope = toWorkspaceRelative(basePath, filePath)
          const retrieval: RetrievalResult = {
            operation: 'read_file',
            scope,
            resources: [{ path: scope, kind: 'file', state: 'read', preview: content }],
            totalIsExact: true,
            truncated: byteRange.nextOffset !== undefined,
            byteRange,
          }
          return {
            isError: false,
            retrieval,
            output: `[UTF-8 bytes ${byteRange.offset}..${byteRange.endOffset} of ${byteRange.totalBytes}; end exclusive; source_version=${byteRange.version}${byteRange.nextOffset === undefined ? '; end of source' : `; continue read_file byte_offset=${byteRange.nextOffset} with the same source_version`}]\n${content}`,
          }
        }
        const offset = args.offset as number | undefined
        const requestedLimit = args.limit as number | undefined
        const limit = Math.max(1, Math.min(MODEL_READ_MAX_LINES, Math.floor(requestedLimit ?? DEFAULT_MODEL_READ_LINES)))
        const maxBytes = MODEL_READ_MAX_BYTES
        const startLine = offset || 1
        const start = Math.max(0, startLine - 1)
        let slice: string[]
        let truncated = false
        let partialLine = false
        let totalLines: number | undefined
        let sourceVersion: string | undefined

        if (readingSpillFile) {
          const rawText = await this.readVerifiedSpillFile(filePath).catch(err => {
            throw new Error(`Unable to read spill file ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
          })
          const allLines = rawText.split('\n')
          sourceVersion = hashText(rawText)
          totalLines = allLines.length
          const selectedLines = allLines.slice(start, start + limit)
          slice = []
          let bytes = 0
          for (const line of selectedLines) {
            const remaining = maxBytes - bytes
            if (remaining <= 0) {
              truncated = true
              break
            }
            const buffer = Buffer.from(line, 'utf8')
            if (buffer.length > remaining && slice.length > 0) {
              truncated = true
              break
            }
            const bounded = buffer.length > remaining
              ? buffer.subarray(0, remaining).toString('utf8').replace(/\uFFFD$/, '')
              : line
            bytes += Buffer.byteLength(bounded, 'utf8') + 1
            slice.push(bounded)
            if (buffer.length > remaining) {
              truncated = true
              partialLine = true
              break
            }
          }
          truncated ||= start + slice.length < totalLines
        } else if (executor.readFileRange) {
          const result = await executor.readFileRange(filePath, start, limit, maxBytes)
          if (!result.success) {
            const relPath = toWorkspaceRelative(basePath, filePath)
            throw new Error(`${result.error || 'Unable to read file'} — resolved path: ${relPath}. Use search_files or list_directory to verify the correct path.`)
          }
          const rangeContent = result.data?.content ?? ''
          slice = rangeContent ? rangeContent.split('\n') : []
          truncated = result.data?.truncated === true
          partialLine = result.data?.partialLine === true
          sourceVersion = result.data?.sourceVersion
        } else {
          const result = await executor.readFile(filePath)
          if (!result.success) {
            const relPath = toWorkspaceRelative(basePath, filePath)
            throw new Error(`${result.error || 'Unable to read file'} — resolved path: ${relPath}. Use search_files or list_directory to verify the correct path.`)
          }
          const allLines = (result.data ?? '').split('\n')
          sourceVersion = typeof result.data === 'string' ? hashText(result.data) : undefined
          totalLines = allLines.length
          const selectedLines = allLines.slice(start, start + limit)
          slice = []
          let bytes = 0
          for (const line of selectedLines) {
            const remaining = maxBytes - bytes
            if (remaining <= 0) {
              truncated = true
              break
            }
            const buffer = Buffer.from(line, 'utf8')
            if (buffer.length > remaining && slice.length > 0) {
              truncated = true
              break
            }
            const bounded = buffer.length > remaining
              ? buffer.subarray(0, remaining).toString('utf8').replace(/\uFFFD$/, '')
              : line
            bytes += Buffer.byteLength(bounded, 'utf8') + 1
            slice.push(bounded)
            if (buffer.length > remaining) {
              truncated = true
              partialLine = true
              break
            }
          }
          truncated ||= start + slice.length < totalLines
        }

        const returnedLines = slice.length
        const effectiveEndLine = returnedLines > 0 ? startLine + returnedLines - 1 : startLine
        const relScope = readingSpillFile ? filePath : toWorkspaceRelative(basePath, filePath)
        const priorObservedSha = !readingSpillFile
          ? observedFiles.getObservedSha256(filePath, basePath)
          : undefined

        if (!readingSpillFile) {
          observedFiles.recordRead(
            filePath,
            {
              sha256: sourceVersion,
              fullFileRead: start === 0 && !truncated && !partialLine,
              startLine,
              endLine: effectiveEndLine,
            },
            basePath,
          )
        }

        if (
          !readingSpillFile
          && !partialLine
          && sourceVersion
          && priorObservedSha
          && priorObservedSha.toLowerCase() === sourceVersion.toLowerCase()
          && this.hasLiveUnprunedReadInContext(relScope, sourceVersion, startLine, effectiveEndLine)
        ) {
          const dedupRetrieval: RetrievalResult = {
            operation: 'read_file',
            scope: relScope,
            resources: [{
              path: relScope,
              kind: 'file',
              state: 'read',
              ...(returnedLines > 0 ? { line: startLine, endLine: effectiveEndLine } : {}),
              sourceVersion,
            }],
            totalIsExact: !truncated,
            truncated,
          }
          return {
            isError: false,
            retrieval: dedupRetrieval,
            output: `[File ${relScope} unchanged since earlier read_file in context — refer to lines above.]`,
          }
        }

        const content = slice
          .map((lineText, idx) => `${String(start + idx + 1).padStart(6, ' ')}→${lineText}`)
          .join('\n')

        const retrieval: RetrievalResult = {
          operation: 'read_file',
          scope: relScope,
          resources: [{
            path: relScope,
            kind: 'file',
            state: 'read',
            ...(returnedLines > 0 ? { line: startLine, endLine: effectiveEndLine } : {}),
            ...(sourceVersion ? { sourceVersion } : {}),
            preview: slice.join('\n'),
            textTruncated: partialLine,
          }],
          totalIsExact: !truncated,
          truncated,
          ...(!partialLine && truncated ? { nextOffset: startLine + returnedLines } : {}),
          ...(partialLine ? { warning: 'The returned line is only a preview; restart with read_file byte_offset=0, then use returned byte offsets and source_version.' } : {}),
        }

        if (truncated) {
          if (partialLine) {
            return {
              isError: false,
              retrieval,
              output: `[line ${startLine} exceeds the ${Math.floor(maxBytes / 1024)} KiB model read budget; showing a bounded preview only. Restart raw text reading with read_file byte_offset=0, then use returned byte offsets and source_version. Do not use line offsets to continue inside a line.]\n${content}`,
            }
          }
          const nextOffset = startLine + returnedLines
          const knownTotal = totalLines ? ` of ${totalLines}` : ''
          return {
            isError: false,
            retrieval,
            output: `[lines ${startLine}-${startLine - 1 + returnedLines}${knownTotal}; bounded to ${limit} lines / ${Math.floor(maxBytes / 1024)} KiB; call read_file with offset=${nextOffset}, limit=${Math.min(limit, 400)} to continue, or search for a precise range]\n${content}`,
          }
        }
        return { isError: false, retrieval, output: content }
      }

      case 'write_file': {
        const filePath = resolvePath(basePath, args.path as string)
        const overwriteUnread = args.overwrite_unread === true
        if (!overwriteUnread && this.shouldEnforceReadBeforeWrite(basePath, filePath)) {
          if (!observedFiles.hasObserved(filePath, basePath)) {
            return toolFailure(
              `Error: refusing to overwrite existing unread file "${args.path}". Call read_file first to inspect its current contents, or use edit_file / replace_file after reading.`,
              'validation',
              'none',
            )
          }
          const observedSha = observedFiles.getObservedSha256(filePath, basePath)
          if (observedSha) {
            const diskRead = await executor.readFile(filePath)
            if (diskRead.success && typeof diskRead.data === 'string' && hashText(diskRead.data) !== observedSha) {
              return toolFailure(
                `Source version changed for ${args.path} since it was last read in this session. Read the target again with read_file before overwriting.`,
                'validation',
                'none',
              )
            }
          }
        }
        await this.captureBeforeSnapshot(filePath)
        this.captureCasBeforeMutation(basePath, [filePath])
        const content = args.content as string
        const result = await executor.writeFile(filePath, content, {
          source: 'ai',
          label: 'AI write_file',
        })
        if (!result.success) return fileMutationOutput(result, '')
        observedFiles.recordMutation(filePath, hashText(content), { workspaceRoot: basePath })
        await this.emitFileChangedHook(filePath, 'write_file', basePath, operationSignal)
        const diagBlock = await this.collectPostWriteDiagnosticsBlock(String(args.path), filePath, content)
        return `File written: ${args.path} (File state is current in context — no need to re-read.)${diagBlock ? `\n${diagBlock}` : ''}`
      }

      case 'replace_file': {
        const filePath = resolvePath(basePath, args.path as string)
        const overwriteUnread = args.overwrite_unread === true
        if (!overwriteUnread && this.shouldEnforceReadBeforeWrite(basePath, filePath) && !observedFiles.hasObserved(filePath, basePath)) {
          return toolFailure(
            `Error: refusing to replace existing unread file "${args.path}". Call read_file first to inspect its current contents before calling replace_file.`,
            'validation',
            'none',
          )
        }
        const existing = await executor.readFile(filePath)
        if (!existing.success) {
          return toolFailure(`Error: replace_file requires an existing file - ${existing.error || 'file not found'}`, 'validation', 'none')
        }
        const existingHash = hashText(existing.data || '')
        const observedSha = !overwriteUnread ? observedFiles.getObservedSha256(filePath, basePath) : undefined
        if (observedSha && observedSha !== existingHash) {
          return toolFailure(
            `Source version changed for ${args.path} since it was last read in this session. Read the target again with read_file before replacing.`,
            'validation',
            'none',
          )
        }
        await this.captureBeforeSnapshot(filePath, existing.data ?? null)
        this.captureCasBeforeMutation(basePath, [filePath])
        const content = args.content as string
        const result = await executor.writeFile(filePath, content, {
          source: 'ai',
          label: 'AI replace_file',
          expectedHash: existingHash,
        })
        if (!result.success) return fileMutationOutput(result, '')
        observedFiles.recordMutation(filePath, hashText(content), { workspaceRoot: basePath })
        await this.emitFileChangedHook(filePath, 'replace_file', basePath, operationSignal)
        const diagBlock = await this.collectPostWriteDiagnosticsBlock(String(args.path), filePath, content)
        return `File replaced: ${args.path} (File state is current in context — no need to re-read.)${diagBlock ? `\n${diagBlock}` : ''}`
      }

      case 'edit_file':
      case 'multi_edit': {
        const path = args.path as string
        const filePath = resolvePath(basePath, path)
        if (
          args.source_version == null
          && args.overwrite_unread !== true
          && this.shouldEnforceReadBeforeWrite(basePath, filePath)
          && !observedFiles.hasObserved(filePath, basePath)
        ) {
          return toolFailure(
            `Error: refusing to edit unread file "${path}". Call read_file first to inspect its current contents before calling ${name}.`,
            'validation',
            'none',
          )
        }
        const readResult = await executor.readFile(filePath)
        if (!readResult.success || readResult.data === undefined) {
          return toolFailure('Unable to read file: ' + (readResult.error || path), readResult.errorKind ?? 'execution', 'none')
        }
        const before = readResult.data
        const beforeVersion = hashText(before)
        if (args.source_version != null && args.source_version !== beforeVersion) {
          return toolFailure('Source version changed for ' + path + '. Read the target again and prepare the edit from the current content.', 'validation', 'none')
        }
        const implicitObservedVersion = args.source_version == null
          ? observedFiles.getObservedSha256(filePath, basePath)
          : undefined
        if (implicitObservedVersion && implicitObservedVersion !== beforeVersion) {
          return toolFailure(
            'Source version changed for ' + path + ' since it was last read in this session. Read the target again and prepare the edit from the current content.',
            'validation',
            'none',
          )
        }
        const singleEdit = name === 'edit_file'
        const edits = singleEdit
          ? [{ old_string: args.old_content, new_string: args.new_content, replace_all: args.replace_all }]
          : args.edits as Array<{ old_string: unknown; new_string: unknown; replace_all?: unknown }>
        if (!Array.isArray(edits) || !edits.length) return toolFailure('Expected at least one edit', 'validation', 'none')
        let after = before
        let replacements = 0
        for (const [index, edit] of edits.entries()) {
          const label = singleEdit ? path : path + ' (edit #' + (index + 1) + ')'
          if (typeof edit?.old_string !== 'string' || typeof edit?.new_string !== 'string') {
            return toolFailure('Expected old and new text for ' + label, 'validation', 'none')
          }
          const step = applyEdit(
            after,
            stripLineNumberPrefix(edit.old_string),
            stripLineNumberPrefix(edit.new_string),
            edit.replace_all === true,
            label,
          )
          if ('error' in step) {
            return toolFailure('Error: ' + step.error + (singleEdit ? '' : '. No edits applied (multi_edit is atomic).'), 'validation', 'none')
          }
          after = step.content
          replacements += step.replacements
        }

        operationSignal?.throwIfAborted()
        await this.captureBeforeSnapshot(filePath, before)
        this.captureCasBeforeMutation(basePath, [filePath])
        const afterVersion = hashText(after)
        const written = await executor.writeFile(filePath, after, {
          source: 'ai',
          label: 'AI ' + name,
          expectedHash: beforeVersion,
        })
        if (!written.success) return fileMutationOutput(written, '')
        observedFiles.recordMutation(filePath, afterVersion, { workspaceRoot: basePath })
        await this.emitFileChangedHook(filePath, name, basePath, operationSignal)
        const diagBlock = await this.collectPostWriteDiagnosticsBlock(path, filePath, after)
        return {
          isError: false,
          output: 'File edited: ' + path + ' (' + replacements + (replacements === 1 ? ' replacement)' : ' replacements)') + ' (File state is current in context — no need to re-read.)' + (diagBlock ? '\n' + diagBlock : ''),
          changeSummary: {
            path,
            operation: 'edit',
            beforeVersion,
            afterVersion,
            totalLines: after.split('\n').length,
            ...(singleEdit ? {
              oldPreview: String(args.old_content).split('\n').slice(0, 5).join('\n'),
              preview: String(args.new_content).split('\n').slice(0, 5).join('\n'),
            } : {}),
            ...this.buildDiffSnapshot(before, after),
          },
        }
      }

      case 'apply_patch': {
        try {
          const ops = parseApplyPatch(args.patch as string)
          const explicitVersions = args.source_versions != null && typeof args.source_versions === 'object'
            ? (args.source_versions as Record<string, unknown>)
            : null
          for (const op of ops) {
            if (op.kind !== 'update' && op.kind !== 'delete') continue
            const resolvedOpPath = resolvePath(basePath, op.path)
            const hasExplicitVersion = explicitVersions !== null && op.path in explicitVersions
            if (
              !hasExplicitVersion
              && args.overwrite_unread !== true
              && this.shouldEnforceReadBeforeWrite(basePath, resolvedOpPath)
              && !observedFiles.hasObserved(resolvedOpPath, basePath)
            ) {
              return toolFailure(
                `Error: refusing to patch unread file "${op.path}". Call read_file first to inspect its current contents before calling apply_patch.`,
                'validation',
                'none',
              )
            }
          }
          const patchPaths = ops.flatMap(op => op.kind === 'update' && op.moveTo
            ? [resolvePath(basePath, op.path), resolvePath(basePath, op.moveTo)]
            : [resolvePath(basePath, op.path)])
          this.captureCasBeforeMutation(basePath, patchPaths)
        } catch {
          // Invalid patch syntax will be surfaced cleanly by executePatch below
        }
        const patchResult = await executePatch(
          args.patch as string,
          basePath,
          executor,
          (path, content) => this.captureBeforeSnapshot(path, content),
          {
            sourceVersions: (args.source_versions ?? undefined) as Parameters<typeof executePatch>[4]['sourceVersions'],
            implicitSourceVersions: resolvedSourcePath => observedFiles.getObservedSha256(resolvedSourcePath, basePath),
            signal: operationSignal,
          },
        )
        for (const eff of patchResult.data.committed) {
          if (eff.action === 'delete') {
            observedFiles.recordDeleted(eff.path, basePath)
          } else if (eff.action === 'write') {
            observedFiles.recordMutation(eff.path, eff.afterVersion, { workspaceRoot: basePath })
          }
          await this.emitFileChangedHook(eff.path, 'apply_patch', basePath, operationSignal)
        }
        return patchResult
      }

      case 'delete_file': {
        const filePath = resolvePath(basePath, args.path as string)
        const existing = await executor.readFile(filePath)
        if (!existing.success) return toolFailure(`Error: unable to read file before deletion - ${existing.error}`, 'execution', 'none')
        await this.captureBeforeSnapshot(filePath)
        this.captureCasBeforeMutation(basePath, [filePath])
        const result = await executor.deleteFile(filePath, {
          source: 'ai',
          label: 'AI delete_file',
          expectedHash: hashText(existing.data || ''),
        })
        const out = fileMutationOutput(result, `File deleted: ${args.path}`)
        if (typeof out === 'string' || !out.isError) {
          observedFiles.recordDeleted(filePath, basePath)
          await this.emitFileChangedHook(filePath, 'delete_file', basePath, operationSignal)
        }
        return out
      }

      case 'list_directory': {
        const dirPath = resolvePath(basePath, args.path as string)
        const result = await executor.listTree(dirPath, { maxDepth: args.recursive ? 3 : 1, maxEntriesPerDirectory: 100, maxNodes: 300 })
        if (!result.success) return toolFailure(`Error: ${result.error}`, 'execution', 'none')

        const formatTree = (node: TreeNode, depth = 0): string => {
          const indent = '  '.repeat(depth)
          const lines = [`${indent}[${node.type === 'file' ? 'FILE' : 'DIR'}] ${node.name}`]
          if (node.children && (args.recursive || depth === 0)) {
            for (const child of node.children) {
              lines.push(formatTree(child, depth + 1))
            }
          }
          return lines.join('\n')
        }

        const resources: RetrievedResource[] = []
        const collect = (node: TreeNode, path: string): void => {
          for (const child of node.children || []) {
            const childPath = resolvePath(path, child.name)
            resources.push({ path: toWorkspaceRelative(basePath, childPath), kind: child.type === 'file' ? 'file' : 'directory', state: 'found' })
            if (args.recursive) collect(child, childPath)
          }
        }
        if (result.data) collect(result.data, dirPath)
        const retrieval: RetrievalResult = {
          operation: 'list_directory',
          scope: toWorkspaceRelative(basePath, dirPath) || '.',
          resources,
          totalIsExact: !result.data?.truncated,
          truncated: result.data?.truncated === true,
        }
        return {
          isError: false,
          retrieval,
          output: `${result.data ? formatTree(result.data) : 'Empty directory'}${retrieval.truncated ? '\nListing is bounded; inspect a specific subdirectory for remaining entries.' : ''}`,
        }
      }

      case 'search_files': {
        const dirPath = args.path ? resolvePath(basePath, args.path as string) : basePath
        const result = await executor.searchFiles(args.pattern as string, dirPath, {
          cursor: (args.cursor ?? undefined) as string | undefined,
          offset: (args.offset ?? undefined) as number | undefined,
          limit: (args.head_limit ?? undefined) as number | undefined,
          includeIgnored: args.include_ignored === true,
          signal: operationSignal,
        })
        if (!result.success) return toolFailure(`Error: ${result.error}`, result.errorKind ?? 'execution', 'none')
        const retrieval = fileSearchResult(
          result.data || { matches: [] },
          toWorkspaceRelative(basePath, dirPath) || '.',
          String(args.pattern),
          path => toWorkspaceRelative(basePath, path),
        )
        return { isError: false, retrieval, output: formatRetrievalResult(retrieval) }
      }

      case 'discover_tests': {
        if (!basePath) return toolFailure('No workspace selected for test discovery', 'environment', 'none')
        try {
          const result = await discoverTests(executor, basePath, String(args.path ?? '.'), operationSignal)
          return { isError: false, output: JSON.stringify(result) }
        } catch (error) {
          operationSignal?.throwIfAborted()
          return toolFailure(error instanceof Error ? error.message : String(error), 'validation', 'none')
        }
      }

      case 'code_navigation': {
        if (!executor.navigateCode) {
          return toolFailure('Semantic navigation is not available in this executor; use search_content for text evidence', 'environment', 'none')
        }
        const response = await executor.navigateCode({
          operation: args.operation as CodeNavigationRequest['operation'],
          path: resolvePath(basePath, args.path as string),
          line: (args.line ?? undefined) as number | undefined,
          column: (args.column ?? undefined) as number | undefined,
          query: typeof args.query === 'string' ? args.query : undefined,
          projectPath: args.project_path ? resolvePath(basePath, args.project_path as string) : undefined,
          sourceVersion: (args.source_version ?? undefined) as string | undefined,
          projectVersion: (args.project_version ?? undefined) as string | undefined,
          offset: (args.offset ?? undefined) as number | undefined,
          limit: (args.limit ?? undefined) as number | undefined,
          signal: operationSignal,
        })
        if (!response.success || !response.data) {
          return toolFailure(response.error ?? 'Navigation returned no result', response.errorKind ?? 'environment', 'none')
        }
        const retrieval = codeNavigationResult(response.data, path => toWorkspaceRelative(response.data!.workspaceRoot, path))
        return { isError: false, retrieval, output: formatCodeNavigation(retrieval) }
      }

      case 'repo_map': {
        if (!basePath) return toolFailure('No workspace selected for repo_map', 'environment', 'none')
        if (!executor.buildRepoMap) {
          return toolFailure('repo_map is not available in this executor; use list_directory and search_files', 'environment', 'none')
        }
        const focusFiles = Array.isArray(args.focus_files)
          ? args.focus_files.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          : undefined
        const response = await executor.buildRepoMap({
          path: typeof args.path === 'string' ? args.path : undefined,
          focusFiles,
          query: typeof args.query === 'string' ? args.query : undefined,
          maxTokens: typeof args.max_tokens === 'number' ? args.max_tokens : undefined,
          maxChars: typeof args.max_chars === 'number' ? args.max_chars : undefined,
          signal: operationSignal,
        })
        if (!response.success || !response.data) {
          return toolFailure(response.error ?? 'repo_map returned no result', response.errorKind ?? 'execution', 'none')
        }
        return { isError: false, output: response.data.rendered }
      }

      case 'search_content': {
        const rawDirArg = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined
        const dirPath = rawDirArg
          ? (isFluxOsSpillPath(rawDirArg) ? rawDirArg : resolvePath(basePath, rawDirArg))
          : basePath
        const filePattern = (args.file_pattern || args.glob) as string | undefined
        const caseSensitive = args.case_sensitive === true
        const ctxLines = typeof args.context_lines === 'number' ? args.context_lines : undefined
        const contextBefore = (args.context_before ?? ctxLines ?? undefined) as number | undefined
        const contextAfter = (args.context_after ?? ctxLines ?? undefined) as number | undefined
        const limitOpt = (args.head_limit ?? args.max_results ?? undefined) as number | undefined

        if (isFluxOsSpillPath(dirPath)) {
          try {
            const page = await this.searchVerifiedSpillPath(
              String(args.pattern ?? ''),
              dirPath,
              filePattern,
              !caseSensitive,
              {
                offset: (args.offset ?? undefined) as number | undefined,
                limit: limitOpt,
                contextBefore,
                contextAfter,
                fixedStrings: args.fixed_strings === true,
                outputMode: (args.output_mode ?? undefined) as 'content' | 'files' | 'count' | undefined,
                signal: operationSignal,
              },
            )
            const retrieval = contentSearchResult(page, dirPath, String(args.pattern), p => p)
            return { isError: false, retrieval, output: formatRetrievalResult(retrieval) }
          } catch (err) {
            return toolFailure(`Error: ${err instanceof Error ? err.message : String(err)}`, 'execution', 'none')
          }
        }

        if (args.cursor && !executor.searchContentPage) {
          return toolFailure('Search cursor continuation is not supported by this executor', 'environment', 'none')
        }
        const result = executor.searchContentPage
          ? await executor.searchContentPage(args.pattern as string, dirPath, filePattern, !caseSensitive, {
              cursor: (args.cursor ?? undefined) as string | undefined,
              offset: (args.offset ?? undefined) as number | undefined,
              limit: limitOpt,
              contextBefore,
              contextAfter,
              multiline: args.multiline === true,
              fileType: (args.file_type ?? undefined) as string | undefined,
              fixedStrings: args.fixed_strings === true,
              includeIgnored: args.include_ignored === true,
              outputMode: (args.output_mode ?? undefined) as 'content' | 'files' | 'count' | undefined,
              signal: operationSignal,
            })
          : await executor.searchContent(args.pattern as string, dirPath, filePattern, !caseSensitive)
        if (!result.success) return toolFailure(`Error: ${result.error}`, result.errorKind ?? 'execution', 'none')
        const page = executor.searchContentPage
          ? result.data as SearchContentPage
          : {
              hits: Array.isArray(result.data) ? result.data : [],
              truncated: false,
              offset: 0,
              limit: 50,
              totalMatches: Array.isArray(result.data) ? result.data.length : 0,
            }
        const retrieval = contentSearchResult(
          page,
          toWorkspaceRelative(basePath, dirPath) || '.',
          String(args.pattern),
          path => toWorkspaceRelative(basePath, path),
        )
        return { isError: false, retrieval, output: formatRetrievalResult(retrieval) }
      }

      default:
        return toolFailure(`Unknown file tool: ${name}`, 'validation', 'none')
    }
  }
}
