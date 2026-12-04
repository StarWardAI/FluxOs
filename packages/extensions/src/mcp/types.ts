import type { AgentAttachment } from '@fluxos/contracts/agentTypes'
import type { HostToolPolicy } from '@fluxos/contracts/toolAccess'
import type { OAuthClientMetadata } from '@modelcontextprotocol/sdk/shared/auth.js'
import type { McpOAuthTokenStore } from './oauth'

export interface McpElicitationRequest {
  mode?: 'form' | 'url'
  message: string
  requestedSchema?: Record<string, unknown>
  url?: string
  elicitationId?: string
}

export interface McpElicitationResult {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, string | number | boolean | string[]>
}

export type McpElicitationHandler = (
  request: McpElicitationRequest,
  context: { serverName: string; signal?: AbortSignal },
) => McpElicitationResult | Promise<McpElicitationResult>

export interface McpServerConfig {
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  cwd?: string
  httpHeaders?: Record<string, string>
  startupTimeoutMs?: number
  toolTimeoutMs?: number
  enabledTools?: string[]
  disabledTools?: string[]
  enabled: boolean
  /** Runtime-only OAuth wiring; never serialized into MCP settings. */
  oauth?: McpOAuthConnectOptions
  /** Runtime-only elicitation callback; pauses active tool timeout while awaiting human response. */
  onElicitation?: McpElicitationHandler
}

export interface McpOAuthConnectOptions {
  redirectUrl: string | URL
  clientMetadata: OAuthClientMetadata
  tokenStore: McpOAuthTokenStore
  onAuthorizationUrl?: (url: URL) => void | Promise<void>
}

export interface McpSettings {
  mcpServers: Record<string, McpServerConfig>
}

export interface McpToolInfo {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  serverName: string
  instructions?: string
  hostPolicy?: HostToolPolicy
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
}

export interface McpResourceInfo {
  serverName: string
  uri: string
  name: string
  description?: string
  mimeType?: string
  size?: number
}

export interface McpResourceContentItem {
  uri: string
  mimeType?: string
  text?: string
  blobByteLength?: number
  savedPath?: string
  truncated?: boolean
}

export interface McpResourceReadResult {
  serverName: string
  uri: string
  contents: McpResourceContentItem[]
  formattedText: string
}

export interface McpPromptArgumentInfo {
  name: string
  description?: string
  required?: boolean
}

export interface McpPromptInfo {
  serverName: string
  name: string
  qualifiedName: string
  slashCommand: string
  description?: string
  arguments?: McpPromptArgumentInfo[]
}

export interface McpPromptMessage {
  role: 'user' | 'assistant'
  content: string
  attachments?: AgentAttachment[]
}

export interface McpPromptResult {
  serverName: string
  name: string
  description?: string
  messages: McpPromptMessage[]
}

export interface McpLocalToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: McpToolInfo['annotations']
  hostPolicy?: HostToolPolicy
}

export interface McpLocalToolResult {
  kind: 'local_tool_result'
  isError?: boolean
  content: string
  attachments?: AgentAttachment[]
}

export interface McpToolExecutionContext {
  conversationId?: string
  runId?: string
  toolCallId: string
  itemId: string
}

export interface ActiveTimeTimeoutControl {
  readonly timeoutMs: number
  readonly isPaused: boolean
  readonly timedOut: boolean
  readonly elapsedActiveMs: number
  readonly remainingMs: number
  pause(): void
  resume(): void
}

export interface McpToolCallOptions {
  signal?: AbortSignal
  execution?: McpToolExecutionContext
  onActiveTimeout?: (timer: ActiveTimeTimeoutControl) => void
}

export interface McpLocalServerDefinition {
  name: string
  instructions?: string
  tools: McpLocalToolDefinition[]
  requiresSelection?: boolean
  handler(toolName: string, args: Record<string, unknown>, options?: McpToolCallOptions): Promise<unknown>
}
