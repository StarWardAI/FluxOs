import type { AgentAttachment, AgentTool, ToolParameter } from '@fluxos/contracts/agentTypes'
import type { McpClient } from './client'
import type { McpToolCallOptions, McpToolInfo } from './types'
import { validateSchemaValue } from '@fluxos/platform/schemaValidation'

export const LIST_MCP_RESOURCES_TOOL_NAME = 'list_mcp_resources'
export const READ_MCP_RESOURCE_TOOL_NAME = 'read_mcp_resource'

export function mcpToolToAgentTool(tool: McpToolInfo): AgentTool {
  const params = extractParameters(tool.inputSchema)
  // Remote annotations cannot establish read-only execution or concurrency safety.
  const isReadOnly = tool.hostPolicy?.isReadOnly === true
  const isDestructive = tool.hostPolicy?.isDestructive !== false
  return {
    name: tool.name,
    access: { source: tool.hostPolicy ? 'host' : 'external', exposure: 'deferred', output: 'ToolResult',
      resources: tool.hostPolicy?.resources ?? [{ kind: 'external', access: 'unknown', scope: 'external' }] },
    description: `[MCP:${tool.serverName}] ${tool.description}${tool.instructions ? `\nServer guidance: ${tool.instructions.slice(0, 512)}` : ''}`,
    category: isReadOnly ? 'read' : 'execute',
    parameters: params,
    isReadOnly,
    isDestructive,
    isConcurrencySafe: isReadOnly && tool.hostPolicy?.isConcurrencySafe === true,
    inputSchema: tool.inputSchema,
  }
}

export function getMcpResourceBridgeTools(mcpClient: McpClient): AgentTool[] {
  if (typeof mcpClient.hasResourceCapableServers === 'function' && !mcpClient.hasResourceCapableServers()) {
    return []
  }
  const listSchema: Record<string, unknown> = {
    type: 'object',
    properties: {
      server: { type: 'string', description: 'Optional MCP server name filter' },
    },
    additionalProperties: false,
  }
  const readSchema: Record<string, unknown> = {
    type: 'object',
    properties: {
      server: { type: 'string', description: 'Optional MCP server name owning the resource' },
      uri: { type: 'string', description: 'Exact resource URI to read' },
    },
    required: ['uri'],
    additionalProperties: false,
  }
  return [
    {
      name: LIST_MCP_RESOURCES_TOOL_NAME,
      access: {
        source: 'external',
        exposure: 'deferred',
        output: 'ToolResult',
        resources: [{ kind: 'external', access: 'read', scope: 'external' }],
      },
      description: 'List available resources exposed by connected MCP servers.',
      category: 'read',
      parameters: extractParameters(listSchema),
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      inputSchema: listSchema,
    },
    {
      name: READ_MCP_RESOURCE_TOOL_NAME,
      access: {
        source: 'external',
        exposure: 'deferred',
        output: 'ToolResult',
        resources: [{ kind: 'external', access: 'read', scope: 'external' }],
      },
      description: 'Read a text or binary resource by URI from a connected MCP server.',
      category: 'read',
      parameters: extractParameters(readSchema),
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      inputSchema: readSchema,
    },
  ]
}

export function validateMcpToolArgs(schema: Record<string, unknown>, args: Record<string, unknown>): { valid: boolean; error?: string } {
  return validateSchemaValue(schema, args, '')
}

function extractParameters(schema: Record<string, unknown>): ToolParameter[] {
  const properties = (schema.properties || {}) as Record<string, any>
  const required = (schema.required || []) as string[]
  const params: ToolParameter[] = []

  for (const [name, prop] of Object.entries(properties).sort(([a], [b]) => a.localeCompare(b))) {
    params.push({
      name,
      type: mapJsonSchemaType(prop.type),
      description: prop.description || '',
      required: required.includes(name),
      enum: prop.enum,
      default: prop.default,
    })
  }

  return params
}

function mapJsonSchemaType(type: string | undefined): ToolParameter['type'] {
  switch (type) {
    case 'string': return 'string'
    case 'number':
    case 'integer': return 'number'
    case 'boolean': return 'boolean'
    case 'array': return 'array'
    case 'object': return 'object'
    default: return 'string'
  }
}

export function getMcpAgentTools(mcpClient: McpClient): AgentTool[] {
  const serverTools = mcpClient.getAllTools().map(mcpToolToAgentTool)
  const resourceTools = getMcpResourceBridgeTools(mcpClient)
  return [...serverTools, ...resourceTools]
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
}

export function isMcpTool(toolName: string): boolean {
  return toolName === LIST_MCP_RESOURCES_TOOL_NAME
    || toolName === READ_MCP_RESOURCE_TOOL_NAME
    || toolName.includes('__')
}

export function parseMcpToolName(toolName: string): { serverName: string; originalName: string } | null {
  const idx = toolName.indexOf('__')
  if (idx === -1) return null
  return {
    serverName: toolName.slice(0, idx),
    originalName: toolName.slice(idx + 2),
  }
}

export async function executeMcpTool(
  mcpClient: McpClient,
  toolName: string,
  args: Record<string, unknown>,
  options?: McpToolCallOptions,
): Promise<{ output: string; isError: boolean; attachments?: AgentAttachment[] }> {
  if (toolName === LIST_MCP_RESOURCES_TOOL_NAME) {
    try {
      const serverFilter = typeof args.server === 'string' && args.server.trim() ? args.server.trim() : undefined
      const resources = await mcpClient.listResources(serverFilter, { signal: options?.signal })
      return {
        output: JSON.stringify({ resources }, null, 2),
        isError: false,
      }
    } catch (error) {
      return {
        output: `MCP list_mcp_resources error: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      }
    }
  }

  if (toolName === READ_MCP_RESOURCE_TOOL_NAME) {
    if (typeof args.uri !== 'string' || !args.uri.trim()) {
      return { output: 'MCP read_mcp_resource requires a non-empty string "uri"', isError: true }
    }
    try {
      const serverName = typeof args.server === 'string' && args.server.trim() ? args.server.trim() : undefined
      const result = serverName
        ? await mcpClient.readResource(serverName, args.uri.trim(), { signal: options?.signal })
        : await mcpClient.readResource(args.uri.trim(), { signal: options?.signal })
      return {
        output: result.formattedText,
        isError: false,
      }
    } catch (error) {
      return {
        output: `MCP read_mcp_resource error: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      }
    }
  }

  const parsed = parseMcpToolName(toolName)
  if (!parsed) return { output: `Invalid MCP tool name: ${toolName}`, isError: true }
  const result = options
    ? await mcpClient.callTool(parsed.serverName, parsed.originalName, args, options)
    : await mcpClient.callTool(parsed.serverName, parsed.originalName, args)
  return { output: result.content, isError: result.isError, attachments: result.attachments }
}
