import type { McpToolInfo } from './types'

const TOKEN_PATTERN = /\p{Script=Han}|(?:(?![_\p{Script=Han}])[\p{L}\p{N}])+/gu

function normalizeText(text: string): string {
  return text.normalize('NFKC').toLowerCase()
}

function tokenize(text: string): Set<string> {
  const expanded = text
    .normalize('NFKC')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
  const out = new Set<string>()
  for (const match of expanded.matchAll(TOKEN_PATTERN)) {
    if (match[0]) out.add(match[0])
  }
  return out
}

export function searchMcpTools(tools: readonly McpToolInfo[], query: string, limit = 8): McpToolInfo[] {
  const queryTerms = [...tokenize(query)]
  if (queryTerms.length === 0) return []
  const normalizedQuery = normalizeText(query).trim()
  const cap = Number.isFinite(limit) ? Math.max(1, Math.min(20, Math.floor(limit))) : 8

  const documents = tools.map(tool => {
    const nameRaw = `${tool.serverName} ${tool.name}`
    const schemaProps = tool.inputSchema && typeof tool.inputSchema.properties === 'object' && tool.inputSchema.properties !== null
      ? Object.keys(tool.inputSchema.properties as Record<string, unknown>).join(' ')
      : ''
    const descRaw = [tool.description, tool.instructions, schemaProps].filter(Boolean).join(' ')
    return {
      tool,
      nameText: normalizeText(nameRaw),
      descText: normalizeText(descRaw),
      nameTokens: tokenize(nameRaw),
      descTokens: tokenize(descRaw),
    }
  })

  const weights = new Map(queryTerms.map(term => {
    const allowSubstring = term.length >= 2
    const frequency = documents.filter(doc => (
      doc.nameTokens.has(term)
      || doc.descTokens.has(term)
      || (allowSubstring && (doc.nameText.includes(term) || doc.descText.includes(term)))
    )).length
    return [term, Math.log(1 + (documents.length + 0.5) / (frequency + 0.5))]
  }))

  return documents.map(doc => {
    let score = 0
    for (const term of queryTerms) {
      const idf = weights.get(term)!
      const allowSubstring = term.length >= 2
      const termScore = doc.nameTokens.has(term)
        ? 3
        : allowSubstring && doc.nameText.includes(term)
          ? 1.5
          : doc.descTokens.has(term)
            ? 1
            : allowSubstring && doc.descText.includes(term)
              ? 0.5
              : 0
      score += termScore * idf
    }
    if (normalizedQuery.length >= 2 && score > 0) {
      if (doc.nameText.includes(normalizedQuery)) score += 2
      else if (doc.descText.includes(normalizedQuery)) score += 0.5
    }
    return { tool: doc.tool, score }
  }).filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || (a.tool.name < b.tool.name ? -1 : a.tool.name > b.tool.name ? 1 : 0))
    .slice(0, cap)
    .map(entry => entry.tool)
}
