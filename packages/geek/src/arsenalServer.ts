import { accessSync, constants as fsConstants } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { HostToolPolicy } from '@fluxos/contracts/toolAccess'
import type { McpLocalServerDefinition, McpLocalToolDefinition } from '@fluxos/extensions/mcp/types'
import { executeTacticalScript, exportTacticalScriptsToWorkspace, GEEK_SCRIPTS, getTacticalScriptSource } from './scripts/catalog'
import { GEEK_SKILL_SPECS } from './skills/catalog'
import { runCodeSecScan, type FindingSeverity, type RuleCategory } from './tools/codeSecScan'
import { runCyberCodec, type CodecOperation, type CodecStep } from './tools/cyberCodec'
import { runDetectionRuleForge, type RuleFormat } from './tools/detectionRuleForge'
import { runHttpSecurityAudit } from './tools/httpSecurityAudit'
import { runLogThreatHunt } from './tools/logThreatHunt'
import { runReconProbe } from './tools/reconProbe'

export const REDKIT_SERVER_NAME = 'redkit'

const HOST_SECURITY_BINARIES = [
  'nmap', 'nuclei', 'ffuf', 'gobuster', 'sqlmap', 'nikto', 'masscan',
  'radare2', 'r2', 'objdump', 'otool', 'nm', 'strings', 'lldb', 'gdb',
  'tshark', 'tcpdump', 'openssl', 'curl', 'dig', 'whois', 'nc', 'socat',
  'yara', 'semgrep', 'trivy', 'gitleaks', 'jq', 'rg', 'python3', 'git',
] as const

export function detectHostSecurityBinaries(env: NodeJS.ProcessEnv = process.env): {
  available: string[]
  missing: string[]
} {
  const dirs = (env.PATH || '').split(delimiter).filter(Boolean)
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  const available: string[] = []
  const missing: string[] = []

  for (const bin of HOST_SECURITY_BINARIES) {
    const found = dirs.some(dir => suffixes.some(ext => {
      try {
        accessSync(join(dir, bin + ext), fsConstants.X_OK)
        return true
      } catch {
        return false
      }
    }))
    if (found) available.push(bin)
    else missing.push(bin)
  }
  return { available, missing }
}

const READ_WORKSPACE_POLICY: HostToolPolicy = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  resources: [{ kind: 'filesystem', access: 'read', scope: 'workspace' }],
}

const PURE_MEMORY_POLICY: HostToolPolicy = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  resources: [{ kind: 'session', access: 'read', scope: 'run' }],
}

const NETWORK_PROBE_POLICY: HostToolPolicy = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  resources: [{ kind: 'network', access: 'read', scope: 'external' }],
}

const SCRIPT_EXECUTE_POLICY: HostToolPolicy = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  resources: [
    { kind: 'process', access: 'execute', scope: 'workspace' },
    { kind: 'filesystem', access: 'write', scope: 'workspace' },
  ],
}

const CODEC_OPERATIONS: CodecOperation[] = [
  'base64_encode', 'base64_decode', 'base64url_decode',
  'hex_encode', 'hex_decode', 'url_encode', 'url_decode',
  'html_encode', 'html_decode', 'rot13', 'xor_hex',
  'jwt_inspect', 'hash_md5', 'hash_sha1', 'hash_sha256', 'hash_sha512',
  'hmac_sha256', 'entropy_analyze',
]

const REDKIT_TOOLS: McpLocalToolDefinition[] = [
  {
    name: 'arsenal_catalog',
    description: 'Inventory all built-in RedKit security tools, bundled zero-dependency tactical scripts, loaded /sec-* playbooks, and live host security CLI binaries.',
    inputSchema: {
      type: 'object',
      properties: {
        probeHostBinaries: { type: 'boolean', description: 'Check PATH for common security & reverse-engineering CLI binaries (default true).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    hostPolicy: PURE_MEMORY_POLICY,
  },
  {
    name: 'cyber_codec',
    description: 'CyberChef-style multi-stage encoder/decoder, XOR/hash/HMAC processor, Shannon entropy estimator, and JWT security vulnerability inspector.',
    inputSchema: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Input payload, token, ciphertext, or encoded text.' },
        operation: {
          type: 'string',
          enum: CODEC_OPERATIONS,
          description: 'Single operation when pipeline is omitted.',
        },
        key: { type: 'string', description: 'Optional key for xor_hex (hex bytes) or hmac_sha256.' },
        pipeline: {
          type: 'array',
          description: 'Ordered recipe of codec steps applied sequentially.',
          items: {
            type: 'object',
            properties: {
              operation: { type: 'string', enum: CODEC_OPERATIONS },
              key: { type: 'string' },
            },
            required: ['operation'],
            additionalProperties: false,
          },
        },
      },
      required: ['input'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    hostPolicy: PURE_MEMORY_POLICY,
  },
  {
    name: 'code_sec_scan',
    description: 'Static SAST, secret/credential leak, weak cryptography, and AI/MCP prompt-injection scanner across workspace source files with CWE and OWASP mappings.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Workspace-relative file or directory to scan (defaults to ".").' },
        categories: {
          type: 'array',
          items: { type: 'string', enum: ['secrets', 'injection', 'web', 'crypto', 'ai-agent'] },
          description: 'Optional filter for rule categories.',
        },
        minSeverity: {
          type: 'string',
          enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'],
          description: 'Minimum finding severity to report (default LOW).',
        },
        maxFiles: { type: 'integer', minimum: 1, maximum: 2000 },
        maxFindings: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    hostPolicy: READ_WORKSPACE_POLICY,
  },
  {
    name: 'http_security_audit',
    description: 'Non-destructive OWASP WSTG HTTP security posture audit: CSP/HSTS/XFO/nosniff headers, Set-Cookie flags, arbitrary-origin CORS reflection, and banner disclosure.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', minLength: 1, description: 'Target HTTP/HTTPS URL within authorized scope.' },
        method: { type: 'string', enum: ['GET', 'HEAD', 'OPTIONS'] },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 15000 },
        checkCorsOrigin: { type: 'boolean' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    hostPolicy: NETWORK_PROBE_POLICY,
  },
  {
    name: 'recon_probe',
    description: 'Bounded DNS (A/AAAA/CNAME/MX/TXT/NS), TCP service reachability + passive banner probe, and X.509 TLS certificate chain/expiry inspector.',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', minLength: 1, description: 'Authorized hostname or IP address.' },
        ports: {
          type: 'array',
          items: { type: 'integer', minimum: 1, maximum: 65535 },
          description: 'Specific TCP ports to probe (max 32; defaults to common service ports).',
        },
        includeDns: { type: 'boolean' },
        includeTls: { type: 'boolean' },
        tlsPort: { type: 'integer', minimum: 1, maximum: 65535 },
        timeoutMs: { type: 'integer', minimum: 250, maximum: 5000 },
      },
      required: ['host'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    hostPolicy: NETWORK_PROBE_POLICY,
  },
  {
    name: 'log_threat_hunt',
    description: 'Blue-team log forensics & threat hunter detecting SQLi, XSS, LFI, RCE, Log4Shell, SSRF metadata probes, and brute-force bursts with IoC extraction and MITRE ATT&CK tags.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative log file path to analyze.' },
        rawLog: { type: 'string', description: 'Inline log snippet when analyzing pasted log text directly.' },
        maxDetections: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    hostPolicy: READ_WORKSPACE_POLICY,
  },
  {
    name: 'detection_rule_forge',
    description: 'Purple-team detection rule forge generating Sigma (YAML), YARA, or non-destructive Nuclei verification templates, with optional workspace validation.',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['sigma', 'yara', 'nuclei-safe'] },
        title: { type: 'string', minLength: 1 },
        description: { type: 'string', minLength: 1 },
        severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        mitreTags: { type: 'array', items: { type: 'string' } },
        indicators: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
        logCategory: { type: 'string' },
        httpPath: { type: 'string' },
        testPath: { type: 'string', description: 'Optional workspace-relative file/folder to test indicators against.' },
      },
      required: ['format', 'title', 'description', 'indicators'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    hostPolicy: READ_WORKSPACE_POLICY,
  },
  {
    name: 'run_tactical_script',
    description: 'List, inspect source, export to .fluxagent/redkit/scripts/, or execute a built-in zero-dependency tactical security script.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'inspect', 'export', 'run'], description: 'Operation to perform.' },
        scriptId: {
          type: 'string',
          enum: GEEK_SCRIPTS.map(s => s.id),
          description: 'Required for inspect and run; optional for export (omit to export all 5 scripts).',
        },
        args: { type: 'array', items: { type: 'string' }, description: 'CLI arguments passed when action="run".' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 30000 },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    hostPolicy: SCRIPT_EXECUTE_POLICY,
  },
]

export function createRedkitServer(workspacePath: string): McpLocalServerDefinition {
  return {
    name: REDKIT_SERVER_NAME,
    instructions: 'FluxAgent Geek Mode (RedKit) tactical security toolbelt. Operate within authorized workspace/lab/target scope.',
    tools: REDKIT_TOOLS,
    handler: async (toolName, args, options) => {
      switch (toolName) {
        case 'arsenal_catalog': {
          const probeHost = args.probeHostBinaries !== false
          return {
            kernelModule: '@fluxos/geek',
            codename: 'RED_CHAT // REDKIT',
            tools: REDKIT_TOOLS.map(t => ({ name: `${REDKIT_SERVER_NAME}__${t.name}`, description: t.description })),
            tacticalScripts: GEEK_SCRIPTS,
            skills: GEEK_SKILL_SPECS.map(s => ({ id: s.id, command: s.command, description: s.description })),
            ...(probeHost ? { hostBinaries: detectHostSecurityBinaries() } : {}),
          }
        }
        case 'cyber_codec': {
          const steps: CodecStep[] = Array.isArray(args.pipeline) && args.pipeline.length
            ? (args.pipeline as CodecStep[])
            : args.operation
              ? [{ operation: args.operation as CodecOperation, ...(typeof args.key === 'string' ? { key: args.key } : {}) }]
              : [{ operation: 'entropy_analyze' }]
          return runCyberCodec(String(args.input ?? ''), steps)
        }
        case 'code_sec_scan': {
          return runCodeSecScan({
            workspacePath,
            target: typeof args.target === 'string' ? args.target : undefined,
            categories: Array.isArray(args.categories) ? (args.categories as RuleCategory[]) : undefined,
            minSeverity: typeof args.minSeverity === 'string' ? (args.minSeverity as FindingSeverity) : undefined,
            maxFiles: typeof args.maxFiles === 'number' ? args.maxFiles : undefined,
            maxFindings: typeof args.maxFindings === 'number' ? args.maxFindings : undefined,
          })
        }
        case 'http_security_audit': {
          return runHttpSecurityAudit({
            url: String(args.url),
            method: typeof args.method === 'string' ? (args.method as 'GET' | 'HEAD' | 'OPTIONS') : undefined,
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
            checkCorsOrigin: typeof args.checkCorsOrigin === 'boolean' ? args.checkCorsOrigin : undefined,
            signal: options?.signal,
          })
        }
        case 'recon_probe': {
          return runReconProbe({
            host: String(args.host),
            ports: Array.isArray(args.ports) ? (args.ports as number[]) : undefined,
            includeDns: typeof args.includeDns === 'boolean' ? args.includeDns : undefined,
            includeTls: typeof args.includeTls === 'boolean' ? args.includeTls : undefined,
            tlsPort: typeof args.tlsPort === 'number' ? args.tlsPort : undefined,
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
          })
        }
        case 'log_threat_hunt': {
          return runLogThreatHunt({
            workspacePath,
            path: typeof args.path === 'string' ? args.path : undefined,
            rawLog: typeof args.rawLog === 'string' ? args.rawLog : undefined,
            maxDetections: typeof args.maxDetections === 'number' ? args.maxDetections : undefined,
          })
        }
        case 'detection_rule_forge': {
          return runDetectionRuleForge({
            workspacePath,
            format: args.format as RuleFormat,
            title: String(args.title),
            description: String(args.description),
            severity: typeof args.severity === 'string' ? (args.severity as 'low' | 'medium' | 'high' | 'critical') : undefined,
            mitreTags: Array.isArray(args.mitreTags) ? (args.mitreTags as string[]) : undefined,
            indicators: args.indicators as string[],
            logCategory: typeof args.logCategory === 'string' ? args.logCategory : undefined,
            httpPath: typeof args.httpPath === 'string' ? args.httpPath : undefined,
            testPath: typeof args.testPath === 'string' ? args.testPath : undefined,
          })
        }
        case 'run_tactical_script': {
          const action = String(args.action)
          if (action === 'list') return { scripts: GEEK_SCRIPTS }
          if (action === 'export') {
            const exported = exportTacticalScriptsToWorkspace(workspacePath, typeof args.scriptId === 'string' ? args.scriptId : undefined)
            return { exportedCount: exported.length, files: exported }
          }
          const scriptId = typeof args.scriptId === 'string' ? args.scriptId : ''
          if (!scriptId) throw new Error(`"scriptId" is required when action="${action}"`)
          if (action === 'inspect') {
            const { entry, source } = getTacticalScriptSource(scriptId)
            return { script: entry, source }
          }
          return executeTacticalScript({
            scriptId,
            workspacePath,
            args: Array.isArray(args.args) ? (args.args as string[]) : undefined,
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
            signal: options?.signal,
          })
        }
        default:
          return { kind: 'local_tool_result', isError: true, content: `Unknown redkit tool: ${toolName}` }
      }
    },
  }
}
