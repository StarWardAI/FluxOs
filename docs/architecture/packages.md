# FluxOs package architecture

FluxOs is organized as nine MIT-licensed TypeScript workspace libraries published under `@fluxos/*` with explicit `exports` maps. Host applications (such as CLI/TUI or desktop clients) own UI rendering, native OS integrations, and session hosting; none of the `@fluxos/*` packages depend on a host application.

## Ownership

| Package | Responsibility |
| --- | --- |
| `contracts` | Shared types, event schemas, tool/execution/model contracts, and browser-safe pure helpers |
| `platform` | File I/O, child processes, OS sandbox (`Seatbelt`/`bwrap`), DNS-pinned sandbox proxy, environment scrubbing, profile paths, file locks, atomic writes, and configuration storage |
| `models` | Model configuration, capability discovery, provider request builders, and streaming protocol adapters |
| `tools` | Tool registry, argument validation, shell command safety checks, capability boundaries, permissions, and file/search/memory/process executors |
| `extensions` | MCP client/OAuth/tool search, Skills loader, lifecycle hooks, and sandboxed local plugins |
| `agent-runtime` | `AgentEngine`, turn execution, context compaction, child agent sessions, tool scheduling, and run state |
| `conversations` | Event normalization, durable journals, replay, history indexing, and conversation repositories |
| `profiles` | Profile isolation, workspace bindings, and archive export/import transactions |
| `presentation` | Browser-safe projections of conversation events, diffs, and task flow state |

`contracts` and `presentation` are browser-safe and free of Node built-in imports. Cross-package imports, including type-only imports, must go through declared `package.json#exports`. Deep imports into sibling `src/` or `dist/` directories and circular package dependencies are rejected by `npm run verify`.

## Direct domain dependencies

The table below lists internal `@fluxos/*` dependencies declared in each package manifest and verified by `scripts/verify-architecture.mjs`.

| Package | Direct domain dependencies |
| --- | --- |
| `@fluxos/contracts` | none |
| `@fluxos/platform` | none |
| `@fluxos/models` | `@fluxos/contracts`, `@fluxos/platform` |
| `@fluxos/tools` | `@fluxos/contracts`, `@fluxos/platform` |
| `@fluxos/extensions` | `@fluxos/contracts`, `@fluxos/platform` |
| `@fluxos/presentation` | `@fluxos/contracts` |
| `@fluxos/agent-runtime` | `@fluxos/contracts`, `@fluxos/extensions`, `@fluxos/models`, `@fluxos/platform`, `@fluxos/presentation`, `@fluxos/tools` |
| `@fluxos/conversations` | `@fluxos/agent-runtime`, `@fluxos/contracts`, `@fluxos/models`, `@fluxos/platform`, `@fluxos/presentation` |
| `@fluxos/profiles` | `@fluxos/conversations`, `@fluxos/platform` |

## Runtime and persistence boundaries

Host applications assemble a runtime instance and inject filesystem, process, browser, or computer adapters. `AgentEngine` builds model requests, validates and dispatches tool calls, processes streaming responses, and emits structured conversation events. Tool transport success, subprocess exit status, and overall task completion are tracked separately.

The `conversations` package appends normalized events to durable journals before advancing persisted projections. Host UIs derive view state from `presentation` projections without coupling `conversations` or `agent-runtime` to a renderer. Multi-file `apply_patch` calls report `committed`, `pending`, and `unknown` per-file effects rather than claiming cross-file filesystem atomicity.

## Validation

Run the full check suite from the workspace root:

```sh
npm ci
npm run verify
npm run build
npm run type-check
npm test
npm run pack:core
```

`npm run build` cleans `dist/` directories before compiling, so do not run `build` concurrently with test runs that import built package outputs. See [README.md](../../README.md) and [CONTRIBUTING.md](../../CONTRIBUTING.md).
