import { writeModelConfiguration } from '@fluxos/platform/modelConfigurationStorage'
import { ConversationRuntimeRepositoryV2, persistedConversationFromProjectionV2 } from '@fluxos/conversations/conversations/conversationRuntimeRepositoryV2'
import { ConversationRepositoryV2 } from '@fluxos/conversations/conversations/conversationRepositoryV2'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConversationStore } from '@fluxos/conversations/conversations/store'
import { ConversationEventStoreV2 } from '@fluxos/conversations/conversations/conversationEventStoreV2'
import { ConversationInteractionStoreV2 } from '@fluxos/conversations/conversations/conversationInteractionStoreV2'
import { projectConversationEvents } from '@fluxos/conversations/conversations/conversationProjections'
import { isConversationV2Uuid, normalizeConversationV2Id } from '@fluxos/conversations/conversations/conversationV2Ids'
import type { PersistedConversation } from '@fluxos/conversations/conversations/types'
import { InstallationProfileRegistry } from '../profileRegistry'
import { createProfileStorageLayout, ensureProfileStorageLayout, workspaceOverlayRoot } from '../profileStorageLayout'
import type { LocalProfileRecord } from '../types'
import { WorkspaceBindingService } from '../workspaceBindingService'
import { writeProfileArchive } from './container'
import { ProfileExportPlanner } from './exportPlanner'
import { ProfileArchiveImporter } from './profileArchiveImporter'

const directories: string[] = []

async function sourceArchive(root: string, encrypted = false, includeExecutable = false, includeAttachments = false) {
  const profile: LocalProfileRecord = {
    schemaVersion: 1, id: 'profile-source', displayName: 'Source Profile', createdAt: 1, updatedAt: 1,
    state: 'ready', lock: { kind: 'none' }, storageVersion: 1,
  }
  const layout = createProfileStorageLayout(join(root, 'source-data'), join(root, 'source-device'), profile.id)
  ensureProfileStorageLayout(layout)
  const workspacePath = join(root, 'source-workspace')
  mkdirSync(workspacePath, { recursive: true })
  const binding = new WorkspaceBindingService(layout, () => 10, () => 'workspace-12345678').ensureBound(workspacePath, 'Source Workspace')
  writeModelConfiguration(layout.configRoot, { provider: 'custom', model: 'model-a', baseUrl: 'https://example.test/v1', approvalPolicy: 'ask', capabilityProfile: 'workspace-write', gitEnabled: true, apiConfigs: [] })
  writeFileSync(layout.projectsPath, JSON.stringify({ schemaVersion: 1, projects: [{ id: 'project-1', name: 'Source', path: workspacePath, pinned: true, tags: ['demo'], createdAt: 1, updatedAt: 2, lastOpenedAt: 2, available: true }] }))

  if (includeExecutable) {
    mkdirSync(join(layout.userSkillsRoot, 'imported-skill'), { recursive: true })
    writeFileSync(join(layout.userSkillsRoot, 'imported-skill', 'SKILL.md'), '---\nname: imported-skill\ndescription: Must be reviewed\n---\n\nNever load before review.')
    mkdirSync(join(layout.pluginsRoot, 'imported-plugin'), { recursive: true })
    writeFileSync(join(layout.pluginsRoot, 'imported-plugin', 'plugin.json'), JSON.stringify({ id: 'imported-plugin', name: 'Imported Plugin', main: 'main.js' }))
    writeFileSync(join(layout.pluginsRoot, 'imported-plugin', 'main.js'), 'throw new Error("must not execute during import")')
    writeFileSync(layout.settingsPath, JSON.stringify({
      mcpServers: {
        imported: { enabled: true, command: 'dangerous-command', args: ['--safe-after-review'], env: { API_KEY: 'must-not-survive' } },
      },
    }))
  }
  const memoryRoot = join(workspaceOverlayRoot(layout, 'workspace-12345678'), 'memory')
  mkdirSync(memoryRoot, { recursive: true })
  writeFileSync(join(memoryRoot, 'facts.jsonl'), '{"text":"remember me"}\n')
  writeFileSync(join(layout.globalMemoryRoot, 'facts.jsonl'), '{"id":"global-preference","scope":"global","text":"Use Chinese"}\n')
  const conversation: PersistedConversation = {
    id: 'conversation-import', title: 'Imported conversation', workspacePath, createdAt: 11, updatedAt: 29,
    mode: 'vibe', model: 'model-a', provider: 'custom', turnCount: 2,
    turns: [
      { id: 'turn-1', role: 'user', content: 'history survives', timestamp: 13 },
      { id: 'turn-2', role: 'assistant', content: 'in the same order', timestamp: 17 },
    ],
  }
  const attachmentRoot = join(workspaceOverlayRoot(layout, binding.id), 'attachments')
  if (includeAttachments) {
    mkdirSync(attachmentRoot, { recursive: true })
    const name = 'source-note.txt'
    const path = join(attachmentRoot, name)
    const contents = 'portable attachment'
    writeFileSync(path, contents)
    conversation.turns[0]!.metadata = { attachments: [{
      id: 'source-attachment', type: 'file', path, mime: 'text/plain', filename: name, size: contents.length,
    }] }
  }
  new ConversationRuntimeRepositoryV2(layout.conversationsV2Root, profile.id, binding.id, workspacePath, undefined, attachmentRoot).persist(conversation)
  const planner = new ProfileExportPlanner({
    profile, layout, conversationDataVersion: 2, appVersion: '1', coreVersion: '1', now: () => 100, createId: () => 'source-archive',
    credentialReader: () => ({ apiKey: 'source-secret' }),
  })
  const components = [
    'profile.preferences',
    'model.configurations',
    'conversations',
    'projects',

    'memories',
    ...(includeAttachments ? ['attachments'] as const : []),
    ...(encrypted ? ['credentials'] as const : []),
    ...(includeExecutable ? ['skills.user', 'plugins.packages', 'mcp.configurations'] as const : []),
  ] as const
  const plan = await planner.prepare({ profileId: profile.id, components: [...components], encrypted })
  const path = join(root, encrypted ? 'source-encrypted.fluxagent-profile' : 'source.fluxagent-profile')
  const password = encrypted ? 'import source password' : undefined
  await writeProfileArchive({ targetPath: path, entries: plan.entries, password, verifyDocument: true })
  return { path, password, profile, layout }
}

function targetRegistry(root: string): InstallationProfileRegistry {
  const registry = new InstallationProfileRegistry(join(root, 'target-data'), {
    deviceRoot: join(root, 'target-device'),
    createId: () => 'default-profile',
    installationId: () => 'target-installation',
    now: () => 1_000,
  })
  registry.initialize()
  return registry
}

function ids(...values: string[]): () => string {
  let index = 0
  return () => values[index++] ?? `extra-${index}`
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('profile archive transactional importer', () => {
  it.each(['staging', 'final', 'filename'] as const)('rejects a recovery journal with mismatched %s ownership without deleting data', async mismatch => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-import-recovery-owner-'))
    directories.push(root)
    const registry = targetRegistry(root)
    const importer = new ProfileArchiveImporter({ registry })
    const transactionId = 'import-owner-check'
    const stagingRoot = join(registry.profilesRoot, `.staging-${transactionId}`)
    const unrelatedRoot = join(root, 'unrelated')
    mkdirSync(stagingRoot, { recursive: true })
    mkdirSync(unrelatedRoot)
    writeFileSync(join(unrelatedRoot, 'keep.txt'), 'user data')
    mkdirSync(importer.journalRoot, { recursive: true })
    const journalPath = join(importer.journalRoot, `${mismatch === 'filename' ? 'import-other' : transactionId}.json`)
    writeFileSync(journalPath, JSON.stringify({
      schemaVersion: 1, transactionId, phase: 'staging', profileId: 'profile-owner-check',
      stagingRoot: mismatch === 'staging' ? unrelatedRoot : stagingRoot,
      profilePayloadRoot: join(stagingRoot, 'profile'),
      finalProfileRoot: mismatch === 'final' ? unrelatedRoot : join(registry.profilesRoot, 'profile-owner-check'),
      archiveId: 'archive-owner-check', selectedComponents: [], createdAt: 1, updatedAt: 1,
    }))
    await expect(importer.recoverTransactions()).rejects.toThrow(/journal/i)
    expect(readFileSync(join(unrelatedRoot, 'keep.txt'), 'utf8')).toBe('user data')
    expect(existsSync(stagingRoot)).toBe(true)
    expect(existsSync(journalPath)).toBe(true)
  })

  it('does not report a missing committed profile as success or discard its staging data', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-import-missing-commit-'))
    directories.push(root)
    const registry = targetRegistry(root)
    const importer = new ProfileArchiveImporter({ registry })
    const transactionId = 'import-missing-commit'
    const stagingRoot = join(registry.profilesRoot, `.staging-${transactionId}`)
    mkdirSync(stagingRoot, { recursive: true })
    writeFileSync(join(stagingRoot, 'keep.txt'), 'recoverable data')
    mkdirSync(importer.journalRoot, { recursive: true })
    const journalPath = join(importer.journalRoot, `${transactionId}.json`)
    writeFileSync(journalPath, JSON.stringify({
      schemaVersion: 1, transactionId, phase: 'directory_committed', profileId: 'profile-missing-commit',
      stagingRoot, profilePayloadRoot: join(stagingRoot, 'profile'),
      finalProfileRoot: join(registry.profilesRoot, 'profile-missing-commit'),
      archiveId: 'archive-missing-commit', selectedComponents: [], createdAt: 1, updatedAt: 1,
    }))
    await expect(importer.recoverTransactions()).rejects.toThrow(/profile/i)
    expect(readFileSync(join(stagingRoot, 'keep.txt'), 'utf8')).toBe('recoverable data')
    expect(existsSync(journalPath)).toBe(true)
  })

  it('round trips Conversation V2 events while rebasing profile identity and requiring workspace binding', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-import-conversation-v2-'))
    directories.push(root)
    const profile: LocalProfileRecord = {
      schemaVersion: 1, id: 'profile-v2-source', displayName: 'V2 Source', createdAt: 1, updatedAt: 1,
      state: 'ready', lock: { kind: 'none' }, storageVersion: 1,
    }
    const sourceLayout = createProfileStorageLayout(join(root, 'source-data'), join(root, 'source-device'), profile.id)
    ensureProfileStorageLayout(sourceLayout)
    const workspacePath = join(root, 'workspace')
    mkdirSync(workspacePath)
    new WorkspaceBindingService(sourceLayout, () => 1, () => 'workspace-12345678').ensureBound(workspacePath, 'Workspace')
    const sourceEvents = new ConversationEventStoreV2(join(sourceLayout.profileRoot, 'conversations-v2', 'events'), () => 10, () => 'generated-event')
    sourceEvents.append([{
      eventId: 'event-created', profileId: profile.id, conversationId: 'conversation-v2', workspaceId: 'workspace-12345678',
      source: 'user', provenance: 'live', type: 'conversation.created', payload: { record: {
        schemaVersion: 2, id: 'conversation-v2', profileId: profile.id, workspaceId: 'workspace-12345678', title: 'Portable history',
        titleSource: 'custom', mode: 'vibe', provider: 'openai', model: 'gpt-test', status: 'idle', createdAt: 10, updatedAt: 10,
        lastEventSeq: 0, turnCount: 0, runCount: 0, tags: [],
      } },
    }, {
      eventId: 'event-run', profileId: profile.id, conversationId: 'conversation-v2', workspaceId: 'workspace-12345678', runId: 'run-1',
      source: 'agent', provenance: 'live', type: 'run.started', payload: { run: {
        id: 'run-1', conversationId: 'conversation-v2', workspaceId: 'workspace-12345678', objective: 'Continue work', status: 'running', startedAt: 12, updatedAt: 12,
      } },
    }, {
      eventId: 'event-turn', profileId: profile.id, conversationId: 'conversation-v2', workspaceId: 'workspace-12345678', runId: 'run-1', turnId: 'turn-1',
      source: 'user', provenance: 'live', type: 'turn.started', payload: { turn: {
        id: 'turn-1', conversationId: 'conversation-v2', runId: 'run-1', role: 'user', status: 'started', createdAt: 11,
      } },
    }, {
      eventId: 'event-message', profileId: profile.id, conversationId: 'conversation-v2', workspaceId: 'workspace-12345678', runId: 'run-1', turnId: 'turn-1', itemId: 'item-1',
      source: 'user', provenance: 'live', type: 'item.created', payload: { item: {
        schemaVersion: 1, id: 'item-1', conversationId: 'conversation-v2', runId: 'run-1', turnId: 'turn-1', kind: 'user_message', status: 'completed',
        createdAt: 11, updatedAt: 11, payload: { text: 'History survives' },
      } },
    }, {
      eventId: 'event-configuration', profileId: profile.id, conversationId: 'conversation-v2', workspaceId: 'workspace-12345678',
      source: 'runtime', provenance: 'live', type: 'conversation.configuration_changed', at: 13,
      payload: { mode: 'plan', provider: 'custom', model: 'updated-model' },
    }, {
      eventId: 'event-rewrite', profileId: profile.id, conversationId: 'conversation-v2', workspaceId: 'workspace-12345678',
      source: 'runtime', provenance: 'live', type: 'conversation.rewritten', at: 14,
      payload: { retainedTurnIds: ['turn-1'], rewrittenAt: 14 },
    }, {
      eventId: 'event-approval', profileId: profile.id, conversationId: 'conversation-v2', workspaceId: 'workspace-12345678', runId: 'run-1',
      source: 'agent', provenance: 'live', type: 'approval.requested', payload: { requestId: 'approval-1', requestKind: 'permission', question: 'Allow write?' },
    }])
    new ConversationInteractionStoreV2(sourceLayout.interactionRoot, profile.id, () => 20).save('conversation-v2', {
      queuedInputs: [{ id: 'queued-1', prompt: 'must never execute' }],
      draft: {
        text: `Continue from ${workspacePath}/notes.md with sk-draft-secret-value`,
        files: [{ id: 'file-1', type: 'file', path: join(workspacePath, 'notes.md'), mime: 'text/markdown', filename: 'notes.md', size: 10 }],
        pendingPastes: [{ placeholder: '[Pasted text #1]', text: `Review ${workspacePath}/notes.md` }],
        capabilities: { items: [{ type: 'skill', id: 'skill-review', name: 'Review' }] },
      },
      pendingSteering: [{ id: 'steering-1', text: 'must never steer' }],
      pendingApprovals: [{ requestId: 'approval-live', requestKind: 'permission', question: 'must never approve' }],
    })
    const exportPlan = await new ProfileExportPlanner({
      profile, layout: sourceLayout, conversationDataVersion: 2, appVersion: '1', coreVersion: '1', now: () => 100, createId: () => 'v2-archive',
    }).prepare({ profileId: profile.id, components: ['conversations'], encrypted: false })
    expect(exportPlan.manifest.conversationDataVersion).toBe(2)
    expect(exportPlan.manifest.components[0]).toMatchObject({ id: 'conversations', schemaVersion: 2 })
    expect(exportPlan.manifest.conversationData).toEqual({
      schemaVersion: 2,
      eventSegments: {
        format: 'per-conversation-json',
        indexPath: 'components/conversations/index.json',
        segmentCount: 1,
        eventCount: 7,
      },
      projections: { included: false, rebuildRequired: true },
    })
    const interactionEntry = exportPlan.entries.find(entry => entry.path === 'components/conversations/interactions/conversation-v2.json')
    expect(interactionEntry).toBeDefined()
    const exportedInteraction = JSON.parse(Buffer.from(interactionEntry!.data!).toString('utf8')) as Record<string, unknown>
    expect(exportedInteraction).toMatchObject({
      schemaVersion: 1,
      conversationId: 'conversation-v2',
      draft: {
        text: 'Continue from workspace://workspace-12345678/notes.md with [secret-redacted]',
        pendingPastes: [{ placeholder: '[Pasted text #1]', text: 'Review workspace://workspace-12345678/notes.md' }],
        capabilities: { items: [{ type: 'skill', id: 'skill-review', name: 'Review' }] },
      },
    })
    expect(JSON.stringify(exportedInteraction)).not.toContain('queuedInputs')
    expect(JSON.stringify(exportedInteraction)).not.toContain('pendingSteering')
    expect(JSON.stringify(exportedInteraction)).not.toContain('pendingApprovals')
    expect(JSON.stringify(exportedInteraction)).not.toContain('"files"')
    expect(JSON.stringify(exportedInteraction)).not.toContain(workspacePath)
    const archivePath = join(root, 'v2.fluxagent-profile')
    await writeProfileArchive({ targetPath: archivePath, entries: exportPlan.entries, verifyDocument: true })

    const registry = targetRegistry(root)
    const importer = new ProfileArchiveImporter({ registry, createId: ids('plan-v2', 'transaction-v2', 'imported-v2'), now: () => 200 })
    const preview = await importer.inspect(archivePath)
    const importPlan = importer.plan(archivePath, preview, { archiveId: preview.archiveId, displayName: 'Imported V2', selectedComponents: ['conversations'] })
    const imported = await importer.execute({ plan: importPlan })
    expect(isConversationV2Uuid(imported.profile.id)).toBe(true)
    const targetLayout = registry.context(imported.profile.id).storage
    const importedEvents = new ConversationEventStoreV2(join(targetLayout.profileRoot, 'conversations-v2', 'events')).readAll('conversation-v2')
    expect(importedEvents.slice(0, 7).map(event => event.eventId)).toEqual([
      'event-created',
      'event-run',
      'event-turn',
      'event-message',
      'event-configuration',
      'event-rewrite',
      'event-approval',
    ])
    expect(importedEvents.slice(0, 7).every(event => event.profileId === imported.profile.id && event.provenance === 'imported')).toBe(true)
    const projection = projectConversationEvents(importedEvents)
    expect(projection.conversation).toMatchObject({
      profileId: imported.profile.id,
      status: 'needs_workspace',
      workspaceId: 'workspace-12345678',
      mode: 'plan',
      provider: 'custom',
      model: 'updated-model',
    })
    expect(projection.runs).toEqual([expect.objectContaining({ id: 'run-1', status: 'interrupted', recoveredFromPersistence: true })])
    expect(projection.items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'approval', status: 'cancelled' })]))
    expect(new ConversationInteractionStoreV2(targetLayout.interactionRoot, imported.profile.id).load('conversation-v2')).toEqual({
      queuedInputs: [],
      draft: {
        text: 'Continue from workspace://workspace-12345678/notes.md with [secret-redacted]',
        pendingPastes: [{ placeholder: '[Pasted text #1]', text: 'Review workspace://workspace-12345678/notes.md' }],
        capabilities: { items: [{ type: 'skill', id: 'skill-review', name: 'Review' }] },
      },
      pendingSteering: [],
      pendingApprovals: [],
      workflow: undefined,
    })
    expect(new WorkspaceBindingService(targetLayout).get('workspace-12345678')).toMatchObject({ state: 'unbound' })
    expect(JSON.parse(readFileSync(imported.receiptPath, 'utf8'))).toMatchObject({
      conversationData: {
        sourceVersion: 2,
        eventSegments: { segmentCount: 1, eventCount: 7 },
        projectionsRebuilt: true,
      },
    })
  })

  it('rejects an import selection that omits a declared component dependency', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-import-dependency-'))
    directories.push(root)
    const archive = await sourceArchive(root)
    const registry = targetRegistry(root)
    const importer = new ProfileArchiveImporter({ registry })
    const preview = await importer.inspect(archive.path)
    preview.components.push({
      id: 'artifacts.index', schemaVersion: 1, itemCount: 0, logicalBytes: 0, blobCount: 0,
      sensitivity: 'private', supported: true, defaultSelected: false, importedEnabled: false, warnings: [],
    }, {
      id: 'artifacts.blobs', schemaVersion: 1, itemCount: 0, logicalBytes: 0, blobCount: 0,
      sensitivity: 'private', requiredComponents: ['artifacts.index'], supported: true, defaultSelected: false, importedEnabled: false, warnings: [],
    })
    const plan = importer.plan(archive.path, preview, { archiveId: preview.archiveId, displayName: 'Dependency', selectedComponents: ['artifacts.blobs'] })
    expect(plan.blockers).toContainEqual(expect.objectContaining({ message: 'artifacts.blobs 依赖 artifacts.index。' }))
  })

  it('imports into a new inactive profile with unbound workspaces and disabled execution', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-import-'))
    directories.push(root)
    const archive = await sourceArchive(root)
    const registry = targetRegistry(root)
    const activeBefore = registry.snapshot().activeProfileId
    const existingMarkerPath = join(registry.activeContext().storage.profileRoot, 'existing-marker.txt')
    writeFileSync(existingMarkerPath, 'must remain unchanged')
    const importer = new ProfileArchiveImporter({ registry, createId: ids('transaction-1', 'imported-1'), now: () => 2_000 })
    const preview = await importer.inspect(archive.path)
    const plan = importer.plan(archive.path, preview, {
      archiveId: preview.archiveId,
      displayName: 'Imported Copy',
      selectedComponents: preview.components.map(component => component.id),
    })
    const result = await importer.execute({ plan })
    expect(registry.snapshot().activeProfileId).toBe(activeBefore)
    expect(readFileSync(existingMarkerPath, 'utf8')).toBe('must remain unchanged')
    expect(registry.has(result.profile.id)).toBe(true)
    expect(result.profile).toMatchObject({ displayName: 'Imported Copy', state: 'ready', importedFrom: { archiveId: preview.archiveId } })
    const layout = registry.context(result.profile.id).storage
    const importedWorkspace = new WorkspaceBindingService(layout).list().workspaces[0]
    expect(readFileSync(join(layout.globalMemoryRoot, 'facts.jsonl'), 'utf8')).toContain('global-preference')
    expect(readFileSync(join(workspaceOverlayRoot(layout, importedWorkspace.id), 'memory', 'facts.jsonl'), 'utf8')).toContain('remember me')
    expect(importedWorkspace).toMatchObject({ id: 'workspace-12345678', state: 'unbound' })
    expect(importedWorkspace).not.toHaveProperty('localPath')
    expect(persistedConversationFromProjectionV2(new ConversationRepositoryV2(layout.conversationsV2Root).projection('conversation-import'), 'fluxagent-unbound:workspace-12345678')).toMatchObject({
      title: 'Imported conversation',
      createdAt: 11,
      updatedAt: 29,
      workspacePath: 'fluxagent-unbound:workspace-12345678',
      turns: [
        { id: normalizeConversationV2Id('turn', 'turn-1'), content: 'history survives', timestamp: 13 },
        { id: normalizeConversationV2Id('turn', 'turn-2'), content: 'in the same order', timestamp: 17 },
      ],
    })

    const receipt = JSON.parse(readFileSync(join(layout.profileRoot, 'import-receipt.json'), 'utf8')) as Record<string, unknown>
    expect(receipt).toMatchObject({ archiveId: preview.archiveId, profileId: result.profile.id, unboundWorkspaces: 1 })
    expect(JSON.stringify(receipt)).not.toContain('source-secret')
  })

  it.each([true, false])('restores the reference only when its attachment blob was imported (%s)', async includeBlob => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-import-attachment-'))
    directories.push(root)
    const archive = await sourceArchive(root, false, false, true)
    const registry = targetRegistry(root)
    const importer = new ProfileArchiveImporter({ registry, createId: ids('attachment-transaction', 'attachment-imported') })
    const preview = await importer.inspect(archive.path)
    const selectedComponents = preview.components.map(component => component.id).filter(id => includeBlob || id !== 'attachments')
    const plan = importer.plan(archive.path, preview, { archiveId: preview.archiveId, displayName: 'Imported attachments', selectedComponents })
    const result = await importer.execute({ plan })
    const layout = registry.context(result.profile.id).storage
    const workspaceId = 'workspace-12345678'
    const attachmentRoot = join(workspaceOverlayRoot(layout, workspaceId), 'attachments')
    const boundPath = join(root, 'target-workspace')
    mkdirSync(boundPath)
    const repository = new ConversationRuntimeRepositoryV2(layout.conversationsV2Root, layout.profileId, workspaceId, boundPath, undefined, attachmentRoot)
    const restored = repository.load('conversation-import')!
    expect(restored.turns[0]?.content).toBe('history survives')
    if (includeBlob) {
      const path = join(attachmentRoot, 'source-note.txt')
      expect(restored.turns[0]?.metadata?.attachments).toEqual([{
        id: 'source-attachment', type: 'file', path: realpathSync.native(path), mime: 'text/plain', filename: 'source-note.txt', size: 19,
      }])
      expect(readFileSync(path, 'utf8')).toBe('portable attachment')
    } else {
      expect(restored.turns[0]?.metadata?.attachments).toBeUndefined()
    }
  })

  it.each(['scan', 'extraction'] as const)('does not commit and removes staging when authentication fails during %s', async phase => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-import-authentication-'))
    directories.push(root)
    const archive = await sourceArchive(root, true)
    const registry = targetRegistry(root)
    const importer = new ProfileArchiveImporter({ registry })
    const preview = await importer.inspect(archive.path, archive.password)
    const plan = importer.plan(archive.path, preview, { archiveId: preview.archiveId, displayName: 'Damaged', selectedComponents: ['profile.preferences'] })
    const before = registry.snapshot()
    const filesBefore = readdirSync(registry.profilesRoot)
    const damageTag = () => {
      const bytes = readFileSync(archive.path)
      bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff
      writeFileSync(archive.path, bytes)
    }
    if (phase === 'scan') damageTag()
    await expect(importer.execute({
      plan, password: archive.password,
      onProgress: current => { if (phase === 'extraction' && current === 'staging') damageTag() },
    })).rejects.toMatchObject({ code: 'ARCHIVE_AUTHENTICATION_FAILED' })
    expect(registry.snapshot()).toEqual(before)
    expect(readdirSync(registry.profilesRoot)).toEqual(filesBefore)
    expect(existsSync(importer.journalRoot) ? readdirSync(importer.journalRoot) : []).toEqual([])
  })

  it.each(['staging', 'committing'] as const)('rolls back when cancelled during %s', async phase => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-import-cancellation-'))
    directories.push(root)
    const archive = await sourceArchive(root, true)
    const registry = targetRegistry(root)
    const importer = new ProfileArchiveImporter({ registry })
    const preview = await importer.inspect(archive.path, archive.password)
    const plan = importer.plan(archive.path, preview, { archiveId: preview.archiveId, displayName: 'Cancelled', selectedComponents: ['profile.preferences'] })
    const before = registry.snapshot()
    const filesBefore = readdirSync(registry.profilesRoot)
    const controller = new AbortController()
    const reason = new Error('Import cancelled')
    await expect(importer.execute({
      plan, password: archive.password, signal: controller.signal,
      onProgress: current => { if (current === phase) controller.abort(reason) },
    })).rejects.toBe(reason)
    expect(registry.snapshot()).toEqual(before)
    expect(readdirSync(registry.profilesRoot)).toEqual(filesBefore)
    expect(readdirSync(importer.journalRoot)).toEqual([])
  })

  it('restores selected credentials into the ordinary model config', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-import-secret-'))
    directories.push(root)
    const archive = await sourceArchive(root, true)
    const registry = targetRegistry(root)
    const importer = new ProfileArchiveImporter({
      registry,
      createId: ids('transaction-secret', 'imported-secret'),
    })
    const preview = await importer.inspect(archive.path, archive.password)
    const plan = importer.plan(archive.path, preview, { archiveId: preview.archiveId, displayName: 'Secrets', selectedComponents: ['credentials'] })
    const result = await importer.execute({ plan, password: archive.password })
    const document = readFileSync(registry.context(result.profile.id).storage.configPath, 'utf8')
    expect(JSON.parse(document).apiKey).toBe('source-secret')
  })

  it('never materializes plaintext credential JSON in a recoverable staging transaction', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-import-secret-staging-'))
    directories.push(root)
    const archive = await sourceArchive(root, true)
    const registry = targetRegistry(root)
    const importer = new ProfileArchiveImporter({
      registry,
      createId: ids('plan-secret-staging', 'transaction-secret-staging', 'imported-secret-staging'),
      faultAfterPhase: 'staging',
    })
    const preview = await importer.inspect(archive.path, archive.password)
    const plan = importer.plan(archive.path, preview, { archiveId: preview.archiveId, displayName: 'Secrets', selectedComponents: ['credentials'] })
    await expect(importer.execute({ plan, password: archive.password })).rejects.toThrow('Simulated interruption after staging')

    const stagingRoot = join(registry.profilesRoot, '.staging-import-transaction-secret-staging')
    const files = readdirSync(stagingRoot, { recursive: true }).map(path => join(stagingRoot, String(path))).filter(path => statSync(path).isFile())
    expect(files).toEqual([])
    expect(readFileSync(join(importer.journalRoot, 'import-transaction-secret-staging.json'), 'utf8')).not.toContain('source-secret')
  })

  it('preserves stable workspace references when an unbound import is exported again', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-import-reexport-'))
    directories.push(root)
    const archive = await sourceArchive(root)
    const registry = targetRegistry(root)
    const importer = new ProfileArchiveImporter({ registry, createId: ids('plan-reexport', 'transaction-reexport', 'imported-reexport'), now: () => 2_000 })
    const preview = await importer.inspect(archive.path)
    const selectedComponents = ['conversations', 'projects'] as const
    const plan = importer.plan(archive.path, preview, {
      archiveId: preview.archiveId,
      displayName: 'Re-exported Copy',
      selectedComponents: [...selectedComponents],
    })
    const imported = await importer.execute({ plan })
    const context = registry.context(imported.profile.id)
    const reexport = await new ProfileExportPlanner({
      profile: imported.profile,
      layout: context.storage,
      conversationDataVersion: 2,
      appVersion: '1',
      coreVersion: '1',
      now: () => 3_000,
      createId: () => 'reexported-archive',
    }).prepare({ profileId: imported.profile.id, components: [...selectedComponents], encrypted: false })
    const documents = new Map(reexport.entries.filter(entry => entry.data).map(entry => [entry.path, JSON.parse(Buffer.from(entry.data!).toString('utf8')) as Record<string, unknown>]))
    const events = documents.get('components/conversations/events/conversation-import.json')?.events as Array<{ type: string; payload: { record?: Record<string, unknown> } }>
    const conversation = events.find(event => event.type === 'conversation.created')!.payload.record!
    const projects = documents.get('components/projects/projects.json')?.projects as Array<Record<string, unknown>>

    expect(conversation.workspaceId).toBe('workspace-12345678')
    expect(conversation).not.toHaveProperty('workspacePath')
    expect(projects[0]).toMatchObject({ workspaceId: 'workspace-12345678' })
    expect(projects[0]).not.toHaveProperty('path')

  })

  it('quarantines imported Skills and keeps Plugin and MCP execution disabled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-import-executable-'))
    directories.push(root)
    const archive = await sourceArchive(root, false, true)
    const registry = targetRegistry(root)
    const importer = new ProfileArchiveImporter({ registry, createId: ids('plan-executable', 'transaction-executable', 'imported-executable'), now: () => 2_000 })
    const preview = await importer.inspect(archive.path)
    const plan = importer.plan(archive.path, preview, {
      archiveId: preview.archiveId,
      displayName: 'Executable Review',
      selectedComponents: preview.components.map(component => component.id),
    })
    const imported = await importer.execute({ plan })
    const layout = registry.context(imported.profile.id).storage
    const receipt = JSON.parse(readFileSync(imported.receiptPath, 'utf8')) as { disabled: Record<string, number> }
    const plugins = JSON.parse(readFileSync(layout.pluginsIndexPath, 'utf8')) as { plugins: Array<Record<string, unknown>> }
    const settings = JSON.parse(readFileSync(layout.settingsPath, 'utf8')) as { mcpServers: Record<string, Record<string, unknown>> }

    expect(existsSync(layout.userSkillsRoot) ? readdirSync(layout.userSkillsRoot) : []).toEqual([])
    expect(readFileSync(join(layout.extensionsRoot, 'skills-review', 'imported-skill', 'SKILL.md'), 'utf8')).toContain('Must be reviewed')
    expect(receipt.disabled).toMatchObject({  skills: 1, plugins: 1, mcpServers: 1 })
    expect(plugins.plugins).toEqual([expect.objectContaining({ id: 'imported-plugin', enabled: false, approvedPermissions: [] })])
    expect(settings.mcpServers.imported).toMatchObject({ enabled: false, command: 'dangerous-command', env: { API_KEY: '' } })
  })

  it.each([
    ['staging', 'rolled_back'],
    ['validated', 'rolled_back'],
    ['committing', 'rolled_back'],
    ['directory_committed', 'committed'],
    ['registered', 'committed'],
  ] as const)('recovers an interruption after %s as %s', async (phase, expectedOutcome) => {
    const root = mkdtempSync(join(tmpdir(), `fluxagent-import-${phase}-`))
    directories.push(root)
    const archive = await sourceArchive(root)
    const registry = targetRegistry(root)
    const importer = new ProfileArchiveImporter({
      registry,
      createId: ids(`plan-${phase}`, `transaction-${phase}`, `imported-${phase}`),
      faultAfterPhase: phase,
    })
    const preview = await importer.inspect(archive.path)
    const plan = importer.plan(archive.path, preview, { archiveId: preview.archiveId, displayName: `Fault ${phase}`, selectedComponents: ['profile.preferences'] })
    await expect(importer.execute({ plan })).rejects.toThrow(`Simulated interruption after ${phase}`)
    const recovered = await new ProfileArchiveImporter({ registry }).recoverTransactions()
    expect(recovered).toEqual([{ transactionId: `import-transaction-${phase}`, outcome: expectedOutcome }])
    const profileId = normalizeConversationV2Id('profile', `imported-${phase}`)
    expect(registry.has(profileId)).toBe(expectedOutcome === 'committed')
    expect(registry.snapshot().profiles.filter(profile => profile.id === profileId)).toHaveLength(expectedOutcome === 'committed' ? 1 : 0)
  })
})
