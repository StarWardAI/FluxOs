# Core Engine

FluxOs `@fluxos/agent-runtime` owns the shared assistant execution loop, system prompt, context management, tool orchestration, permissions integration, task management, and subagent coordination.

Important files:

- `agentEngine.ts`: main agent loop, tool execution, provider streaming.
- `toolCallOrchestrator.ts`: concurrency-safe tool partitioning, batch execution, and cancellation completion.
- `contextCompactionBoundary.ts`: pure selection of compactable turns and their durable segment boundaries.
- `contextCompaction.ts`: continuation handoff facts and deterministic fallback summary assembly.
- `contextManager.ts`: mechanical context window budgeting and provider message formatting.
- `taskToolDispatcher.ts`: task-tree tool semantics and lifecycle callbacks.
- `systemPrompt.ts`: static mode/tool contracts and dynamic context assembly.
- `subAgentRegistry.ts`: built-in and custom subagent definitions and model inheritance.

Design rule:

The model gets the full tool surface allowed by explicit mode and user policy. Do not introduce keyword intent routers, synthetic prompt-injection nudges, or heuristic verification gates in code.
