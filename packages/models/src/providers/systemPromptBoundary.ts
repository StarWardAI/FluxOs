export const SYSTEM_STATIC_BOUNDARY = '\n<!-- FLUXOS_SYSTEM_STATIC_BOUNDARY -->\n'
const SYSTEM_BOUNDARY_STRIP_REGEX = /\n?<!--\s*FLUXOS_SYSTEM_STATIC_BOUNDARY\s*-->\n?/g

export function stripSystemStaticBoundary(text: string): string {
  if (!text || !text.includes('FLUXOS_SYSTEM_STATIC_BOUNDARY')) return text
  return text.replace(SYSTEM_BOUNDARY_STRIP_REGEX, '\n\n')
}

export function splitSystemStaticBoundary(text: string): [string] | [string, string] {
  if (!text || !text.includes('FLUXOS_SYSTEM_STATIC_BOUNDARY')) return [text]
  if (text.includes(SYSTEM_STATIC_BOUNDARY)) {
    const boundaryIndex = text.indexOf(SYSTEM_STATIC_BOUNDARY)
    const staticPart = text.slice(0, boundaryIndex)
    const dynamicPart = stripSystemStaticBoundary(text.slice(boundaryIndex + SYSTEM_STATIC_BOUNDARY.length))
    if (staticPart.trim() && dynamicPart.trim()) return [staticPart, dynamicPart]
    const merged = [staticPart, dynamicPart].filter(part => part.trim()).join('\n\n')
    return [merged]
  }
  const match = text.match(/\n?<!--\s*FLUXOS_SYSTEM_STATIC_BOUNDARY\s*-->\n?/)
  if (match && match.index !== undefined) {
    const staticPart = text.slice(0, match.index)
    const dynamicPart = stripSystemStaticBoundary(text.slice(match.index + match[0].length))
    if (staticPart.trim() && dynamicPart.trim()) return [staticPart, dynamicPart]
    const merged = [staticPart, dynamicPart].filter(part => part.trim()).join('\n\n')
    return [merged]
  }
  return [text]
}
