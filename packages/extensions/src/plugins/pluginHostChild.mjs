import { readFile, writeFile, open, rename, mkdir, realpath, lstat, rm, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import readline from 'node:readline'

const [pluginId, conversationId, pluginDirectory, mainPath, workspacePath, storagePath, permissionJson, manifestJson] = process.argv.slice(2)
const permissions = new Set(JSON.parse(permissionJson || '[]'))
const manifest = Object.freeze(JSON.parse(manifestJson || '{}'))
const handlers = new Map()
let deactivate
let storageQueue = Promise.resolve()

function withStorage(operation) {
  const result = storageQueue.then(operation)
  // A failed operation must not prevent subsequent reads or repairs.
  storageQueue = result.catch(() => {})
  return result
}

function assertWithin(root, value) {
  const child = relative(root, value)
  if (child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) throw new Error('Path escapes the allowed root')
}

function assertProtectedPathNotMutated(root, target, disallowRoot = false) {
  const rel = relative(root, target).split(sep).join('/')
  if (disallowRoot && rel === '') throw new Error('Operation cannot target the workspace root')
  if (rel === '.git' || rel.startsWith('.git/') || rel === '.fluxagent' || rel.startsWith('.fluxagent/')) {
    throw new Error(`Plugin filesystem write access to protected directory is denied: ${rel}`)
  }
}

async function within(root, value, options = {}) {
  const lexicalRoot = resolve(root)
  const requestedPath = resolve(lexicalRoot, value)
  assertWithin(lexicalRoot, requestedPath)

  const normalizedRoot = await realpath(lexicalRoot)
  const missingSegments = []
  let existingPath = requestedPath
  while (true) {
    try {
      const stat = await lstat(existingPath)
      if (stat.isSymbolicLink()) {
        // Reject dangling symlinks and verify resolved symlink targets remain inside normalizedRoot.
        existingPath = await realpath(existingPath)
      } else {
        existingPath = await realpath(existingPath)
      }
      break
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      // If lstat succeeded on a symlink and realpath threw ENOENT, it's a dangling symlink — reject it!
      const isDangling = await lstat(existingPath).then(s => s.isSymbolicLink(), () => false)
      if (isDangling) throw new Error('Path traverses a broken symlink')
      const parent = dirname(existingPath)
      if (parent === existingPath) throw error
      missingSegments.unshift(basename(existingPath))
      existingPath = parent
    }
  }
  const normalizedValue = resolve(existingPath, ...missingSegments)
  assertWithin(normalizedRoot, normalizedValue)
  if (options.write) assertProtectedPathNotMutated(normalizedRoot, normalizedValue, options.disallowRoot === true)
  return normalizedValue
}

function requirePermission(permission) {
  if (!permissions.has(permission)) throw new Error(`Plugin permission is not approved: ${permission}`)
}

async function loadStorage() {
  requirePermission('storage')
  try {
    const state = JSON.parse(await readFile(join(storagePath, 'storage.json'), 'utf8'))
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('Plugin storage must contain a JSON object')
    return state
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    throw error
  }
}

async function tryFsync(handle) {
  try {
    await handle.sync()
  } catch (error) {
    // Node 24+ Permission Model disables fsync with ERR_ACCESS_DENIED;
    // atomic temp-file write + close + rename still preserves snapshot integrity.
    if (error?.code !== 'ERR_ACCESS_DENIED') throw error
  }
}

async function saveStorage(value) {
  requirePermission('storage')
  const temporaryPath = join(storagePath, `.storage-${randomUUID()}.tmp`)
  try {
    const file = await open(temporaryPath, 'wx', 0o600)
    try {
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`)
      await tryFsync(file)
    } finally { await file.close() }
    await rename(temporaryPath, join(storagePath, 'storage.json'))
    const directory = await open(storagePath, 'r')
    try { await tryFsync(directory) } finally { await directory.close() }
  } finally { await rm(temporaryPath, { force: true }) }
}

const context = Object.freeze({
  id: pluginId,
  conversationId,
  manifest,
  path: pluginDirectory,
  api: Object.freeze({
    storage: Object.freeze({
      get(key) { return withStorage(async () => { const state = await loadStorage(); return Object.hasOwn(state, key) ? state[key] : undefined }) },
      set(key, value) { return withStorage(async () => {
        const state = await loadStorage()
        Object.defineProperty(state, key, { value, enumerable: true, configurable: true, writable: true })
        await saveStorage(state)
      }) },
      remove(key) { return withStorage(async () => { const state = await loadStorage(); delete state[key]; await saveStorage(state) }) },
    }),
    filesystem: Object.freeze({
      async readFile(path) { requirePermission('filesystem.read'); return readFile(await within(workspacePath, path), 'utf8') },
      async writeFile(path, content) { requirePermission('filesystem.write'); const target = await within(workspacePath, path, { write: true, disallowRoot: true }); await mkdir(dirname(target), { recursive: true }); await writeFile(target, String(content)) },
      async readDirectory(path = '.') { requirePermission('filesystem.read'); return readdir(await within(workspacePath, path)) },
      async delete(path) { requirePermission('filesystem.write'); return rm(await within(workspacePath, path, { write: true, disallowRoot: true }), { recursive: true, force: true }) },
      async mkdir(path) { requirePermission('filesystem.write'); return mkdir(await within(workspacePath, path, { write: true }), { recursive: true }) },
    }),
    tools: Object.freeze({
      registerTool(tool, handler) {
        if (!tool?.id || typeof handler !== 'function') throw new Error('Invalid tool registration')
        handlers.set(String(tool.id), handler)
      },
    }),
    commands: Object.freeze({
      registerCommand(id, handler) {
        if (!id || typeof handler !== 'function') throw new Error('Invalid command registration')
        handlers.set(String(id), handler)
      },
    }),
  }),
  logger: Object.freeze({
    info: (...values) => process.stderr.write(`[${pluginId}] ${values.map(String).join(' ')}\n`),
    warn: (...values) => process.stderr.write(`[${pluginId}] WARN ${values.map(String).join(' ')}\n`),
    error: (...values) => process.stderr.write(`[${pluginId}] ERROR ${values.map(String).join(' ')}\n`),
    debug: () => {},
  }),
})

function send(message) {
  const serialized = JSON.stringify(message)
  if (Buffer.byteLength(serialized) > 1024 * 1024) throw new Error('Plugin response exceeds 1 MB')
  process.stdout.write(`${serialized}\n`)
}

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error)
  const code = typeof error?.code === 'string' ? error.code : ''
  const resource = typeof error?.resource === 'string' ? error.resource : ''
  return [message, code && `code=${code}`, resource && `resource=${resource}`].filter(Boolean).join(' | ')
}

try {
  const pluginModule = await import(pathToFileURL(mainPath).href)
  for (const [name, value] of Object.entries(pluginModule)) {
    if (typeof value === 'function' && name !== 'activate' && name !== 'deactivate') handlers.set(name, value)
  }
  const activated = typeof pluginModule.activate === 'function' ? await pluginModule.activate(context) : undefined
  if (activated && typeof activated === 'object') {
    for (const [name, value] of Object.entries(activated)) if (typeof value === 'function') handlers.set(name, value)
  }
  deactivate = pluginModule.deactivate
  send({ type: 'ready', handlers: [...handlers.keys()] })
} catch (error) {
  send({ type: 'fatal', error: errorMessage(error) })
  process.exitCode = 1
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', async line => {
  if (Buffer.byteLength(line) > 1024 * 1024) return send({ type: 'error', error: 'Plugin request exceeds 1 MB' })
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.type === 'deactivate') {
    try { if (typeof deactivate === 'function') await deactivate(); send({ type: 'deactivated' }) } catch (error) { send({ type: 'deactivated', error: errorMessage(error) }) }
    process.exit(0)
    return
  }
  if (message.type !== 'invoke' || typeof message.requestId !== 'string') return
  const handler = handlers.get(message.handler)
  if (!handler) return send({ type: 'result', requestId: message.requestId, ok: false, error: `Handler not found: ${message.handler}` })
  try {
    const result = await handler(message.args || {})
    send({ type: 'result', requestId: message.requestId, ok: true, result })
  } catch (error) {
    send({ type: 'result', requestId: message.requestId, ok: false, error: errorMessage(error) })
  }
})
