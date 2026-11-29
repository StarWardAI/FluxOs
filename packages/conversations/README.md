# @fluxos/conversations

Conversation event log, persistence, recovery and privacy.

Reasoning timing is measured from the first reasoning chunk to stream finalization. Canonical committed streams and V2 reasoning items retain `startedAt` and `durationMs`, and restore them into `AgentTurn.metadata.thinking`. Missing timing stays unknown; request duration and item commit timestamps do not supply a replacement measurement.

Surfaces that enable `persistAnswerDeltas` journal answer text against the final assistant turn ID. `item.text_appended` extends its running message with only the new text. Normal completion commits the final message under the same ID, and recovery closes an unfinished answer as interrupted while preserving its text.

Use the declared package exports. Source belongs to this package; do not import sibling source or build directories. See [package architecture](../../docs/architecture/packages.md) for ownership and dependency rules.
