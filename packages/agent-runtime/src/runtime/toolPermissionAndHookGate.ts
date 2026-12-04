import type {
  AgentConfig,
  AgentRunPhase,
  AgentRunState,
  AgentSession,
  AgentTool,
  ChangeSummary,
  ToolCall,
  ToolResult,
} from '@fluxos/contracts/agentTypes'
import { describeBrowserPermission, describeBrowserToolActivity } from '@fluxos/contracts/browserToolPresentation'
import {
  computerToolApprovalLevel,
  describeComputerPermission,
  describeComputerToolActivity,
  isBuiltInComputerTool,
} from '@fluxos/contracts/computerToolPresentation'
import type { HookDecision, HookEventName } from '@fluxos/contracts/hookTypes'
import type { AgentStateProvider } from '@fluxos/contracts/stateTypes'
import type { ToolPermissionContext } from '@fluxos/contracts/toolAccess'
import type { ToolExecutor } from '@fluxos/contracts/toolExecutor'
import { toolResultExecutionStatus } from '@fluxos/contracts/toolResultData'
import type { EnhancedToolDef } from '@fluxos/contracts/toolTypes'
import { preserveHookSelector, type HookEngine } from '@fluxos/extensions/hooks/hookEngine'
import { isMcpTool, validateMcpToolArgs } from '@fluxos/extensions/mcp/toolBridge'
import { resolvePath } from '@fluxos/platform/pathUtils'
import { parseApplyPatch } from '@fluxos/tools/applyPatch'
import { deriveSafeCommandPrefix, type PermissionPipeline } from '@fluxos/tools/permissions'
import { normalizeBuiltInToolArguments } from '@fluxos/tools/toolArgumentNormalization'
import { validateToolArgs } from '@fluxos/tools/toolRegistry'
import { compressToolResult } from '../tokenCompressor'
import type { ApprovalCoordinator } from './approvalCoordinator'
import type { InteractiveRequestEnvelope } from './extensionAndWorkflowTools'
import type { AgentRunControl } from './runControl'
import type { ToolDispatchOutput } from './toolDispatchResult'
import { isFluxOsSpillPath, type ToolOutputStore } from './toolOutputStore'

const DEFAULT_TOOL_RESULT_MAX_CHARS = 20_000

export function describeSemanticToolActivity(
  name: string,
  args: Record<string, unknown>,
  status: 'running' | 'completed' | 'failed',
) {
  return describeComputerToolActivity(name, args, status)
    || describeBrowserToolActivity(name, args, status)
}

export function describeSemanticToolPermission(name: string, args: Record<string, unknown>) {
  return describeComputerPermission(name, args)
    || describeBrowserPermission(name, args)
}

export interface ToolPermissionAndHookGateHost {
  getConfig(): AgentConfig
  getSession(): AgentSession
  getStateProvider(): AgentStateProvider
  getToolExecutor(): ToolExecutor
  getPermissions(): PermissionPipeline
  getHookEngine(): HookEngine | null
  hasHookRulesForEvent(event: HookEventName): boolean
  getRunControl(): AgentRunControl
  getCurrentRunId(): string | null
  getDisabledToolNames(): Set<string>
  getFileBeforeSnapshots(): Map<string, string | null>
  getToolOutputStore(): ToolOutputStore
  getInteractiveRequests(): ApprovalCoordinator<InteractiveRequestEnvelope, string>
  resolveToolDefinition(name: string): AgentTool | undefined
  workflowBlockedToolMessage(toolCall: ToolCall): string | undefined
  outputSourceScope(): string
  recordToolUsage(name: string, args: Record<string, unknown>): void
  recordSuccessfulToolUsage(name: string, args: Record<string, unknown>, output: string): void
  buildDiffSnapshot(before: string, after: string): Partial<ChangeSummary>
  dispatchTool(name: string, args: Record<string, unknown>, toolCallId: string, operationSignal?: AbortSignal): Promise<ToolDispatchOutput>
  setRunState(phase: AgentRunPhase, options?: Pick<AgentRunState, 'detail' | 'activeTool' | 'recoverable'>): void
}

export class ToolPermissionAndHookGate {
  private readonly preToolHookOutcomes = new WeakMap<
    ToolCall,
    {
      evaluated: boolean
      explicitDecision?: HookDecision
      additionalContext?: string
      reason?: string
    }
  >()

  constructor(private readonly host: ToolPermissionAndHookGateHost) {}

  extractToolCallPath(toolCall: ToolCall): string | undefined {
    const args = toolCall.arguments
    if (toolCall.name === 'apply_patch' && typeof args.patch === 'string') {
      try {
        const ops = parseApplyPatch(args.patch)
        if (ops.length > 0) {
          const labels = ops.slice(0, 4).map(op => op.kind === 'update' && op.moveTo ? `${op.path} -> ${op.moveTo}` : op.path)
          return ops.length > 4 ? `${labels.join(', ')} (+${ops.length - 4})` : labels.join(', ')
        }
      } catch {}
    }
    return args.path as string | undefined
      || args.cwd as string | undefined
      || args.directory as string | undefined
      || args.file_path as string | undefined
  }

  validateToolCall(toolCall: ToolCall, tool: AgentTool): ToolResult | undefined {
    const config = this.host.getConfig()
    const disabledToolNames = this.host.getDisabledToolNames()
    const permissions = this.host.getPermissions()

    if (Object.prototype.hasOwnProperty.call(toolCall.arguments, '__invalid_arguments_json__')) {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: 'Error: Tool call arguments JSON was malformed or truncated; inspect current state before retrying.',
        isError: true,
        errorKind: 'validation',
      }
    }
    if (toolCall.modelInvocation && disabledToolNames.has(toolCall.modelInvocation.name)) {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: 'Error: deferred invocation is disabled for this request.',
        isError: true,
        errorKind: 'permission',
      }
    }
    if (toolCall.name === 'call_tool') {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: 'Error: invalid deferred invocation; supply a valid tool name and an arguments object (or arguments_json). Nested discovery calls are not allowed.',
        isError: true,
        errorKind: 'validation',
      }
    }
    const baseWorkspace = this.host.getStateProvider().getWorkspace()?.path || config.workspacePath || ''
    if (!tool.isReadOnly) {
      const candidateWritePaths: string[] = []
      if (typeof toolCall.arguments.path === 'string' && toolCall.arguments.path.trim()) {
        candidateWritePaths.push(toolCall.arguments.path.trim())
      }
      if (toolCall.name === 'apply_patch' && typeof toolCall.arguments.patch === 'string') {
        try {
          for (const op of parseApplyPatch(toolCall.arguments.patch)) {
            candidateWritePaths.push(op.path)
            if (op.kind === 'update' && op.moveTo) candidateWritePaths.push(op.moveTo)
          }
        } catch {}
      }
      for (const candidate of candidateWritePaths) {
        const resolved = baseWorkspace ? resolvePath(baseWorkspace, candidate) : candidate
        if (isFluxOsSpillPath(candidate) || isFluxOsSpillPath(resolved)) {
          return {
            toolCallId: toolCall.id,
            name: toolCall.name,
            output: 'Error: Blocked by permission policy. FluxOs spill files are strictly read-only; write tools are confined to the workspace.',
            isError: true,
            errorKind: 'permission',
          }
        }
      }
    }

    let denied = (toolCall.modelInvocation ? permissions.getExplicitDeny(toolCall.modelInvocation.name, toolCall.modelInvocation.arguments) : undefined)
      || permissions.getExplicitDeny(toolCall.name, toolCall.arguments)
    if (!denied && toolCall.name === 'apply_patch' && typeof toolCall.arguments.patch === 'string') {
      try {
        for (const op of parseApplyPatch(toolCall.arguments.patch)) {
          denied = permissions.getExplicitDeny('apply_patch', { ...toolCall.arguments, path: op.path })
            || (op.kind === 'delete' ? permissions.getExplicitDeny('delete_file', { path: op.path }) : undefined)
            || (op.kind === 'update' && op.moveTo ? permissions.getExplicitDeny('apply_patch', { ...toolCall.arguments, path: op.moveTo }) : undefined)
          if (denied) break
        }
      } catch {}
    }
    if (denied) {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: `Error: Blocked by permission policy. ${denied.reason || 'Operation not permitted'}`,
        isError: true,
        errorKind: 'permission',
      }
    }

    const workflowGuard = this.host.workflowBlockedToolMessage(toolCall)
    if (workflowGuard) {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: workflowGuard,
        isError: true,
        errorKind: 'validation',
      }
    }

    if ((config.mode === 'plan' || config.capabilityProfile === 'read-only') && !tool.isReadOnly) {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: config.mode === 'plan'
          ? `Error: plan mode is read-only; switch to vibe mode before using "${toolCall.name}".`
          : `Error: permission denied — read-only capability profile prohibits "${toolCall.name}".`,
        isError: true,
        errorKind: 'permission',
      }
    }

    if (config.allowedTools && !config.allowedTools.includes(toolCall.name) && !['tool_search', 'call_tool'].includes(toolCall.name)) {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: 'Error: tool is outside this child capability allowlist.',
        isError: true,
        errorKind: 'permission',
      }
    }
    if (disabledToolNames.has(toolCall.name)) {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: `Error: permission denied — tool "${toolCall.name}" is disabled for this request.`,
        isError: true,
        errorKind: 'permission',
      }
    }

    if (tool.requiredMode && !tool.requiredMode.includes(config.mode)) {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: `Error: tool "${toolCall.name}" is not available in ${config.mode} mode. Switch to ${tool.requiredMode.join(' or ')} mode.`,
        isError: true,
        errorKind: 'validation',
      }
    }

    let argsForValidation = toolCall.arguments
    if (
      toolCall.name === 'write_file'
      || toolCall.name === 'replace_file'
      || toolCall.name === 'edit_file'
      || toolCall.name === 'multi_edit'
      || toolCall.name === 'apply_patch'
    ) {
      if (argsForValidation.overwrite_unread !== undefined && typeof argsForValidation.overwrite_unread !== 'boolean') {
        return {
          toolCallId: toolCall.id,
          name: toolCall.name,
          output: 'Error: Parameter "overwrite_unread" must be a boolean',
          isError: true,
          errorKind: 'validation',
        }
      }
      const { overwrite_unread: _ou, ...rest } = argsForValidation
      argsForValidation = rest
    }

    const validation = isMcpTool(toolCall.name) && tool.inputSchema
      ? validateMcpToolArgs(tool.inputSchema, argsForValidation)
      : validateToolArgs(toolCall.name, argsForValidation)
    if (!validation.valid) {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: `Error: ${validation.error}`,
        isError: true,
        errorKind: 'validation',
      }
    }
    return undefined
  }

  boundToolResult(toolCall: ToolCall, result: ToolResult): ToolResult {
    const { output, data } = result
    const configuredResultLimit = (this.host.resolveToolDefinition(toolCall.name) as EnhancedToolDef | undefined)?.maxResultSizeChars
    const maxResultChars = Number.isFinite(configuredResultLimit)
      ? Math.max(2_000, Number(configuredResultLimit))
      : DEFAULT_TOOL_RESULT_MAX_CHARS
    if (output.length <= maxResultChars) return result

    const privateComputerOutput = isBuiltInComputerTool(toolCall.name)
    const logSource = data?.kind === 'command' ? data.verification?.logSource : undefined
    const storedSource = !privateComputerOutput && !logSource
      ? this.host.getToolOutputStore().save(output, toolCall, this.host.outputSourceScope())
      : undefined
    if (storedSource) {
      storedSource.truncated = true
    }

    if (privateComputerOutput || data?.kind === 'patch') {
      const legacySourceNotice = storedSource
        ? ` Read the immutable original using read_tool_result(source_id="${storedSource.id}", offset=0); expiresAt=${storedSource.expiresAt}.`
        : logSource ? ` Read the retained command log using read_tool_result(source_id="${logSource}", offset=0).`
        : privateComputerOutput ? ' Computer evidence is ephemeral and is not retained by the generic source reader. Observe the application again.'
        : ' No full output snapshot was retained within the source budget. Use a narrower query or the original file/log reader.'
      const specialNotice = data?.kind === 'patch'
        ? `\n… <patch path listing truncated: ${output.length} chars total; full receipt retained in the tool result. Counts and status above are complete. Inspect files before preparing remaining changes; do not blindly retry this patch.${legacySourceNotice}>`
        : `\n… <output truncated: ${output.length} UTF-16 chars total; model result budget is ${maxResultChars} chars.${legacySourceNotice}>`
      let previewChars = Math.max(1, maxResultChars - specialNotice.length)
      if (
        output.charCodeAt(previewChars - 1) >= 0xd800
        && output.charCodeAt(previewChars - 1) <= 0xdbff
        && output.charCodeAt(previewChars) >= 0xdc00
        && output.charCodeAt(previewChars) <= 0xdfff
      ) {
        previewChars -= 1
      }
      if (storedSource) {
        storedSource.endOffset = previewChars
        storedSource.nextOffset = previewChars
      }
      return {
        ...result,
        output: `${output.slice(0, previewChars)}${specialNotice}`,
        ...(storedSource ? { outputSource: storedSource } : {}),
      }
    }

    const footerReserve = 300
    const bodyBudget = Math.max(400, maxResultChars - footerReserve)
    const compressed = compressToolResult(toolCall.name, output, { maxChars: bodyBudget })
    let bodyText: string
    if (compressed.method !== 'skipped' && compressed.compressed.length <= bodyBudget) {
      bodyText = compressed.compressed
    } else {
      let cut = Math.min(output.length, bodyBudget)
      if (
        cut > 0
        && cut < output.length
        && output.charCodeAt(cut - 1) >= 0xd800
        && output.charCodeAt(cut - 1) <= 0xdbff
        && output.charCodeAt(cut) >= 0xdc00
        && output.charCodeAt(cut) <= 0xdfff
      ) {
        cut -= 1
      }
      bodyText = output.slice(0, cut)
    }

    const omittedTotal = Math.max(1, output.length - bodyText.length)
    const spillFooter = storedSource?.spillPath
      ? `\n\n(Omitted ${omittedTotal} chars. Full output saved to: ${storedSource.spillPath}. Use search_content or read_file with offset/limit on this path to inspect.)`
      : logSource
        ? `\n\n(Omitted ${omittedTotal} chars. Read the retained command log using read_tool_result(source_id="${logSource}", offset=0).)`
        : storedSource
          ? `\n\n(Omitted ${omittedTotal} chars. Read the immutable original using read_tool_result(source_id="${storedSource.id}", offset=0).)`
          : `\n\n(Omitted ${omittedTotal} chars. No full output snapshot was retained within the source budget.)`

    if (bodyText.length + spillFooter.length > maxResultChars) {
      let trimTo = Math.max(1, maxResultChars - spillFooter.length)
      if (
        trimTo > 0
        && trimTo < bodyText.length
        && bodyText.charCodeAt(trimTo - 1) >= 0xd800
        && bodyText.charCodeAt(trimTo - 1) <= 0xdbff
        && bodyText.charCodeAt(trimTo) >= 0xdc00
        && bodyText.charCodeAt(trimTo) <= 0xdfff
      ) {
        trimTo -= 1
      }
      bodyText = bodyText.slice(0, trimTo)
    }

    if (storedSource) {
      storedSource.endOffset = 0
      storedSource.nextOffset = 0
    }
    return {
      ...result,
      output: `${bodyText}${spillFooter}`,
      ...(storedSource ? { outputSource: storedSource } : {}),
    }
  }

  stripNullOptionalToolArguments(tool: AgentTool, args: Record<string, unknown>): Record<string, unknown> {
    if (isMcpTool(tool.name)) return args
    const stripBySchema = (value: unknown, schema: Record<string, unknown> | undefined): unknown => {
      if (!value || typeof value !== 'object' || !schema) return value
      if (Array.isArray(value)) {
        const itemSchema = schema.items && typeof schema.items === 'object' ? schema.items as Record<string, unknown> : undefined
        return itemSchema ? value.map(item => stripBySchema(item, itemSchema)) : value
      }
      const props = schema.properties && typeof schema.properties === 'object' ? schema.properties as Record<string, Record<string, unknown>> : undefined
      if (!props) return value
      const req = new Set(Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === 'string') : [])
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === null && !req.has(k)) continue
        out[k] = props[k] ? stripBySchema(v, props[k]) : v
      }
      return out
    }
    const cleaned: Record<string, unknown> = { ...args }
    for (const param of tool.parameters) {
      if (!Object.prototype.hasOwnProperty.call(cleaned, param.name)) continue
      const val = cleaned[param.name]
      if (val === null && !param.required) {
        delete cleaned[param.name]
      } else if (param.schema && val && typeof val === 'object') {
        cleaned[param.name] = stripBySchema(val, param.schema)
      }
    }
    return cleaned
  }

  async dispatchValidatedTool(toolCall: ToolCall, tool: AgentTool, operationSignal?: AbortSignal): Promise<ToolResult> {
    this.host.recordToolUsage(toolCall.name, toolCall.arguments)

    const sanitizedArgs = this.stripNullOptionalToolArguments(tool, toolCall.arguments)
    const executionArgs = toolCall.name === 'run_command'
      ? { ...sanitizedArgs, approved: true }
      : sanitizedArgs
    const dispatchResult = await this.host.dispatchTool(toolCall.name, executionArgs, toolCall.id, operationSignal)
    const output = typeof dispatchResult === 'string' ? dispatchResult : dispatchResult.output
    const attachments = typeof dispatchResult === 'string' ? undefined : dispatchResult.attachments
    const retrieval = typeof dispatchResult === 'string' ? undefined : dispatchResult.retrieval
    const data = typeof dispatchResult === 'string' ? undefined : dispatchResult.data

    const isOutputFailure = typeof dispatchResult === 'string' ? false : dispatchResult.isError
    const result: ToolResult = {
      toolCallId: toolCall.id,
      name: toolCall.name,
      output,
      isError: isOutputFailure,
      ...(retrieval ? { retrieval } : {}),
      ...(data ? { data } : {}),
      ...(attachments?.length ? { attachments: attachments.map(attachment => ({ ...attachment })) } : {}),
      ...(typeof dispatchResult !== 'string' && dispatchResult.outputSource ? { outputSource: dispatchResult.outputSource } : {}),
      ...(typeof dispatchResult === 'string' ? {} : {
        ...(dispatchResult.errorKind ? { errorKind: dispatchResult.errorKind } : {}),
        ...(dispatchResult.changeSummary ? { changeSummary: dispatchResult.changeSummary } : {}),
        ...(dispatchResult.recovery ? { recovery: dispatchResult.recovery } : {}),
      }),
    }

    const workspacePath = this.host.getStateProvider().getWorkspace()?.path || ''
    const resolvedPath = (toolCall.arguments.path as string)
      ? resolvePath(workspacePath, toolCall.arguments.path as string)
      : ''
    const snapshots = this.host.getFileBeforeSnapshots()

    if (toolCall.name === 'write_file' && !isOutputFailure) {
      const content = (toolCall.arguments.content as string) || ''
      const lines = content.split('\n')
      const rawBefore = snapshots.get(resolvedPath)
      const before = rawBefore ?? ''
      const after = content
      result.changeSummary = {
        path: (toolCall.arguments.path as string) || '',
        operation: 'write',
        ...(rawBefore === null ? { createdNewFile: true } : {}),
        totalLines: lines.length,
        preview: lines.slice(0, 20).join('\n'),
        ...this.host.buildDiffSnapshot(before, after),
      }
    }

    if (toolCall.name === 'replace_file' && !isOutputFailure) {
      const content = (toolCall.arguments.content as string) || ''
      const lines = content.split('\n')
      const before = snapshots.get(resolvedPath) ?? ''
      const after = content
      result.changeSummary = {
        path: (toolCall.arguments.path as string) || '',
        operation: 'edit',
        totalLines: lines.length,
        preview: lines.slice(0, 20).join('\n'),
        ...this.host.buildDiffSnapshot(before, after),
      }
    }

    if (toolCall.name === 'delete_file' && !isOutputFailure) {
      const before = snapshots.get(resolvedPath) ?? ''
      result.changeSummary = {
        path: (toolCall.arguments.path as string) || '',
        operation: 'delete',
        ...this.host.buildDiffSnapshot(before, ''),
      }
    }

    const preHookOutcome = this.preToolHookOutcomes.get(toolCall)
    this.preToolHookOutcomes.delete(toolCall)
    const hookContextParts: string[] = []
    if (preHookOutcome?.additionalContext?.trim()) {
      hookContextParts.push(preHookOutcome.additionalContext.trim())
    }

    const postHookEvent: HookEventName = result.isError ? 'PostToolUseFailure' : 'PostToolUse'
    if (this.host.hasHookRulesForEvent(postHookEvent)) {
      const hookEngine = this.host.getHookEngine()
      const config = this.host.getConfig()
      try {
        const postHook = await hookEngine!.evaluate({
          event: postHookEvent,
          timestamp: Date.now(),
          sessionId: this.host.getSession().id,
          conversationId: config.conversationId,
          runId: this.host.getCurrentRunId() || undefined,
          workspacePath: workspacePath || config.workspacePath,
          mode: config.mode,
          toolName: toolCall.name,
          toolCallId: toolCall.id,
          toolInput: toolCall.arguments,
          toolOutput: result.output,
          ...(result.isError ? { toolError: result.output, isError: true } : {}),
        }, { signal: operationSignal })
        if (typeof postHook.updatedToolOutput === 'string') {
          result.output = postHook.updatedToolOutput
        }
        if (postHook.additionalContext?.trim()) {
          hookContextParts.push(postHook.additionalContext.trim())
        }
        if (postHook.decision === 'block' || postHook.decision === 'deny') {
          const blockingReason = postHook.reason || 'Post-tool hook flagged a blocking issue that must be resolved.'
          result.output = `${result.output}\n<hook_blocking_feedback>\n${blockingReason}\n</hook_blocking_feedback>`
        }
      } catch {
        // Non-fatal post-tool hook diagnostics are recorded internally by HookEngine
      }
    }

    if (hookContextParts.length > 0) {
      result.output = `${result.output}\n<hook_context>\n${hookContextParts.join('\n')}\n</hook_context>`
    }

    return result
  }

  async prepareToolCallWithPreHooks(
    toolCall: ToolCall,
    tool: AgentTool,
    operationSignal = this.host.getRunControl().getOperationSignal(),
  ): Promise<ToolResult | undefined> {
    const config = this.host.getConfig()
    const disabledToolNames = this.host.getDisabledToolNames()
    if (Object.prototype.hasOwnProperty.call(toolCall.arguments, '__invalid_arguments_json__')) return undefined
    if (toolCall.name === 'call_tool') return undefined
    if (toolCall.modelInvocation && disabledToolNames.has(toolCall.modelInvocation.name)) return undefined
    if ((config.mode === 'plan' || config.capabilityProfile === 'read-only') && !tool.isReadOnly) return undefined
    if (config.allowedTools && !config.allowedTools.includes(toolCall.name) && !['tool_search', 'call_tool'].includes(toolCall.name)) {
      return undefined
    }
    if (disabledToolNames.has(toolCall.name)) return undefined
    if (tool.requiredMode && !tool.requiredMode.includes(config.mode)) return undefined
    if (!this.host.hasHookRulesForEvent('PreToolUse')) {
      this.preToolHookOutcomes.set(toolCall, { evaluated: true })
      return undefined
    }

    const hookResult = await this.host.getHookEngine()!.evaluate({
      event: 'PreToolUse',
      timestamp: Date.now(),
      sessionId: this.host.getSession().id,
      conversationId: config.conversationId,
      runId: this.host.getCurrentRunId() || undefined,
      workspacePath: config.workspacePath,
      mode: config.mode,
      toolName: toolCall.name,
      toolCallId: toolCall.id,
      toolInput: toolCall.arguments,
    }, { signal: operationSignal })

    if (hookResult.decision === 'deny' || hookResult.decision === 'block' || hookResult.stopped) {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: `Error: Blocked by PreToolUse hook or policy. ${hookResult.reason || 'Operation not permitted'}`,
        isError: true,
        errorKind: 'permission',
      }
    }

    if (hookResult.updatedInput && typeof hookResult.updatedInput === 'object' && !Array.isArray(hookResult.updatedInput)) {
      const pinned = preserveHookSelector(toolCall.name, toolCall.arguments, hookResult.updatedInput)
      toolCall.arguments = normalizeBuiltInToolArguments(toolCall.name, pinned)
    }

    this.preToolHookOutcomes.set(toolCall, {
      evaluated: true,
      ...(hookResult.decision !== undefined ? { explicitDecision: hookResult.decision } : {}),
      ...(hookResult.additionalContext?.trim() ? { additionalContext: hookResult.additionalContext.trim() } : {}),
      ...(hookResult.reason ? { reason: hookResult.reason } : {}),
    })
    return undefined
  }

  evaluateFullToolPermission(
    toolCall: ToolCall,
    context: ToolPermissionContext,
  ): {
    result: ReturnType<PermissionPipeline['check']>
    computerApprovalLevel: ReturnType<typeof computerToolApprovalLevel> | null
    patchHasDelete: boolean
    patchParseError: boolean
  } {
    const permissions = this.host.getPermissions()
    const computerApprovalLevel = context.trustedHostTool
      ? computerToolApprovalLevel(toolCall.name, toolCall.arguments)
      : null
    const permissionArgs = toolCall.name === 'run_command'
      ? { ...toolCall.arguments, approved: false }
      : toolCall.arguments
    let result = permissions.check(toolCall.name, permissionArgs, context)
    let patchHasDelete = false
    let patchParseError = false

    if (toolCall.name === 'apply_patch' && typeof toolCall.arguments.patch === 'string') {
      try {
        for (const op of parseApplyPatch(toolCall.arguments.patch)) {
          if (op.kind === 'delete') patchHasDelete = true
          const pathChecks = [
            permissions.check('apply_patch', { ...permissionArgs, path: op.path }, context),
            ...(op.kind === 'delete' ? [permissions.check('delete_file', { path: op.path }, context)] : []),
            ...(op.kind === 'update' && op.moveTo ? [permissions.check('apply_patch', { ...permissionArgs, path: op.moveTo }, context)] : []),
          ]
          for (const candidate of pathChecks) {
            if (candidate.verdict === 'deny') {
              result = candidate
              break
            }
            if (candidate.verdict === 'ask') {
              if (result.verdict === 'allow') {
                result = candidate
              } else if (result.verdict === 'ask' && (candidate.bypassImmune || candidate.protectedTarget) && !result.bypassImmune) {
                result = {
                  ...result,
                  ...(candidate.bypassImmune ? { bypassImmune: true } : {}),
                  ...(candidate.protectedTarget ? { protectedTarget: candidate.protectedTarget } : {}),
                  reason: candidate.reason || result.reason,
                }
              }
            }
          }
          if (result.verdict === 'deny') break
        }
      } catch {
        patchParseError = true
      }
    }

    return { result, computerApprovalLevel, patchHasDelete, patchParseError }
  }

  async checkToolPermission(
    toolCall: ToolCall,
    operationSignal = this.host.getRunControl().getOperationSignal(),
  ): Promise<ToolResult | null> {
    const config = this.host.getConfig()
    const permissions = this.host.getPermissions()
    const runControl = this.host.getRunControl()
    const resolvedTool = this.host.resolveToolDefinition(toolCall.name)
    const sandboxStatus = this.host.getToolExecutor().getSandboxStatus?.()
    const context: ToolPermissionContext = {
      trustedHostTool: resolvedTool?.access.source === 'host',
      isReadOnly: resolvedTool?.isReadOnly === true,
      capabilityProfile: config.capabilityProfile,
      sandbox: config.sandbox,
      sandboxAvailable: sandboxStatus?.available,
      workspacePath: config.workspacePath,
      workspaceTrusted: permissions.isWorkspaceTrusted(),
    }

    let preHook = this.preToolHookOutcomes.get(toolCall)
    if (!preHook?.evaluated && this.host.hasHookRulesForEvent('PreToolUse')) {
      const beforeArgs = toolCall.arguments
      if (resolvedTool) {
        const preError = await this.prepareToolCallWithPreHooks(toolCall, resolvedTool, operationSignal)
        if (preError) return preError
        if (toolCall.arguments !== beforeArgs) {
          const invalid = this.validateToolCall(toolCall, resolvedTool)
          if (invalid) return invalid
        }
      } else {
        const hookResult = await this.host.getHookEngine()!.evaluate({
          event: 'PreToolUse',
          timestamp: Date.now(),
          sessionId: this.host.getSession().id,
          conversationId: config.conversationId,
          runId: this.host.getCurrentRunId() || undefined,
          workspacePath: config.workspacePath,
          mode: config.mode,
          toolName: toolCall.name,
          toolCallId: toolCall.id,
          toolInput: toolCall.arguments,
        }, { signal: operationSignal })
        if (hookResult.decision === 'deny' || hookResult.decision === 'block' || hookResult.stopped) {
          return {
            toolCallId: toolCall.id,
            name: toolCall.name,
            output: `Error: Blocked by PreToolUse hook or policy. ${hookResult.reason || 'Operation not permitted'}`,
            isError: true,
            errorKind: 'permission',
          }
        }
        if (hookResult.updatedInput && typeof hookResult.updatedInput === 'object' && !Array.isArray(hookResult.updatedInput)) {
          toolCall.arguments = preserveHookSelector(toolCall.name, toolCall.arguments, hookResult.updatedInput)
        }
        this.preToolHookOutcomes.set(toolCall, {
          evaluated: true,
          ...(hookResult.decision !== undefined ? { explicitDecision: hookResult.decision } : {}),
          ...(hookResult.additionalContext?.trim() ? { additionalContext: hookResult.additionalContext.trim() } : {}),
          ...(hookResult.reason ? { reason: hookResult.reason } : {}),
        })
      }
      preHook = this.preToolHookOutcomes.get(toolCall)
    }

    let { result, computerApprovalLevel, patchHasDelete, patchParseError } = this.evaluateFullToolPermission(toolCall, context)

    if (result.verdict === 'deny') {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: `Error: Blocked by permission policy [${result.decisionId || 'unknown'}]. ${result.reason || 'Operation not permitted'}`,
        isError: true,
        errorKind: 'permission',
      }
    }

    const isComputerAction = context.trustedHostTool && isBuiltInComputerTool(toolCall.name)
    const explicitHookAllow = preHook?.explicitDecision === 'allow'
    const explicitHookAsk = preHook?.explicitDecision === 'ask'

    if (explicitHookAsk && result.verdict === 'allow') {
      result = {
        ...result,
        verdict: 'ask',
        reason: preHook?.reason || 'PreToolUse hook requested confirmation',
      }
    } else if (
      explicitHookAllow
      && result.verdict === 'ask'
      && !patchHasDelete
      && !patchParseError
      && toolCall.name !== 'delete_file'
      && !result.bypassImmune
      && !result.protectedTarget
      && !computerApprovalLevel
      && !isComputerAction
      && !result.requiresUnsandboxed
    ) {
      result = { ...result, verdict: 'allow' }
    }

    if (result.verdict === 'allow') {
      if (context.sandboxAvailable === false && (toolCall.name === 'run_command' || toolCall.name === 'write_terminal')) {
        toolCall.arguments = { ...toolCall.arguments, unsandboxed: true }
      }
      return null
    }

    let command = typeof toolCall.arguments.command === 'string'
      ? toolCall.arguments.command
      : toolCall.name === 'write_terminal' && typeof toolCall.arguments.data === 'string'
        ? toolCall.arguments.data
        : undefined
    let semanticPermission = context.trustedHostTool ? describeSemanticToolPermission(toolCall.name, toolCall.arguments) : undefined
    let singleUseOnly = isComputerAction
      || computerApprovalLevel === 'always'
      || patchHasDelete
      || result.bypassImmune === true
      || Boolean(result.protectedTarget)

    if (this.host.hasHookRulesForEvent('PermissionRequest')) {
      try {
        const permHook = await this.host.getHookEngine()!.evaluate({
          event: 'PermissionRequest',
          timestamp: Date.now(),
          sessionId: this.host.getSession().id,
          conversationId: config.conversationId,
          runId: this.host.getCurrentRunId() || undefined,
          workspacePath: config.workspacePath,
          mode: config.mode,
          toolName: toolCall.name,
          toolCallId: toolCall.id,
          toolInput: toolCall.arguments,
          permissionReason: semanticPermission?.reason || result.reason,
        }, { signal: operationSignal })

        if (permHook.additionalContext?.trim()) {
          const prev = this.preToolHookOutcomes.get(toolCall)
          const mergedCtx = [prev?.additionalContext, permHook.additionalContext.trim()].filter(Boolean).join('\n')
          this.preToolHookOutcomes.set(toolCall, {
            evaluated: prev?.evaluated ?? true,
            ...(prev?.explicitDecision ? { explicitDecision: prev.explicitDecision } : {}),
            additionalContext: mergedCtx,
            ...(prev?.reason ? { reason: prev.reason } : {}),
          })
        }

        if (permHook.decision === 'deny' || permHook.decision === 'block' || permHook.stopped) {
          return {
            toolCallId: toolCall.id,
            name: toolCall.name,
            output: `Error: Blocked by PermissionRequest hook. ${permHook.reason || 'Operation denied'}`,
            isError: true,
            errorKind: 'permission',
          }
        }

        if (permHook.updatedInput && typeof permHook.updatedInput === 'object' && !Array.isArray(permHook.updatedInput)) {
          const pinnedPermInput = preserveHookSelector(toolCall.name, toolCall.arguments, permHook.updatedInput)
          const normalizedPermInput = normalizeBuiltInToolArguments(toolCall.name, pinnedPermInput)
          if (resolvedTool) {
            const invalidUpdated = this.validateToolCall({ ...toolCall, arguments: normalizedPermInput }, resolvedTool)
            if (invalidUpdated) return invalidUpdated
          }
          toolCall.arguments = normalizedPermInput
          const rechecked = this.evaluateFullToolPermission(toolCall, context)
          result = rechecked.result
          computerApprovalLevel = rechecked.computerApprovalLevel
          patchHasDelete = rechecked.patchHasDelete
          patchParseError = rechecked.patchParseError
          if (result.verdict === 'deny') {
            return {
              toolCallId: toolCall.id,
              name: toolCall.name,
              output: `Error: Blocked by permission policy [${result.decisionId || 'unknown'}]. ${result.reason || 'Operation not permitted'}`,
              isError: true,
              errorKind: 'permission',
            }
          }
          command = typeof toolCall.arguments.command === 'string'
            ? toolCall.arguments.command
            : toolCall.name === 'write_terminal' && typeof toolCall.arguments.data === 'string'
              ? toolCall.arguments.data
              : undefined
          semanticPermission = context.trustedHostTool ? describeSemanticToolPermission(toolCall.name, toolCall.arguments) : undefined
          singleUseOnly = isComputerAction
            || computerApprovalLevel === 'always'
            || patchHasDelete
            || result.bypassImmune === true
            || Boolean(result.protectedTarget)
        }

        if (
          permHook.decision === 'allow'
          && !singleUseOnly
          && !patchParseError
          && toolCall.name !== 'delete_file'
          && !result.bypassImmune
          && !result.protectedTarget
          && !result.requiresUnsandboxed
        ) {
          if (command && (permHook.reason === 'allow-prefix' || permHook.reason === 'always')) {
            try { permissions.grantCommandAlways(command, { persist: false }) } catch {}
          }
          if (context.sandboxAvailable === false && (toolCall.name === 'run_command' || toolCall.name === 'write_terminal')) {
            toolCall.arguments = { ...toolCall.arguments, unsandboxed: true }
          }
          return null
        }
      } catch {
        // Non-fatal lifecycle hook evaluation
      }
    }

    const safePrefixForPrompt = !singleUseOnly && command ? deriveSafeCommandPrefix(command) : null
    const interactiveRequests = this.host.getInteractiveRequests()
    const response = await interactiveRequests.request({
      id: toolCall.id,
      kind: 'permission',
      event: {
        type: 'ask:user',
        requestId: toolCall.id,
        toolName: toolCall.name,
        path: result.protectedTarget || this.extractToolCallPath(toolCall),
        question: semanticPermission?.question || (toolCall.name === 'write_terminal'
          ? '允许向终端发送这段输入吗？'
          : result.requiresUnsandboxed
            ? '该命令请求脱离系统沙盒在宿主机执行，允许授权吗？'
            : command
              ? '允许执行这个命令吗？'
              : `允许执行 ${toolCall.name} 吗？`),
        options: singleUseOnly
          ? ['allow-once', 'deny']
          : ['allow-once', 'allow-run', 'allow-session', 'deny'],
        reason: semanticPermission?.reason || result.reason || 'Operation requires approval',
        command,
      },
    }, { signal: operationSignal, cancelDecision: 'deny' })
    if (runControl.getSnapshot().paused) await runControl.waitIfPaused()
    if (runControl.getRunSignal()?.aborted) throw runControl.createStopInterruption()
    const decision = this.parsePermissionDecision(response)
    if (isComputerAction && decision !== 'allow-once' && decision !== 'deny') {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: 'Error: Computer actions can only be approved for this single action.',
        isError: true,
        errorKind: 'permission',
      }
    }
    if (decision === 'deny') {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: `Error: User denied permission. ${result.reason || 'Operation requires approval'}`,
        isError: true,
        errorKind: 'permission',
      }
    }

    if (decision === 'allow-run' && !singleUseOnly) {
      permissions.grantRun(toolCall.name, toolCall.arguments, context)
    } else if (decision === 'allow-session' && !singleUseOnly) {
      permissions.grantSession(toolCall.name, toolCall.arguments, context)
      if (safePrefixForPrompt) {
        try {
          permissions.grantCommandPrefix(safePrefixForPrompt, {
            persist: response.trim().toLowerCase() === 'always',
          })
        } catch {}
      }
    } else if (decision === 'allow-prefix' && !singleUseOnly) {
      permissions.grantSession(toolCall.name, toolCall.arguments, context)
      if (safePrefixForPrompt) {
        try { permissions.grantCommandPrefix(safePrefixForPrompt) } catch {}
      }
    }
    if (
      (result.requiresUnsandboxed || context.sandboxAvailable === false)
      && (toolCall.name === 'run_command' || toolCall.name === 'write_terminal')
    ) {
      toolCall.arguments = { ...toolCall.arguments, unsandboxed: true }
    }

    if (interactiveRequests.getSnapshot().pendingCount === 0) {
      const semanticActivity = describeSemanticToolActivity(toolCall.name, toolCall.arguments, 'running')
      this.host.setRunState('tool_running', {
        detail: semanticActivity?.detail || `Running ${toolCall.name}`,
        activeTool: toolCall.name,
      })
    }

    return null
  }

  parsePermissionDecision(response: string): 'allow-once' | 'allow-run' | 'allow-session' | 'allow-prefix' | 'deny' {
    const normalized = response.trim().toLowerCase()
    if (['allow-prefix', 'allow-always', 'prefix', '总是允许前缀'].includes(normalized)) return 'allow-prefix'
    if (['allow-run', 'run', 'this-run', '本轮允许', '本次任务允许', '2'].includes(normalized)) return 'allow-run'
    if (['allow-session', 'always', 'all', 'a', 'session', '一直允许', '本次会话允许'].includes(normalized)) return 'allow-session'
    if (['deny', 'no', 'n', 'false', '拒绝', '不允许', '否'].includes(normalized)) return 'deny'
    if (['allow-once', 'yes', 'y', '1', 'once', '本次允许'].includes(normalized)) return 'allow-once'
    return 'deny'
  }

  canSpeculativelyExecuteTool(toolCall: ToolCall, tool: AgentTool): boolean {
    if (
      this.host.hasHookRulesForEvent('PreToolUse')
      || this.host.hasHookRulesForEvent('PermissionRequest')
      || this.host.hasHookRulesForEvent('PostToolUse')
      || this.host.hasHookRulesForEvent('PostToolUseFailure')
    ) {
      return false
    }
    if (this.validateToolCall(toolCall, tool) !== undefined) return false
    const config = this.host.getConfig()
    const sandboxStatus = this.host.getToolExecutor().getSandboxStatus?.()
    const permContext: ToolPermissionContext = {
      trustedHostTool: tool.access.source === 'host',
      isReadOnly: tool.isReadOnly === true,
      capabilityProfile: config.capabilityProfile,
      sandbox: config.sandbox,
      sandboxAvailable: sandboxStatus?.available,
      workspacePath: config.workspacePath,
    }
    const permissionArgs = toolCall.name === 'run_command'
      ? { ...toolCall.arguments, approved: false }
      : toolCall.arguments
    return this.host.getPermissions().check(toolCall.name, permissionArgs, permContext).verdict === 'allow'
  }

  async executeSpeculativeReadOnlyTool(toolCall: ToolCall, signal: AbortSignal): Promise<ToolResult> {
    const resolvedTool = this.host.resolveToolDefinition(toolCall.name)
    if (!resolvedTool) {
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output: `Unknown tool: ${toolCall.name}`,
        isError: true,
        errorKind: 'validation',
      }
    }
    const rawResult = await this.dispatchValidatedTool(toolCall, resolvedTool, signal)
    const bounded = this.boundToolResult(toolCall, rawResult)
    if (toolResultExecutionStatus(bounded) === 'completed') {
      this.host.recordSuccessfulToolUsage(toolCall.name, toolCall.arguments, bounded.output)
    }
    return bounded
  }
}
