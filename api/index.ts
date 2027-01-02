import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

import {
  createServerlessRuntime,
  ServerlessConfigError,
  type ServerlessRuntime,
} from '../src/runtime/serverless.js';
import { handleApiRoute, mapHttpError } from '../src/http/router.js';
import { receiptAccess, receiptPath, studioReceipts } from '../src/http/studio-receipts.js';
import { renderConsolePage, handleConsoleAction } from '../src/http/console.js';
import { handleListOptOut, unsubscribePath } from '../src/http/one-click.js';
import { renderDocPage } from '../src/http/docs.js';
import { openApiDocument } from '../src/http/openapi.js';
import {
  DEFAULT_CONSOLE_USERNAME,
  createSessionToken,
  extractSessionCookie,
  renderLoginPage,
  sessionClearCookie,
  sessionSetCookie,
  verifyConsoleIdentity,
  verifySessionToken,
} from '../src/http/session.js';
import { clientIpFromHeaders, isTrustedClientIp, parseTrustedIpList } from '../src/http/trusted-ip.js';
import { registerAllTools } from '../src/tools/register-all.js';
import { SERVER_INSTRUCTIONS } from '../src/server.js';
import { SERVER_NAME, VERSION } from '../src/version.js';
import { nowIso } from '../src/engine/ids.js';
import {
  handleOAuthRoute,
  insufficientScopeHeader,
  mcpChallengeHeader,
  resolveConsentMode,
} from '../src/auth/oauth-routes.js';
import { OAuthStore } from '../src/auth/oauth-store.js';
import { authenticateMcpRequest, checkToolCallScope, type McpAuthContext } from '../src/auth/mcp-auth.js';

/**
 * Vercel serverless entry — P0-03/P0-07/P0-09.
 *
 * One function serves every route of the engine:
 *   /                     → admin console (session auth)
 *   /console/*            → admin console pages + login/logout
 *   /api/v1/*             → REST API (Bearer EMAIL_ENGINE_API_TOKEN)
 *   /api/v1/cron/*        → cron task endpoints (Bearer CRON_SECRET)
 *   /api/v1/health        → unauthenticated liveness probe
 *   /openapi.json         → public API metadata
 *   /mcp                  → stateless Streamable HTTP MCP (Bearer token)
 *
 * Auth model differences from the local daemon (src/http/server.ts):
 *  - there is no loopback on Vercel, so every request is "remote";
 *  - the ?token= URL login is intentionally NOT accepted (P0-07);
 *  - the console uses HMAC-signed session cookies instead.
 */

export const runtime = 'nodejs';
export const maxDuration = 60;

/** Non-secret DB URL classification for bootstrap diagnostics. */
function describeDatabaseUrl(value: string | undefined): Record<string, unknown> | null {
  if (!value) return null;
  const trimmed = value.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)?.[1] ?? null;
  let database: string | null = null;
  try {
    const url = new URL(trimmed);
    database = url.pathname.replace(/^\//, '').split('/')[0]?.split('?')[0] ?? null;
  } catch {
    // A non-URL value is exactly what this diagnostic needs to identify.
  }
  return {
    scheme,
    database,
    length: value.length,
    trimmed_length: trimmed.length,
    line_count: value.split(/\r?\n/).length,
    assignment_count: (value.match(/^[A-Z][A-Z0-9_]*=/gm) ?? []).length,
    contains_database_url_key: /(?:^|\n)\s*(?:DATABASE_URL|EMAIL_ENGINE_DB_URL|DIRECT_URL)=/m.test(value),
    contains_postgres_scheme: /postgres(?:ql)?(?:\+[a-z0-9]+)?:\/\//i.test(value),
    looks_like_json: trimmed.startsWith('{') && trimmed.endsWith('}'),
    wrapped_in_quotes: /^["'].*["']$/.test(trimmed),
    has_leading_or_trailing_whitespace: value !== trimmed,
    looks_like_vercel_reference: trimmed.includes('${'),
    looks_like_file_path: trimmed.startsWith('/') || trimmed.startsWith('file:'),
  };
}

function bearerToken(request: Request): string {
  const auth = request.headers.get('authorization') ?? '';
  return auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
}

function jsonResponse(payload: unknown, status: number, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...(headers ?? {}) },
  });
}

function htmlResponse(html: string, status = 200, headers?: Record<string, string>): Response {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...(headers ?? {}) },
  });
}

async function handleMcp(
  request: Request,
  runtimeInstance: ServerlessRuntime,
  auth: McpAuthContext,
): Promise<Response> {
  // V0.5: enforce the tool→scope mapping for OAuth identities. The request
  // body must be parsed before dispatch; the transport receives a rebuilt
  // Request with the same body so behavior for the MCP SDK is unchanged.
  let payloadRequest = request;
  if (request.method === 'POST') {
    const bodyText = await request.text();
    const scopeError = checkMcpBodyScopes(auth, bodyText);
    if (scopeError !== null) {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          error: {
            code: -32602,
            message: `INSUFFICIENT_SCOPE: this identity lacks the required scope '${scopeError}'`,
            data: { required_scope: scopeError },
          },
          id: null,
        }),
        {
          status: 403,
          headers: {
            'content-type': 'application/json',
            'www-authenticate': insufficientScopeHeader(scopeError),
          },
        },
      );
    }
    payloadRequest = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: bodyText,
    });
  }

  const server = new McpServer(
    { name: SERVER_NAME, version: VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );
  registerAllTools(server, runtimeInstance.core, runtimeInstance.core.logger);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return await transport.handleRequest(payloadRequest);
}

/** Check every JSON-RPC entry of an /mcp body against the OAuth scope map. */
function checkMcpBodyScopes(auth: McpAuthContext, bodyText: string): string | null {
  if (auth.identity.kind === 'static-bearer') {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null; // transport will reject malformed bodies with its own error
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  for (const entry of entries) {
    if (entry !== null && typeof entry === 'object') {
      const missing = checkToolCallScope(auth.identity, entry as Parameters<typeof checkToolCallScope>[1]);
      if (missing !== null) {
        return missing;
      }
    }
  }
  return null;
}

function consoleConfig(request: Request): {
  secret: string;
  password: string;
  username: string;
  trustedIps: string[];
  clientIp: string | null;
} | null {
  const secret = process.env.CONSOLE_SESSION_SECRET ?? '';
  const password = process.env.CONSOLE_PASSWORD ?? '';
  if (secret.length === 0 || password.length === 0) {
    return null;
  }
  const username = process.env.CONSOLE_USERNAME ?? DEFAULT_CONSOLE_USERNAME;
  const trustedIps = parseTrustedIpList(process.env.CONSOLE_TRUSTED_IPS);
  return { secret, password, username, trustedIps, clientIp: clientIpFromHeaders(request.headers) };
}

async function handleConsole(request: Request, runtimeInstance: ServerlessRuntime, path: string): Promise<Response> {
  const config = consoleConfig(request);
  if (config === null) {
    return jsonResponse(
      { error: { code: 'CONSOLE_NOT_CONFIGURED', message: 'CONSOLE_SESSION_SECRET and CONSOLE_PASSWORD must be configured for the production console' } },
      503,
    );
  }
  const method = request.method.toUpperCase();

  if (method === 'POST' && path === '/console/login') {
    const form = new URLSearchParams(await request.text());
    const username = form.get('username') ?? '';
    const password = form.get('password') ?? '';
    if (!verifyConsoleIdentity(username, password, config.username, config.password)) {
      // Generic message: do not reveal whether the username or password failed.
      return htmlResponse(renderLoginPage('账号或密码不正确'), 401);
    }
    const token = createSessionToken(config.secret, username.trim().toLowerCase());
    return new Response(null, {
      status: 302,
      headers: { location: '/console/overview', 'set-cookie': sessionSetCookie(token) },
    });
  }
  if (method === 'POST' && path === '/console/logout') {
    return new Response(null, {
      status: 302,
      headers: { location: '/console/login', 'set-cookie': sessionClearCookie() },
    });
  }

  const token = extractSessionCookie(request.headers.get('cookie'));
  const claims = token === null ? null : verifySessionToken(config.secret, token);
  if (claims === null) {
    // Trusted-network convenience path (Owner intranet): issue a session
    // without re-entering the password. The list is empty by default, so the
    // public internet ALWAYS requires the full username + password login.
    if (method === 'GET' && isTrustedClientIp(config.clientIp, config.trustedIps)) {
      const trustedToken = createSessionToken(config.secret, DEFAULT_CONSOLE_USERNAME);
      return htmlResponse(await renderConsolePage(path === '/' ? '/console/overview' : path, runtimeInstance.core, new URL(request.url).searchParams), 200, {
        'set-cookie': sessionSetCookie(trustedToken),
      });
    }
    if (method === 'GET') {
      return htmlResponse(renderLoginPage(null), 200);
    }
    return jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'console session required' } }, 401);
  }

  // Authenticated console actions (account create/verify/status) — P0-07
  if (method === 'POST') {
    const form = new URLSearchParams(await request.text());
    const action = await handleConsoleAction(runtimeInstance.core, path, form);
    if (action === null) {
      return jsonResponse({ error: { code: 'INVALID_ARGUMENT', message: `unknown console action ${path}` } }, 400);
    }
    return new Response(null, { status: 302, headers: { location: action.redirect } });
  }
  const page = path === '/' ? '/console/overview' : path;
  const query = new URL(request.url).searchParams;
  return htmlResponse(await renderConsolePage(page, runtimeInstance.core, query));
}

export default async function handler(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  // Deployment diagnostic (no secrets): proves module load + env wiring
  // BEFORE any runtime/database work. Deployment smoke uses /api/v1/health.
  if (path === '/api/v1/boot' && method === 'GET') {
    return jsonResponse(
      {
        module: 'loaded',
        node: process.version,
        env: {
          has_production_db: Boolean(process.env.EMAIL_ENGINE_DB_URL),
          production_db_shape: describeDatabaseUrl(process.env.EMAIL_ENGINE_DB_URL),
          has_preview_db: Boolean(process.env.EMAIL_PREVIEW_DB_URL),
          preview_db_shape: describeDatabaseUrl(process.env.EMAIL_PREVIEW_DB_URL),
          vercel_env: process.env.VERCEL_ENV ?? null,
          has_api_token: Boolean(process.env.EMAIL_ENGINE_API_TOKEN),
          has_cron_secret: Boolean(process.env.CRON_SECRET),
          neon_candidates: Object.fromEntries(
            ['DATABASE_URL', 'DIRECT_URL', 'POSTGRES_URL', 'POSTGRES_URL_NON_POOLING', 'NEON_DATABASE_URL']
              .map((key) => [key, describeDatabaseUrl(process.env[key])]),
          ),
        },
        ts: nowIso(),
      },
      200,
    );
  }

  // Public documentation pages (/docs/<NAME>.md) — strict whitelist, no DB
  // needed, served before runtime bootstrap. The ChatGPT setup guide is
  // referenced by the OAuth service_documentation metadata and must not 404.
  if (path.startsWith('/docs/') && method === 'GET') {
    const docName = decodeURIComponent(path.slice('/docs/'.length));
    const docPage = renderDocPage(docName);
    if (docPage === null) {
      return jsonResponse({ error: { code: 'NOT_FOUND', message: 'unknown documentation page' } }, 404);
    }
    return htmlResponse(docPage.body ?? '', docPage.status, docPage.headers);
  }

  let runtimeInstance: ServerlessRuntime;
  try {
    runtimeInstance = await createServerlessRuntime();
  } catch (error) {
    if (error instanceof ServerlessConfigError) {
      return jsonResponse({ error: { code: 'CONFIG_MISSING', message: error.message } }, 503);
    }
    const message = error instanceof Error ? error.message : String(error);
    return jsonResponse({ error: { code: 'BOOTSTRAP_FAILED', message: message.slice(0, 300) } }, 500);
  }

  try {
    if (unsubscribePath.test(path)) return await handleListOptOut(runtimeInstance.core.db, request);
    // Liveness probe (no secrets in response)
    if (path === '/api/v1/health' && method === 'GET') {
      const revision = process.env.VERCEL_GIT_COMMIT_SHA;
      const gitCommitSha = revision?.length === 40 && /^[0-9a-f]{40}$/i.test(revision) ? revision.toLowerCase() : undefined;
      return jsonResponse({ status: 'ok', ts: nowIso(), ...(gitCommitSha ? { git_commit_sha: gitCommitSha } : {}) }, 200);
    }
    // OpenAPI metadata (public, read-only)
    if (path === '/openapi.json' && method === 'GET') {
      return jsonResponse(openApiDocument, 200);
    }

    // Cron task endpoints — GitHub Actions scheduler is the only caller
    if (path.startsWith('/api/v1/cron/')) {
      const cronSecret = process.env.CRON_SECRET ?? '';
      if (cronSecret.length === 0) {
        return jsonResponse({ error: { code: 'CONFIG_MISSING', message: 'CRON_SECRET is not configured' } }, 503);
      }
      if (bearerToken(request) !== cronSecret) {
        return jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'missing or invalid cron bearer token' } }, 401);
      }
      const task = path.slice('/api/v1/cron/'.length).replace(/\/+$/, '');
      const force = url.searchParams.get('force') === '1';
      const result = await runtimeInstance.cronTask(task, force);
      return jsonResponse(result, result.ok ? 200 : 500);
    }

    // V0.5 OAuth routes — discovery is public; token issuance requires the
    // owner's console password on the consent page (no anonymous mail access).
    // V0.7 P4: EMAIL_OAUTH_ISSUER pins the OAuth identity to the permanent
    // enterprise domain so metadata/issuer/audience never drift with the
    // deployment URL. Unset (preview/local) → derive from the request origin.
    const origin = process.env.EMAIL_OAUTH_ISSUER ?? url.origin;
    const oauthDeps = {
      db: runtimeInstance.db,
      origin,
      consolePassword: process.env.CONSOLE_PASSWORD ?? null,
      // 'open' (no password, human click only) comes from EMAIL_OAUTH_CONSENT_MODE,
      // injected only on preview deployments by the deploy workflow — and it is
      // FORCE-DISABLED in production (VERCEL_ENV=production, see resolveConsentMode).
      // Default is 'password': no anonymous access to real mailboxes.
      consentMode: resolveConsentMode(),
    };
    if (path.startsWith('/.well-known/') || path.startsWith('/oauth/')) {
      let oauthBody: unknown;
      if (method === 'POST') {
        const contentType = request.headers.get('content-type') ?? '';
        const raw = await request.text();
        if (contentType.includes('application/json')) {
          oauthBody = raw.length > 0 ? JSON.parse(raw) : {};
        } else {
          oauthBody = raw; // form-encoded (authorize) — parsed inside the handler
        }
      }
      const oauthResult = await handleOAuthRoute(oauthDeps, path, method, url.searchParams, oauthBody);
      if (oauthResult !== null) {
        return new Response(oauthResult.body ?? null, {
          status: oauthResult.status,
          headers: oauthResult.headers ?? {},
        });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: `no route for ${path}` } }, 404);
    }

    // Remote MCP endpoint — V0.5 dual identity: static bearer (existing
    // clients) OR OAuth access token with scope enforcement (ChatGPT).
    if (path === '/mcp') {
      // MCP Streamable HTTP spec: a server that does NOT offer GET listening
      // streams MUST answer GET with 405 (Allow: POST). The SDK transport in
      // stateless mode instead holds GET open as a never-ending SSE stream —
      // on Vercel that dies as a 300s Runtime Timeout and blocks ChatGPT's
      // entire connect flow ("connecting…" forever). Short-circuit here,
      // BEFORE auth, so no request shape can ever hang.
      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method Not Allowed: this server offers POST (Streamable HTTP) only' },
            id: null,
          }),
          { status: 405, headers: { 'content-type': 'application/json', allow: 'POST, OPTIONS' } },
        );
      }
      if (method === 'DELETE') {
        // stateless server keeps no sessions to terminate
        return new Response(null, { status: 405, headers: { allow: 'POST, OPTIONS' } });
      }
      const apiToken = process.env.EMAIL_ENGINE_API_TOKEN ?? '';
      const oauthStore = new OAuthStore(runtimeInstance.db);
      const auth = await authenticateMcpRequest(request, {
        staticApiToken: apiToken,
        oauth: oauthStore,
        challengeHeader: mcpChallengeHeader(origin),
        requestUrl: request.url,
      });
      if (auth.denied === true) {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (auth.wwwAuthenticate !== null) {
          headers['www-authenticate'] = auth.wwwAuthenticate;
        }
        return jsonResponse({ error: { code: auth.errorCode, message: auth.message } }, auth.status, headers);
      }
      return await handleMcp(request, runtimeInstance, auth);
    }

    // Admin console
    if (path === '/' || path.startsWith('/console')) {
      return await handleConsole(request, runtimeInstance, path);
    }

    if (path === receiptPath || path.startsWith(receiptPath + '/')) {
      const headers = { 'cache-control': 'no-store' };
      if (!receiptAccess(bearerToken(request), process.env.EMAIL_STUDIO_ORDER_TOKEN, process.env.EMAIL_ENGINE_API_TOKEN ?? '')) {
        return jsonResponse({ error: { code: 'UNAUTHORIZED' } }, 401, headers);
      }
      const raw = method === 'POST' ? await request.text() : '';
      if (raw.length > 262144) return jsonResponse({ error: { code: 'TOO_LARGE' } }, 413, headers);
      let body: unknown;
      try { body = raw ? JSON.parse(raw) : null; } catch {
        return jsonResponse({ error: { code: 'INVALID_RECEIPT' } }, 400, headers);
      }
      const result = await studioReceipts(runtimeInstance.core, method, path, body,
        id => runtimeInstance.worker.dispatchJob(id));
      return jsonResponse(result.json, result.status, headers);
    }

    // REST API
    if (path.startsWith('/api/v1/')) {
      const apiToken = process.env.EMAIL_ENGINE_API_TOKEN ?? '';
      if (apiToken.length === 0) {
        return jsonResponse({ error: { code: 'CONFIG_MISSING', message: 'EMAIL_ENGINE_API_TOKEN is not configured' } }, 503);
      }
      if (bearerToken(request) !== apiToken) {
        return jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' } }, 401);
      }
      const bodyText = method === 'POST' || method === 'PATCH' ? await request.text() : '';
      const body: Record<string, unknown> = bodyText.length > 0 ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
      // P0-04 guard: mock/demo accounts must never enter a cloud production database.
      if (path === '/api/v1/accounts' && method === 'POST' && String(body.provider) === 'mock' && process.env.EMAIL_ALLOW_MOCK_ACCOUNTS !== 'true') {
        return jsonResponse({ error: { code: 'FORBIDDEN', message: 'mock accounts are not allowed in the cloud runtime (set EMAIL_ALLOW_MOCK_ACCOUNTS=true only for scratch/staging databases)' } }, 403);
      }
      const result = await handleApiRoute(runtimeInstance.core, path, method, url.searchParams, body, {
        dispatchJob: (jobId) => runtimeInstance.worker.dispatchJob(jobId),
        drainJobs: (opts) => runtimeInstance.worker.drainDueJobs(opts),
      });
      return jsonResponse(result.json, result.status);
    }

    return jsonResponse({ error: { code: 'NOT_FOUND', message: `no route for ${path}` } }, 404);
  } catch (error) {
    const mapped = mapHttpError(error);
    if (mapped.status === 500) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ level: 'error', event: 'request_error', path, method, error: message.slice(0, 400) }));
    }
    return jsonResponse(mapped.payload, mapped.status);
  }
}
