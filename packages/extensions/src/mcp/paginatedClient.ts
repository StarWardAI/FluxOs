import { isDeepStrictEqual } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { AnySchema, SchemaOutput } from '@modelcontextprotocol/sdk/server/zod-compat.js'
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js'
import {
  type GetPromptRequest,
  ListPromptsResultSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesResultSchema,
  ListToolsResultSchema,
  type Prompt,
  type ReadResourceRequest,
  type Resource,
  type ResourceTemplate,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'

const MAX_DISCOVERY_PAGES = 100
const MAX_DISCOVERED_ITEMS = 10_000

export class PaginatedMcpSdkClient extends Client {
  override async request<T extends AnySchema>(
    request: Parameters<Client['request']>[0],
    resultSchema: T,
    options?: RequestOptions,
  ): Promise<SchemaOutput<T>> {
    if (request.method === 'tools/list' && Object.is(resultSchema, ListToolsResultSchema)) {
      return this.paginateTools(request, options) as Promise<SchemaOutput<T>>
    }
    if (request.method === 'resources/list' && Object.is(resultSchema, ListResourcesResultSchema)) {
      return this.paginateKeyedItems<Resource>(
        request,
        ListResourcesResultSchema,
        'resources',
        item => item.uri,
        'MCP resource discovery',
        options,
      ) as Promise<SchemaOutput<T>>
    }
    if (
      request.method === 'resources/templates/list'
      && Object.is(resultSchema, ListResourceTemplatesResultSchema)
    ) {
      return this.paginateKeyedItems<ResourceTemplate>(
        request,
        ListResourceTemplatesResultSchema,
        'resourceTemplates',
        item => item.uriTemplate,
        'MCP resource template discovery',
        options,
      ) as Promise<SchemaOutput<T>>
    }
    if (request.method === 'prompts/list' && Object.is(resultSchema, ListPromptsResultSchema)) {
      return this.paginateKeyedItems<Prompt>(
        request,
        ListPromptsResultSchema,
        'prompts',
        item => item.name,
        'MCP prompt discovery',
        options,
      ) as Promise<SchemaOutput<T>>
    }

    return super.request(request, resultSchema, options)
  }

  private async paginateTools(
    request: Parameters<Client['request']>[0],
    options?: RequestOptions,
  ): Promise<SchemaOutput<typeof ListToolsResultSchema>> {
    // Aggregate beneath listTools so the SDK caches validators and task metadata for every page at once.
    const tools = new Map<string, Tool>()
    const cursors = new Set<string>()
    let params = request.params
    const initialToolCursor = (params as { cursor?: unknown } | undefined)?.cursor
    if (typeof initialToolCursor === 'string') cursors.add(initialToolCursor)
    let toolCount = 0
    for (let page = 0; page < MAX_DISCOVERY_PAGES; page += 1) {
      const result = await super.request({ ...request, params }, ListToolsResultSchema, options)
      toolCount += result.tools.length
      if (toolCount > MAX_DISCOVERED_ITEMS) {
        throw new Error(`MCP tool discovery exceeded ${MAX_DISCOVERED_ITEMS} tools`)
      }
      for (const tool of result.tools) {
        const previous = tools.get(tool.name)
        if (previous && !isDeepStrictEqual(previous, tool)) {
          throw new Error(`Conflicting MCP tool definition: ${tool.name}`)
        }
        if (!previous) tools.set(tool.name, tool)
      }
      if (result.nextCursor === undefined) {
        return { ...result, tools: [...tools.values()] }
      }
      if (cursors.has(result.nextCursor)) {
        throw new Error('MCP tool discovery returned a repeated cursor')
      }
      cursors.add(result.nextCursor)
      params = { ...request.params, cursor: result.nextCursor }
    }
    throw new Error(`MCP tool discovery exceeded ${MAX_DISCOVERY_PAGES} pages`)
  }

  private async paginateKeyedItems<Item>(
    request: Parameters<Client['request']>[0],
    schema: AnySchema,
    listKey: string,
    getKey: (item: Item) => string,
    label: string,
    options?: RequestOptions,
  ): Promise<Record<string, unknown>> {
    const items = new Map<string, Item>()
    const cursors = new Set<string>()
    let params = request.params
    const initialToolCursor = (params as { cursor?: unknown } | undefined)?.cursor
    if (typeof initialToolCursor === 'string') cursors.add(initialToolCursor)
    let totalCount = 0
    for (let page = 0; page < MAX_DISCOVERY_PAGES; page += 1) {
      const result = (await super.request({ ...request, params }, schema, options)) as Record<string, unknown> & {
        nextCursor?: string
      }
      const pageItems = (result[listKey] as Item[] | undefined) ?? []
      totalCount += pageItems.length
      if (totalCount > MAX_DISCOVERED_ITEMS) {
        throw new Error(`${label} exceeded ${MAX_DISCOVERED_ITEMS} items`)
      }
      for (const item of pageItems) {
        const key = getKey(item)
        const previous = items.get(key)
        if (previous && !isDeepStrictEqual(previous, item)) {
          throw new Error(`Conflicting ${label} item: ${key}`)
        }
        if (!previous) items.set(key, item)
      }
      if (result.nextCursor === undefined) {
        return { ...result, [listKey]: [...items.values()] }
      }
      if (cursors.has(result.nextCursor)) {
        throw new Error(`${label} returned a repeated cursor`)
      }
      cursors.add(result.nextCursor)
      params = { ...request.params, cursor: result.nextCursor }
    }
    throw new Error(`${label} exceeded ${MAX_DISCOVERY_PAGES} pages`)
  }

  override readResource(
    uriOrParams: string | ReadResourceRequest['params'],
    options?: RequestOptions,
  ): ReturnType<Client['readResource']> {
    const params: ReadResourceRequest['params'] = typeof uriOrParams === 'string'
      ? { uri: uriOrParams }
      : uriOrParams
    return super.readResource(params, options)
  }

  override getPrompt(
    nameOrParams: string | GetPromptRequest['params'],
    argsOrOptions?: Record<string, string> | RequestOptions,
    maybeOptions?: RequestOptions,
  ): ReturnType<Client['getPrompt']> {
    if (typeof nameOrParams === 'string') {
      const isArgsRecord = Boolean(
        argsOrOptions
        && typeof argsOrOptions === 'object'
        && !('signal' in argsOrOptions)
        && !('timeout' in argsOrOptions)
        && !('onprogress' in argsOrOptions),
      )
      const args = isArgsRecord ? (argsOrOptions as Record<string, string>) : undefined
      const options = isArgsRecord ? maybeOptions : (argsOrOptions as RequestOptions | undefined)
      return super.getPrompt({ name: nameOrParams, ...(args ? { arguments: args } : {}) }, options)
    }
    return super.getPrompt(nameOrParams, argsOrOptions as RequestOptions | undefined)
  }
}
