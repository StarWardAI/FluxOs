import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  })
}

describe('model discovery', () => {
  let configDir: string

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'fluxagent-models-'))
    vi.stubEnv('FLUXAGENT_CONFIG_DIR', configDir)
    vi.resetModules()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(configDir, { recursive: true, force: true })
  })

  it('preserves explicit custom Responses capability without inferring it from ordinary tools', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ data: [
      { id: 'enabled', capabilities: { tools: true, responses_custom_tools: true } },
      { id: 'disabled', capabilities: { tools: true, responses_custom_tools: false } },
      { id: 'unknown', capabilities: { tools: true } },
    ] })))
    const { discoverModelPresets } = await import('./modelDiscovery')
    const { createEmptyConfig } = await import('./config')
    const result = await discoverModelPresets({ ...createEmptyConfig(), provider: 'custom', apiKey: 'fixture', baseUrl: 'https://gateway.example/v1', model: 'enabled' })
    expect(result.models.find(model => model.model === 'enabled')?.capabilities?.responsesCustomTools).toBe(true)
    expect(result.models.find(model => model.model === 'disabled')?.capabilities?.responsesCustomTools).toBe(false)
    expect(result.models.find(model => model.model === 'unknown')?.capabilities?.responsesCustomTools).toBeUndefined()
  })

  it('uses rich gateway metadata and caches it per API profile', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      data: [{
        id: 'moonshotai/kimi-k3',
        name: 'Kimi K3',
        context_length: 1_048_576,
        top_provider: { max_completion_tokens: 131_072 },
        architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
      supported_parameters: ['tools', 'reasoning_effort', 'response_format'],
        reasoning: { supported_efforts: ['max'], default_effort: 'max', default_enabled: true, mandatory: true },
      }],
    }))
    vi.stubGlobal('fetch', fetchMock)
    const { discoverModelPresets } = await import('./modelDiscovery')
    const { createEmptyConfig } = await import('./config')
    const config = {
      ...createEmptyConfig(),
      provider: 'openrouter' as const,
      apiKey: 'secret-key',
      baseUrl: 'https://openrouter.example/api/v1',
      model: 'moonshotai/kimi-k3',
    }

    const first = await discoverModelPresets(config)
    const second = await discoverModelPresets(config)
    await discoverModelPresets({ ...config, apiKey: 'different-key' })
    const model = first.models[0]

    expect(first.source).toBe('network')
    expect(second.source).toBe('cache')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][0]).toBe('https://openrouter.example/api/v1/models')
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer secret-key' })
    expect(model.contextWindow).toBe(1_048_576)
    expect(model.maxOutputTokens).toBe(131_072)
    expect(model.capabilities).toMatchObject({ tools: true, vision: true, reasoning: true })
    expect(model.capabilities?.reasoningEfforts).toEqual(['max'])
    expect(model.capabilities).toMatchObject({
      reasoningDefaultEffort: 'max',
      reasoningDefaultEnabled: true,
      reasoningMandatory: true,
    })
  })

  it('returns a local model list without waiting for the network', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: [{ id: 'network-only' }] }))
    vi.stubGlobal('fetch', fetchMock)
    const { discoverModelPresets } = await import('./modelDiscovery')
    const { createEmptyConfig } = await import('./config')
    const result = await discoverModelPresets({
      ...createEmptyConfig(),
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-5.6-sol',
    }, { cacheOnly: true })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.source).toBe('fallback')
    expect(result.models.some(model => model.model === 'gpt-5.6-sol')).toBe(true)
  })

  it('enriches sparse OpenAI model rows from models.dev', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === 'https://models.dev/api.json') {
        return jsonResponse({
          example: {
            models: {
              'custom-chat': {
                id: 'custom-chat',
                reasoning: true,
                tool_call: true,
                modalities: { input: ['text', 'image'], output: ['text'] },
                limit: { context: 262_144, output: 32_768 },
              },
            },
          },
        })
      }
      return jsonResponse({ data: [{ id: 'example/custom-chat', owned_by: 'example' }] })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { discoverModelPresets } = await import('./modelDiscovery')
    const { createEmptyConfig } = await import('./config')
    const result = await discoverModelPresets({
      ...createEmptyConfig(),
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.com/v1',
      model: 'example/custom-chat',
    })

    expect(result.models[0]).toMatchObject({
      model: 'example/custom-chat',
      contextWindow: 262_144,
      maxOutputTokens: 32_768,
      metadataSources: ['api', 'models.dev'],
    })
    expect(result.models[0].capabilities).toMatchObject({ tools: true, vision: true, reasoning: true })
  })

  it('falls back to 200K without presenting it as API metadata', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === 'https://models.dev/api.json') return jsonResponse({}, 401)
      return jsonResponse({ data: [{ id: 'unknown-chat', max_output_tokens: 8192 }] })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { discoverModelPresets } = await import('./modelDiscovery')
    const { createEmptyConfig } = await import('./config')
    const result = await discoverModelPresets({
      ...createEmptyConfig(),
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: 'https://api.unknown.test/v1',
      model: 'unknown-chat',
    })

    expect(result.models[0].contextWindow).toBe(200_000)
    expect(result.models[0].metadataSources).toContain('default')
    expect(result.models[0].maxTokens).toBe(8192)
  })

  it('does not retry authentication failures', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: 'unauthorized' }, 401))
    vi.stubGlobal('fetch', fetchMock)
    const { discoverModelPresets } = await import('./modelDiscovery')
    const { createEmptyConfig } = await import('./config')
    const result = await discoverModelPresets({
      ...createEmptyConfig(),
      provider: 'openai',
      apiKey: 'bad-key',
      baseUrl: 'https://auth-failure.test/v1',
      model: 'gpt-5.6',
    }, { force: true })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.source).toBe('fallback')
    expect(result.error).toContain('401')
  })

  it('parses DeepSeek /models top-level effort.supported_levels and modalities', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      data: [{
        id: 'deepseek-flash',
        name: 'DeepSeek-V4.1-Flash',
        context_window: 1_048_576,
        max_output_tokens: 393_216,
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        effort: {
          supported_levels: ['low', 'high', 'max'],
          default_level: 'high',
        },
      }],
    }))
    vi.stubGlobal('fetch', fetchMock)
    const { discoverModelPresets } = await import('./modelDiscovery')
    const { createEmptyConfig } = await import('./config')
    const result = await discoverModelPresets({
      ...createEmptyConfig(),
      provider: 'custom',
      apiKey: 'sk-deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
    })

    expect(result.models[0]).toMatchObject({
      model: 'deepseek-flash',
      contextWindow: 1_048_576,
      maxTokens: 256_000,
      maxOutputTokens: 393_216,
      reasoning: { enabled: true, effort: 'high' },
    })
    expect(result.models[0].capabilities).toMatchObject({
      vision: true,
      reasoning: true,
      reasoningEfforts: ['low', 'high', 'max'],
      reasoningDefaultEffort: 'high',
    })
  })

  it('infers tools: true from DeepSeek api_capabilities.anthropic_messages.tool_update and uses 65,536 stranger default without static version regexes when models.dev is offline (SPEC-23)', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === 'https://models.dev/api.json') return jsonResponse({}, 404)
      return jsonResponse({
        data: [
          {
            id: 'deepseek-v4-pro',
            api_capabilities: {
              anthropic_messages: {
                system_prompt_update: true,
                tool_update: true,
              },
            },
          },
          { id: 'acme-stranger-next' },
        ],
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { discoverModelPresets } = await import('./modelDiscovery')
    const { createEmptyConfig } = await import('./config')
    const result = await discoverModelPresets({
      ...createEmptyConfig(),
      provider: 'custom',
      apiKey: 'sk-relay',
      baseUrl: 'https://relay.example/v1',
      model: 'deepseek-v4-pro',
    })

    const ds = result.models.find(item => item.model === 'deepseek-v4-pro')!
    expect(ds).toMatchObject({
      contextWindow: 200_000,
      maxTokens: 65_536,
    })
    expect(ds.maxOutputTokens).toBeUndefined()
    expect(ds.capabilities).toEqual({ tools: true })

    const stranger = result.models.find(item => item.model === 'acme-stranger-next')!
    expect(stranger).toMatchObject({
      contextWindow: 200_000,
      maxTokens: 65_536,
    })
    expect(stranger.maxOutputTokens).toBeUndefined()
    expect(stranger.metadataSources).toContain('default')
    expect(stranger.capabilities).toEqual({})
  })

  it('extracts MIME modalities, temperatureSupported, interleavedReasoningField, v2 reasoning capabilities, and relay date/tag aliases from models.dev — including on 404 /v1/models and omitted configured models (SPEC-23)', async () => {
    const modelsDevPayload = {
      anthropic: {
        models: {
          'claude-opus-5-5': {
            id: 'claude-opus-5-5',
            temperature: false,
            tool_call: true,
            modalities: {
              input: ['text', 'image/png', 'image/jpeg', 'application/pdf'],
              output: ['text'],
            },
            capabilities: {
              reasoning: {
                supported: true,
                toggle: true,
                effort: ['low', 'medium', 'high', 'max'],
                default: 'high',
                budget: false,
              },
            },
            limit: { context: 1_000_000, output: 128_000 },
          },
          'claude-3-7-sonnet': {
            id: 'claude-3-7-sonnet',
            tool_call: true,
            capabilities: {
              reasoning: {
                supported: true,
                toggle: true,
                budget: { min: 1_024, max: 64_000 },
              },
            },
            limit: { context: 200_000, output: 64_000 },
          },
        },
      },
      zhipuai: {
        models: {
          'glm-5.3': {
            id: 'glm-5.3',
            reasoning: true,
            reasoning_options: [
              { type: 'toggle' },
              { type: 'effort', values: ['low', 'high', 'max'] },
            ],
            interleaved: { field: 'reasoning_content' },
            tool_call: true,
            modalities: { input: ['text', 'image/png'], output: ['text'] },
            limit: { context: 1_000_000, output: 131_072 },
          },
        },
      },
      deepseek: {
        models: {
          'deepseek-v4-pro': {
            id: 'deepseek-v4-pro',
            reasoning: true,
            reasoning_options: [
              { type: 'toggle' },
              { type: 'effort', values: ['low', 'high', 'max'] },
            ],
            interleaved: { field: 'reasoning_content' },
            tool_call: true,
            limit: { context: 1_000_000, output: 393_216 },
          },
        },
      },
    }

    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url)
      if (target === 'https://models.dev/api.json') {
        return jsonResponse(modelsDevPayload, 200, { etag: 'W/"models-v1"' })
      }
      if (target === 'https://no-models-route.relay/v1/models') {
        return jsonResponse({ error: 'Not Found' }, 404)
      }
      return jsonResponse({
        data: [
          { id: 'pro/deepseek-v4-pro-0813' },
          { id: '[VIP] glm-5.3-latest' },
          { id: 'claude-3-7-sonnet-20250219' },
        ],
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { discoverModelPresets } = await import('./modelDiscovery')
    const { createEmptyConfig } = await import('./config')

    // 1. /v1/models returns 200 with relay-aliased IDs, while config.model (claude-opus-5-5-20260922) is omitted from rows
    const listedResult = await discoverModelPresets({
      ...createEmptyConfig(),
      provider: 'custom',
      apiKey: 'sk-relay',
      baseUrl: 'https://listed.relay/v1',
      model: 'claude-opus-5-5-20260922',
    })

    const configuredOpus = listedResult.models.find(m => m.model === 'claude-opus-5-5-20260922')!
    expect(configuredOpus).toMatchObject({
      availability: 'configured',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      maxTokens: 128_000,
      metadataSources: ['models.dev'],
    })
    expect(configuredOpus.capabilities).toMatchObject({
      tools: true,
      vision: true,
      inputModalities: ['text', 'image', 'pdf'],
      temperatureSupported: false,
      reasoning: true,
      reasoningToggle: true,
      reasoningEfforts: ['low', 'medium', 'high', 'max'],
      reasoningDefaultEffort: 'high',
    })

    const aliasedDeepSeek = listedResult.models.find(m => m.model === 'pro/deepseek-v4-pro-0813')!
    expect(aliasedDeepSeek).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 393_216,
      maxTokens: 256_000,
    })
    expect(aliasedDeepSeek.capabilities?.interleavedReasoningField).toBe('reasoning_content')

    const aliasedGlm = listedResult.models.find(m => m.model === '[VIP] glm-5.3-latest')!
    expect(aliasedGlm).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      maxTokens: 131_072,
    })
    expect(aliasedGlm.capabilities).toMatchObject({
      vision: true,
      interleavedReasoningField: 'reasoning_content',
    })

    const budgetClaude = listedResult.models.find(m => m.model === 'claude-3-7-sonnet-20250219')!
    expect(budgetClaude.capabilities).toMatchObject({
      reasoning: true,
      reasoningToggle: true,
      reasoningSupportsMaxTokens: true,
    })

    // 2. /v1/models returns 404 on a custom relay -> fallbackPresets still enriches from models.dev!
    const relay404Result = await discoverModelPresets({
      ...createEmptyConfig(),
      provider: 'custom',
      apiKey: 'sk-relay',
      baseUrl: 'https://no-models-route.relay/v1',
      model: 'glm-5.3',
    })
    expect(relay404Result.source).toBe('fallback')
    expect(relay404Result.models[0]).toMatchObject({
      model: 'glm-5.3',
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      maxTokens: 131_072,
      metadataSources: ['models.dev'],
    })
    expect(relay404Result.models[0]?.capabilities?.interleavedReasoningField).toBe('reasoning_content')
  })

  it('revalidates expired models.dev cache with If-None-Match and reuses cached payload on HTTP 304 without re-downloading (SPEC-23)', async () => {
    const cacheFile = join(configDir, 'cache', 'models-dev.json')
    let modelsDevCalls = 0
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === 'https://models.dev/api.json') {
        modelsDevCalls += 1
        const headers = new Headers(init?.headers)
        if (modelsDevCalls === 1) {
          expect(headers.get('if-none-match')).toBeNull()
          return jsonResponse({
            anthropic: {
              models: {
                'claude-sonnet-5': {
                  id: 'claude-sonnet-5',
                  temperature: false,
                  tool_call: true,
                  limit: { context: 1_000_000, output: 128_000 },
                },
              },
            },
          }, 200, { etag: '"etag-gen-1"' })
        }
        expect(headers.get('if-none-match')).toBe('"etag-gen-1"')
        return new Response(null, { status: 304, headers: { etag: '"etag-gen-1"' } })
      }
      return jsonResponse({ data: [{ id: 'claude-sonnet-5' }] })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { discoverModelPresets } = await import('./modelDiscovery')
    const { createEmptyConfig } = await import('./config')
    const config = {
      ...createEmptyConfig(),
      provider: 'anthropic' as const,
      apiKey: 'sk-ant',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-5',
    }

    const first = await discoverModelPresets(config, { force: true })
    expect(first.models[0]?.contextWindow).toBe(1_000_000)
    expect(existsSync(cacheFile)).toBe(true)
    const storedBefore = JSON.parse(readFileSync(cacheFile, 'utf8')) as { fetchedAt: number; etag?: string; data: unknown }
    expect(storedBefore.etag).toBe('"etag-gen-1"')

    // Expire models-dev.json TTL (> 24h ago) and force discovery again
    writeFileSync(cacheFile, JSON.stringify({
      ...storedBefore,
      fetchedAt: Date.now() - (25 * 60 * 60 * 1000),
    }))

    const second = await discoverModelPresets(config, { force: true })
    expect(modelsDevCalls).toBe(2)
    expect(second.models[0]).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      maxTokens: 128_000,
    })
    expect(second.models[0]?.capabilities?.temperatureSupported).toBe(false)
    const storedAfter = JSON.parse(readFileSync(cacheFile, 'utf8')) as { fetchedAt: number; etag?: string }
    expect(storedAfter.etag).toBe('"etag-gen-1"')
    expect(storedAfter.fetchedAt).toBeGreaterThan(Date.now() - 10_000)
  })

  it('enriches models.dev structured reasoning_options even when /models already includes token limits', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === 'https://models.dev/api.json') {
        return jsonResponse({
          deepseek: {
            models: {
              'deepseek-v4-pro': {
                id: 'deepseek-v4-pro',
                reasoning: true,
                reasoning_options: [
                  { type: 'toggle' },
                  { type: 'effort', values: ['low', 'high', 'max'] },
                ],
                tool_call: true,
                structured_output: true,
                modalities: { input: ['text'], output: ['text'] },
                limit: { context: 1_000_000, output: 393_216 },
              },
            },
          },
          moonshotai: {
            models: {
              'kimi-k2.7-code': {
                id: 'kimi-k2.7-code',
                reasoning: true,
                reasoning_options: [],
                tool_call: true,
                modalities: { input: ['text'], output: ['text'] },
                limit: { context: 262_144, output: 262_144 },
              },
            },
          },
        })
      }
      return jsonResponse({
        data: [
          { id: 'deepseek-v4-pro', context_window: 1_048_576, max_output_tokens: 393_216 },
          { id: 'kimi-k2.7-code', context_window: 262_144, max_output_tokens: 262_144 },
        ],
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { discoverModelPresets } = await import('./modelDiscovery')
    const { getModelReasoningCapabilities } = await import('./modelRegistry')
    const { createEmptyConfig } = await import('./config')
    const result = await discoverModelPresets({
      ...createEmptyConfig(),
      provider: 'deepseek',
      apiKey: 'sk-deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-v4-pro',
    })

    const pro = result.models.find(item => item.model === 'deepseek-v4-pro')!
    expect(pro.capabilities).toMatchObject({
      tools: true,
      reasoning: true,
      reasoningToggle: true,
      reasoningEfforts: ['low', 'high', 'max'],
    })
    expect(getModelReasoningCapabilities(pro.model, pro.provider, pro.capabilities)).toMatchObject({
      control: 'toggle-effort',
      supportsToggle: true,
      efforts: ['low', 'high', 'max'],
    })

    const fixedKimi = result.models.find(item => item.model === 'kimi-k2.7-code')!
    expect(fixedKimi.capabilities).toMatchObject({
      reasoning: true,
      reasoningMandatory: true,
    })
    expect(getModelReasoningCapabilities(fixedKimi.model, 'kimi', fixedKimi.capabilities)?.control).toBe('fixed')
  })
})
