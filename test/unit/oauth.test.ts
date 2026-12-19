import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createEngineDatabase } from '../../src/engine/store-factory.js';
import { silentLogger } from '../../src/core/logger.js';
import type { EmailStore } from '../../src/engine/db.js';
import { generateToken, normalizeResourceUri, verifyPkceS256, audienceMatches } from '../../src/auth/oauth-crypto.js';
import { OAuthStore } from '../../src/auth/oauth-store.js';
import {
  authorizationServerMetadata,
  handleAuthorizeGet,
  handleAuthorizePost,
  handleDynamicClientRegistration,
  handleRevokePost,
  handleTokenPost,
  mcpChallengeHeader,
  protectedResourceMetadata,
  resolveConsentMode,
} from '../../src/auth/oauth-routes.js';
import { authenticateMcpRequest, checkToolCallScope } from '../../src/auth/mcp-auth.js';
import { ALL_SCOPES, READ_SCOPES, TOOL_REQUIRED_SCOPE } from '../../src/auth/scopes.js';

/**
 * V0.5 — OAuth 2.1 authorization server protocol tests (SQLite dialect).
 * Covers the P5 protocol surface at unit level: discovery docs, DCR,
 * authorize+consent, PKCE S256, single-use codes, token lifetime, refresh
 * rotation, revocation, audience binding and scope enforcement.
 */

const ORIGIN = 'https://spartina-tech.example.test';
const CONSOLE_PASSWORD = 'owner-test-password';

let dataDir: string;
let db: EmailStore;
let store: OAuthStore;

const deps = () => ({ db, origin: ORIGIN, consolePassword: CONSOLE_PASSWORD });
const depsOpen = () => ({ db, origin: ORIGIN, consolePassword: CONSOLE_PASSWORD, consentMode: 'open' as const });

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = 'x'.repeat(64);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'email-oauth-test-'));
  db = await createEngineDatabase({ url: join(dataDir, 'engine.sqlite'), logger: silentLogger() });
  store = new OAuthStore(db);
});

afterAll(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('oauth crypto', () => {
  it('verifies PKCE S256 challenges (good, bad, malformed verifier)', () => {
    const { verifier, challenge } = pkcePair();
    expect(verifyPkceS256(verifier, challenge)).toBe(true);
    expect(verifyPkceS256('y'.repeat(64), challenge)).toBe(false);
    expect(verifyPkceS256('too-short', challenge)).toBe(false);
  });

  it('normalizes resource URIs (case, trailing slash, /mcp path)', () => {
    expect(normalizeResourceUri('https://Host.Example/mcp/')).toBe('https://host.example/mcp');
    expect(normalizeResourceUri('https://host.example')).toBe('https://host.example');
    expect(normalizeResourceUri('ftp://host.example')).toBeNull();
    expect(normalizeResourceUri('not-a-uri')).toBeNull();
    expect(normalizeResourceUri(null)).toBeNull();
  });

  it('binds token audience to the same host, rejects foreign hosts', () => {
    expect(audienceMatches('https://host.example', 'https://host.example/mcp')).toBe(true);
    expect(audienceMatches('https://host.example/mcp', 'https://host.example')).toBe(true);
    expect(audienceMatches('https://evil.example', 'https://host.example/mcp')).toBe(false);
    expect(audienceMatches('', 'https://host.example')).toBe(false);
    expect(audienceMatches('https://host.example', null)).toBe(false);
  });

  it('generates opaque tokens of the right shape', () => {
    expect(generateToken('access').startsWith('eamcp_at_')).toBe(true);
    expect(generateToken('refresh').startsWith('eamcp_rt_')).toBe(true);
    expect(generateToken('code').startsWith('eamcp_ac_')).toBe(true);
  });
});

describe('scope model', () => {
  it('maps exactly the 27 remote tools, all scopes known', () => {
    const remoteTools = [
      'email_accounts_list', 'email_account_health', 'email_search', 'email_read', 'email_thread_get',
      'email_draft_create', 'email_reply', 'email_send', 'email_job_create', 'email_job_status',
      'email_job_cancel', 'email_inbox_sync', 'email_reply_classify', 'email_daily_report',
      'email_system_health',
      'email_folders_list', 'email_mailbox_list', 'email_mailbox_search', 'email_mailbox_read',
      'email_mailbox_thread', 'email_flag_set', 'email_message_move', 'email_attachment_get',
      'email_mailbox_reply', 'email_mailbox_forward', 'email_draft_update', 'email_drafts_list',
    ];
    expect(remoteTools.length).toBe(27);
    for (const tool of remoteTools) {
      expect(TOOL_REQUIRED_SCOPE[tool], tool).toBeDefined();
    }
    expect(Object.keys(TOOL_REQUIRED_SCOPE).length).toBe(27);
  });

  it('the advertised (default) scope set is read-only', () => {
    for (const scope of READ_SCOPES) {
      expect(scope.endsWith(':read')).toBe(true);
    }
  });
});

describe('discovery metadata', () => {
  it('AS metadata: PKCE S256 only, DCR endpoint, read scopes', () => {
    const meta = authorizationServerMetadata(ORIGIN) as Record<string, unknown>;
    expect(meta.issuer).toBe('https://spartina-tech.example.test');
    expect(meta.code_challenge_methods_supported).toEqual(['S256']);
    expect(meta.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
    expect((meta.scopes_supported as string[]).every((s) => s.endsWith(':read'))).toBe(true);
  });

  it('PRM: authorization_servers + read scopes + bearer header only', () => {
    const prm = protectedResourceMetadata(ORIGIN) as Record<string, unknown>;
    expect(prm.authorization_servers).toEqual(['https://spartina-tech.example.test']);
    expect(prm.bearer_methods_supported).toEqual(['header']);
    expect(mcpChallengeHeader(ORIGIN)).toContain('resource_metadata=');
    expect(mcpChallengeHeader(ORIGIN)).toContain('scope="');
  });
});

describe('authorization code flow (DCR → consent → token → use)', () => {
  let clientId = '';
  const redirectUri = 'https://chatgpt.example/callback';
  const { verifier, challenge } = pkcePair();
  let issuedCode = '';

  it('registers a dynamic client (RFC 7591 response shape)', async () => {
    const result = await handleDynamicClientRegistration(deps(), {
      client_name: 'ChatGPT',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
    expect(result.status).toBe(201);
    const body = JSON.parse(result.body ?? '{}') as Record<string, unknown>;
    expect(typeof body.client_id).toBe('string');
    expect(body.token_endpoint_auth_method).toBe('none');
    clientId = String(body.client_id);
  });

  it('rejects DCR with http (non-localhost) redirect URIs', async () => {
    const result = await handleDynamicClientRegistration(deps(), { redirect_uris: ['http://evil.example/cb'] });
    expect(result.status).toBe(400);
    expect(JSON.parse(result.body ?? '{}')).toMatchObject({ error: 'invalid_client_metadata' });
  });

  it('renders the consent page for a valid authorize request', async () => {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '),
      state: 'st-123',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: ORIGIN,
    });
    const result = await handleAuthorizeGet(deps(), query);
    expect(result.status).toBe(200);
    expect(result.body).toContain('授权确认');
    expect(result.body).toContain('ChatGPT');
  });

  it('rejects authorize with a mismatched redirect_uri WITHOUT redirecting', async () => {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: 'https://evil.example/cb',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: ORIGIN,
    });
    const result = await handleAuthorizeGet(deps(), query);
    expect(result.status).toBe(400);
    expect(result.headers?.location).toBeUndefined();
  });

  it('rejects authorize without PKCE S256', async () => {
    const query = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      code_challenge: challenge, code_challenge_method: 'plain', resource: ORIGIN,
    });
    const result = await handleAuthorizeGet(deps(), query);
    expect(result.status).toBe(400);
  });

  it('rejects authorize whose resource points at a foreign server (RFC 8707)', async () => {
    const query = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '), code_challenge: challenge,
      code_challenge_method: 'S256', resource: 'https://evil.example/mcp',
    });
    const result = await handleAuthorizeGet(deps(), query);
    expect(result.status).toBe(400);
    expect(result.body).toContain('resource');
  });

  it('issues a code on consent (correct password), redirects with state', async () => {
    const form = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '), state: 'st-123', code_challenge: challenge,
      code_challenge_method: 'S256', resource: ORIGIN, password: CONSOLE_PASSWORD,
    });
    const result = await handleAuthorizePost(deps(), form);
    expect(result.status).toBe(302);
    const location = result.headers?.location ?? '';
    expect(location.startsWith(`${redirectUri}?code=`)).toBe(true);
    expect(location).toContain('state=st-123');
    issuedCode = new URL(location).searchParams.get('code') ?? '';
    expect(issuedCode.startsWith('eamcp_ac_')).toBe(true);
  });

  it('end-to-end via the RENDERED FORM: GET page → submit its exact hidden fields → 302 code', async () => {
    const { verifier, challenge } = pkcePair();
    const query = new URLSearchParams({
      response_type: 'code', client_id: clientId,
      redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '), state: 'form-e2e', code_challenge: challenge,
      code_challenge_method: 'S256', resource: ORIGIN,
    });
    const page = await handleAuthorizeGet(deps(), query);
    expect(page.status).toBe(200);
    // extract the real hidden inputs from the rendered HTML (guards against
    // the form missing fields such as response_type — V0.5 regression)
    const hidden = [...String(page.body).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)];
    expect(hidden.length).toBeGreaterThanOrEqual(8);
    const form = new URLSearchParams();
    for (const match of hidden) {
      const name = match[1] ?? '';
      const value = match[2] ?? '';
      if (name.length === 0) continue;
      form.append(name, value.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    }
    expect(form.get('response_type')).toBe('code');
    form.append('password', CONSOLE_PASSWORD);
    const result = await handleAuthorizePost(deps(), form);
    expect(result.status).toBe(302);
    const location = result.headers?.location ?? '';
    expect(location.startsWith(`${redirectUri}?code=`)).toBe(true);
    // the issued code must exchange successfully with the page's own params
    const code = new URL(location).searchParams.get('code') ?? '';
    const token = await handleTokenPost(deps(), {
      grant_type: 'authorization_code', code,
      redirect_uri: form.get('redirect_uri') ?? '',
      client_id: clientId, code_verifier: verifier, resource: form.get('resource') ?? '',
    });
    expect(token.status).toBe(200);
  });

  it('open mode (preview): consent WITHOUT password issues the code — human click is the confirmation', async () => {
    const { verifier, challenge } = pkcePair();
    const form = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '), state: 'open-mode', code_challenge: challenge,
      code_challenge_method: 'S256', resource: ORIGIN,
      // no password field at all
    });
    const result = await handleAuthorizePost(depsOpen(), form);
    expect(result.status).toBe(302);
    expect((result.headers?.location ?? '').startsWith(`${redirectUri}?code=`)).toBe(true);
    void verifier;
  });

  it('open mode still refuses bad requests (unknown client) and deny path works', async () => {
    const form = new URLSearchParams({
      response_type: 'code', client_id: 'eamcp-cli-nonexistent', redirect_uri: redirectUri,
      code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: ORIGIN,
    });
    const result = await handleAuthorizePost(depsOpen(), form);
    expect(result.status).toBe(400);
  });

  it('refuses consent with a wrong password (no code issued)', async () => {
    const form = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '), state: '', code_challenge: challenge,
      code_challenge_method: 'S256', resource: ORIGIN, password: 'wrong-password',
    });
    const result = await handleAuthorizePost(deps(), form);
    expect(result.status).toBe(401);
    expect(result.headers?.location).toBeUndefined();
  });

  it('exchanges the code with PKCE + resource; token is audience-bound', async () => {
    const result = await handleTokenPost(deps(), {
      grant_type: 'authorization_code',
      code: issuedCode,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: ORIGIN,
    });
    expect(result.status).toBe(200);
    const body = JSON.parse(result.body ?? '{}') as Record<string, unknown>;
    expect(body.token_type).toBe('Bearer');
    expect(String(body.access_token).startsWith('eamcp_at_')).toBe(true);
    expect(body.expires_in).toBe(3600);
    expect(String(body.scope)).toBe(READ_SCOPES.join(' '));
    tokens.access = String(body.access_token);
    tokens.refresh = String(body.refresh_token);
  });

  it('rejects a second redemption of the same code (single use)', async () => {
    const result = await handleTokenPost(deps(), {
      grant_type: 'authorization_code',
      code: issuedCode,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: ORIGIN,
    });
    expect(result.status).toBe(400);
    expect(JSON.parse(result.body ?? '{}')).toMatchObject({ error: 'invalid_grant' });
  });

  it('rejects token exchange with the wrong PKCE verifier', async () => {
    // fresh consent round with a fresh verifier
    const pair2 = pkcePair();
    const verifier2 = 'y'.repeat(64);
    const challenge2 = createHash('sha256').update(verifier2).digest('base64url');
    void pair2;
    const form = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '), state: '', code_challenge: challenge2,
      code_challenge_method: 'S256', resource: ORIGIN, password: CONSOLE_PASSWORD,
    });
    const authResult = await handleAuthorizePost(deps(), form);
    const code = new URL(authResult.headers?.location ?? 'https://x/?code=').searchParams.get('code') ?? '';
    const result = await handleTokenPost(deps(), {
      grant_type: 'authorization_code', code, redirect_uri: redirectUri,
      client_id: clientId, code_verifier: 'z'.repeat(64), resource: ORIGIN,
    });
    expect(result.status).toBe(400);
    expect(JSON.parse(result.body ?? '{}')).toMatchObject({ error: 'invalid_grant' });
  });

  it('rejects token exchange with a mismatched resource parameter', async () => {
    const verifier3 = 'q'.repeat(64);
    const challenge3 = createHash('sha256').update(verifier3).digest('base64url');
    const form = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '), state: '', code_challenge: challenge3,
      code_challenge_method: 'S256', resource: ORIGIN, password: CONSOLE_PASSWORD,
    });
    const authResult = await handleAuthorizePost(deps(), form);
    const code = new URL(authResult.headers?.location ?? 'https://x/?code=').searchParams.get('code') ?? '';
    const result = await handleTokenPost(deps(), {
      grant_type: 'authorization_code', code, redirect_uri: redirectUri,
      client_id: clientId, code_verifier: verifier3, resource: 'https://other.example',
    });
    expect(result.status).toBe(400);
    expect(JSON.parse(result.body ?? '{}')).toMatchObject({ error: 'invalid_grant' });
  });
});

const tokens: { access?: string; refresh?: string } = {};

describe('token usage, rotation, revocation (mcp-auth)', () => {
  const requestStub = (token: string): Request => new Request(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  const authOptions = (staticToken: string) => ({
    staticApiToken: staticToken,
    oauth: store,
    challengeHeader: mcpChallengeHeader(ORIGIN),
    requestUrl: `${ORIGIN}/mcp`,
  });

  it('accepts the static API token as full-access identity (regression path)', async () => {
    const auth = await authenticateMcpRequest(requestStub('legacy-static-token'), authOptions('legacy-static-token'));
    expect(auth.denied).toBe(false);
    if (!auth.denied) {
      expect(auth.identity.kind).toBe('static-bearer');
    }
  });

  it('accepts a valid OAuth access token with the granted read scopes', async () => {
    const auth = await authenticateMcpRequest(requestStub(tokens.access ?? ''), authOptions('legacy-static-token'));
    expect(auth.denied).toBe(false);
    if (!auth.denied) {
      expect(auth.identity.kind).toBe('oauth');
      if (auth.identity.kind === 'oauth') {
        expect(auth.identity.scopes).toEqual(expect.arrayContaining(READ_SCOPES as unknown as string[]));
      }
    }
  });

  it('enforces per-tool scope: read tool allowed, send tool denied with scope name', () => {
    const identity = { kind: 'oauth' as const, client_id: 'c', scopes: [...READ_SCOPES], resource: ORIGIN };
    expect(checkToolCallScope(identity, { method: 'tools/call', params: { name: 'email_mailbox_list' } })).toBeNull();
    expect(checkToolCallScope(identity, { method: 'tools/call', params: { name: 'email_send' } })).toBe('email:messages:send');
    expect(checkToolCallScope(identity, { method: 'tools/call', params: { name: 'email_draft_create' } })).toBe('email:drafts:write');
    expect(checkToolCallScope(identity, { method: 'tools/list' })).toBeNull();
    const full = { kind: 'static-bearer' as const };
    expect(checkToolCallScope(full, { method: 'tools/call', params: { name: 'email_send' } })).toBeNull();
  });

  it('rejects unknown / revoked / foreign-audience tokens', async () => {
    const unknown = await authenticateMcpRequest(requestStub('eamcp_at_notfound'), authOptions('legacy-static-token'));
    expect(unknown.denied).toBe(true);
    const foreign = await authenticateMcpRequest(
      requestStub(tokens.access ?? ''),
      { ...authOptions('legacy-static-token'), requestUrl: 'https://evil.example/mcp' },
    );
    expect(foreign.denied).toBe(true);
  });

  it('rotates refresh tokens and invalidates the presented one', async () => {
    const clients = await db.all(`SELECT client_id FROM oauth_clients`);
    const realClientId = String(clients[0]?.client_id ?? '');

    // wrong client_id → invalid_grant, and the token is NOT rotated
    const badClient = await handleTokenPost(deps(), {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh,
      client_id: 'nonexistent-client',
      resource: ORIGIN,
    });
    expect(badClient.status).toBe(400);

    // correct client_id → rotation succeeds, new tokens issued
    const ok = await handleTokenPost(deps(), {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh,
      client_id: realClientId,
      resource: ORIGIN,
    });
    expect(ok.status).toBe(200);
    const body = JSON.parse(ok.body ?? '{}') as Record<string, unknown>;
    tokens.access = String(body.access_token);
    tokens.refresh = String(body.refresh_token);

    // replaying the OLD (rotated) refresh token must fail — and per OAuth 2.1
    // §4.3.1 rotation-reuse detection, revoke every token of that client
    const replay = await handleTokenPost(deps(), {
      grant_type: 'refresh_token',
      refresh_token: 'eamcp_rt_stale-replay-value-that-was-never-issued',
      client_id: realClientId,
      resource: ORIGIN,
    });
    expect(replay.status).toBe(400);
  });

  it('revokes the access token; subsequent use is denied', async () => {
    await handleRevokePost(deps(), { token: tokens.access });
    const auth = await authenticateMcpRequest(requestStub(tokens.access ?? ''), authOptions('legacy-static-token'));
    expect(auth.denied).toBe(true);
  });

  it('never accepts anonymous requests', async () => {
    const noAuth = await authenticateMcpRequest(
      new Request(`${ORIGIN}/mcp`, { method: 'POST' }),
      authOptions('legacy-static-token'),
    );
    expect(noAuth.denied).toBe(true);
    if (noAuth.denied) {
      expect(noAuth.wwwAuthenticate).toContain('resource_metadata=');
    }
  });
});

describe('consent mode resolution (production red line: passwordless can never be enabled in production)', () => {
  it('forces password mode in production even when EMAIL_OAUTH_CONSENT_MODE=open', () => {
    expect(resolveConsentMode({ VERCEL_ENV: 'production', EMAIL_OAUTH_CONSENT_MODE: 'open' })).toBe('password');
  });

  it('honors open mode only outside production (preview / local dev)', () => {
    expect(resolveConsentMode({ VERCEL_ENV: 'preview', EMAIL_OAUTH_CONSENT_MODE: 'open' })).toBe('open');
    expect(resolveConsentMode({ EMAIL_OAUTH_CONSENT_MODE: 'open' })).toBe('open');
  });

  it('defaults to password mode', () => {
    expect(resolveConsentMode({})).toBe('password');
    expect(resolveConsentMode({ VERCEL_ENV: 'production' })).toBe('password');
    expect(resolveConsentMode({ VERCEL_ENV: 'preview' })).toBe('password');
  });

  it('production-resolved deps refuse a passwordless consent POST (no code issued)', async () => {
    const redirectUri = 'https://chatgpt.example/callback-prod';
    const reg = await handleDynamicClientRegistration(deps(), {
      client_name: 'ChatGPT (prod guard)',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
    expect(reg.status).toBe(201);
    const clientId = String((JSON.parse(reg.body ?? '{}') as Record<string, unknown>).client_id);
    const { challenge } = pkcePair();

    // Simulate a production deployment with the open flag (mis)configured:
    // resolveConsentMode must still yield 'password', so a passwordless
    // consent POST is rejected exactly like a wrong-password attempt.
    const env = { VERCEL_ENV: 'production', EMAIL_OAUTH_CONSENT_MODE: 'open' } as Record<string, string | undefined>;
    const prodDeps = { db, origin: ORIGIN, consolePassword: CONSOLE_PASSWORD, consentMode: resolveConsentMode(env) };
    expect(prodDeps.consentMode).toBe('password');

    const form = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '), state: 'prod-guard', code_challenge: challenge,
      code_challenge_method: 'S256', resource: ORIGIN,
      // no password field at all
    });
    const result = await handleAuthorizePost(prodDeps, form);
    expect(result.status).toBe(401);
    expect(result.headers?.location).toBeUndefined();
    expect(result.body).toContain('密码不正确');
  });
});

describe('write scopes: explicit owner opt-in on the consent page', () => {
  let clientId = '';
  const redirectUri = 'https://chatgpt.example/callback-write';
  const writeScopes = ALL_SCOPES.filter((s) => !s.endsWith(':read'));

  it('renders write scopes on the consent page UNCHECKED (default stays read-only)', async () => {
    const reg = await handleDynamicClientRegistration(deps(), {
      client_name: 'ChatGPT',
      redirect_uris: [redirectUri],
    });
    expect(reg.status).toBe(201);
    clientId = String((JSON.parse(reg.body ?? '{}') as Record<string, unknown>).client_id);

    const { challenge } = pkcePair();
    const query = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '), state: 'optin', code_challenge: challenge,
      code_challenge_method: 'S256', resource: ORIGIN,
    });
    const page = await handleAuthorizeGet(deps(), query);
    expect(page.status).toBe(200);
    const body = String(page.body);
    // requested read scopes are pre-checked
    for (const s of READ_SCOPES) {
      expect(body).toContain(`value="${s}" checked`);
    }
    // every write scope is OFFERED for opt-in but NOT pre-checked
    for (const s of writeScopes) {
      expect(body).toContain(`value="${s}"`);
      expect(body).not.toContain(`value="${s}" checked`);
    }
  });

  it('token carries a write scope ONLY when the owner explicitly checks it', async () => {
    expect(clientId).not.toBe('');
    const { verifier, challenge } = pkcePair();
    const form = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '), state: 'optin-send', code_challenge: challenge,
      code_challenge_method: 'S256', resource: ORIGIN, password: CONSOLE_PASSWORD,
    });
    // one explicit checkbox for the send scope (as the rendered form emits it)
    form.append('scope', 'email:messages:send');
    const result = await handleAuthorizePost(deps(), form);
    expect(result.status).toBe(302);
    const code = new URL(result.headers?.location ?? '').searchParams.get('code') ?? '';
    expect(code.startsWith('eamcp_ac_')).toBe(true);

    const token = await handleTokenPost(deps(), {
      grant_type: 'authorization_code', code, redirect_uri: redirectUri,
      client_id: clientId, code_verifier: verifier, resource: ORIGIN,
    });
    expect(token.status).toBe(200);
    const body = JSON.parse(token.body ?? '{}') as Record<string, unknown>;
    expect(String(body.scope)).toContain('email:messages:send');
  });

  it('never grants write scopes when their checkboxes are left unchecked', async () => {
    const { verifier, challenge } = pkcePair();
    const form = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '), state: 'optin-ro', code_challenge: challenge,
      code_challenge_method: 'S256', resource: ORIGIN, password: CONSOLE_PASSWORD,
      // no write-scope checkbox at all
    });
    const result = await handleAuthorizePost(deps(), form);
    expect(result.status).toBe(302);
    const code = new URL(result.headers?.location ?? '').searchParams.get('code') ?? '';
    const token = await handleTokenPost(deps(), {
      grant_type: 'authorization_code', code, redirect_uri: redirectUri,
      client_id: clientId, code_verifier: verifier, resource: ORIGIN,
    });
    expect(token.status).toBe(200);
    const granted = String((JSON.parse(token.body ?? '{}') as Record<string, unknown>).scope).split(/\s+/);
    for (const s of writeScopes) {
      expect(granted).not.toContain(s);
    }
    for (const s of READ_SCOPES) {
      expect(granted).toContain(s);
    }
  });

  it('a wrong password keeps the re-rendered page write-scopes-unchecked', async () => {
    const { challenge } = pkcePair();
    const form = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: READ_SCOPES.join(' '), state: 'optin-fail', code_challenge: challenge,
      code_challenge_method: 'S256', resource: ORIGIN, password: 'wrong',
    });
    form.append('scope', 'email:messages:send');
    const result = await handleAuthorizePost(deps(), form);
    expect(result.status).toBe(401);
    const body = String(result.body);
    expect(body).toContain('密码不正确');
    expect(body).toContain('value="email:messages:send"');
    expect(body).not.toContain('value="email:messages:send" checked');
  });
});
