import { isAbsolute, relative, resolve } from 'node:path'
import type { ToolExecutor } from '@fluxos/contracts/toolExecutor'

export function isWorkspaceRelativeFile(workspace: string, path: string): boolean {
  if (!workspace || !path) return false
  const rel = relative(workspace, resolve(workspace, path))
  return Boolean(rel) && !isAbsolute(path) && !isAbsolute(rel) && !/^(?:[a-z]:|[\\/])/i.test(path)
    && !path.includes('\0') && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\')
}

export async function observeWorkspaceFileVersions(
  executor: ToolExecutor,
  workspace: string,
  paths: string[],
  signal?: AbortSignal,
): Promise<Map<string, string | undefined>> {
  return new Map(await Promise.all([...new Set(paths)].map(async path => {
    signal?.throwIfAborted()
    if (!isWorkspaceRelativeFile(workspace, path)) return [path, undefined] as const
    try {
      const result = await executor.readFileRange?.(resolve(workspace, path), 0, 1, 4096)
      return [path, result?.success ? result.data?.sourceVersion : undefined] as const
    } catch { return [path, undefined] as const }
  })))
}
