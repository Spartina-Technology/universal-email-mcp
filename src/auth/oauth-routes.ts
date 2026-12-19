import type { EmailStore } from '../engine/db.js';
import { OAuthStore } from './oauth-store.js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTH_CODE_TTL_SECONDS,
  generateToken,
  normalizeResourceUri,
  verifyPkceS256,
} from './oauth-crypto.js';
import {
  ADVERTISED_SCOPES,
  ALL_SCOPES,
  SCOPE_DESCRIPTIONS,
  grantableScopes,
  parseScopeString,
} from './scopes.js';
import { verifyConsolePassword } from '../http/session.js';

/**
 * V0.5 — OAuth 2.1 authorization server endpoints for the MCP resource
 * (MCP spec 2025-11-25 + RFC 8414/9728/7591/8707/7009, PKCE S256).
 *
 * Surface:
 *   GET  /.well-known/oauth-authorization-server        AS metadata (RFC 8414)
 *   GET  /.well-known/oauth-protected-resource[/mcp]    PRM (RFC 9728)
 *   POST /oauth/register                                Dynamic Client Registration (RFC 7591)
 *   GET  /oauth/authorize                               consent page (HTML)
 *   POST /oauth/authorize                               consent approval → 302 with code
 *   POST /oauth/token                                   authorization_code / refresh_token
 *   POST /oauth/revoke                                  RFC 7009 revocation
 *
 * Security model:
 *  - Dynamic clients get client_id only (public clients, PKCE, auth method 'none').
 *  - NO token can be issued without the owner completing the consent page
 *    with the console password (CONSOLE_PASSWORD) — anonymous access to real
 *    mailboxes is impossible even with open DCR.
 *  - The DEFAULT granted scope set is read-only; write scopes must be
 *    explicitly selected on the consent page.
 *  - Access tokens bind to the RFC 8707 `resource` audience and are checked
 *    on every /mcp request.
 */

export interface OAuthRouteDeps {
  db: EmailStore;
  origin: string;
  consolePassword: string | null;
  /**
   * 'password' (default): the consent form requires the console password —
   * used wherever REAL mailbox credentials exist (production).
   * 'open': no password; the owner still explicitly clicks 确认授权 on the
   * consent page (human in the loop), but no secret is typed. Only used on
   * Preview deployments (isolated DB, no real mailbox credentials).
   */
  consentMode?: 'password' | 'open';
}

export interface RouteResult {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

/**
 * Resolves the consent mode from the environment.
 *
 * Red line: production NEVER runs passwordless consent. Even if
 * EMAIL_OAUTH_CONSENT_MODE=open is (mis)configured on a production
 * deployment, VERCEL_ENV=production forces 'password'. 'open' is honored
 * only on preview/development deployments (isolated DB, no real mailbox
 * credentials) where the owner still clicks 确认授权 on the consent page.
 */
export function resolveConsentMode(
  env: Record<string, string | undefined> = process.env,
): 'password' | 'open' {
  if (env.VERCEL_ENV === 'production') return 'password';
  return env.EMAIL_OAUTH_CONSENT_MODE === 'open' ? 'open' : 'password';
}

const OAUTH_ERROR_STATUS: Record<string, number> = {
  invalid_request: 400,
  invalid_client: 401,
  invalid_grant: 400,
  invalid_scope: 400,
  unsupported_grant_type: 400,
  unsupported_response_type: 400,
  access_denied: 400,
  server_error: 500,
};

function oauthError(error: string, description: string, status?: number, headers?: Record<string, string>): RouteResult {
  return {
    status: status ?? OAUTH_ERROR_STATUS[error] ?? 400,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(headers ?? {}) },
    body: JSON.stringify({ error, error_description: description }),
  };
}

function jsonResponse(payload: unknown, status = 200, headers?: Record<string, string>): RouteResult {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...(headers ?? {}) },
    body: JSON.stringify(payload, null, 2),
  };
}

// ---------------------------------------------------------------- metadata

export function authorizationServerMetadata(origin: string): Record<string, unknown> {
  const issuer = normalizeResourceUri(origin) ?? origin;
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    registration_endpoint: `${issuer}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...ADVERTISED_SCOPES],
    service_documentation: `${issuer}/docs/CHATGPT_SETUP_CN.md`,
  };
}

export function protectedResourceMetadata(origin: string): Record<string, unknown> {
  const issuer = normalizeResourceUri(origin) ?? origin;
  return {
    resource: issuer,
    authorization_servers: [issuer],
    scopes_supported: [...ADVERTISED_SCOPES],
    bearer_methods_supported: ['header'],
    resource_documentation: `${issuer}/docs/CHATGPT_SETUP_CN.md`,
    'mcp_server_url': `${issuer}/mcp`,
  };
}

/** WWW-Authenticate challenge for a 401 from the MCP resource. */
export function mcpChallengeHeader(origin: string): string {
  const issuer = normalizeResourceUri(origin) ?? origin;
  return `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource", scope="${ADVERTISED_SCOPES.join(' ')}"`;
}

/** WWW-Authenticate challenge for a 403 insufficient-scope response. */
export function insufficientScopeHeader(requiredScope: string): string {
  return `Bearer error="insufficient_scope", error_description="tool requires scope '${requiredScope}'", scope="${requiredScope}"`;
}

// ------------------------------------------------------------------ DCR

interface DcrBody {
  client_name?: unknown;
  redirect_uris?: unknown;
  grant_types?: unknown;
  response_types?: unknown;
  token_endpoint_auth_method?: unknown;
  scope?: unknown;
}

function validRedirectUri(uri: string): boolean {
  try {
    const url = new URL(uri);
    return url.protocol === 'https:' || url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

export async function handleDynamicClientRegistration(deps: OAuthRouteDeps, body: unknown): Promise<RouteResult> {
  const store = new OAuthStore(deps.db);
  await store.gc().catch(() => undefined);
  const input = (body ?? {}) as DcrBody;
  const clientName = typeof input.client_name === 'string' && input.client_name.trim().length > 0
    ? input.client_name.trim().slice(0, 100)
    : 'MCP client';
  const redirectUris = Array.isArray(input.redirect_uris)
    ? input.redirect_uris.filter((u): u is string => typeof u === 'string')
    : [];
  if (redirectUris.length === 0 || redirectUris.length > 10 || !redirectUris.every(validRedirectUri)) {
    return oauthError('invalid_client_metadata', 'redirect_uris must be 1..10 https:// or localhost:// URIs');
  }
  const grantTypes = Array.isArray(input.grant_types) && input.grant_types.every((g) => g === 'authorization_code' || g === 'refresh_token')
    ? (input.grant_types as string[])
    : ['authorization_code', 'refresh_token'];
  const responseTypes = Array.isArray(input.response_types) && input.response_types.every((r) => r === 'code')
    ? (input.response_types as string[])
    : ['code'];
  // Public-client AS: no client secrets are ever issued — authorization is
  // always PKCE + owner consent. Any requested auth method collapses to 'none'.
  const authMethod = 'none';
  // DCR scope ceiling is READ-ONLY regardless of what the client asks for;
  // write scopes can only come from an explicit consent-page selection.
  const scopeCeiling = ADVERTISED_SCOPES.join(' ');

  const clientId = `eamcp-cli-${crypto.randomUUID().slice(0, 8)}`;
  await store.createClient({
    client_id: clientId,
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: responseTypes,
    token_endpoint_auth_method: authMethod,
    scope: scopeCeiling,
    registration_type: 'dynamic',
  });

  return jsonResponse({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: responseTypes,
    token_endpoint_auth_method: 'none',
    scope: scopeCeiling,
  }, 201);
}

// ------------------------------------------------------------------ authorize (consent page)

interface AuthorizeQuery {
  response_type: string;
  client_id: string;
  redirect_uri: string;
  scope: string;
  state: string;
  code_challenge: string;
  code_challenge_method: string;
  resource: string;
}

function parseAuthorizeQuery(query: URLSearchParams): AuthorizeQuery {
  return {
    response_type: query.get('response_type') ?? '',
    client_id: query.get('client_id') ?? '',
    redirect_uri: query.get('redirect_uri') ?? '',
    scope: query.get('scope') ?? '',
    state: query.get('state') ?? '',
    code_challenge: query.get('code_challenge') ?? '',
    code_challenge_method: query.get('code_challenge_method') ?? '',
    resource: query.get('resource') ?? '',
  };
}

/**
 * Write scopes that are NOT part of the requested/granted set — offered on
 * the consent page as explicit opt-in checkboxes (never pre-checked).
 */
function writeOptInScopes(grantedOrRequested: string[]): string[] {
  return ALL_SCOPES.filter((s) => !s.endsWith(':read') && !grantedOrRequested.includes(s));
}

function renderConsentPage(params: AuthorizeQuery, clientName: string, scopes: string[], additionalScopes: string[], error: string | null, consentMode: 'password' | 'open' = 'password'): string {
  const scopeRows = scopes
    .map(
      (s) =>
        `<li><label class="scopel ${s.endsWith(':read') ? 'is-read' : 'is-write'}"><input type="checkbox" name="scope" value="${s}" checked> <code>${s}</code> — ${SCOPE_DESCRIPTIONS[s] ?? ''}</label></li>`,
    )
    .join('\n');
  // Write scopes the client did not request: the owner MAY grant them by
  // checking the box, but the default stays read-only (never pre-checked).
  const additionalRows = additionalScopes
    .map(
      (s) =>
        `<li><label class="scopel is-write"><input type="checkbox" name="scope" value="${s}"> <code>${s}</code> — ${SCOPE_DESCRIPTIONS[s] ?? ''}</label></li>`,
    )
    .join('\n');
  const additionalBlock = additionalScopes.length === 0
    ? ''
    : `<p class="optin-head">可选写入权限（默认不授予，如需启用请手动勾选）：</p><ul>${additionalRows}</ul>`;
  const hidden = [
    ['response_type', params.response_type.length > 0 ? params.response_type : 'code'],
    ['client_id', params.client_id],
    ['redirect_uri', params.redirect_uri],
    ['scope', params.scope],
    ['state', params.state],
    ['code_challenge', params.code_challenge],
    ['code_challenge_method', params.code_challenge_method],
    ['resource', params.resource],
  ]
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(String(v))}">`)
    .join('\n');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权确认 · Universal Email MCP</title>
<style>
  body { font: 14px/1.6 system-ui, sans-serif; display: flex; min-height: 100vh; align-items: center; justify-content: center; background: #f4f6fa; margin: 0; }
  .box { background: #fff; border: 1px solid #d8dee8; border-radius: 10px; padding: 28px 32px; width: 460px; }
  h1 { font-size: 17px; margin: 0 0 6px; }
  .client { color: #10233f; font-weight: 600; }
  .warn { color: #5b6472; font-size: 12px; margin: 10px 0 14px; }
  ul { list-style: none; margin: 0 0 16px; padding: 0; }
  li { margin: 6px 0; }
  .scopel { display: block; background: #f6f8fb; border: 1px solid #e2e8f1; border-radius: 6px; padding: 8px 10px; }
  .scopel.is-write { background: #fff7ec; border-color: #f2d9b0; }
  .optin-head { color: #5b6472; font-size: 12px; margin: 4px 0 0; }
  code { font-size: 12px; color: #10233f; }
  input[type="password"] { width: 100%; padding: 9px 10px; margin: 4px 0 14px; border: 1px solid #c8d2e0; border-radius: 6px; box-sizing: border-box; }
  button { width: 100%; padding: 9px; background: #10233f; color: #fff; border: 0; border-radius: 6px; font-size: 14px; cursor: pointer; }
  .deny { background: none; color: #8f1d16; margin-top: 8px; }
  .err { color: #8f1d16; background: #fbe0de; padding: 8px 10px; border-radius: 6px; margin-bottom: 12px; font-size: 13px; }
</style></head><body>
<div class="box">
  <h1>授权确认</h1>
  <p>应用 <span class="client">${escapeHtml(clientName)}</span> 请求访问 Universal Email MCP（远程邮件引擎）。</p>
  <p class="warn">默认仅授予只读权限。发送类工具始终受审批、Allowlist、额度与全局禁发控制；授权不会绕过任何发送保护。请核对下面每项权限后确认。</p>
  ${error === null ? '' : `<div class="err">${escapeHtml(error)}</div>`}
  <form method="post" action="/oauth/authorize">
    ${hidden}
    <ul>${scopeRows}</ul>
    ${additionalBlock}
    ${consentMode === 'open'
      ? ''
      : `<label for="password">控制台密码（Owner 确认）</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>`}
    <button type="submit">确认授权</button>
    <button type="submit" name="deny" value="1" class="deny">拒绝</button>
  </form>
</div></body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

/** GET /oauth/authorize — render the consent page after validating the request. */
export async function handleAuthorizeGet(deps: OAuthRouteDeps, query: URLSearchParams): Promise<RouteResult> {
  const params = parseAuthorizeQuery(query);
  const check = await validateAuthorizeRequest(deps, params);
  if (typeof check === 'string') {
    // RFC 6749 §4.1.2.1: never redirect on an invalid/unknown redirect_uri —
    // show the error inline so we cannot become an open redirector.
    return {
      status: 400,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>授权失败</title></head><body style="font:14px/1.6 system-ui,sans-serif;max-width:520px;margin:60px auto"><h2>授权请求无效</h2><p><code>${escapeHtml(check)}</code></p><p><a href="/">返回</a></p></body></html>`,
    };
  }
  const { client, scopes } = check;
  return {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    body: renderConsentPage(params, client.client_name, scopes, writeOptInScopes(scopes), null, deps.consentMode ?? 'password'),
  };
}

async function validateAuthorizeRequest(
  deps: OAuthRouteDeps,
  params: AuthorizeQuery,
): Promise<{ client: OAuthClientOf; scopes: string[] } | string> {
  const store = new OAuthStore(deps.db);
  if (params.response_type !== 'code') {
    return 'response_type 必须为 code';
  }
  if (params.client_id.length === 0) {
    return '缺少 client_id';
  }
  const client = await store.getClient(params.client_id);
  if (client === undefined) {
    return `未知 client_id：${params.client_id}`;
  }
  if (params.redirect_uri.length === 0 || !store.redirectUris(client).includes(params.redirect_uri)) {
    return 'redirect_uri 与客户端注册不一致';
  }
  if (params.code_challenge.length === 0 || params.code_challenge_method !== 'S256') {
    return '必须使用 PKCE code_challenge_method=S256';
  }
  const resource = normalizeResourceUri(params.resource);
  if (resource === null) {
    return '缺少有效的 resource 参数（RFC 8707，必须指向本 MCP server）';
  }
  // RFC 8707: this AS only mints tokens for ITS OWN resource — the resource
  // host must match the AS origin (path variants /mcp or host-only allowed).
  const origin = normalizeResourceUri(deps.origin) ?? deps.origin;
  const resourceHost = resource.slice(0, resource.indexOf('/', resource.indexOf('//') + 2));
  const originHost = origin.slice(0, origin.indexOf('/', origin.indexOf('//') + 2));
  if (resourceHost !== originHost) {
    return `resource 参数必须指向本 MCP server（${originHost}）`;
  }
  const requested = parseScopeString(params.scope);
  if (requested.length === 0) {
    // Per the MCP scope-selection strategy, no/empty scope falls back to the
    // advertised (read-only) default set.
    return { client, scopes: [...ADVERTISED_SCOPES] };
  }
  return { client, scopes: grantableScopes(requested) };
}

type OAuthClientOf = NonNullable<Awaited<ReturnType<OAuthStore['getClient']>>>;

/** POST /oauth/authorize — verify consent form (password + scopes) and issue the code. */
export async function handleAuthorizePost(deps: OAuthRouteDeps, form: URLSearchParams): Promise<RouteResult> {
  const params = parseAuthorizeQuery(form);
  // The POST body comes from OUR consent form; when the GET render already
  // validated the request, response_type is implicitly 'code'. Keep the form
  // authoritative but tolerate a missing field (defensive parity with the
  // rendered hidden inputs).
  if (params.response_type.length === 0) {
    params.response_type = 'code';
  }
  const check = await validateAuthorizeRequest(deps, params);
  if (typeof check === 'string') {
    return {
      status: 400,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>授权失败</title></head><body style="font:14px/1.6 system-ui,sans-serif;max-width:520px;margin:60px auto"><h2>授权请求无效</h2><p><code>${escapeHtml(check)}</code></p></body></html>`,
    };
  }
  const { client, scopes } = check;

  if (form.get('deny') === '1') {
    const sep = params.redirect_uri.includes('?') ? '&' : '?';
    return {
      status: 302,
      headers: { location: `${params.redirect_uri}${sep}error=access_denied&state=${encodeURIComponent(params.state)}` },
    };
  }

  if ((deps.consentMode ?? 'password') === 'password') {
    if (deps.consolePassword === null || deps.consolePassword.length === 0) {
      return {
        status: 503,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<!doctype html><html lang="zh-CN"><body style="font:14px system-ui;max-width:520px;margin:60px auto"><h2>未配置 CONSOLE_PASSWORD</h2><p>授权确认需要 Owner 密码；生产环境必须配置 CONSOLE_PASSWORD。</p></body></html>',
      };
    }
    const password = form.get('password') ?? '';
    if (!verifyConsolePassword(password, deps.consolePassword)) {
      return {
        status: 401,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: renderConsentPage(params, client.client_name, scopes, writeOptInScopes(scopes), '密码不正确'),
      };
    }
  }
  // 'open' mode (Preview only): no password — the explicit 确认授权 click on
  // the consent page IS the owner confirmation (human in the loop preserved).

  // Enforce: write scopes only when the owner explicitly checked them.
  // Scope values may arrive as one space-joined string or as individual
  // fields — normalize both.
  const checkedScopes = form
    .getAll('scope')
    .flatMap((s) => (typeof s === 'string' ? s.split(/\s+/) : []))
    .filter((s) => s.length > 0);
  const granted = grantableScopes(checkedScopes);
  if (granted.length === 0) {
    return {
      status: 400,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: renderConsentPage(params, client.client_name, scopes, writeOptInScopes(scopes), '至少选择一项权限'),
    };
  }

  const store = new OAuthStore(deps.db);
  const code = generateToken('code');
  await store.createCode({
    code,
    client_id: params.client_id,
    redirect_uri: params.redirect_uri,
    scope: granted.join(' '),
    resource: normalizeResourceUri(params.resource) ?? '',
    code_challenge: params.code_challenge,
    code_challenge_method: 'S256',
    ttlSeconds: AUTH_CODE_TTL_SECONDS,
  });
  await store.recordConsent(params.client_id, granted.join(' '));

  const sep = params.redirect_uri.includes('?') ? '&' : '?';
  return {
    status: 302,
    headers: {
      location: `${params.redirect_uri}${sep}code=${encodeURIComponent(code)}&state=${encodeURIComponent(params.state)}`,
      'cache-control': 'no-store',
    },
  };
}

// ------------------------------------------------------------------ token

interface TokenBody {
  grant_type?: unknown;
  code?: unknown;
  redirect_uri?: unknown;
  client_id?: unknown;
  code_verifier?: unknown;
  refresh_token?: unknown;
  resource?: unknown;
}

export async function handleTokenPost(deps: OAuthRouteDeps, body: unknown): Promise<RouteResult> {
  const store = new OAuthStore(deps.db);
  await store.gc().catch(() => undefined);
  const input = (body ?? {}) as TokenBody;
  const clientId = typeof input.client_id === 'string' ? input.client_id : '';

  if (input.grant_type === 'authorization_code') {
    return await tokenForAuthorizationCode(deps, store, input, clientId);
  }
  if (input.grant_type === 'refresh_token') {
    return await tokenForRefreshToken(deps, store, input, clientId);
  }
  return oauthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
}

async function tokenForAuthorizationCode(
  deps: OAuthRouteDeps,
  store: OAuthStore,
  input: TokenBody,
  clientId: string,
): Promise<RouteResult> {
  if (typeof input.code !== 'string' || input.code.length === 0) {
    return oauthError('invalid_request', 'code is required');
  }
  if (typeof input.code_verifier !== 'string' || input.code_verifier.length === 0) {
    return oauthError('invalid_request', 'code_verifier (PKCE) is required');
  }
  const redirectUri = typeof input.redirect_uri === 'string' ? input.redirect_uri : '';
  const record = await store.getCode(input.code);
  if (record === undefined) {
    return oauthError('invalid_grant', 'unknown authorization code');
  }
  if (record.client_id !== clientId || clientId.length === 0) {
    return oauthError('invalid_grant', 'client_id mismatch');
  }
  if (record.redirect_uri !== redirectUri) {
    return oauthError('invalid_grant', 'redirect_uri mismatch');
  }
  if (record.expires_at < new Date().toISOString()) {
    return oauthError('invalid_grant', 'authorization code expired');
  }
  if (!verifyPkceS256(input.code_verifier, record.code_challenge)) {
    return oauthError('invalid_grant', 'PKCE verification failed');
  }
  // RFC 8707: the resource parameter at the token endpoint must match the one
  // from the authorization request (audience binding).
  const resource = normalizeResourceUri(typeof input.resource === 'string' ? input.resource : null);
  if (resource === null || resource !== record.resource) {
    return oauthError('invalid_grant', 'resource parameter mismatch');
  }
  const consumed = await store.consumeCode(input.code);
  if (!consumed) {
    return oauthError('invalid_grant', 'authorization code already used');
  }

  const accessToken = generateToken('access');
  const refreshToken = generateToken('refresh');
  await store.createTokens({
    accessToken,
    refreshToken,
    client_id: record.client_id,
    scope: record.scope,
    resource: record.resource,
  });
  return jsonResponse(
    {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: record.scope,
    },
    200,
    { 'cache-control': 'no-store' },
  );
}

async function tokenForRefreshToken(
  deps: OAuthRouteDeps,
  store: OAuthStore,
  input: TokenBody,
  clientId: string,
): Promise<RouteResult> {
  if (typeof input.refresh_token !== 'string' || input.refresh_token.length === 0) {
    return oauthError('invalid_request', 'refresh_token is required');
  }
  const record = await store.getRefreshToken(input.refresh_token);
  if (record === undefined || record.client_id !== clientId || clientId.length === 0) {
    return oauthError('invalid_grant', 'unknown refresh token');
  }
  if (record.revoked_at !== null || record.rotated_at !== null) {
    // Reuse of a rotated refresh token: revoke everything for this client.
    await store.revokeAllClientTokens(clientId);
    return oauthError('invalid_grant', 'refresh token already rotated — all client tokens revoked');
  }
  if (record.expires_at < new Date().toISOString()) {
    return oauthError('invalid_grant', 'refresh token expired');
  }
  const resource = normalizeResourceUri(typeof input.resource === 'string' ? input.resource : null);
  if (resource === null || resource !== record.resource) {
    return oauthError('invalid_grant', 'resource parameter mismatch');
  }

  const accessToken = generateToken('access');
  const refreshToken = generateToken('refresh');
  await store.markRefreshRotated(input.refresh_token);
  await store.createTokens({
    accessToken,
    refreshToken,
    client_id: record.client_id,
    scope: record.scope,
    resource: record.resource,
  });
  return jsonResponse(
    {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: record.scope,
    },
    200,
    { 'cache-control': 'no-store' },
  );
}

// ------------------------------------------------------------------ revoke

export async function handleRevokePost(deps: OAuthRouteDeps, body: unknown): Promise<RouteResult> {
  const store = new OAuthStore(deps.db);
  const input = (body ?? {}) as { token?: unknown };
  if (typeof input.token === 'string' && input.token.length > 0) {
    await store.revokeToken(input.token);
  }
  // RFC 7009: always 200 even for unknown tokens (no token scanning oracle).
  return jsonResponse({}, 200);
}

// ------------------------------------------------------------------ dispatch

const WELL_KNOWN_PRM_ROOT = '/.well-known/oauth-protected-resource';
const WELL_KNOWN_PRM_MCP = '/.well-known/oauth-protected-resource/mcp';
const WELL_KNOWN_AS = '/.well-known/oauth-authorization-server';

/** Handle an OAuth route; null when the path is not an OAuth route. */
export async function handleOAuthRoute(
  deps: OAuthRouteDeps,
  path: string,
  method: string,
  query: URLSearchParams,
  body: unknown,
): Promise<RouteResult | null> {
  const origin = normalizeResourceUri(deps.origin) ?? deps.origin;
  if (method === 'GET') {
    if (path === WELL_KNOWN_AS) {
      return jsonResponse(authorizationServerMetadata(origin), 200, { 'cache-control': 'no-store' });
    }
    if (path === WELL_KNOWN_PRM_ROOT || path === WELL_KNOWN_PRM_MCP) {
      return jsonResponse(protectedResourceMetadata(origin), 200, { 'cache-control': 'no-store' });
    }
    if (path === '/oauth/authorize') {
      return await handleAuthorizeGet(deps, query);
    }
    return null;
  }
  if (method === 'POST') {
    if (path === '/oauth/register') {
      return await handleDynamicClientRegistration(deps, body);
    }
    if (path === '/oauth/authorize') {
      return await handleAuthorizePost(
        deps,
        typeof body === 'string' ? new URLSearchParams(body) : toUrlSearchParams(body),
      );
    }
    if (path === '/oauth/token') {
      return await handleTokenPost(deps, body);
    }
    if (path === '/oauth/revoke') {
      return await handleRevokePost(deps, body);
    }
    return null;
  }
  return null;
}

function toUrlSearchParams(body: unknown): URLSearchParams {
  if (body !== null && typeof body === 'object') {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (typeof value === 'string') {
        params.append(key, value);
      } else if (Array.isArray(value)) {
        for (const v of value) {
          if (typeof v === 'string') {
            params.append(key, v);
          }
        }
      }
    }
    return params;
  }
  return new URLSearchParams();
}
