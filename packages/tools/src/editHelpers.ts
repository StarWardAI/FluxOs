// ============================================================================
// Edit helpers for edit_file and multi_edit tool dispatch.
// ----------------------------------------------------------------------------
// read_file emits cat -n style line-number prefixes ("    42\u2192content").
// The model is told to strip those prefixes when copying text into edit args.
// We defensively strip them again here so a stray prefix never breaks an
// otherwise-valid edit.
// ============================================================================

const LINE_NUMBER_ARROW = '\u2192'
const LINE_NUMBER_PREFIX_RE = new RegExp(`^[ \\t]*\\d+${LINE_NUMBER_ARROW}`)

/**
 * Defensively strip cat -n style line-number prefixes from a string.
 *
 * Behavior:
 *  - If the input does not contain the line-number arrow, return unchanged.
 *  - If any non-empty line lacks the prefix, return unchanged. This keeps
 *    legitimate arrows in source code from being garbled.
 *  - Otherwise, strip the prefix from every line.
 *  - Non-string inputs are rejected; they must never become an empty deletion.
 */
export function stripLineNumberPrefix(value: string): string {
  if (typeof value !== 'string') throw new TypeError('Edit content must be a string')
  if (!value) return value
  if (!value.includes(LINE_NUMBER_ARROW)) return value
  const lines = value.split('\n')
  const nonEmpty = lines.filter(l => l.trim().length > 0)
  if (nonEmpty.length === 0) return value
  if (!nonEmpty.every(l => LINE_NUMBER_PREFIX_RE.test(l))) return value
  return lines.map(l => l.replace(LINE_NUMBER_PREFIX_RE, '')).join('\n')
}

export type EditStepResult =
  | { content: string; replacements: number }
  | { error: string }

/**
 * Apply a single targeted edit to a source string.
 *
 *  - oldContent must be non-empty and must differ from newContent.
 *  - When replaceAll is false, oldContent must occur exactly once.
 *  - When replaceAll is true, every occurrence is replaced and counted.
 */
export function applyEdit(
  source: string,
  oldContent: string,
  newContent: string,
  replaceAll: boolean,
  pathLabel: string,
): EditStepResult {
  if (typeof oldContent !== 'string' || oldContent.length === 0) {
    return { error: `old_string cannot be empty (${pathLabel})` }
  }
  if (typeof newContent !== 'string') {
    return { error: `new_string must be a string (${pathLabel})` }
  }
  // Numbered reads show LF. Preserve a uniform CRLF source for edits copied
  // from that view, while leaving explicitly supplied CR characters literal.
  if (!oldContent.includes('\r') && !newContent.includes('\r')
      && source.includes('\r\n') && !/(?<!\r)\n|\r(?!\n)/.test(source)) {
    oldContent = oldContent.replace(/\n/g, '\r\n')
    newContent = newContent.replace(/\n/g, '\r\n')
  }
  if (oldContent === newContent) {
    return { error: `old_string and new_string are identical - no-op edit not allowed (${pathLabel})` }
  }
  const firstMatch = source.indexOf(oldContent)
  if (firstMatch < 0) {
    return { error: `old_string not found in ${pathLabel}. Match must be exact (indentation + whitespace).` }
  }
  if (!replaceAll) {
    const secondMatch = source.indexOf(oldContent, firstMatch + 1)
    if (secondMatch >= 0) {
      let overlappingCount = 0
      let cursor = 0
      while ((cursor = source.indexOf(oldContent, cursor)) !== -1) {
        overlappingCount += 1
        cursor += 1
      }
      return {
        error: `found ${overlappingCount} occurrences of old_string in ${pathLabel}. Either add more surrounding context to make the match unique, or pass replace_all=true.`,
      }
    }
    // Replacement text is literal source code. The string overload expands
    // $&, $$, $` and $' even when the search value is not a RegExp.
    return { content: source.replace(oldContent, () => newContent), replacements: 1 }
  }
  const occurrenceCount = source.split(oldContent).length - 1
  return { content: source.split(oldContent).join(newContent), replacements: occurrenceCount }
}
