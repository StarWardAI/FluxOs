import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import { NodeToolExecutor } from '@fluxos/tools/nodeToolExecutor'
import { AgentEngine } from '../agentEngine'
import { DefaultAgentStateProvider } from './stateProvider'
import { WorkspaceCasStore } from './workspaceCasStore'
import { AgentSessionRehydrator } from './agentSessionRehydrator'

describe('ObservedFileRegistry & WorkspaceCasStore integration (SPEC-03)', () => {
  let root: string
  let casDir: string
  let executor: NodeToolExecutor
  let casStore: WorkspaceCasStore
  let engine: AgentEngine
  let execute: (call: ToolCall) => Promise<ToolResult>

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'flux-observed-cas-')))
    casDir = join(mkdtempSync(join(tmpdir(), 'flux-cas-store-')), 'cas')
    executor = new NodeToolExecutor(root)
    casStore = new WorkspaceCasStore(casDir, { workspaceRoot: root })
    engine = new AgentEngine(
      { mode: 'vibe', approvalPolicy: 'full', gitEnabled: false, workspacePath: root },
      executor,
      new DefaultAgentStateProvider(
        {
          provider: 'custom',
          apiKey: 'fixture',
          baseUrl: 'http://fixture.invalid/v1',
          model: 'fixture-model',
          contextWindow: 100_000,
          maxTokens: 4096,
        },
        root,
      ),
      undefined,
      { casStore, strictReadBeforeWrite: true },
    )
    execute = (engine as unknown as { executeSingleTool: (call: ToolCall) => Promise<ToolResult> }).executeSingleTool.bind(engine)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    engine.destroy()
    rmSync(root, { recursive: true, force: true })
    rmSync(join(casDir, '..'), { recursive: true, force: true })
  })

  it('rejects overwriting or replacing an existing unread file until read_file observes it, while allowing new file creation', async () => {
    writeFileSync(join(root, 'existing.ts'), 'export const original = 1\n')

    // Brand-new file creation via write_file is allowed without prior read_file
    const createRes = await execute({
      id: 'w-new',
      name: 'write_file',
      arguments: { path: 'brand-new.ts', content: 'export const created = true\n' },
    })
    expect(createRes.isError).toBe(false)
    expect(readFileSync(join(root, 'brand-new.ts'), 'utf8')).toBe('export const created = true\n')

    // Blind write_file and replace_file on unread existing.ts are rejected
    const blindWrite = await execute({
      id: 'w-blind',
      name: 'write_file',
      arguments: { path: 'existing.ts', content: 'clobbered' },
    })
    expect(blindWrite).toMatchObject({ isError: true, errorKind: 'validation' })
    expect(blindWrite.output).toContain('refusing to overwrite existing unread file')
    expect(readFileSync(join(root, 'existing.ts'), 'utf8')).toBe('export const original = 1\n')

    const blindReplace = await execute({
      id: 'r-blind',
      name: 'replace_file',
      arguments: { path: 'existing.ts', content: 'clobbered' },
    })
    expect(blindReplace).toMatchObject({ isError: true, errorKind: 'validation' })
    expect(blindReplace.output).toContain('refusing to replace existing unread file')

    const blindEdit = await execute({
      id: 'e-blind',
      name: 'edit_file',
      arguments: { path: 'existing.ts', old_content: 'original = 1', new_content: 'original = 99' },
    })
    expect(blindEdit).toMatchObject({ isError: true, errorKind: 'validation' })
    expect(blindEdit.output).toContain('refusing to edit unread file')

    const blindMultiEdit = await execute({
      id: 'm-blind',
      name: 'multi_edit',
      arguments: { path: 'existing.ts', edits: [{ old_string: 'original = 1', new_string: 'original = 99' }] },
    })
    expect(blindMultiEdit).toMatchObject({ isError: true, errorKind: 'validation' })
    expect(blindMultiEdit.output).toContain('refusing to edit unread file')

    const blindPatch = await execute({
      id: 'p-blind',
      name: 'apply_patch',
      arguments: { patch: '*** Begin Patch\n*** Update File: existing.ts\n@@\n-export const original = 1\n+export const original = 99\n*** End Patch' },
    })
    expect(blindPatch).toMatchObject({ isError: true, errorKind: 'validation' })
    expect(blindPatch.output).toContain('refusing to patch unread file')

    const patchAddNew = await execute({
      id: 'p-add-new',
      name: 'apply_patch',
      arguments: { patch: '*** Begin Patch\n*** Add File: patch-added.ts\n+export const addedViaPatch = true\n*** End Patch' },
    })
    expect(patchAddNew.isError).toBe(false)
    expect(readFileSync(join(root, 'patch-added.ts'), 'utf8')).toContain('addedViaPatch = true')

    // After reading existing.ts, replace_file succeeds cleanly
    const readRes = await execute({
      id: 'read-existing',
      name: 'read_file',
      arguments: { path: 'existing.ts' },
    })
    expect(readRes.isError).toBe(false)

    const validReplace = await execute({
      id: 'r-valid',
      name: 'replace_file',
      arguments: { path: 'existing.ts', content: 'export const original = 2\n' },
    })
    expect(validReplace.isError).toBe(false)
    expect(readFileSync(join(root, 'existing.ts'), 'utf8')).toBe('export const original = 2\n')
  })

  it('catches concurrent external edits via implicit observedSha256 on edit_file, multi_edit, and apply_patch while allowing sequential self-edits', async () => {
    writeFileSync(join(root, 'service.ts'), 'export function greet() {\n  return "v1"\n}\n')

    // Observe service.ts
    expect((await execute({ id: 'r1', name: 'read_file', arguments: { path: 'service.ts' } })).isError).toBe(false)

    // External writer modifies service.ts outside the agent
    writeFileSync(
      join(root, 'service.ts'),
      '// Concurrent external header\nexport function greet() {\n  return "v1"\n}\n',
    )

    // Agent calls edit_file WITHOUT source_version -> still caught by ObservedFileRegistry!
    const staleEdit = await execute({
      id: 'e-stale',
      name: 'edit_file',
      arguments: {
        path: 'service.ts',
        old_content: 'return "v1"',
        new_content: 'return "v2"',
      },
    })
    expect(staleEdit).toMatchObject({ isError: true, errorKind: 'validation' })
    expect(staleEdit.output).toContain('Source version changed for service.ts')
    expect(readFileSync(join(root, 'service.ts'), 'utf8')).toContain('return "v1"')

    // Same implicit version guard catches stale apply_patch without source_versions!
    const stalePatch = await execute({
      id: 'p-stale',
      name: 'apply_patch',
      arguments: {
        patch: '*** Begin Patch\n*** Update File: service.ts\n@@\n-  return "v1"\n+  return "v2"\n*** End Patch',
      },
    })
    expect(stalePatch.isError).toBe(true)
    expect(stalePatch.output).toContain('Source version changed for service.ts')

    // Refresh via read_file -> sequential self-edits (edit_file -> multi_edit -> apply_patch) succeed without re-reading!
    expect((await execute({ id: 'r2', name: 'read_file', arguments: { path: 'service.ts' } })).isError).toBe(false)

    const edit1 = await execute({
      id: 'e1',
      name: 'edit_file',
      arguments: { path: 'service.ts', old_content: 'return "v1"', new_content: 'return "v2"' },
    })
    expect(edit1.isError).toBe(false)

    const edit2 = await execute({
      id: 'e2',
      name: 'multi_edit',
      arguments: {
        path: 'service.ts',
        edits: [{ old_string: 'return "v2"', new_string: 'return "v3"' }],
      },
    })
    expect(edit2.isError).toBe(false)

    const patch3 = await execute({
      id: 'p3',
      name: 'apply_patch',
      arguments: {
        patch: '*** Begin Patch\n*** Update File: service.ts\n@@\n-  return "v3"\n+  return "v4"\n*** End Patch',
      },
    })
    expect(patch3.isError).toBe(false)
    expect(readFileSync(join(root, 'service.ts'), 'utf8')).toContain('return "v4"')
  })

  it('rewinds modified, created, and deleted executable files across 3 turns via restoreFromMessages({ rewindFiles: true }) and rewindFilesystemToTurn', async () => {
    writeFileSync(join(root, 'app.ts'), 'export const version = 0\n')
    mkdirSync(join(root, 'bin'), { recursive: true })
    const scriptPath = join(root, 'bin', 'deploy.sh')
    writeFileSync(scriptPath, '#!/bin/sh\necho deploy-v0\n')
    chmodSync(scriptPath, 0o755)

    let modelCall = 0
    vi.spyOn(executor, 'streamMessage').mockImplementation(async (_url, _headers, _body, onLine) => {
      modelCall += 1
      const emitTool = (id: string, name: string, args: Record<string, unknown>) => {
        onLine(`data: ${JSON.stringify({
          choices: [{
            delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
            finish_reason: 'tool_calls',
          }],
        })}`)
        onLine('data: [DONE]')
      }
      const emitText = (text: string) => {
        onLine(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}`)
        onLine('data: [DONE]')
      }

      // Turn 1: read app.ts, edit app.ts -> v1, create nested/feature1.ts
      if (modelCall === 1) emitTool('t1-read', 'read_file', { path: 'app.ts' })
      else if (modelCall === 2) emitTool('t1-edit', 'edit_file', { path: 'app.ts', old_content: 'version = 0', new_content: 'version = 1' })
      else if (modelCall === 3) emitTool('t1-add', 'write_file', { path: 'nested/dir/feature1.ts', content: 'export const f1 = 1\n' })
      else if (modelCall === 4) emitText('Completed Turn 1 (not verified in fixture).')
      // Turn 2: edit app.ts -> v2, delete bin/deploy.sh, create feature2.ts
      else if (modelCall === 5) emitTool('t2-edit', 'edit_file', { path: 'app.ts', old_content: 'version = 1', new_content: 'version = 2' })
      else if (modelCall === 6) emitTool('t2-del', 'delete_file', { path: 'bin/deploy.sh' })
      else if (modelCall === 7) emitTool('t2-add', 'write_file', { path: 'feature2.ts', content: 'export const f2 = 2\n' })
      else if (modelCall === 8) emitText('Completed Turn 2 (not verified in fixture).')
      // Turn 3: edit app.ts -> v3, create feature3.ts
      else if (modelCall === 9) emitTool('t3-edit', 'edit_file', { path: 'app.ts', old_content: 'version = 2', new_content: 'version = 3' })
      else if (modelCall === 10) emitTool('t3-add', 'write_file', { path: 'feature3.ts', content: 'export const f3 = 3\n' })
      else emitText('Completed Turn 3 (not verified in fixture).')
      return { success: true, data: '' }
    })

    await engine.run('Turn 1 changes', { userTurnId: 'turn-1' })
    await engine.run('Turn 2 changes', { userTurnId: 'turn-2' })
    await engine.run('Turn 3 changes', { userTurnId: 'turn-3' })

    expect(readFileSync(join(root, 'app.ts'), 'utf8')).toBe('export const version = 3\n')
    expect(existsSync(scriptPath)).toBe(false)
    expect(existsSync(join(root, 'nested/dir/feature1.ts'))).toBe(true)
    expect(existsSync(join(root, 'feature2.ts'))).toBe(true)
    expect(existsSync(join(root, 'feature3.ts'))).toBe(true)

    // Rewind conversation to end of Turn 1 via restoreFromMessages(..., { rewindFiles: true })
    const rehydrator = new AgentSessionRehydrator()
    const allTurns = engine.getSession().turns
    const turn2StartIdx = allTurns.findIndex(t => t.id === 'turn-2')
    const turnsThroughTurn1 = allTurns.slice(0, turn2StartIdx)
    engine.restoreFromMessages(rehydrator.messagesFromTurns(turnsThroughTurn1), { rewindFiles: true })

    // Turn 2 & Turn 3 mutations are reverted; Turn 1 state + executable 0o755 deploy.sh restored!
    expect(readFileSync(join(root, 'app.ts'), 'utf8')).toBe('export const version = 1\n')
    expect(existsSync(scriptPath)).toBe(true)
    expect(readFileSync(scriptPath, 'utf8')).toBe('#!/bin/sh\necho deploy-v0\n')
    if (process.platform !== 'win32') {
      expect(statSync(scriptPath).mode & 0o777).toBe(0o755)
    }
    expect(existsSync(join(root, 'nested/dir/feature1.ts'))).toBe(true)
    expect(existsSync(join(root, 'feature2.ts'))).toBe(false)
    expect(existsSync(join(root, 'feature3.ts'))).toBe(false)

    // Rewind inclusive of Turn 1 back to initial v0 state
    const receipt = engine.rewindFilesystemToTurn('turn-1', { inclusive: true })
    expect(receipt.restoredPaths).toContain('app.ts')
    expect(receipt.deletedCreatedPaths).toContain('nested/dir/feature1.ts')
    expect(readFileSync(join(root, 'app.ts'), 'utf8')).toBe('export const version = 0\n')
    expect(existsSync(join(root, 'nested'))).toBe(false)
  })
})
