# MCP discovery and host catalog

The connection catalog, host policy, and model exposure have separate responsibilities:

1. `McpClient.getAllTools()` returns tools from connected servers that are active for the current run. Disconnected and unselected servers are excluded.
2. `AgentEngine.availableMcpTools()` filters that list against `disabledTools`, any run `allowedTools` allowlist, and the current mode and capability profile. Search filters this permitted set **before** scoring and `limit` slicing so a denied tool cannot crowd out an allowed match.
3. `AgentEngine.toolDiscoveryCatalog()` combines permitted MCP tools with deferred built-in tools. `tool_search` returns matching tool names, descriptions, and compact argument schemas in a regular tool result, and the model invokes discovered tools through `call_tool`. Connected MCP schemas are not injected into the initial `tools` array.

Discovery is a context-size optimization, **not authorization**. `call_tool` dispatch re-validates server selection, allow/deny rules, input schemas, and execution permissions on every call. Remote MCP annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`, `idempotentHint`) are treated as untrusted hints; read-only or concurrency privileges require an explicit host-side `HostToolPolicy`. See [tool access](tool-access.md).

## Token and substring matching

`searchMcpTools` in `@fluxos/extensions/mcp/toolSearch` ranks tools by direct lexical overlap across `serverName`, `name`, and `description`:

- Identifiers and prose are normalized with NFKC, split across camelCase, `snake_case`, `kebab-case`, whitespace, and individual CJK characters, and weighted by inverse document frequency (IDF).
- Exact token matches in `serverName` / `name` rank above `description` token matches, with a secondary weight for multi-character substring matches.
- Queries must share actual tokens or substrings with the tool metadata; no hardcoded vocabulary mapping, stopword list, or vector index is used.
- Ties break deterministically by `tool.name`, and `limit` is clamped to `1..20` (default `8`).

Because matching is purely lexical, a shared word (such as `calendar` in `calculate calendar cost` matching `calendar__create_event`) only surfaces a candidate schema; the model still inspects the returned description and parameters before calling it.

## Validation

`packages/extensions/src/mcp/__fixtures__/toolSearch.json` and `toolSearch.test.ts` test token, camelCase, kebab-case, snake_case, substring, CJK, empty-query, ordering, top-k clamping, and pre-ranking policy filtering. Request-serialization tests in `packages/agent-runtime/src/mcpDiscovery.test.ts` verify that discovering and invoking MCP or deferred built-in tools leaves the top-level `tools` array unchanged across Chat Completions, Responses, and Anthropic Messages.
