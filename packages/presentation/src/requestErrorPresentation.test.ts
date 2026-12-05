import { describe, expect, it } from 'vitest'
import { extractProviderErrorDetail, presentRequestError } from './requestErrorPresentation'

describe('request error presentation', () => {
  it('attributes a rejected request to the configured API and preserves its reason', () => {
    expect(presentRequestError('HTTP 402: {"error":{"message":"insufficient balance","code":"insufficient_quota"}}'))
      .toBe('The configured model API rejected the request due to billing or quota limits. Check the provider account status.\nUpstream response: insufficient balance')
  })

  it('does not infer a balance problem from unrelated billing or load-balancer errors', () => {
    expect(presentRequestError('HTTP 502: load balancer connection failed')).toContain('temporarily unavailable')
    expect(presentRequestError('HTTP 503: billing endpoint unavailable')).toContain('temporarily unavailable')
    expect(presentRequestError('HTTP 429: quota exceeded')).toContain('rate limit exceeded')
  })

  it('distinguishes authentication, throttling, and service availability', () => {
    expect(presentRequestError('HTTP 401: invalid_api_key')).toBe('Model provider authentication failed. Check your API credentials and retry.\nUpstream response: invalid_api_key')
    expect(presentRequestError('HTTP 429: rate_limit_exceeded')).toBe('Model provider rate limit exceeded. Please retry shortly.\nUpstream response: rate_limit_exceeded')
    expect(presentRequestError('HTTP 503: upstream unavailable')).toBe('Model provider is temporarily unavailable. Please retry shortly.\nUpstream response: upstream unavailable')
  })

  it('keeps the actionable provider message while redacting credentials', () => {
    expect(presentRequestError('HTTP 400: bad request for sk-secretvalue123456'))
      .toBe('The model provider failed to complete the request. Please retry.\nUpstream response: bad request for [redacted]')
    const multiSecret = presentRequestError('HTTP 400: failed with AIzaSyA123456789012345678901234 and ghp_1234567890abcdef123456 at wss://user:pass@gateway.example/ws?api_key=leak123')
    expect(multiSecret).not.toContain('AIzaSyA')
    expect(multiSecret).not.toContain('ghp_1234')
    expect(multiSecret).not.toContain('leak123')
    expect(multiSecret).not.toContain('user:pass')
  })

  it('explains stream disconnections without exposing transport codes', () => {
    expect(presentRequestError('stream_read_error')).toBe('Connection to the model provider was interrupted. Please retry.\nUpstream response: stream_read_error')
  })

  it('turns a text-only image rejection into a useful model capability action', () => {
    expect(presentRequestError('Failed to deserialize the JSON body into the target type: messages[16]: unknown variant `image_url`, expected `text`'))
      .toBe('The active model does not support image input. Switch to a vision-capable model or continue with text-only context.\nUpstream response: Failed to deserialize the JSON body into the target type: messages[16]: unknown variant `image_url`, expected `text`')
  })

  it('extracts one real upstream reason from protocol fallbacks', () => {
    const raw = `Request Error\nAll compatible model protocols failed:\n1. OpenAI Responses https://api.example.com/v1/responses — HTTP 404: {"error":{"code":"model_not_found","message":"Model \\"gpt-6-astra\\" is not supported by this account"}}\n2. Chat Completions https://api.example.com/v1/chat/completions — HTTP 404: {"error":{"message":"Model \\"gpt-6-astra\\" is not supported by this account"}}`
    expect(extractProviderErrorDetail(raw)).toBe('Model "gpt-6-astra" is not supported by this account')
    expect(presentRequestError(raw)).toBe('The selected model is currently unavailable. Switch models and retry.\nUpstream response: Model "gpt-6-astra" is not supported by this account')
  })

  it('explains safety refusals and silent 0-token gateway responses', () => {
    expect(presentRequestError('Model refused or filtered the request (stop_reason: refusal)'))
      .toContain('safety policy')
    expect(presentRequestError('All compatible model protocols failed:\n  1. OpenAI Chat Completions https://api.example.com/v1/chat/completions — stream error: Model refused or filtered the request (finish_reason: refusal)'))
      .toContain('safety policy')
    expect(presentRequestError('Model "claude-opus-5-5" returned 0 output tokens across 2 attempts (empty 0-token response)'))
      .toContain('empty responses (0 output tokens)')
  })
})
