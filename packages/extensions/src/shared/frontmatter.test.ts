import { describe, expect, it } from 'vitest'
import { parseFrontmatter } from './frontmatter'

describe('parseFrontmatter', () => {
  it('returns empty metadata and original body when no frontmatter is present', () => {
    const input = '# Heading\n\nJust markdown body.'
    expect(parseFrontmatter(input)).toEqual({ meta: {}, body: input })
  })

  it('parses quoted strings, unquoted values containing colons, comments, booleans, numbers, arrays, and objects', () => {
    const input = [
      '---',
      '# Top-level comment',
      'name: code-reviewer',
      'description: Review PRs: check correctness & style # trailing comment',
      'homepage: https://example.com:8443/docs#section',
      'quotedDouble: "Hello: \\"world\\" # not a comment"',
      "quotedSingle: 'It''s a # literal: value'",
      'enabled: true',
      'strict: false',
      'maxTurns: 12',
      'temperature: 0.25',
      'emptyNull: null',
      'tools: [read_file, "search_content", \'list_directory\']',
      'skills:',
      '  - git-review # inline comment',
      '  - "security:audit"',
      'requiredToolCalls: {"read_file": 1, "search_content": 2}',
      '---',
      'System prompt body here.',
    ].join('\n')

    const parsed = parseFrontmatter(input)
    expect(parsed.body).toBe('System prompt body here.')
    expect(parsed.meta).toEqual({
      name: 'code-reviewer',
      description: 'Review PRs: check correctness & style',
      homepage: 'https://example.com:8443/docs#section',
      quotedDouble: 'Hello: "world" # not a comment',
      quotedSingle: "It's a # literal: value",
      enabled: true,
      strict: false,
      maxTurns: 12,
      temperature: 0.25,
      emptyNull: null,
      tools: ['read_file', 'search_content', 'list_directory'],
      skills: ['git-review', 'security:audit'],
      requiredToolCalls: { read_file: 1, search_content: 2 },
    })
  })

  it('supports CRLF line endings and empty frontmatter blocks', () => {
    const parsed = parseFrontmatter('---\r\n---\r\nBody text\r\n')
    expect(parsed).toEqual({ meta: {}, body: 'Body text\n' })
  })

  it('throws on malformed lines instead of silently swallowing them', () => {
    expect(() => parseFrontmatter('---\nnot a valid key value line\n---\nBody')).toThrow(/Malformed frontmatter line 2/)
    expect(() => parseFrontmatter('---\n- orphan_item\n---\nBody')).toThrow(/Unexpected list item/)
    expect(() => parseFrontmatter('---\nname: "unterminated\n---\nBody')).toThrow(/Unterminated quoted string/)
    expect(() => parseFrontmatter('---\ntools: [a, b\n---\nBody')).toThrow(/Unterminated inline array/)
    expect(() => parseFrontmatter('---\nrequiredToolCalls: {bad}\n---\nBody')).toThrow(/Invalid inline object/)
    expect(() => parseFrontmatter('---\nname: missing_closing\nBody')).toThrow(/Unterminated YAML frontmatter/)
  })
})
