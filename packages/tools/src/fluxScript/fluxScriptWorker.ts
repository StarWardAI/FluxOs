import vm from 'node:vm'
import { parentPort, workerData } from 'node:worker_threads'
import ts from 'typescript'

interface WorkerBootstrapData {
  code: string
  maxNestedCalls: number
  maxOutputBytes: number
  maxStoreBytes: number
  initialStore: Array<[string, string]>
}

interface HostToWorkerReplyMessage {
  type: 'rpc_reply'
  id: number
  ok: boolean
  payloadJson?: string
  errorMessage?: string
}

type InnerReplyDispatcher = (id: number, ok: boolean, payloadOrError: string) => void

interface InnerBridgeController {
  onHostReply: InnerReplyDispatcher
  runUserScript: (transpiledJs: string) => Promise<string>
}

const WRAPPER_HEADER_LINES = 2

function transpileFluxScript(code: string): { ok: true; jsCode: string } | { ok: false; error: string } {
  const wrappedTs = `(async () => {\n"use strict";\n${code}\n})()`
  const result = ts.transpileModule(wrappedTs, {
    fileName: 'flux_cell.ts',
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      isolatedModules: false,
      removeComments: false,
    },
  })

  const syntacticErrors = (result.diagnostics ?? []).filter(
    diag => diag.category === ts.DiagnosticCategory.Error,
  )
  if (syntacticErrors.length > 0) {
    const formatted = syntacticErrors
      .slice(0, 5)
      .map(diag => {
        const msg = ts.flattenDiagnosticMessageText(diag.messageText, ' ')
        if (diag.file && typeof diag.start === 'number') {
          const pos = diag.file.getLineAndCharacterOfPosition(diag.start)
          const userLine = Math.max(1, pos.line + 1 - WRAPPER_HEADER_LINES)
          if (/\bimport\b|\bexport\b/i.test(msg)) {
            return `Line ${userLine}:${pos.character + 1}: ${msg} (FluxScript runs in an isolated sandbox without ES module imports/exports; use global flux.* directly)`
          }
          return `Line ${userLine}:${pos.character + 1}: ${msg}`
        }
        return msg
      })
      .join('; ')
    return { ok: false, error: `FluxScript syntax error: ${formatted}` }
  }

  return { ok: true, jsCode: result.outputText }
}

/**
 * Pure inner-realm bootstrap evaluated inside the locked-down `vm.Context`.
 * Every object, Promise, Function, Array, and Error exposed to user code is
 * allocated exclusively inside the inner V8 context (`codeGeneration.strings = false`),
 * and all cross-boundary traffic uses primitive strings/booleans/numbers ONLY.
 * No outer-realm Function/Object prototype is ever reachable by user code.
 */
const INNER_SANDBOX_BOOTSTRAP_JS = `
(function(sendRpcPrimitive, sendStoreUpdatePrimitive, evalUserJsPrimitive, configJson, initialStoreJson) {
  "use strict";

  // Lock V8 stack trace hooks inside the sandbox realm
  Object.defineProperty(Error, "prepareStackTrace", {
    value: undefined,
    writable: false,
    configurable: false
  });

  // Ensure dangerous Web/V8 globals remain absent even on newer Node runtimes
  const forbiddenGlobals = [
    "process",
    "require",
    "Buffer",
    "fetch",
    "WebAssembly",
    "SharedArrayBuffer",
    "Atomics",
    "Worker",
    "MessageChannel",
    "MessagePort",
    "BroadcastChannel",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "setImmediate",
    "clearImmediate",
    "queueMicrotask"
  ];
  for (const key of forbiddenGlobals) {
    try {
      if (key in globalThis) {
        delete globalThis[key];
      }
      Object.defineProperty(globalThis, key, {
        value: undefined,
        writable: false,
        configurable: false,
        enumerable: false
      });
    } catch (_) {}
  }

  const cfg = JSON.parse(configJson);
  const maxNestedCalls = cfg.maxNestedCalls;
  const maxStoreBytes = cfg.maxStoreBytes;

  const kvStore = new Map();
  let kvBytes = 0;
  const initEntries = JSON.parse(initialStoreJson);
  for (let i = 0; i < initEntries.length; i += 1) {
    const k = String(initEntries[i][0]);
    const v = String(initEntries[i][1]);
    kvStore.set(k, v);
    kvBytes += k.length + v.length;
  }

  const emissions = [];
  const pendingCalls = new Map();
  let nextCallId = 1;
  let totalCallsStarted = 0;

  function cloneViaJson(value, label) {
    if (value === undefined) return "null";
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") {
      throw new TypeError(label + " must be JSON-serializable");
    }
    return serialized;
  }

  function invokeHostTool(toolName, rawArgs) {
    if (typeof toolName !== "string" || toolName.length === 0) {
      return Promise.reject(new TypeError("Tool name must be a non-empty string"));
    }
    if (totalCallsStarted >= maxNestedCalls) {
      return Promise.reject(
        new Error("FluxScript nested tool call limit exceeded (max " + maxNestedCalls + ")")
      );
    }
    totalCallsStarted += 1;

    let argsJson;
    try {
      argsJson = rawArgs === undefined ? "{}" : JSON.stringify(rawArgs);
      if (typeof argsJson !== "string") {
        return Promise.reject(new TypeError("Tool arguments must be a JSON-serializable object"));
      }
    } catch (err) {
      return Promise.reject(new TypeError("Invalid tool arguments: " + (err && err.message ? err.message : String(err))));
    }

    const callId = nextCallId++;
    return new Promise((resolve, reject) => {
      pendingCalls.set(callId, { resolve, reject });
      const immediateErr = sendRpcPrimitive(callId, String(toolName), argsJson);
      if (typeof immediateErr === "string" && immediateErr.length > 0) {
        pendingCalls.delete(callId);
        reject(new Error(immediateErr));
      }
    });
  }

  function normalizeReadFileResult(raw) {
    if (raw && typeof raw === "object" && typeof raw.content === "string") {
      const lines = typeof raw.totalLines === "number"
        ? raw.totalLines
        : raw.content.length === 0 ? 0 : raw.content.split(/\\r?\\n/).length;
      return {
        ...raw,
        content: raw.content,
        totalLines: lines,
        ...(typeof raw.sourceVersion === "string" ? { sourceVersion: raw.sourceVersion } : {})
      };
    }
    if (typeof raw === "string") {
      return {
        content: raw,
        totalLines: raw.length === 0 ? 0 : raw.split(/\\r?\\n/).length
      };
    }
    if (raw && typeof raw === "object" && typeof raw.output === "string") {
      const text = raw.output;
      return {
        content: text,
        totalLines: text.length === 0 ? 0 : text.split(/\\r?\\n/).length,
        ...(raw.file && typeof raw.file.sourceVersion === "string" ? { sourceVersion: raw.file.sourceVersion } : {})
      };
    }
    const fallback = raw === undefined || raw === null ? "" : JSON.stringify(raw);
    return {
      content: fallback,
      totalLines: fallback.length === 0 ? 0 : fallback.split(/\\r?\\n/).length
    };
  }

  function normalizeListDirResult(raw) {
    if (Array.isArray(raw)) return raw.map(x => String(x));
    if (raw && typeof raw === "object") {
      if (Array.isArray(raw.entries)) return raw.entries.map(x => String(x));
      if (Array.isArray(raw.children)) return raw.children.map(c => String(c && c.name ? c.name : c));
      if (typeof raw.output === "string") {
        return raw.output.split(/\\r?\\n/).map(s => s.trim()).filter(Boolean);
      }
    }
    if (typeof raw === "string") {
      return raw.split(/\\r?\\n/).map(s => s.trim()).filter(Boolean);
    }
    return [];
  }

  function normalizeSearchContentResult(raw) {
    if (Array.isArray(raw)) {
      return raw.map(item => ({
        file: String(item.file ?? item.path ?? ""),
        line: Number(item.line ?? 1),
        text: String(item.text ?? item.preview ?? "")
      }));
    }
    if (raw && typeof raw === "object") {
      if (Array.isArray(raw.hits)) {
        return raw.hits.map(hit => ({
          file: String(hit.file ?? hit.path ?? ""),
          line: Number(hit.line ?? 1),
          text: String(hit.text ?? "")
        }));
      }
      if (raw.retrieval && Array.isArray(raw.retrieval.resources)) {
        return raw.retrieval.resources.map(r => ({
          file: String(r.path ?? ""),
          line: Number(r.line ?? 1),
          text: String(r.preview ?? "")
        }));
      }
    }
    return [];
  }

  function normalizeSearchFilesResult(raw) {
    if (Array.isArray(raw)) return raw.map(x => String(x));
    if (raw && typeof raw === "object") {
      if (Array.isArray(raw.matches)) return raw.matches.map(x => String(x));
      if (Array.isArray(raw.files)) return raw.files.map(x => String(typeof x === "string" ? x : x.file ?? x.path ?? ""));
      if (raw.retrieval && Array.isArray(raw.retrieval.resources)) {
        return raw.retrieval.resources.map(r => String(r.path ?? ""));
      }
    }
    return [];
  }

  const flux = Object.freeze({
    async readFile(path, opts) {
      if (typeof path !== "string" || path.length === 0) {
        throw new TypeError("flux.readFile(path): path must be a non-empty string");
      }
      const args = { path };
      if (opts && typeof opts === "object") {
        if (typeof opts.startLine === "number") args.offset = opts.startLine;
        if (typeof opts.endLine === "number") {
          const start = typeof opts.startLine === "number" ? opts.startLine : 1;
          args.limit = Math.max(1, opts.endLine - start + 1);
        }
      }
      const res = await invokeHostTool("read_file", args);
      return normalizeReadFileResult(res);
    },

    async listDir(path) {
      const target = path === undefined ? "." : String(path);
      if (target.length === 0) {
        throw new TypeError("flux.listDir(path): path must not be empty");
      }
      const res = await invokeHostTool("list_directory", { path: target });
      return normalizeListDirResult(res);
    },

    async searchContent(pattern, opts) {
      if (typeof pattern !== "string" || pattern.length === 0) {
        throw new TypeError("flux.searchContent(pattern): pattern must be a non-empty string");
      }
      const args = { pattern };
      if (opts && typeof opts === "object") {
        if (typeof opts.path === "string" && opts.path.length > 0) args.path = opts.path;
        if (typeof opts.glob === "string" && opts.glob.length > 0) args.file_pattern = opts.glob;
        if (typeof opts.maxResults === "number") args.head_limit = opts.maxResults;
      }
      const res = await invokeHostTool("search_content", args);
      return normalizeSearchContentResult(res);
    },

    async searchFiles(pattern, opts) {
      if (typeof pattern !== "string" || pattern.length === 0) {
        throw new TypeError("flux.searchFiles(pattern): pattern must be a non-empty string");
      }
      const args = { pattern };
      if (opts && typeof opts === "object" && typeof opts.path === "string" && opts.path.length > 0) {
        args.path = opts.path;
      }
      const res = await invokeHostTool("search_files", args);
      return normalizeSearchFilesResult(res);
    },

    async codeNav(op, file, line, column) {
      if (typeof op !== "string" || typeof file !== "string" || file.length === 0) {
        throw new TypeError("flux.codeNav(op, file, line?, column?): op and file are required");
      }
      const args = { operation: op, path: file };
      if (typeof line === "number") args.line = line;
      if (typeof column === "number") args.column = column;
      return await invokeHostTool("code_navigation", args);
    },

    async callTool(name, args) {
      if (typeof name !== "string" || name.length === 0) {
        throw new TypeError("flux.callTool(name, args): name must be a non-empty string");
      }
      if (name === "flux_script" || name === "call_tool" || name === "tool_search") {
        throw new Error("Recursive invocation of " + name + " inside FluxScript is prohibited");
      }
      if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
        throw new TypeError("flux.callTool(name, args): args must be a plain object");
      }
      return await invokeHostTool(name, args || {});
    },

    storeSet(key, value) {
      if (typeof key !== "string" || key.length === 0) {
        throw new TypeError("flux.storeSet(key, value): key must be a non-empty string");
      }
      const encoded = cloneViaJson(value, "flux.storeSet value");
      const prev = kvStore.get(key);
      const prevLen = prev !== undefined ? key.length + prev.length : 0;
      const nextLen = key.length + encoded.length;
      if (kvBytes - prevLen + nextLen > maxStoreBytes) {
        throw new Error("FluxScript session store budget exceeded (max " + maxStoreBytes + " chars)");
      }
      kvBytes = kvBytes - prevLen + nextLen;
      kvStore.set(key, encoded);
      sendStoreUpdatePrimitive(key, encoded);
    },

    storeGet(key) {
      if (typeof key !== "string" || key.length === 0) return undefined;
      const encoded = kvStore.get(key);
      if (encoded === undefined) return undefined;
      return JSON.parse(encoded);
    },

    emit(label, data) {
      if (typeof label !== "string" || label.length === 0) {
        throw new TypeError("flux.emit(label, data): label must be a non-empty string");
      }
      const clonedJson = cloneViaJson(data, "flux.emit data");
      emissions.push({ label, data: JSON.parse(clonedJson) });
    }
  });

  Object.defineProperty(globalThis, "flux", {
    value: flux,
    writable: false,
    configurable: false,
    enumerable: true
  });

  function onHostReply(id, ok, payloadOrError) {
    const entry = pendingCalls.get(id);
    if (!entry) return;
    pendingCalls.delete(id);
    if (ok) {
      let parsed = null;
      try {
        parsed = payloadOrError ? JSON.parse(payloadOrError) : null;
      } catch (err) {
        entry.reject(new Error("Invalid JSON reply from host tool"));
        return;
      }
      entry.resolve(parsed);
    } else {
      entry.reject(new Error(String(payloadOrError || "Host tool call failed")));
    }
  }

  async function runUserScript(transpiledJs) {
    const returnValue = await evalUserJsPrimitive(transpiledJs);
    let safeReturn = undefined;
    if (returnValue !== undefined) {
      try {
        const json = JSON.stringify(returnValue);
        if (typeof json === "string") {
          safeReturn = JSON.parse(json);
        }
      } catch (_) {
        safeReturn = String(returnValue);
      }
    }
    return JSON.stringify({
      emissions,
      ...(safeReturn !== undefined ? { returnValue: safeReturn } : {}),
      nestedCallsInitiated: totalCallsStarted
    });
  }

  return { onHostReply, runUserScript };
})
`

async function executeWorkerCell(): Promise<void> {
  if (!parentPort) return
  const port = parentPort
  const data = workerData as WorkerBootstrapData

  const transpiled = transpileFluxScript(data.code)
  if (!transpiled.ok) {
    port.postMessage({
      type: 'done',
      ok: false,
      errorKind: 'validation',
      error: transpiled.error,
    })
    return
  }

  const sandboxGlobals = Object.create(null) as Record<string, unknown>
  const vmContext = vm.createContext(sandboxGlobals, {
    name: 'FluxScriptSandbox',
    codeGeneration: {
      strings: false,
      wasm: false,
    },
  })

  // Primitive-only gateways that NEVER throw outer-realm objects or return outer-realm references
  const sendRpcPrimitive = (id: number, toolName: string, argsJson: string): string => {
    try {
      const parsedArgs = JSON.parse(String(argsJson)) as Record<string, unknown>
      port.postMessage({
        type: 'rpc_request',
        id: Number(id),
        toolName: String(toolName),
        args: parsedArgs,
      })
      return ''
    } catch (error) {
      return error instanceof Error ? error.message : 'Failed to serialize RPC request'
    }
  }

  const sendStoreUpdatePrimitive = (key: string, valueJson: string): void => {
    try {
      port.postMessage({
        type: 'store_set',
        key: String(key),
        valueJson: String(valueJson),
      })
    } catch {
      // Ignore
    }
  }

  const evalUserJsPrimitive = (jsSource: string): unknown => {
    const script = new vm.Script(String(jsSource), { filename: 'flux_cell.ts' })
    return script.runInContext(vmContext, { displayErrors: true })
  }

  const bootstrapScript = new vm.Script(INNER_SANDBOX_BOOTSTRAP_JS, {
    filename: 'flux_sandbox_bootstrap.js',
  })
  const bootstrapFactory = bootstrapScript.runInContext(vmContext) as (
    sendRpc: typeof sendRpcPrimitive,
    sendStore: typeof sendStoreUpdatePrimitive,
    evalUserJs: typeof evalUserJsPrimitive,
    cfgJson: string,
    storeJson: string,
  ) => InnerBridgeController

  const controller = bootstrapFactory(
    sendRpcPrimitive,
    sendStoreUpdatePrimitive,
    evalUserJsPrimitive,
    JSON.stringify({
      maxNestedCalls: data.maxNestedCalls,
      maxOutputBytes: data.maxOutputBytes,
      maxStoreBytes: data.maxStoreBytes,
    }),
    JSON.stringify(data.initialStore ?? []),
  )

  const onMessage = (msg: HostToWorkerReplyMessage) => {
    if (!msg || msg.type !== 'rpc_reply') return
    controller.onHostReply(
      Number(msg.id),
      Boolean(msg.ok),
      msg.ok ? String(msg.payloadJson ?? 'null') : String(msg.errorMessage ?? 'Host tool failed'),
    )
  }

  port.on('message', onMessage)

  try {
    const summaryJson = await controller.runUserScript(transpiled.jsCode)
    port.off('message', onMessage)
    port.postMessage({
      type: 'done',
      ok: true,
      summaryJson: String(summaryJson),
    })
  } catch (error) {
    port.off('message', onMessage)
    const errName =
      error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name) : 'Error'
    const errMsg =
      error && typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error)
    port.postMessage({
      type: 'done',
      ok: false,
      errorKind: errName === 'SyntaxError' || errName === 'TypeError' ? 'validation' : 'execution',
      error: `${errName}: ${errMsg}`,
    })
  }
}

void executeWorkerCell()
