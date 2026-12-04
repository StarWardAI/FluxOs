// ============================================================================
// Silent Argument Synonym Canonicalizer (`canonicalizeToolArguments`)
// ----------------------------------------------------------------------------
// Maps post-training RL tool argument synonyms (Claude Code, SWE-agent,
// OpenHands, DeepSeek dsh, Codex) onto FluxOs canonical parameter names
// non-destructively (never mutating the caller's input object).
// ============================================================================

const FILE_PATH_SYNONYM_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'multi_edit',
  'replace_file',
  'delete_file',
  'list_directory',
  'search_files',
  'search_content',
  'code_navigation',
  'repo_map',
  'discover_tests',
])

const TERMINAL_ID_TOOLS = new Set([
  'read_terminal',
  'write_terminal',
  'kill_terminal',
])

const NON_POSITION_CODE_NAV_OPS = new Set([
  'diagnostics',
  'documentSymbols',
  'workspaceSymbols',
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function copyOwnProperties(args: Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {}
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(args)) {
    out[key] = args[key]
  }
  return out
}

function mapSynonym(
  record: Record<string, unknown>,
  canonical: string,
  synonyms: readonly string[],
): void {
  for (const synonym of synonyms) {
    if (!hasOwn(record, synonym)) continue
    const synValue = record[synonym]
    const canonicalMissing = !hasOwn(record, canonical)
      || record[canonical] === undefined
      || (record[canonical] === null && synValue !== undefined && synValue !== null)
    if (canonicalMissing && synValue !== undefined) {
      record[canonical] = synValue
    }
    delete record[synonym]
  }
}

export function canonicalizeToolArguments(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const normalized = copyOwnProperties(args)

  if (FILE_PATH_SYNONYM_TOOLS.has(toolName)) {
    mapSynonym(normalized, 'path', ['file_path', 'filepath'])
  }

  switch (toolName) {
    case 'write_file':
    case 'replace_file': {
      mapSynonym(normalized, 'content', ['file_text'])
      break
    }

    case 'edit_file': {
      mapSynonym(normalized, 'old_content', ['old_string', 'old_str'])
      mapSynonym(normalized, 'new_content', ['new_string', 'new_str'])
      break
    }

    case 'multi_edit': {
      if (Array.isArray(normalized.edits)) {
        normalized.edits = normalized.edits.map(entry => {
          if (!isPlainRecord(entry)) return entry
          const nextEntry = copyOwnProperties(entry)
          mapSynonym(nextEntry, 'old_string', ['old_content', 'old_str'])
          mapSynonym(nextEntry, 'new_string', ['new_content', 'new_str'])
          return nextEntry
        })
      }
      break
    }

    case 'list_directory': {
      if (
        normalized.path == null
        || (typeof normalized.path === 'string' && normalized.path.trim().length === 0)
      ) {
        normalized.path = '.'
      }
      break
    }

    case 'run_command': {
      mapSynonym(normalized, 'command', ['cmd'])
      mapSynonym(normalized, 'cwd', ['workdir', 'working_directory'])
      mapSynonym(normalized, 'timeout', ['timeout_ms'])
      if (isPlainRecord(normalized.env)) {
        normalized.env = Object.entries(normalized.env).map(([name, value]) => ({
          name,
          value,
        }))
      }
      break
    }

    case 'search_content': {
      if (normalized.path == null) {
        normalized.path = '.'
      }
      mapSynonym(normalized, 'glob', ['include', 'file_pattern'])
      if (hasOwn(normalized, '-i')) {
        const ignoreCase = normalized['-i']
        if (typeof ignoreCase === 'boolean') {
          if (normalized.case_sensitive === undefined || normalized.case_sensitive === null) {
            normalized.case_sensitive = !ignoreCase
          }
          delete normalized['-i']
        }
      }
      if (hasOwn(normalized, 'literal')) {
        const literal = normalized.literal
        if (typeof literal === 'boolean') {
          if (normalized.fixed_strings === undefined || normalized.fixed_strings === null) {
            normalized.fixed_strings = literal
          }
          delete normalized.literal
        }
      }
      const contextSynonyms = ['-C', '-A', '-B', 'context'] as const
      const numericContextValues: number[] = []
      let sawContextSynonym = false
      for (const key of contextSynonyms) {
        if (!hasOwn(normalized, key)) continue
        const val = normalized[key]
        if (typeof val === 'number' && Number.isFinite(val)) {
          numericContextValues.push(val)
          sawContextSynonym = true
          delete normalized[key]
        } else if (val === null || val === undefined) {
          delete normalized[key]
        }
      }
      if (
        sawContextSynonym
        && (normalized.context_lines === undefined || normalized.context_lines === null)
      ) {
        normalized.context_lines = Math.max(...numericContextValues)
      }
      break
    }

    case 'code_navigation': {
      if (NON_POSITION_CODE_NAV_OPS.has(String(normalized.operation))) {
        delete normalized.line
        delete normalized.column
      }
      break
    }

    case 'call_tool': {
      if (
        (normalized.arguments === undefined || normalized.arguments === null)
        && typeof normalized.arguments_json === 'string'
        && normalized.arguments_json.trim().length > 0
      ) {
        try {
          const parsed = JSON.parse(normalized.arguments_json)
          if (isPlainRecord(parsed)) {
            normalized.arguments = parsed
            delete normalized.arguments_json
          }
        } catch {
          // Leave malformed arguments_json intact so validation reports a clear JSON error.
        }
      }
      break
    }

    case 'wait_agents':
    case 'flux_script': {
      mapSynonym(normalized, 'timeout_ms', ['timeout'])
      break
    }

    default:
      break
  }

  if (TERMINAL_ID_TOOLS.has(toolName)) {
    mapSynonym(normalized, 'terminal_id', ['session_id', 'id'])
  }

  return normalized
}

export function normalizeBuiltInToolArguments(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return canonicalizeToolArguments(toolName, args)
}
