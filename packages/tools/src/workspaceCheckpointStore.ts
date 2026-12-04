import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { SHADOW_CHECKPOINT_EXCLUDE_PATTERNS } from './workspacePathPolicy'

export interface WorkspaceCheckpointReceipt {
  treeHash: string
  capturedAt: number
  shadowGitDir: string
}

export interface WorkspaceCheckpointDiff {
  filesChanged: string[]
  addedPaths: string[]
  modifiedPaths: string[]
  deletedPaths: string[]
  insertions: number
  deletions: number
}

export interface WorkspaceCheckpointRestoreResult {
  restoredFiles: string[]
  deletedNewFiles: string[]
  skippedFiles: string[]
}

const HEX_TREE_RE = /^[0-9a-f]{40,64}$/i

export function defaultCheckpointsRoot(): string {
  return join(tmpdir(), 'fluxagent-checkpoints')
}

export function resolveShadowGitDir(workspacePath: string, checkpointsRoot = defaultCheckpointsRoot()): string {
  let canonical: string
  try {
    canonical = realpathSync.native(resolve(workspacePath))
  } catch {
    canonical = resolve(workspacePath)
  }
  const key = createHash('sha256').update(canonical).digest('hex').slice(0, 24)
  return join(resolve(checkpointsRoot), key, 'git')
}

function isUnsafeBroadRoot(canonicalPath: string): boolean {
  const normalized = canonicalPath.replace(/[\\/]+$/, '')
  if (!normalized || normalized === '' || /^[A-Za-z]:$/.test(normalized)) return true
  const lower = normalized.toLowerCase()
  if (
    lower === '/tmp'
    || lower === '/private/tmp'
    || lower === '/var'
    || lower === '/private/var'
    || lower === '/var/tmp'
    || lower === '/private/var/tmp'
  ) {
    return true
  }
  try {
    const home = realpathSync.native(homedir()).replace(/[\\/]+$/, '')
    if (normalized === home) return true
  } catch {
    // ignore
  }
  try {
    const sysTmp = realpathSync.native(tmpdir()).replace(/[\\/]+$/, '')
    if (normalized === sysTmp) return true
  } catch {
    // ignore
  }
  return false
}

function buildShadowGitEnv(shadowGitDir: string, workTreePath?: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_DIR: shadowGitDir,
    ...(workTreePath ? { GIT_WORK_TREE: workTreePath } : {}),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'FluxAgent',
    GIT_AUTHOR_EMAIL: 'checkpoint@fluxagent.local',
    GIT_COMMITTER_NAME: 'FluxAgent',
    GIT_COMMITTER_EMAIL: 'checkpoint@fluxagent.local',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.autocrlf',
    GIT_CONFIG_VALUE_1: 'false',
    GIT_CONFIG_KEY_2: 'gc.auto',
    GIT_CONFIG_VALUE_2: '0',
  }
}

function execGitAsync(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolveOut => {
    execFile(
      'git',
      args,
      {
        cwd: options.cwd,
        env: options.env,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
        timeout: options.timeoutMs ?? 5_000,
      },
      (err, stdout, stderr) => {
        resolveOut({
          ok: !err,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
        })
      },
    )
  })
}

function execGitSyncSafe(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('git', args, {
      cwd: options.cwd,
      env: options.env,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      timeout: options.timeoutMs ?? 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, stdout: stdout ?? '', stderr: '' }
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string }
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString('utf8') : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString('utf8') : (e.message ?? ''),
    }
  }
}

/**
 * Zero-intrusion Shadow Git Checkpoint Store.
 *
 * Captures and restores workspace trees in an external bare Git repository
 * (`GIT_DIR=<shadowGitDir>`, `GIT_WORK_TREE=<workspacePath>`) without creating
 * or mutating `.git` inside the user's workspace.
 */
export class WorkspaceCheckpointStore {
  readonly workspaceRoot: string
  readonly shadowGitDir: string

  constructor(workspacePath: string, checkpointsRoot = defaultCheckpointsRoot()) {
    try {
      this.workspaceRoot = realpathSync.native(resolve(workspacePath))
    } catch {
      this.workspaceRoot = resolve(workspacePath)
    }
    this.shadowGitDir = resolveShadowGitDir(this.workspaceRoot, checkpointsRoot)
  }

  private ensureInitializedSync(): boolean {
    if (!existsSync(this.workspaceRoot)) return false
    try {
      if (!statSync(this.workspaceRoot).isDirectory()) return false
    } catch {
      return false
    }
    if (isUnsafeBroadRoot(this.workspaceRoot)) return false

    const headPath = join(this.shadowGitDir, 'HEAD')
    if (!existsSync(headPath)) {
      mkdirSync(this.shadowGitDir, { recursive: true, mode: 0o700 })
      const init = execGitSyncSafe(['init', '--bare', '--quiet', this.shadowGitDir], {
        env: buildShadowGitEnv(this.shadowGitDir),
        timeoutMs: 4_000,
      })
      if (!init.ok) return false
    }
    const excludeDir = join(this.shadowGitDir, 'info')
    mkdirSync(excludeDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(excludeDir, 'exclude'), SHADOW_CHECKPOINT_EXCLUDE_PATTERNS, 'utf8')
    return true
  }

  async captureCheckpoint(): Promise<WorkspaceCheckpointReceipt | null> {
    if (!this.ensureInitializedSync()) return null
    const env = buildShadowGitEnv(this.shadowGitDir, this.workspaceRoot)
    const added = await execGitAsync(['add', '-A', '--', '.', ':(exclude)**/.git'], {
      cwd: this.workspaceRoot,
      env,
      timeoutMs: 5_000,
    })
    if (!added.ok) return null
    const written = await execGitAsync(['write-tree'], {
      cwd: this.workspaceRoot,
      env: buildShadowGitEnv(this.shadowGitDir),
      timeoutMs: 3_000,
    })
    const treeHash = written.stdout.trim()
    if (!written.ok || !HEX_TREE_RE.test(treeHash)) return null
    return {
      treeHash,
      capturedAt: Date.now(),
      shadowGitDir: this.shadowGitDir,
    }
  }

  captureCheckpointSync(): WorkspaceCheckpointReceipt | null {
    if (!this.ensureInitializedSync()) return null
    const env = buildShadowGitEnv(this.shadowGitDir, this.workspaceRoot)
    const added = execGitSyncSafe(['add', '-A', '--', '.', ':(exclude)**/.git'], {
      cwd: this.workspaceRoot,
      env,
      timeoutMs: 5_000,
    })
    if (!added.ok) return null
    const written = execGitSyncSafe(['write-tree'], {
      cwd: this.workspaceRoot,
      env: buildShadowGitEnv(this.shadowGitDir),
      timeoutMs: 3_000,
    })
    const treeHash = written.stdout.trim()
    if (!written.ok || !HEX_TREE_RE.test(treeHash)) return null
    return {
      treeHash,
      capturedAt: Date.now(),
      shadowGitDir: this.shadowGitDir,
    }
  }

  hasTreeSync(treeHash: string): boolean {
    if (!HEX_TREE_RE.test(treeHash) || !existsSync(join(this.shadowGitDir, 'HEAD'))) {
      return false
    }
    const res = execGitSyncSafe(['cat-file', '-t', treeHash], {
      env: buildShadowGitEnv(this.shadowGitDir),
      timeoutMs: 2_000,
    })
    return res.ok && res.stdout.trim() === 'tree'
  }

  diffTreesSync(fromTree: string, toTree?: string): WorkspaceCheckpointDiff | null {
    if (!this.hasTreeSync(fromTree)) return null
    const targetTree = toTree && this.hasTreeSync(toTree)
      ? toTree
      : this.captureCheckpointSync()?.treeHash
    if (!targetTree) return null
    if (fromTree === targetTree) {
      return {
        filesChanged: [],
        addedPaths: [],
        modifiedPaths: [],
        deletedPaths: [],
        insertions: 0,
        deletions: 0,
      }
    }

    const env = buildShadowGitEnv(this.shadowGitDir)
    const statusRes = execGitSyncSafe(['diff-tree', '-r', '-z', '--name-status', fromTree, targetTree], {
      env,
      timeoutMs: 4_000,
    })
    const numstatRes = execGitSyncSafe(['diff-tree', '-r', '--numstat', fromTree, targetTree], {
      env,
      timeoutMs: 4_000,
    })
    if (!statusRes.ok) return null

    const addedPaths: string[] = []
    const modifiedPaths: string[] = []
    const deletedPaths: string[] = []
    const filesChanged: string[] = []

    const tokens = statusRes.stdout.split('\0').filter(Boolean)
    for (let i = 0; i < tokens.length; i += 2) {
      const status = tokens[i] ?? ''
      const filePath = (tokens[i + 1] ?? '').replace(/\\/g, '/')
      if (!filePath) continue
      filesChanged.push(filePath)
      if (status.startsWith('A')) addedPaths.push(filePath)
      else if (status.startsWith('D')) deletedPaths.push(filePath)
      else modifiedPaths.push(filePath)
    }

    let insertions = 0
    let deletions = 0
    if (numstatRes.ok) {
      for (const line of numstatRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue
        const [ins, del] = line.split('\t')
        const nIns = Number(ins)
        const nDel = Number(del)
        if (Number.isFinite(nIns)) insertions += nIns
        if (Number.isFinite(nDel)) deletions += nDel
      }
    }

    return {
      filesChanged,
      addedPaths,
      modifiedPaths,
      deletedPaths,
      insertions,
      deletions,
    }
  }

  restoreCheckpointSync(treeHash: string): WorkspaceCheckpointRestoreResult | null {
    if (!this.hasTreeSync(treeHash)) return null
    const diff = this.diffTreesSync(treeHash)
    if (!diff) return null
    if (diff.filesChanged.length === 0) {
      return { restoredFiles: [], deletedNewFiles: [], skippedFiles: [] }
    }

    const deletedNewFiles: string[] = []
    const skippedFiles: string[] = []

    // Remove files created after `treeHash`
    for (const relPath of diff.addedPaths) {
      const fullPath = resolve(this.workspaceRoot, relPath)
      const relCheck = relative(this.workspaceRoot, fullPath)
      if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck)) {
        skippedFiles.push(relPath)
        continue
      }
      try {
        if (existsSync(fullPath)) {
          unlinkSync(fullPath)
        }
        deletedNewFiles.push(relPath)
      } catch {
        skippedFiles.push(relPath)
      }
    }

    // Read target tree into shadow index and materialize modified/deleted blobs
    const env = buildShadowGitEnv(this.shadowGitDir, this.workspaceRoot)
    const readTree = execGitSyncSafe(['read-tree', treeHash], {
      cwd: this.workspaceRoot,
      env,
      timeoutMs: 4_000,
    })
    if (!readTree.ok) return null

    const checkout = execGitSyncSafe(['checkout-index', '-f', '-a'], {
      cwd: this.workspaceRoot,
      env,
      timeoutMs: 6_000,
    })
    if (!checkout.ok) return null

    const restoredFiles = [
      ...diff.modifiedPaths,
      ...diff.deletedPaths,
      ...deletedNewFiles,
    ]
    return {
      restoredFiles,
      deletedNewFiles,
      skippedFiles,
    }
  }
}
