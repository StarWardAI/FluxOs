type BackgroundCommand = { sessionId: string; workspace: string; cwd: string }

const active = new Set<BackgroundCommand>()

/** Process-local observation of commands still owned by a live executor. */
export function recordBackgroundCommand(command: BackgroundCommand): () => void {
  active.add(command)
  return () => { active.delete(command) }
}

export function listOwnedBackgroundCommands(): Iterable<BackgroundCommand> {
  return active.values()
}
