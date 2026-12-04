import { extname, isAbsolute, relative } from 'node:path'
import type { ToolResult } from '@fluxos/contracts/agentTypes'
import type { FileMutationResult, FileMutationState, PatchPathIdentity, ToolExecutor } from '@fluxos/contracts/toolExecutor'
import type { PatchFileEffect, PatchReceipt } from '@fluxos/contracts/toolResultData'
import { hashText } from '@fluxos/platform/fileIO'
import { applyPatchHunks, parseApplyPatch, type ApplyPatchOperation } from '@fluxos/tools/applyPatch'
import { diagnoseEditedFiles, formatPostEditDiagnosticsBlock, type PostEditDiagnosticEntry } from '@fluxos/tools/postEditDiagnostics'

type Effect = PatchFileEffect & { state: FileMutationState }
type Prepared = {
  operation: ApplyPatchOperation
  source: PatchPathIdentity
  target?: PatchPathIdentity
  sourceHash?: string
  sourceContent?: string
  nextContent?: string
  effects: Effect[]
}
type PatchOptions = {
  sourceVersions?: Array<{ path: string; source_version: string }>
  implicitSourceVersions?: (resolvedPath: string) => string | undefined
  signal?: AbortSignal
}

export type TransactionalPatchReceipt = PatchReceipt & { rolledBack?: boolean }

const MAX_SOURCE_BYTES = 8 * 1024 * 1024
const MAX_PATCH_SOURCE_BYTES = 32 * 1024 * 1024

function cleanRelativePatchPath(basePath: string, entry: Pick<PatchFileEffect, 'path' | 'displayPath'>): string {
  const display = entry.displayPath?.replace(/\\/g, '/')
  if (display && !isAbsolute(display) && !/^[A-Za-z]:\//.test(display)) {
    return display.replace(/^\.\//, '') || '.'
  }
  if (basePath && entry.path) {
    const rel = relative(basePath, entry.path).replace(/\\/g, '/')
    if (rel && !isAbsolute(rel) && !rel.startsWith('../') && rel !== '..') {
      return rel.replace(/^\.\//, '') || '.'
    }
  }
  return (display || entry.path).replace(/\\/g, '/').replace(/^\.\//, '')
}

function formatPatchEffectBadge(basePath: string, entry: PatchFileEffect): string {
  const relPath = cleanRelativePatchPath(basePath, entry)
  const badge = entry.action === 'delete'
    ? 'D'
    : entry.beforeVersion
      ? 'M'
      : 'A'
  return `${badge} ${relPath}`
}

function sanitizeHostPathInMessage(basePath: string, message: string): string {
  if (!basePath || !message) return message
  const normalizedBase = basePath.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalizedBase) return message
  return message
    .replaceAll(`${normalizedBase}/`, '')
    .replaceAll(`${basePath}\\`, '')
    .replaceAll(normalizedBase, '.')
}

function resultFromEffects(
  basePath: string,
  effects: Effect[],
  failure?: PatchReceipt['failure'],
  rolledBack = false,
): Pick<ToolResult, 'output' | 'isError' | 'errorKind'> & { data: TransactionalPatchReceipt } {
  const select = (state: FileMutationState) => effects.filter(effect => effect.state === state).map(({ state: _state, ...effect }) => effect)
  const committed = select('committed')
  const pending = select('not_committed')
  const unknown = select('unknown')
  const status = !failure ? 'completed' : committed.length ? 'partial' : unknown.length ? 'unknown' : 'failed'
  const data: TransactionalPatchReceipt = {
    kind: 'patch',
    status,
    committed,
    pending,
    unknown,
    ...(rolledBack ? { rolledBack: true } : {}),
    ...(failure ? { failure } : {}),
  }

  if (!failure) {
    const summaryList = committed.map(entry => formatPatchEffectBadge(basePath, entry)).join(', ')
    const output = `Applied patch across ${committed.length} file(s)${summaryList ? `: ${summaryList}` : ''}. (File state is current in context — no need to re-read.)`
    return { output, data, isError: false }
  }

  // Keep status and complete counts first on partial/failed receipts, while never leaking
  // host absolute paths or 64-char SHA-256 hashes into model-facing text (`SPEC-20` §2.3).
  const countsLine = `committed=${committed.length}; pending=${pending.length}; unknown=${unknown.length}${rolledBack ? '; rolledBack=true' : ''}`
  const cleanMessage = sanitizeHostPathInMessage(basePath, failure.message)
  const lines = [
    `Patch status: ${status}`,
    countsLine,
    `Failure stage: ${failure.stage}${failure.operationIndex === undefined ? '' : `; operation=${failure.operationIndex}`}; ${cleanMessage}`,
  ]
  if (rolledBack) {
    lines.push('All earlier patch operations in this batch were atomically rolled back to their pre-patch state.')
  } else {
    lines.push('Do not blindly retry or roll back this patch. Inspect unknown paths and current contents before preparing a remaining patch. Committed facts may have been changed by another writer since acknowledgement.')
  }
  for (const [label, entries] of [['Unknown', unknown], ['Committed', committed], ['Pending', pending]] as const) {
    if (entries.length) {
      lines.push(`${label}: ${entries.map(entry => formatPatchEffectBadge(basePath, entry)).join(', ')}`)
    }
  }
  return {
    output: lines.join('\n'),
    data,
    isError: true,
    errorKind: failure.stage === 'cancelled' ? 'abort' : failure.stage === 'parse' || failure.stage === 'preflight' ? 'validation' : 'execution',
  }
}

/**
 * Multi-file patch execution with preflight version verification, pre-image capture,
 * and reverse-order transactional rollback on deterministic mid-patch failures (`SPEC-03` §2.3).
 */
export async function executePatch(
  patch: string,
  basePath: string,
  executor: ToolExecutor,
  captureBeforeSnapshot: (path: string, content: string | null) => Promise<void>,
  { sourceVersions, implicitSourceVersions, signal }: PatchOptions,
): Promise<Pick<ToolResult, 'output' | 'isError' | 'errorKind'> & { data: TransactionalPatchReceipt }> {
  const effects: Effect[] = []
  const prepared: Prepared[] = []
  const rollbackLog: Array<{ effect: Effect; undo: () => Promise<FileMutationResult> }> = []
  let stage: NonNullable<PatchReceipt['failure']>['stage'] = 'parse'
  let operationIndex: number | undefined
  let path: string | undefined
  const checkCancellation = () => { if (signal?.aborted) { stage = 'cancelled'; signal.throwIfAborted() } }
  try {
    const operations = parseApplyPatch(patch)
    const operationEffects = operations.map((operation, index) => {
      const entries: Effect[] = operation.kind === 'update' && operation.moveTo
        ? [{ operationIndex: index, path: operation.moveTo, displayPath: operation.moveTo, action: 'write', state: 'not_committed' },
          { operationIndex: index, path: operation.path, displayPath: operation.path, action: 'delete', state: 'not_committed' }]
        : [{ operationIndex: index, path: operation.path, displayPath: operation.path, action: operation.kind === 'delete' ? 'delete' : 'write', state: 'not_committed' }]
      effects.push(...entries)
      return entries
    })
    stage = 'paths'
    checkCancellation()
    const requested = operations.flatMap(operation => operation.kind === 'update' && operation.moveTo ? [operation.path, operation.moveTo] : [operation.path])
    const resolved = await executor.resolvePatchPaths(requested, basePath, signal)
    checkCancellation()
    if (!resolved.success || !resolved.data || resolved.data.length !== requested.length) throw new Error(resolved.error || 'Incomplete patch path preflight')
    if (!resolved.data.every(validPathIdentity)) throw new Error('Invalid patch path identity from executor')
    const touched = new Set<string>()
    let cursor = 0
    for (const [index, operation] of operations.entries()) {
      const source = resolved.data[cursor++]!
      const target = operation.kind === 'update' && operation.moveTo ? resolved.data[cursor++]! : undefined
      const entries = operationEffects[index]
      const fileIdentities = target ? [target, source] : [source]
      for (const [entryIndex, identity] of fileIdentities.entries()) {
        entries[entryIndex].path = identity.path
        entries[entryIndex].displayPath = identity.relativePath
      }
      prepared.push({ operation, source, target, effects: entries })
    }
    stage = 'preflight'
    const versions = new Map<string, string>()
    if (sourceVersions) {
      const sources = new Set(prepared.filter(item => item.operation.kind !== 'add').map(item => item.source.path))
      const observations = await executor.resolvePatchPaths(sourceVersions.map(entry => entry.path), basePath, signal)
      checkCancellation()
      if (!observations.success || observations.data?.length !== sourceVersions.length) {
        throw new Error(observations.error || 'Incomplete patch source version paths')
      }
      if (!observations.data.every(validPathIdentity)) throw new Error('Invalid patch source version path identity')
      for (const [index, entry] of observations.data.entries()) {
        path = entry.path
        if (!sources.has(entry.path)) throw new Error(`Version must refer to an existing patch source: ${entry.relativePath}`)
        if (versions.has(entry.path)) throw new Error(`Duplicate source version: ${entry.relativePath}`)
        versions.set(entry.path, sourceVersions[index].source_version)
      }
    }
    let remainingBytes = MAX_PATCH_SOURCE_BYTES
    for (const [index, item] of prepared.entries()) {
      operationIndex = index
      path = item.source.path
      checkCancellation()
      for (const identity of item.target ? [item.source, item.target] : [item.source]) {
        if (touched.has(identity.identity)) throw new Error(`Patch touches the same file more than once: ${identity.relativePath}`)
        touched.add(identity.identity)
      }
      if (item.target?.exists) {
        path = item.target.path
        throw new Error(`Move destination already exists: ${item.target.relativePath}`)
      }
      if (item.operation.kind === 'add') {
        if (item.source.exists) throw new Error(`Add destination already exists: ${item.source.relativePath}`)
        item.nextContent = item.operation.content
        continue
      }
      if (!item.source.exists) throw new Error(`${item.operation.kind} requires an existing file: ${item.operation.path}`)
      const explicitVersion = versions.get(item.source.path)
      if (sourceVersions && !explicitVersion) throw new Error(`Missing source version: ${item.source.relativePath}`)
      const expectedVersion = explicitVersion ?? implicitSourceVersions?.(item.source.path)
      const maxBytes = Math.min(MAX_SOURCE_BYTES, remainingBytes)
      const read = await executor.readFile(item.source.path, { maxBytes })
      checkCancellation()
      if (!read.success || typeof read.data !== 'string') {
        throw new Error(`Unable to inspect ${item.source.relativePath}: ${read.error || 'missing file contents'}`)
      }
      const size = Buffer.byteLength(read.data, 'utf8')
      if (size > maxBytes) throw new Error(`Patch read budget exceeded: ${item.source.relativePath}`)
      remainingBytes -= size
      item.sourceContent = read.data
      item.sourceHash = hashText(read.data)
      if (expectedVersion && item.sourceHash !== expectedVersion) {
        throw new Error(`Source version changed for ${item.source.relativePath}. Read it again and prepare a new patch.`)
      }
      if (item.operation.kind === 'delete') continue
      item.nextContent = applyPatchHunks(read.data, item.operation.hunks, item.operation.path)
    }
    stage = 'snapshot'
    for (const [index, item] of prepared.entries()) {
      operationIndex = index
      path = item.source.path
      checkCancellation()
      await captureBeforeSnapshot(path, item.sourceContent ?? null)
      if (!item.target) continue
      path = item.target.path
      checkCancellation()
      await captureBeforeSnapshot(path, null)
    }
    const mutate = async (
      effect: Effect,
      versions: { beforeVersion?: string; afterVersion?: string },
      action: () => Promise<FileMutationResult>,
      undo: () => Promise<FileMutationResult>,
    ) => {
      path = effect.path
      checkCancellation()
      // Once called, lack of an acknowledgement is unknown, even if a later
      // read happens to equal the planned bytes. Reads cannot prove authorship.
      effect.state = 'unknown'
      const result = await action()
      if (!['committed', 'not_committed', 'unknown'].includes(result.mutation)) throw new Error('Executor returned no valid file mutation receipt')
      if (result.success && result.mutation !== 'committed') throw new Error('Executor acknowledged success without a committed mutation')
      effect.state = result.mutation
      if (effect.state === 'committed') {
        Object.assign(effect, versions)
        rollbackLog.push({ effect, undo })
      }
      if (!result.success) throw new Error(result.error)
    }
    for (const [index, item] of prepared.entries()) {
      operationIndex = index
      if (item.operation.kind === 'delete') {
        stage = 'delete'
        await mutate(
          item.effects[0],
          { beforeVersion: item.sourceHash },
          () => executor.deleteFile(item.source.path, { expectedHash: item.sourceHash }),
          () => executor.writeFile(item.source.path, item.sourceContent!, {
            source: 'ai',
            label: 'AI apply_patch rollback restore',
            expectNotExists: true,
          }),
        )
      } else if (item.target) {
        // Even unchanged-content moves use checked target publication followed
        // by checked source deletion, so either half has its own receipt.
        const targetAfterHash = hashText(item.nextContent!)
        stage = 'move_target'
        await mutate(
          item.effects[0],
          { afterVersion: targetAfterHash },
          () => executor.writeFile(item.target!.path, item.nextContent!, {
            source: 'ai', label: 'AI apply_patch move', expectNotExists: true,
          }),
          () => executor.deleteFile(item.target!.path, { expectedHash: targetAfterHash }),
        )
        stage = 'move_cleanup'
        await mutate(
          item.effects[1],
          { beforeVersion: item.sourceHash },
          () => executor.deleteFile(item.source.path, { expectedHash: item.sourceHash }),
          () => executor.writeFile(item.source.path, item.sourceContent!, {
            source: 'ai',
            label: 'AI apply_patch rollback move source',
            expectNotExists: true,
          }),
        )
      } else {
        const afterHash = hashText(item.nextContent!)
        stage = 'write'
        await mutate(
          item.effects[0],
          { beforeVersion: item.sourceHash, afterVersion: afterHash },
          () => executor.writeFile(item.source.path, item.nextContent!, {
            source: 'ai', label: `AI apply_patch ${item.operation.kind}`,
            ...(item.sourceHash ? { expectedHash: item.sourceHash } : { expectNotExists: true }),
          }),
          item.operation.kind === 'add'
            ? () => executor.deleteFile(item.source.path, { expectedHash: afterHash })
            : () => executor.writeFile(item.source.path, item.sourceContent!, {
                source: 'ai',
                label: 'AI apply_patch rollback update',
                expectedHash: afterHash,
              }),
        )
      }
    }
    const patchResult = resultFromEffects(basePath, effects)
    const beforeSnapshots: Record<string, string> = {}
    for (const item of prepared) {
      if (typeof item.sourceContent === 'string' && Buffer.byteLength(item.sourceContent, 'utf8') <= 128 * 1024) {
        const committedSourceEffect = item.effects.find(eff => eff.state === 'committed' && eff.path === item.source.path)
        if (committedSourceEffect) {
          beforeSnapshots[committedSourceEffect.displayPath] = item.sourceContent
        }
      }
    }
    if (Object.keys(beforeSnapshots).length > 0) {
      patchResult.data.beforeSnapshots = beforeSnapshots
    }
    const writtenFiles = prepared
      .filter(item => item.operation.kind !== 'delete' && typeof item.nextContent === 'string' && item.effects[0]?.state === 'committed')
      .map(item => ({
        path: item.target?.relativePath ?? item.source.relativePath,
        absPath: item.target?.path ?? item.source.path,
        content: item.nextContent!,
      }))
    if (writtenFiles.length > 0) {
      const [syntactic, semantic] = await Promise.all([
        diagnoseEditedFiles(writtenFiles),
        executor.collectPostEditDiagnostics
          ? executor.collectPostEditDiagnostics(writtenFiles.map(f => f.absPath), 450).catch(() => ({ formatted: '' }))
          : Promise.resolve({ formatted: '' }),
      ])
      const diagBlock = mergePostEditDiagnosticsBlocks(syntactic, semantic)
      if (diagBlock) {
        patchResult.output = `${patchResult.output}\n${diagBlock}`
      }
    }
    return patchResult
  } catch (error) {
    let rolledBack = false
    const hasUnknownEffects = effects.some(effect => effect.state === 'unknown')
    if (!hasUnknownEffects && rollbackLog.length > 0) {
      let allReverted = true
      for (let idx = rollbackLog.length - 1; idx >= 0; idx -= 1) {
        const entry = rollbackLog[idx]!
        const rb = await entry.undo().catch((): FileMutationResult => ({
          success: false,
          mutation: 'unknown',
          error: 'rollback transport error',
        }))
        if (rb.success && rb.mutation === 'committed') {
          entry.effect.state = 'not_committed'
          delete entry.effect.beforeVersion
          delete entry.effect.afterVersion
        } else if (rb.mutation === 'unknown') {
          entry.effect.state = 'unknown'
          allReverted = false
          break
        } else {
          allReverted = false
        }
      }
      rolledBack = allReverted && effects.every(effect => effect.state === 'not_committed')
    }
    return resultFromEffects(
      basePath,
      effects,
      {
        stage,
        ...(operationIndex === undefined ? {} : { operationIndex }),
        ...(path === undefined ? {} : { path }),
        message: error instanceof Error ? error.message : String(error),
      },
      rolledBack,
    )
  }
}

const TS_JS_DIAG_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])

function normalizeDiagnosticRelPath(inputPath: string): string {
  return inputPath.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function mergePostEditDiagnosticsBlocks(
  syntactic: readonly PostEditDiagnosticEntry[],
  semantic: { formatted: string; diagnostics?: ReadonlyArray<{ path?: string; relativePath?: string }> },
): string {
  if (!semantic.formatted) {
    return formatPostEditDiagnosticsBlock(syntactic)
  }
  const coveredRelPaths = new Set<string>()
  if (Array.isArray(semantic.diagnostics)) {
    for (const item of semantic.diagnostics) {
      if (item.relativePath) coveredRelPaths.add(normalizeDiagnosticRelPath(item.relativePath))
      if (item.path) coveredRelPaths.add(normalizeDiagnosticRelPath(item.path))
    }
  }
  const formattedLineRe = /^([^<\s][^:\n]*):\d+:\d+\s+-\s+error\b/gm
  let match: RegExpExecArray | null
  while ((match = formattedLineRe.exec(semantic.formatted)) !== null) {
    coveredRelPaths.add(normalizeDiagnosticRelPath(match[1]!))
  }
  const uncoveredSyntactic = syntactic.filter(entry => {
    const norm = normalizeDiagnosticRelPath(entry.path)
    if (coveredRelPaths.has(norm)) return false
    const ext = extname(norm).toLowerCase()
    return !TS_JS_DIAG_EXTENSIONS.has(ext) || !coveredRelPaths.has(norm)
  })
  const extraSyntacticBlock = formatPostEditDiagnosticsBlock(uncoveredSyntactic)
  return extraSyntacticBlock ? `${semantic.formatted}\n${extraSyntacticBlock}` : semantic.formatted
}

function validPathIdentity(entry: PatchPathIdentity | undefined): entry is PatchPathIdentity {
  return Boolean(entry && typeof entry.path === 'string' && entry.path && typeof entry.identity === 'string' && entry.identity
    && typeof entry.relativePath === 'string' && typeof entry.exists === 'boolean')
}
