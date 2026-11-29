import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, open } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import type { PytestCommandReport } from '@fluxos/contracts/toolExecutor'

const MAX_REPORT_BYTES = 2 * 1024 * 1024
const INSPECTION_OPTIONS = new Set(['-h', '--help', '--version', '--markers', '--fixtures', '--funcargs',
  '--fixtures-per-test', '--collect-only', '--collectonly', '--co', '--setup-plan', '--setup-only'])

/** Identify one static command and locate pytest's options. */
export function pytestCommandArgs(command: string): { argv: string[]; testArgumentsStart: number } | undefined {
  if (/[\r\n\u0000]/u.test(command)) return undefined
  const text = command.trim()
  const args: string[] = []
  let end = 0
  for (const token of text.matchAll(/"([^"]*)"|'([^']*)'|([^ \t"']+)/gu)) {
    if ((end > 0 && token.index === end) || /[^ \t]/u.test(text.slice(end, token.index))) return undefined
    const [, doubleQuoted, singleQuoted, bare] = token
    if (doubleQuoted !== undefined && /[$`]/u.test(doubleQuoted)) return undefined
    if (bare !== undefined && /[$`;&|<>()*?{}#!%^]/u.test(bare)) return undefined
    args.push(doubleQuoted ?? singleQuoted ?? bare!)
    end = token.index + token[0].length
  }
  if (!args.length || end !== text.length) return undefined

  const nameAt = (index: number) => args[index]?.split(/[\\/]/u).at(-1)?.toLowerCase() ?? ''
  let runner = 0
  if (/^(uv|poetry)(\.exe)?$/u.test(nameAt(runner)) && args[1] === 'run') {
    runner = 2
    if (nameAt(0).startsWith('uv')) {
      while (['--no-sync', '--offline', '--locked', '--frozen'].includes(args[runner] ?? '')) runner++
    }
    if (args[runner] === '--') runner++
  }
  if (/^(?:pytest|py\.test)(\.exe)?$/u.test(nameAt(runner))) runner++
  else if (/^(?:py|python(?:3(?:\.\d+)?)?)(\.exe)?$/u.test(nameAt(runner))
    && args[runner + 1] === '-m' && args[runner + 2] === 'pytest') runner += 3
  else return undefined
  return { argv: args, testArgumentsStart: runner }
}

export function isAutomaticPytestCommand(command: string, platform = process.platform): boolean {
  const trimmed = command.trim()
  const callPrefix = platform === 'win32' ? /^&[ \t]+(?=['"])/u.exec(trimmed)?.[0] ?? '' : ''
  const invocation = pytestCommandArgs(trimmed.slice(callPrefix.length))
  if (!invocation) return false
  // A quoted PowerShell executable requires a call operator. On POSIX, a
  // backslash can change the token boundaries used by the static recognizer.
  if (platform === 'win32' ? !callPrefix && /^['"]/u.test(trimmed) : trimmed.includes('\\')) return false
  const { argv, testArgumentsStart } = invocation
  const separator = argv.indexOf('--', testArgumentsStart)
  const options = argv.slice(testArgumentsStart, separator < 0 ? undefined : separator)
  return !options.some(option => INSPECTION_OPTIONS.has(option))
}

export async function preparePytestReporter(directory: string, env: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  const plugin = `fluxos_pytest_receipt_${randomBytes(8).toString('hex')}`
  await copyFile(new URL('./pytestReceiptPlugin.py', import.meta.url), join(directory, `${plugin}.py`))
  const value = (name: string) => {
    if (process.platform !== 'win32') return env[name]
    const key = Object.keys(env).sort().find(key => key.toUpperCase() === name)
    return key ? env[key] : undefined
  }
  return {
    PYTHONPATH: [value('PYTHONPATH'), directory].filter(Boolean).join(delimiter),
    PYTEST_PLUGINS: [value('PYTEST_PLUGINS'), plugin].filter(Boolean).join(','),
  }
}

export async function readPytestReport(path: string): Promise<PytestCommandReport> {
  try {
    const before = await lstat(path)
    if (!before.isFile() || before.nlink !== 1) return { status: 'invalid' }
    if (before.size > MAX_REPORT_BYTES) return { status: 'too_large' }
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const current = await file.stat()
      if (!current.isFile() || current.nlink !== 1 || current.ino !== before.ino || current.dev !== before.dev) return { status: 'invalid' }
      if (current.size > MAX_REPORT_BYTES) return { status: 'too_large' }
      const data = Buffer.alloc(current.size + 1)
      let length = 0
      while (length < data.length) {
        const { bytesRead } = await file.read(data, length, data.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      return length === current.size
        ? { status: 'captured', xml: new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, length)) }
        : { status: 'invalid' }
    } finally {
      await file.close()
    }
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid' }
  }
}
