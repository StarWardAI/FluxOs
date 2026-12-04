# Shared Types

`packages/contracts/src/` defines browser-safe contracts shared across runtime,
models, tools, extensions, conversations, profiles, and presentation packages.

## Key files

| File | Responsibility |
| --- | --- |
| `packages/contracts/src/types.ts` | Filesystem tree node contract. |
| `packages/contracts/src/agentTypes.ts` | Turns, tasks, reasoning metadata, tool calls/results, and agent configuration. |
| `packages/contracts/src/toolTypes.ts` | Tool definitions, call records, and execution metadata. |
| `packages/contracts/src/memoryTypes.ts` | Memory entries, queries, policies, and persistence contracts. |
| `packages/contracts/src/subAgentTypes.ts` | Subagent definitions, events, receipts, and results. |
| `packages/contracts/src/codeNavigation.ts` | Code navigation request, location, and result contracts. |

## Boundaries

- Export contracts as TypeScript `interface` or `type` definitions and pure browser-safe helpers.
- Do not import UI framework modules or Node-specific implementation details.
- Preserve backward-compatible shapes for persisted and cross-process events.
- Add explicit versioning when a serialized contract changes.
