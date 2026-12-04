import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import vm from 'node:vm'
import type {
  FluxScriptHookHandlerConfig,
  HookDecision,
  HookEvaluationResult,
  HookPayload,
} from '@fluxos/contracts/hookTypes'

export const DEFAULT_FLUX_SCRIPT_TIMEOUT_MS = 500
export const MAX_FLUX_SCRIPT_TIMEOUT_MS = 5_000
export const MIN_FLUX_SCRIPT_TIMEOUT_MS = 10
const MAX_CACHED_COMPILED_SCRIPTS = 256
const MAX_HELPER_PATTERN_LENGTH = 512

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function globToRegExpSource(pattern: string): string {
  let regex = '^'
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regex += '(?:.*/)?'
          i += 3
          continue
        }
        regex += '.*'
        i += 2
        continue
      }
      regex += '[^/]*'
      i += 1
      continue
    }
    if (ch === '?') {
      regex += '[^/]'
      i += 1
      continue
    }
    if (ch === '{') {
      const closeIdx = pattern.indexOf('}', i + 1)
      if (closeIdx > i + 1) {
        const alternatives = pattern
          .slice(i + 1, closeIdx)
          .split(',')
          .map(part => part.replace(/[|\\{}()[\]^$+?.]/g, '\\$&'))
        regex += `(?:${alternatives.join('|')})`
        i = closeIdx + 1
        continue
      }
    }
    if ('|\\{}()[\]^$+?.'.includes(ch)) {
      regex += `\\${ch}`
    } else {
      regex += ch
    }
    i += 1
  }
  regex += '$'
  return regex
}

export function globMatch(value: string, pattern: string): boolean {
  if (typeof value !== 'string' || typeof pattern !== 'string') return false
  if (pattern.length > MAX_HELPER_PATTERN_LENGTH) return false
  if (pattern === '*') return true
  const normalizedValue = value.replaceAll('\\', '/')
  const normalizedPattern = pattern.replaceAll('\\', '/')
  try {
    const re = new RegExp(globToRegExpSource(normalizedPattern))
    if (re.test(normalizedValue)) return true
    if (!normalizedPattern.includes('/')) {
      const slashIdx = normalizedValue.lastIndexOf('/')
      const base = slashIdx >= 0 ? normalizedValue.slice(slashIdx + 1) : normalizedValue
      return re.test(base)
    }
    return false
  } catch {
    return false
  }
}

export function regexTest(value: string, pattern: string, flags = ''): boolean {
  if (typeof value !== 'string' || typeof pattern !== 'string') return false
  if (pattern.length > MAX_HELPER_PATTERN_LENGTH || flags.length > 8) return false
  try {
    return new RegExp(pattern, flags).test(value)
  } catch {
    return false
  }
}

export function parseJson(raw: string, fallback: unknown = null): unknown {
  if (typeof raw !== 'string') return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

const VM_PRELUDE_SOURCE = `
const __MAX_PATTERN_LEN = 512;
function __deepFreeze(obj) {
  if (obj === null || typeof obj !== "object" || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    __deepFreeze(obj[keys[i]]);
  }
  return obj;
}
function __globToRegExpSource(pattern) {
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "{") {
      const closeIdx = pattern.indexOf("}", i + 1);
      if (closeIdx > i + 1) {
        const parts = pattern.slice(i + 1, closeIdx).split(",").map(p => p.replace(/[|\\\\{}()[\\]^$+?.]/g, "\\\\$&"));
        regex += "(?:" + parts.join("|") + ")";
        i = closeIdx + 1;
        continue;
      }
    }
    if ("|\\\\{}()[]^$+?.\\n".indexOf(ch) !== -1) {
      regex += "\\\\" + ch;
    } else {
      regex += ch;
    }
    i += 1;
  }
  return regex + "$";
}
function globMatch(value, pattern) {
  if (typeof value !== "string" || typeof pattern !== "string") return false;
  if (pattern.length > __MAX_PATTERN_LEN) return false;
  if (pattern === "*") return true;
  const nv = value.replace(/\\\\/g, "/");
  const np = pattern.replace(/\\\\/g, "/");
  try {
    const re = new RegExp(__globToRegExpSource(np));
    if (re.test(nv)) return true;
    if (np.indexOf("/") === -1) {
      const idx = nv.lastIndexOf("/");
      const base = idx >= 0 ? nv.slice(idx + 1) : nv;
      return re.test(base);
    }
    return false;
  } catch {
    return false;
  }
}
function regexTest(value, pattern, flags) {
  if (typeof value !== "string" || typeof pattern !== "string") return false;
  const f = flags === undefined ? "" : String(flags);
  if (pattern.length > __MAX_PATTERN_LEN || f.length > 8) return false;
  try {
    return new RegExp(pattern, f).test(value);
  } catch {
    return false;
  }
}
function parseJson(raw, fallback) {
  const fb = fallback === undefined ? null : fallback;
  if (typeof raw !== "string") return fb;
  try {
    return JSON.parse(raw);
  } catch {
    return fb;
  }
}
`

const compiledScriptCache = new Map<string, vm.Script>()

function isValidExpressionSource(source: string): boolean {
  try {
    // Syntax check only; never executed.
    new vm.Script(`((\n${source}\n))`)
    return true
  } catch {
    return false
  }
}

function getOrCompileFluxScript(source: string, filename: string): vm.Script {
  const cacheKey = `${filename}::${source}`
  const existing = compiledScriptCache.get(cacheKey)
  if (existing) return existing

  const expressionMode = isValidExpressionSource(source)
  const body = expressionMode
    ? `(function() {
"use strict";
const __raw = globalThis.__fluxPayloadJson;
delete globalThis.__fluxPayloadJson;
${VM_PRELUDE_SOURCE}
const payload = __deepFreeze(JSON.parse(__raw));
const helpers = Object.freeze({ globMatch, regexTest, parseJson });
Object.defineProperty(globalThis, "payload", { value: payload, enumerable: true, configurable: false, writable: false });
Object.defineProperty(globalThis, "globMatch", { value: globMatch, enumerable: true, configurable: false, writable: false });
Object.defineProperty(globalThis, "regexTest", { value: regexTest, enumerable: true, configurable: false, writable: false });
Object.defineProperty(globalThis, "parseJson", { value: parseJson, enumerable: true, configurable: false, writable: false });
const __candidate = ((
${source}
));
const __out = typeof __candidate === "function" ? __candidate(payload, helpers) : __candidate;
if (__out && (typeof __out === "object" || typeof __out === "function") && typeof __out.then === "function") {
  return Promise.resolve(__out).then(v => v === undefined ? null : JSON.stringify(v));
}
return __out === undefined ? null : JSON.stringify(__out);
})()`
    : `(function() {
"use strict";
const __raw = globalThis.__fluxPayloadJson;
delete globalThis.__fluxPayloadJson;
${VM_PRELUDE_SOURCE}
const payload = __deepFreeze(JSON.parse(__raw));
const helpers = Object.freeze({ globMatch, regexTest, parseJson });
Object.defineProperty(globalThis, "payload", { value: payload, enumerable: true, configurable: false, writable: false });
Object.defineProperty(globalThis, "globMatch", { value: globMatch, enumerable: true, configurable: false, writable: false });
Object.defineProperty(globalThis, "regexTest", { value: regexTest, enumerable: true, configurable: false, writable: false });
Object.defineProperty(globalThis, "parseJson", { value: parseJson, enumerable: true, configurable: false, writable: false });
const __userFn = function(payload, helpers) {
"use strict";
${source}
};
const __out = __userFn(payload, helpers);
if (__out && (typeof __out === "object" || typeof __out === "function") && typeof __out.then === "function") {
  return Promise.resolve(__out).then(v => v === undefined ? null : JSON.stringify(v));
}
return __out === undefined ? null : JSON.stringify(__out);
})()`

  const script = new vm.Script(body, { filename })
  if (compiledScriptCache.size >= MAX_CACHED_COMPILED_SCRIPTS) {
    const oldestKey = compiledScriptCache.keys().next().value
    if (oldestKey !== undefined) compiledScriptCache.delete(oldestKey)
  }
  compiledScriptCache.set(cacheKey, script)
  return script
}

export function normalizeFluxScriptTimeoutMs(
  timeoutMs: number | undefined,
  maxCapMs = MAX_FLUX_SCRIPT_TIMEOUT_MS,
): number {
  const effectiveMax = Math.max(MIN_FLUX_SCRIPT_TIMEOUT_MS, Math.min(MAX_FLUX_SCRIPT_TIMEOUT_MS, maxCapMs))
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
    return Math.min(DEFAULT_FLUX_SCRIPT_TIMEOUT_MS, effectiveMax)
  }
  return Math.max(MIN_FLUX_SCRIPT_TIMEOUT_MS, Math.min(effectiveMax, Math.floor(timeoutMs)))
}

export function normalizeHookResultObject(raw: unknown): HookEvaluationResult {
  if (raw === null || raw === undefined) return {}
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? { additionalContext: trimmed } : {}
  }
  if (!isPlainObject(raw)) return {}

  const nested = isPlainObject(raw.hookSpecificOutput) ? raw.hookSpecificOutput : undefined
  const result: HookEvaluationResult = {}

  const rawDecision = raw.decision ?? raw.permissionDecision ?? nested?.permissionDecision
  if (
    rawDecision === 'allow'
    || rawDecision === 'deny'
    || rawDecision === 'ask'
    || rawDecision === 'block'
  ) {
    result.decision = rawDecision as HookDecision
  }

  const candidateUpdatedInput = isPlainObject(raw.updatedInput)
    ? raw.updatedInput
    : isPlainObject(nested?.updatedInput)
      ? nested.updatedInput
      : undefined
  if (candidateUpdatedInput) {
    result.updatedInput = { ...candidateUpdatedInput }
  }

  const candidateUpdatedOutput = typeof raw.updatedToolOutput === 'string'
    ? raw.updatedToolOutput
    : typeof raw.updatedMCPToolOutput === 'string'
      ? raw.updatedMCPToolOutput
      : typeof nested?.updatedToolOutput === 'string'
        ? nested.updatedToolOutput
        : typeof nested?.updatedMCPToolOutput === 'string'
          ? nested.updatedMCPToolOutput
          : undefined
  if (candidateUpdatedOutput !== undefined) {
    result.updatedToolOutput = candidateUpdatedOutput
  }

  const candidateContext = typeof raw.additionalContext === 'string' && raw.additionalContext.trim()
    ? raw.additionalContext.trim()
    : typeof nested?.additionalContext === 'string' && nested.additionalContext.trim()
      ? nested.additionalContext.trim()
      : undefined
  if (candidateContext) {
    result.additionalContext = candidateContext
  }

  const candidateReason = typeof raw.reason === 'string' && raw.reason.trim()
    ? raw.reason.trim()
    : typeof raw.permissionDecisionReason === 'string' && raw.permissionDecisionReason.trim()
      ? raw.permissionDecisionReason.trim()
      : typeof nested?.permissionDecisionReason === 'string' && nested.permissionDecisionReason.trim()
        ? nested.permissionDecisionReason.trim()
        : undefined
  if (candidateReason) {
    result.reason = candidateReason
  }

  if (typeof raw.stopped === 'boolean') {
    result.stopped = raw.stopped
  } else if (raw.continue === false) {
    result.stopped = true
  }

  if (typeof raw.stopHookActive === 'boolean') {
    result.stopHookActive = raw.stopHookActive
  }

  const candidateWorktreePath = typeof raw.worktreePath === 'string' && raw.worktreePath.trim()
    ? raw.worktreePath.trim()
    : typeof raw.worktreePathOverride === 'string' && raw.worktreePathOverride.trim()
      ? raw.worktreePathOverride.trim()
      : typeof nested?.worktreePath === 'string' && nested.worktreePath.trim()
        ? nested.worktreePath.trim()
        : undefined
  if (candidateWorktreePath) {
    result.worktreePath = candidateWorktreePath
    result.worktreePathOverride = candidateWorktreePath
  }

  return result
}

export interface RunFluxScriptHookOptions {
  workspacePath?: string
  pluginRoot?: string
  signal?: AbortSignal
  maxTimeoutCapMs?: number
}

function resolveFluxScriptSource(
  handler: FluxScriptHookHandlerConfig,
  options: RunFluxScriptHookOptions,
): { source: string; filename: string } {
  if (typeof handler.code === 'string' && handler.code.trim()) {
    return {
      source: handler.code,
      filename: 'flux-script-inline.js',
    }
  }
  if (typeof handler.scriptPath === 'string' && handler.scriptPath.trim()) {
    const rawPath = handler.scriptPath
      .trim()
      .replaceAll('${FLUX_WORKSPACE_DIR}', options.workspacePath ?? '')
      .replaceAll('${FLUX_PLUGIN_ROOT}', options.pluginRoot ?? '')
    const baseDir = options.pluginRoot ?? options.workspacePath ?? process.cwd()
    const resolvedPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseDir, rawPath)
    if (!existsSync(resolvedPath)) {
      throw new Error(`flux_script file does not exist: ${resolvedPath}`)
    }
    return {
      source: readFileSync(resolvedPath, 'utf8'),
      filename: resolvedPath,
    }
  }
  throw new Error('flux_script handler requires either non-empty "code" or "scriptPath"')
}

export async function runFluxScriptHook(
  handler: FluxScriptHookHandlerConfig,
  payload: HookPayload,
  options: RunFluxScriptHookOptions = {},
): Promise<HookEvaluationResult> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error('flux_script hook aborted')
  }

  const timeoutMs = normalizeFluxScriptTimeoutMs(handler.timeoutMs, options.maxTimeoutCapMs)
  const { source, filename } = resolveFluxScriptSource(handler, options)
  const script = getOrCompileFluxScript(source, filename)

  const sandboxGlobals = Object.create(null) as Record<string, unknown>
  sandboxGlobals.__fluxPayloadJson = JSON.stringify(payload)

  const context = vm.createContext(sandboxGlobals, {
    name: 'FluxScriptHookSandbox',
    codeGeneration: {
      strings: false,
      wasm: false,
    },
  })

  try {
    const rawExec = script.runInContext(context, {
      timeout: timeoutMs,
    })

    let serializedResult: unknown
    if (rawExec && (typeof rawExec === 'object' || typeof rawExec === 'function') && typeof (rawExec as PromiseLike<unknown>).then === 'function') {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        serializedResult = await Promise.race([
          Promise.resolve(rawExec as PromiseLike<unknown>),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error(`flux_script hook timed out after ${timeoutMs}ms`)
              ;(err as Error & { code?: string }).code = 'HOOK_TIMEOUT'
              reject(err)
            }, timeoutMs)
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    } else {
      serializedResult = rawExec
    }

    if (serializedResult === null || serializedResult === undefined) {
      return {}
    }
    if (typeof serializedResult === 'string') {
      const parsed = JSON.parse(serializedResult) as unknown
      return normalizeHookResultObject(parsed)
    }
    return {}
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (
      (error && typeof error === 'object' && (error as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT')
      || /Script execution timed out/i.test(message)
    ) {
      const timeoutErr = new Error(`flux_script hook timed out after ${timeoutMs}ms: ${message}`)
      ;(timeoutErr as Error & { code?: string }).code = 'HOOK_TIMEOUT'
      throw timeoutErr
    }
    throw error instanceof Error ? error : new Error(message)
  }
}
