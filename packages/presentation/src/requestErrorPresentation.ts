function sanitizeProviderMessage(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|ant)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, '[redacted]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, '[redacted]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[redacted]')
    .replace(/([?&](?:api[_-]?key|key|token|access_token|secret)=)[^&\s"']+/gi, '$1[redacted]')
    .replace(/(["']?(?:api[_-]?key|authorization|token|secret)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[redacted]')
    .replace(/(?:https?|wss?):\/\/[^\s—–]+/gi, '[upstream]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320)
}

function decodeJsonString(value: string): string {
  try {
    return JSON.parse(`"${value}"`) as string
  } catch {
    return value
  }
}

export function extractProviderErrorDetail(error: string): string | undefined {
  const explicit = error.match(/(?:^|\n)(?:Upstream response:|上游返回：)\s*(.+)$/i)?.[1]
  if (explicit) return sanitizeProviderMessage(explicit) || undefined

  const messages = [...error.matchAll(/["']message["']\s*:\s*"((?:\\.|[^"\\])*)"/gi)]
    .map(match => sanitizeProviderMessage(decodeJsonString(match[1] || '')))
    .filter(Boolean)
  if (messages.length) return [...new Set(messages)][0]
  const scalarError = error.match(/["']error["']\s*:\s*"((?:\\.|[^"\\])*)"/i)?.[1]
  if (scalarError) return sanitizeProviderMessage(decodeJsonString(scalarError)) || undefined

  const lines = error.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  for (const line of lines) {
    const response = line
      .replace(/^\d+\.\s*/, '')
      .replace(/^.*?\bHTTP\s+\d{3}\s*:\s*/i, '')
      .trim()
    if (!response || response === line || /^[{[]/.test(response)) continue
    const detail = sanitizeProviderMessage(response)
    if (detail && !/^all compatible model protocols failed/i.test(detail)) return detail
  }
  const fallback = lines.find(line => (
    !/^(?:request error|all compatible model protocols failed:?)/i.test(line)
    && !/^[\u3400-\u9fff]/.test(line)
  ))
  if (fallback) {
    const detail = sanitizeProviderMessage(fallback.replace(/^(?:Provider response:|模型服务返回：)\s*/i, ''))
    if (detail) return detail
  }
  return undefined
}

export function presentRequestError(error: string): string {
  const detail = extractProviderErrorDetail(error)
  const message = requestErrorSummary(error)
  return detail ? `${message}\nUpstream response: ${detail}` : message
}

export function requestErrorSummary(error: string): string {
  const normalized = error.toLowerCase()
  if (/unknown variant [`'"]?image_url|image_url.*expected [`'"]?text|image (?:input|content).*(?:not supported|unsupported)|vision.*(?:not supported|unsupported)/.test(normalized)) {
    return 'The active model does not support image input. Switch to a vision-capable model or continue with text-only context.'
  }
  if (/\bhttp\s+402\b|"(?:code|type|error)"\s*:\s*"insufficient_(?:quota|credits?|balance)"/.test(normalized)) {
    return 'The configured model API rejected the request due to billing or quota limits. Check the provider account status.'
  }
  if (/\b(401|403)\b|invalid[_ -]?api[_ -]?key|authentication|unauthorized|forbidden|认证失败|密钥无效/.test(normalized)) {
    return 'Model provider authentication failed. Check your API credentials and retry.'
  }
  if (/\b429\b|rate[_ -]?limit|too many requests|请求过于频繁/.test(normalized)) {
    return 'Model provider rate limit exceeded. Please retry shortly.'
  }
  if (/timed? out|timeout|超时/.test(normalized)) {
    return 'Model provider request timed out. Please retry.'
  }
  if (/\b(500|502|503|504)\b|service unavailable|temporarily unavailable|服务不可用/.test(normalized)) {
    return 'Model provider is temporarily unavailable. Please retry shortly.'
  }
  if (/stop_reason:\s*refusal|finish_reason:\s*(?:refusal|content_filter|content_filtered|safety|sensitive|moderation|blocked)|model refused|content[_ -]?filter(?:ed)?|安全策略拦截/.test(normalized)) {
    return 'The model or upstream gateway refused the request under its safety policy. Switch models or adjust the request and retry.'
  }
  if (/\b0\s+output\s+tokens\b|empty\s+0-token\s+response|returned\s+an\s+empty\s+response/.test(normalized)) {
    return 'The model returned empty responses (0 output tokens). Switch models/connections or disable reasoning and retry.'
  }
  if (/context.*(?:length|limit)|prompt.*too long|上下文.*超/.test(normalized)) {
    return 'The conversation exceeds the model context limit. Compact the conversation or start a new one.'
  }
  if (/model.*(?:not found|not available|does not exist|not supported)|model_not_found/.test(normalized)) {
    return 'The selected model is currently unavailable. Switch models and retry.'
  }
  if (/stream[_ -]?(read[_ -]?)?error|econnreset|fetch failed|socket|network|connection|连接中断/.test(normalized)) {
    return 'Connection to the model provider was interrupted. Please retry.'
  }
  return 'The model provider failed to complete the request. Please retry.'
}
