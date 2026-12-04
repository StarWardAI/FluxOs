# State Types

`packages/contracts/src/stateTypes.ts` contains application state and context compaction contracts consumed by runtime and host adapters.

## Entry point

| File | Responsibility |
| --- | --- |
| `packages/contracts/src/stateTypes.ts` | API configuration, model metadata, workspace state, and persisted context handoff contracts. |

## Boundaries

- Keep state types browser-safe and independent of UI rendering.
- Reuse contracts within `packages/contracts/src/` instead of duplicating them.
- Preserve compatibility for saved configuration and conversation data.
