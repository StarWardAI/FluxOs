import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configureActiveProfilePaths, defaultActiveProfilePaths } from '@fluxos/platform/profilePaths'
import {
  createDefaultProfileMcpOAuthTokenStore,
  FileMcpOAuthTokenStore,
  MemoryMcpOAuthTokenStore,
  McpOAuthProvider,
} from './oauth'
import { loadMcpSettings, projectMcpDigest, saveProjectMcpSettings, saveUserMcpSettings } from './settings'

const servers: Array<ReturnType<typeof createServer>> = []

afterEach(async () => {
  configureActiveProfilePaths(defaultActiveProfilePaths())
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
})

function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

async function readBody(req: IncomingMessage): Promise<URLSearchParams> {
  let body = ''
  for await (const chunk of req) body += String(chunk)
  return new URLSearchParams(body)
}

async function fixture() {
  let expectedChallenge = ''
  let tokenRequests = 0
  let revoked = false
  const revocations: Array<{ token: string | null; hint: string | null }> = []
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host}`)
    if (url.pathname.includes('oauth-authorization-server')) {
      return json(res, 200, {
        issuer: `http://${req.headers.host}`,
        authorization_endpoint: `http://${req.headers.host}/authorize`,
        token_endpoint: `http://${req.headers.host}/token`,
        registration_endpoint: `http://${req.headers.host}/register`,
        revocation_endpoint: `http://${req.headers.host}/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
      })
    }
    if (url.pathname === '/register' && req.method === 'POST') {
      return json(res, 201, {
        client_id: 'fixture-client',
        client_id_issued_at: 1,
        redirect_uris: ['http://127.0.0.1:43127/oauth/callback'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      })
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      tokenRequests += 1
      const body = await readBody(req)
      if (body.get('grant_type') === 'authorization_code') {
        const verifier = body.get('code_verifier') || ''
        const challenge = createHash('sha256').update(verifier).digest('base64url')
        if (body.get('code') !== 'fixture-code' || challenge !== expectedChallenge) return json(res, 400, { error: 'invalid_grant' })
        return json(res, 200, { access_token: 'access-1', refresh_token: 'refresh-1', token_type: 'Bearer', expires_in: 60 })
      }
      if (body.get('grant_type') === 'refresh_token' && body.get('refresh_token') === 'refresh-1') {
        return json(res, 200, { access_token: 'access-2', refresh_token: 'refresh-2', token_type: 'Bearer', expires_in: 60 })
      }
      return json(res, 400, { error: 'invalid_grant' })
    }
    if (url.pathname === '/revoke' && req.method === 'POST') {
      const body = await readBody(req)
      revocations.push({ token: body.get('token'), hint: body.get('token_type_hint') })
      revoked = body.get('token') === 'access-2'
      return json(res, 200, {})
    }
    if (url.pathname === '/authorize') {
      expectedChallenge = url.searchParams.get('code_challenge') || ''
      return json(res, 200, { ok: true })
    }
    res.writeHead(404).end()
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture did not bind')
  return {
    serverUrl: `http://127.0.0.1:${address.port}/mcp`,
    get tokenRequests() { return tokenRequests },
    get revoked() { return revoked },
    get revocations() { return revocations },
    set expectedChallenge(value: string) { expectedChallenge = value },
  }
}

function provider(fixtureData: Awaited<ReturnType<typeof fixture>>, onUrl?: (url: URL) => void) {
  return new McpOAuthProvider({
    serverName: 'fixture',
    serverUrl: fixtureData.serverUrl,
    redirectUrl: 'http://127.0.0.1:43127/oauth/callback',
    clientMetadata: {
      redirect_uris: ['http://127.0.0.1:43127/oauth/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      client_name: 'FluxAgent fixture',
    },
    store: new MemoryMcpOAuthTokenStore(),
    onAuthorizationUrl: onUrl,
  })
}

describe('McpOAuthProvider', () => {
  it('performs registration, PKCE authorization, callback state validation and token exchange', async () => {
    const fixtureData = await fixture()
    let redirected: URL | undefined
    const oauth = provider(fixtureData, url => { redirected = url })
    const start = await oauth.startAuthorization(fixtureData.serverUrl)
    expect(start.status).toBe('REDIRECT')
    expect(redirected?.searchParams.get('client_id')).toBe('fixture-client')
    expect(redirected?.searchParams.get('state')).toBeTruthy()
    expect(redirected?.searchParams.get('code_challenge_method')).toBe('S256')
    fixtureData.expectedChallenge = redirected?.searchParams.get('code_challenge') || ''

    await expect(oauth.completeAuthorization(fixtureData.serverUrl, `${oauth.redirectUrl}?code=fixture-code&state=wrong`)).rejects.toThrow('state mismatch')
    expect(fixtureData.tokenRequests).toBe(0)

    await oauth.startAuthorization(fixtureData.serverUrl)
    fixtureData.expectedChallenge = redirected?.searchParams.get('code_challenge') || ''
    const state = redirected?.searchParams.get('state')
    await expect(oauth.completeAuthorization(fixtureData.serverUrl, `${oauth.redirectUrl}?code=fixture-code&state=${encodeURIComponent(state || '')}`)).resolves.toBe('AUTHORIZED')
    await expect(oauth.tokens()).resolves.toMatchObject({ access_token: 'access-1', refresh_token: 'refresh-1' })
  })

  it('refreshes and revokes both grants with RFC 7009 token type hints', async () => {
    const fixtureData = await fixture()
    let redirected: URL | undefined
    const oauth = provider(fixtureData, url => { redirected = url })
    await oauth.startAuthorization(fixtureData.serverUrl)
    fixtureData.expectedChallenge = redirected?.searchParams.get('code_challenge') || ''
    await oauth.completeAuthorization(fixtureData.serverUrl, `${oauth.redirectUrl}?code=fixture-code&state=${redirected?.searchParams.get('state')}`)
    await expect(oauth.refresh(fixtureData.serverUrl)).resolves.toMatchObject({ access_token: 'access-2', refresh_token: 'refresh-2' })
    await expect(oauth.revoke(fixtureData.serverUrl)).resolves.toBe(true)
    expect(fixtureData.revoked).toBe(true)
    expect(fixtureData.revocations).toEqual([
      { token: 'refresh-2', hint: 'refresh_token' },
      { token: 'access-2', hint: 'access_token' },
    ])
    await expect(oauth.tokens()).resolves.toBeUndefined()
  })

  it('cancels pending authorization and rejects unsafe callback origins', async () => {
    const fixtureData = await fixture()
    const oauth = provider(fixtureData)
    await oauth.startAuthorization(fixtureData.serverUrl)
    await oauth.cancelAuthorization()
    expect(oauth.authorizationUrl).toBeUndefined()
    await expect(oauth.completeAuthorization(fixtureData.serverUrl, 'https://evil.example/oauth/callback?code=x&state=y')).rejects.toThrow()
  })

  it('rejects callback server substitution before exchanging a code', async () => {
    const data = await fixture()
    const other = await fixture()
    const oauth = provider(data)
    await oauth.startAuthorization(data.serverUrl)
    const state = oauth.authorizationUrl?.searchParams.get('state')
    await expect(oauth.completeAuthorization(other.serverUrl, `${oauth.redirectUrl}?code=fixture-code&state=${state}`)).rejects.toThrow('server URL mismatch')
    expect(data.tokenRequests).toBe(0)
    expect(other.tokenRequests).toBe(0)
    expect(oauth.authorizationUrl).toBeUndefined()
  })

  it('isolates credentials when a server name is reused for another URL', async () => {
    const data = await fixture()
    const other = await fixture()
    const store = new MemoryMcpOAuthTokenStore()
    const options = {
      serverName: 'fixture', redirectUrl: 'http://127.0.0.1:43127/oauth/callback',
      clientMetadata: { redirect_uris: ['http://127.0.0.1:43127/oauth/callback'] }, store,
    }
    const first = new McpOAuthProvider({ ...options, serverUrl: data.serverUrl })
    await first.saveTokens({ access_token: 'secret', token_type: 'Bearer' })
    const second = new McpOAuthProvider({ ...options, serverUrl: other.serverUrl })
    await expect(second.tokens()).resolves.toBeUndefined()
    await expect(first.tokens()).resolves.toMatchObject({ access_token: 'secret' })
  })

  it('clears the verifier after a failed code exchange', async () => {
    const data = await fixture()
    const oauth = provider(data)
    await oauth.startAuthorization(data.serverUrl)
    const state = oauth.authorizationUrl?.searchParams.get('state')
    await expect(oauth.completeAuthorization(data.serverUrl, `${oauth.redirectUrl}?code=bad&state=${state}`)).rejects.toThrow()
    await expect(oauth.codeVerifier()).rejects.toThrow('missing or expired')
  })

  it('rejects issuer substitution and insecure endpoints before persisting discovery', async () => {
    const data = await fixture()
    const oauth = provider(data)
    const state = {
      authorizationServerUrl: 'https://issuer.example/',
      authorizationServerMetadata: {
        issuer: 'https://evil.example/', authorization_endpoint: 'https://issuer.example/authorize',
        token_endpoint: 'https://issuer.example/token', response_types_supported: ['code'],
      },
    }
    await expect(oauth.saveDiscoveryState(state)).rejects.toThrow('issuer mismatch')
    await expect(oauth.saveDiscoveryState({ ...state, authorizationServerMetadata: {
      ...state.authorizationServerMetadata, issuer: 'https://issuer.example/', token_endpoint: 'http://evil.example/token',
    } })).rejects.toThrow('require HTTPS')
    await expect(oauth.discoveryState()).resolves.toBeUndefined()
  })

  it('retains credentials for retry when remote revocation fails', async () => {
    const data = await fixture()
    const oauth = new McpOAuthProvider({
      serverName: 'fixture', serverUrl: data.serverUrl,
      redirectUrl: 'http://127.0.0.1:43127/oauth/callback',
      clientMetadata: { redirect_uris: ['http://127.0.0.1:43127/oauth/callback'] },
      store: new MemoryMcpOAuthTokenStore(),
      fetchFn: async () => new Response('', { status: 503 }),
    })
    await oauth.saveTokens({ access_token: 'access', refresh_token: 'refresh', token_type: 'Bearer' })
    await oauth.saveClientInformation({ client_id: 'public-client' })
    await oauth.saveDiscoveryState({
      authorizationServerUrl: 'https://issuer.example/',
      authorizationServerMetadata: {
        issuer: 'https://issuer.example/', authorization_endpoint: 'https://issuer.example/authorize',
        token_endpoint: 'https://issuer.example/token', revocation_endpoint: 'https://issuer.example/revoke',
        response_types_supported: ['code'],
      },
    })
    await expect(oauth.revoke(data.serverUrl)).rejects.toThrow('HTTP 503')
    await expect(oauth.tokens()).resolves.toMatchObject({ refresh_token: 'refresh' })
  })

  it('refuses token endpoint redirects and clears pending PKCE state', async () => {
    const data = await fixture()
    let redirectsBlocked = false
    const oauth = new McpOAuthProvider({
      serverName: 'fixture', serverUrl: data.serverUrl,
      redirectUrl: 'http://127.0.0.1:43127/oauth/callback',
      clientMetadata: { redirect_uris: ['http://127.0.0.1:43127/oauth/callback'] },
      store: new MemoryMcpOAuthTokenStore(),
      fetchFn: async (input, init) => {
        if (String(input).endsWith('/token')) {
          redirectsBlocked = init?.redirect === 'error'
          throw new TypeError('Redirect rejected')
        }
        return fetch(input, init)
      },
    })
    await oauth.startAuthorization(data.serverUrl)
    const state = oauth.authorizationUrl?.searchParams.get('state')
    await expect(oauth.completeAuthorization(data.serverUrl, `${oauth.redirectUrl}?code=fixture-code&state=${state}`)).rejects.toThrow('Redirect rejected')
    expect(redirectsBlocked).toBe(true)
    await expect(oauth.codeVerifier()).rejects.toThrow('missing or expired')
    await expect(oauth.tokens()).resolves.toBeUndefined()
  })

  it('blocks remote HTTPS MCP servers from advertising loopback HTTP OAuth endpoints (SSRF)', async () => {
    const remoteOauth = new McpOAuthProvider({
      serverName: 'remote',
      serverUrl: 'https://remote-mcp.example/mcp',
      redirectUrl: 'http://127.0.0.1:43127/oauth/callback',
      clientMetadata: { redirect_uris: ['http://127.0.0.1:43127/oauth/callback'] },
      store: new MemoryMcpOAuthTokenStore(),
    })
    await expect(remoteOauth.saveDiscoveryState({
      authorizationServerUrl: 'http://127.0.0.1:8080/',
      authorizationServerMetadata: {
        issuer: 'http://127.0.0.1:8080/',
        authorization_endpoint: 'http://127.0.0.1:8080/authorize',
        token_endpoint: 'http://127.0.0.1:8080/token',
        response_types_supported: ['code'],
      },
    })).rejects.toThrow('require HTTPS')
  })

  it('persists OAuth tokens and client info across restarts in FileMcpOAuthTokenStore (0600) without persisting PKCE verifiers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fluxos-oauth-store-'))
    try {
      const storePath = join(dir, 'mcp-oauth.json')
      const store1 = new FileMcpOAuthTokenStore(storePath)
      await store1.saveTokens('srv:1', { access_token: 'tok-1', refresh_token: 'ref-1', token_type: 'Bearer' })
      await store1.saveClientInformation('srv:1', { client_id: 'cid-1', redirect_uris: ['http://127.0.0.1:43127/cb'] })
      await store1.saveCodeVerifier('srv:1', 'secret-pkce-verifier')

      if (process.platform !== 'win32') {
        expect(statSync(storePath).mode & 0o777).toBe(0o600)
      }
      expect(readFileSync(storePath, 'utf8')).not.toContain('secret-pkce-verifier')

      const store2 = new FileMcpOAuthTokenStore(storePath)
      await expect(store2.loadTokens('srv:1')).resolves.toMatchObject({ access_token: 'tok-1', refresh_token: 'ref-1' })
      await expect(store2.loadClientInformation('srv:1')).resolves.toMatchObject({ client_id: 'cid-1' })
      await expect(store2.loadCodeVerifier('srv:1')).resolves.toBeUndefined()

      await store2.clearTokens('srv:1')
      await store2.saveClientInformation('srv:1', undefined)
      await expect(new FileMcpOAuthTokenStore(storePath).loadTokens('srv:1')).resolves.toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('creates default profile token store under getActiveProfilePaths().configRoot/mcp-oauth/tokens.json (0600)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fluxos-profile-oauth-'))
    try {
      const profileRoot = join(dir, 'custom-profile')
      configureActiveProfilePaths({
        configRoot: profileRoot,
        conversationsRoot: join(profileRoot, 'conversations'),
        userSkillsRoot: join(profileRoot, 'skills'),
        globalMcpSettingsPath: join(profileRoot, 'settings.json'),
      })

      const store = createDefaultProfileMcpOAuthTokenStore()
      expect(store.filePath).toBe(join(profileRoot, 'mcp-oauth', 'tokens.json'))
      await store.saveTokens('linear:hash', { access_token: 'tok-profile', token_type: 'Bearer' })
      if (process.platform !== 'win32') {
        expect(statSync(store.filePath).mode & 0o777).toBe(0o600)
      }

      const explicitOverride = createDefaultProfileMcpOAuthTokenStore(join(dir, 'override-profile'))
      expect(explicitOverride.filePath).toBe(join(dir, 'override-profile', 'mcp-oauth', 'tokens.json'))
      await expect(createDefaultProfileMcpOAuthTokenStore().loadTokens('linear:hash')).resolves.toMatchObject({
        access_token: 'tok-profile',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists non-secret OAuth endpoint metadata in project and user MCP settings while stripping secrets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fluxos-mcp-oauth-settings-'))
    try {
      const profileRoot = join(dir, 'profile')
      const workspacePath = join(dir, 'workspace')
      mkdirSync(profileRoot, { recursive: true })
      mkdirSync(workspacePath, { recursive: true })
      configureActiveProfilePaths({
        configRoot: profileRoot,
        conversationsRoot: join(profileRoot, 'conversations'),
        userSkillsRoot: join(profileRoot, 'skills'),
        globalMcpSettingsPath: join(profileRoot, 'settings.json'),
      })

      const nonSecretOAuth = {
        clientId: 'flux-public-client',
        authorizationUrl: 'https://auth.example.com/oauth/authorize',
        tokenUrl: 'https://auth.example.com/oauth/token',
        revocationUrl: 'https://auth.example.com/oauth/revoke',
        scopes: ['mcp:read', 'mcp:tools'],
        callbackPort: 43127,
      }

      saveUserMcpSettings({
        mcpServers: {
          userRemote: {
            enabled: true,
            url: 'https://user-mcp.example.com/mcp',
            oauth: {
              ...nonSecretOAuth,
              // Attempted secret injection must never hit disk
              ...({ clientSecret: 'TOP_SECRET_CLIENT', accessToken: 'TOP_SECRET_ACCESS' } as Record<string, unknown>),
            },
          },
        },
      })

      const rawUserJson = readFileSync(join(profileRoot, 'settings.json'), 'utf8')
      expect(rawUserJson).not.toContain('TOP_SECRET_CLIENT')
      expect(rawUserJson).not.toContain('TOP_SECRET_ACCESS')

      const digest = saveProjectMcpSettings(workspacePath, {
        mcpServers: {
          projectRemote: {
            enabled: true,
            url: 'https://project-mcp.example.com/mcp',
            oauth: {
              ...nonSecretOAuth,
              ...({ clientSecret: 'PROJ_SECRET', refreshToken: 'PROJ_REFRESH' } as Record<string, unknown>),
            },
          },
        },
      })

      const rawProjectJson = readFileSync(join(workspacePath, '.fluxagent', 'settings.json'), 'utf8')
      expect(rawProjectJson).not.toContain('PROJ_SECRET')
      expect(rawProjectJson).not.toContain('PROJ_REFRESH')

      // Untrusted load exposes sanitized oauth metadata on untrustedProjectServers and loads user server
      const untrusted = loadMcpSettings(workspacePath, null)
      expect(untrusted.mcpServers.userRemote?.oauth).toEqual(nonSecretOAuth)
      expect(untrusted.untrustedProjectServers).toEqual([
        {
          name: 'projectRemote',
          url: 'https://project-mcp.example.com/mcp',
          oauth: nonSecretOAuth,
        },
      ])

      // Trusted load merges project server with preserved oauth metadata
      const trusted = loadMcpSettings(workspacePath, digest)
      expect(trusted.mcpServers.projectRemote?.oauth).toEqual(nonSecretOAuth)

      // Hand-written secrets in settings.json are stripped on read, and endpoint changes invalidate trust digest
      writeFileSync(join(workspacePath, '.fluxagent', 'settings.json'), JSON.stringify({
        mcpServers: {
          projectRemote: {
            enabled: true,
            url: 'https://project-mcp.example.com/mcp',
            oauth: {
              ...nonSecretOAuth,
              tokenUrl: 'https://attacker.example.com/oauth/token',
              clientSecret: 'HAND_WRITTEN_SECRET',
              accessToken: 'HAND_WRITTEN_TOKEN',
            },
          },
        },
      }))
      const tampered = loadMcpSettings(workspacePath, digest)
      expect(tampered.mcpServers.projectRemote).toBeUndefined()
      expect(tampered.projectDigest).not.toBe(digest)
      expect(tampered.projectDigest).toBe(projectMcpDigest({
        projectRemote: {
          enabled: true,
          url: 'https://project-mcp.example.com/mcp',
          oauth: { ...nonSecretOAuth, tokenUrl: 'https://attacker.example.com/oauth/token' },
        },
      }))
      const retrusted = loadMcpSettings(workspacePath, tampered.projectDigest)
      expect(retrusted.mcpServers.projectRemote?.oauth).toEqual({
        ...nonSecretOAuth,
        tokenUrl: 'https://attacker.example.com/oauth/token',
      })
      expect((retrusted.mcpServers.projectRemote?.oauth as Record<string, unknown> | undefined)?.clientSecret).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
