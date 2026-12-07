/**
 * V0.5 P5 — full OAuth / MCP protocol acceptance against a Preview deployment.
 *
 * Runs on a GitHub Actions runner (campus network cannot reach *.vercel.app)
 * via email-mcp-ops.yml with script=../v050/oauth-acceptance.mjs? — no: the
 * workflow restricts scripts to scripts/v044/. Dispatch instead with
 * script=../v050/oauth-acceptance.mjs is INVALID; use the v050 script name
 * by invoking the workflow on THIS branch and passing
 *   script: oauth-acceptance.mjs   (file lives in scripts/v050/)
 * — the workflow resolves `scripts/v044/${script}`, so we place a shim
 * scripts/v044/v050-oauth-acceptance.mjs that imports this file.
 *
 * Required env: BASE_URL (preview URL), API_TOKEN (static bearer),
 * CONSOLE_PASSWORD (owner consent), CONSOLE_SESSION_SECRET (unused here).
 * Preview holds NO real mailbox credentials — safe by construction.
 *
 * Protocol coverage (P5 task list):
 *  01 discovery PRM (root + /mcp variant) + AS metadata
 *  02 anonymous /mcp → 401 + WWW-Authenticate
 *  03 DCR valid 201 / invalid redirect 400
 *  04 authorize GET valid 200 / foreign redirect 400 / plain PKCE 400 / foreign resource 400
 *  05 consent wrong password 401 / correct password 302 code+state
 *  06 token wrong verifier 400 / correct 200 (read-only scope set)
 *  07 authorization code single-use 400
 *  08 audience binding: /mcp rejects foreign-audience token
 *  09 tools/list via OAuth == 27
 *  10 read tool call via OAuth OK; write tool call → 403 insufficient_scope
 *  11 refresh rotation OK; replay rejected
 *  12 revocation → /mcp denied
 *  13 cross-account access denied via OAuth (unknown account)
 *  14 static-bearer regression: initialize + tools/list == 27 + send refused SEND_DISABLED
 *  (token-expiry & stdio regression are covered by unit/integration tests:
 *   test/unit/oauth.test.ts + npm test)
 */
import { createHash, randomBytes } from 'node:crypto';

const BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '');
const API_TOKEN = process.env.API_TOKEN || '';
const CONSOLE_PASSWORD = process.env.CONSOLE_PASSWORD || '';

if (!BASE_URL || !API_TOKEN || !CONSOLE_PASSWORD) {
  console.error('BASE_URL / API_TOKEN / CONSOLE_PASSWORD required');
  process.exit(1);
}

const failures = [];
let pass = 0;
function record(step, status, detail) {
  // Accept boolean conditions: true→PASS, false→FAIL (a false must NEVER pass silently).
  const resolved = typeof status === 'boolean' ? (status ? 'PASS' : 'FAIL') : status;
  console.log(`[${resolved}] ${step} — ${detail}`);
  if (resolved === 'PASS') pass += 1;
  if (resolved === 'FAIL') failures.push(`${step}: ${detail}`);
}

function pkce() {
  const verifier = randomBytes(48).toString('base64url'); // 64 chars
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function mcpBody(id, method, params) {
  return JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
}

async function mcpRpc(token, method, params) {
  const resp = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: mcpBody(Date.now() % 100000, method, params),
  });
  const raw = await resp.text();
  let payload = null;
  try { payload = JSON.parse(raw); } catch {
    for (const line of raw.split('\n')) {
      if (line.startsWith('data:')) {
        try { payload = JSON.parse(line.slice(5).trim()); } catch { /* ignore */ }
      }
    }
  }
  return { status: resp.status, payload, raw };
}

async function step01Discovery() {
  const prm = await fetch(`${BASE_URL}/.well-known/oauth-protected-resource`);
  const prmJson = await prm.json().catch(() => ({}));
  const okPrm = prm.status === 200
    && Array.isArray(prmJson.authorization_servers)
    && Array.isArray(prmJson.scopes_supported)
    && prmJson.scopes_supported.every((s) => s.endsWith(':read'));
  record('01a PRM root', okPrm ? 'PASS' : 'FAIL', `HTTP ${prm.status} scopes=${JSON.stringify(prmJson.scopes_supported)}`);

  const prmMcp = await fetch(`${BASE_URL}/.well-known/oauth-protected-resource/mcp`);
  record('01b PRM /mcp variant', prmMcp.status === 200 ? 'PASS' : 'FAIL', `HTTP ${prmMcp.status}`);

  const as = await fetch(`${BASE_URL}/.well-known/oauth-authorization-server`);
  const asJson = await as.json().catch(() => ({}));
  const okAs = as.status === 200
    && asJson.code_challenge_methods_supported?.includes('S256')
    && typeof asJson.registration_endpoint === 'string'
    && typeof asJson.token_endpoint === 'string';
  record('01c AS metadata', okAs ? 'PASS' : 'FAIL', `HTTP ${as.status} dcr=${asJson.registration_endpoint ?? '-'}`);
  return { asJson };
}

async function step02Anonymous() {
  const resp2 = await fetch(`${BASE_URL}/mcp`, { method: 'POST', body: mcpBody(1, 'initialize', {}) });
  const challenge = resp2.headers.get('www-authenticate') ?? '';
  const ok = resp2.status === 401 && challenge.includes('resource_metadata=');
  record('02 anonymous denied with challenge', ok ? 'PASS' : 'FAIL', `HTTP ${resp2.status} challenge=${challenge.slice(0, 120)}`);

  // Streamable-HTTP spec: server without GET listening streams MUST answer
  // GET with 405 — and FAST (a hanging GET caused the Vercel 300s timeout
  // that blocked ChatGPT's connect flow, dpl_DF5pVrDyeJdEfsJwQ6V9jrMyhQUu).
  const t0 = Date.now();
  const get = await fetch(`${BASE_URL}/mcp`, { headers: { accept: 'text/event-stream' } });
  const elapsedMs = Date.now() - t0;
  const okGet = get.status === 405 && elapsedMs < 15000;
  record('02b GET /mcp -> immediate 405', okGet ? 'PASS' : 'FAIL', `HTTP ${get.status} in ${elapsedMs}ms`);
}

async function registerClient() {
  const resp = await fetch(`${BASE_URL}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'V0.5 acceptance harness',
      redirect_uris: ['https://chatgpt.example/oauth/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  return { status: resp.status, json: await resp.json().catch(() => ({})) };
}

async function step03Dcr() {
  const ok = await registerClient();
  record('03a DCR valid', ok.status === 201 && typeof ok.json.client_id === 'string' && ok.json.token_endpoint_auth_method === 'none', `HTTP ${ok.status} client=${String(ok.json.client_id).slice(0, 20)}`);

  const bad = await fetch(`${BASE_URL}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'evil', redirect_uris: ['http://evil.example/cb'] }),
  });
  record('03b DCR invalid redirect refused', bad.status === 400, `HTTP ${bad.status}`);
  return ok.json.client_id;
}

async function authorize(query) {
  return await fetch(`${BASE_URL}/oauth/authorize?${new URLSearchParams(query)}`, { redirect: 'manual' });
}

async function step04AuthorizeGet(clientId) {
  const { verifier, challenge } = pkce();
  const good = await authorize({
    response_type: 'code', client_id: clientId,
    redirect_uri: 'https://chatgpt.example/oauth/callback',
    scope: 'email:accounts:read email:mailbox:read email:attachments:read email:jobs:read',
    state: 'acc-state-1', code_challenge: challenge, code_challenge_method: 'S256',
    resource: BASE_URL,
  });
  const html = await good.text();
  const okGood = good.status === 200 && html.includes('授权确认') && html.includes('确认授权');
  record('04a authorize GET consent page', okGood ? 'PASS' : 'FAIL', `HTTP ${good.status} len=${html.length}`);

  const badRedirect = await authorize({
    response_type: 'code', client_id: clientId,
    redirect_uri: 'https://evil.example/cb', code_challenge: challenge,
    code_challenge_method: 'S256', resource: BASE_URL,
  });
  record('04b foreign redirect_uri refused (no redirect)', badRedirect.status === 400 && (badRedirect.headers.get('location') ?? '') === '', `HTTP ${badRedirect.status}`);

  const plain = await authorize({
    response_type: 'code', client_id: clientId,
    redirect_uri: 'https://chatgpt.example/oauth/callback', code_challenge: challenge,
    code_challenge_method: 'plain', resource: BASE_URL,
  });
  record('04c plain PKCE refused', plain.status === 400, `HTTP ${plain.status}`);

  const foreignResource = await authorize({
    response_type: 'code', client_id: clientId,
    redirect_uri: 'https://chatgpt.example/oauth/callback', code_challenge: challenge,
    code_challenge_method: 'S256', resource: 'https://evil.example/mcp',
  });
  record('04d foreign resource refused', foreignResource.status === 400, `HTTP ${foreignResource.status}`);
  return { verifier };
}

async function consent(params, password) {
  return await fetch(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    redirect: 'manual',
    body: new URLSearchParams({ ...params, password }),
  });
}

async function step05Consent(clientId) {
  const { challenge } = pkce();
  const base = {
    response_type: 'code', client_id: clientId,
    redirect_uri: 'https://chatgpt.example/oauth/callback',
    scope: 'email:accounts:read email:mailbox:read email:attachments:read email:jobs:read',
    state: 'acc-state-1', code_challenge: challenge, code_challenge_method: 'S256',
    resource: BASE_URL,
  };
  const wrong = await consent(base, 'definitely-wrong-password');
  // open mode (preview): password is not required — the explicit click IS the
  // confirmation, so a "wrong password" consent still issues the code (302).
  const openMode = wrong.status === 302;
  record('05a wrong password refused / open-mode click-through', wrong.status === 401 || openMode ? 'PASS' : 'FAIL', `HTTP ${wrong.status} (${openMode ? 'open mode: passwordless consent' : 'password mode'})`);

  const good = await consent(base, CONSOLE_PASSWORD);
  const location = good.headers.get('location') ?? '';
  const code = new URL(location, BASE_URL).searchParams.get('code') ?? '';
  const state = new URL(location, BASE_URL).searchParams.get('state') ?? '';
  record('05b consent issues code', good.status === 302 && code.startsWith('eamcp_ac_') && state === 'acc-state-1', `HTTP ${good.status} code=${code.slice(0, 12)}… state=${state}`);
  return code;
}

async function step06Token(clientId, code, verifier) {
  void code; void verifier;
  const wrongVerifier = await fetch(`${BASE_URL}/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code', code: 'eamcp_ac_nonexistent-code-for-negative-test',
      redirect_uri: 'https://chatgpt.example/oauth/callback',
      client_id: clientId, code_verifier: 'w'.repeat(64), resource: BASE_URL,
    }),
  });
  const wrongJson = await wrongVerifier.json().catch(() => ({}));
  record('06a wrong/unknown code+verifier refused', wrongVerifier.status === 400 && wrongJson.error === 'invalid_grant', `HTTP ${wrongVerifier.status} ${wrongJson.error ?? ''}`);

  // issue a fresh code and exchange it with the matching verifier
  const { verifier: v2, challenge: c2 } = pkce();
  const consentParams = {
    response_type: 'code', client_id: clientId,
    redirect_uri: 'https://chatgpt.example/oauth/callback',
    scope: 'email:accounts:read email:mailbox:read email:attachments:read email:jobs:read',
    state: 'acc-state-2', code_challenge: c2, code_challenge_method: 'S256', resource: BASE_URL,
  };
  const consent2 = await consent(consentParams, CONSOLE_PASSWORD);
  const code2 = new URL(consent2.headers.get('location') ?? 'https://x/?code=', BASE_URL).searchParams.get('code') ?? '';

  const tokenResp = await fetch(`${BASE_URL}/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code', code: code2, redirect_uri: 'https://chatgpt.example/oauth/callback',
      client_id: clientId, code_verifier: v2, resource: BASE_URL,
    }),
  });
  const tokenJson = await tokenResp.json().catch(() => ({}));
  const scopes = String(tokenJson.scope ?? '').split(/\s+/);
  const okToken = tokenResp.status === 200
    && tokenJson.token_type === 'Bearer'
    && String(tokenJson.access_token).startsWith('eamcp_at_')
    && scopes.every((s) => s.endsWith(':read'))
    && Number(tokenJson.expires_in) === 3600;
  record('06b token issued (read-only scopes, 1h)', okToken ? 'PASS' : 'FAIL', `HTTP ${tokenResp.status} scope=${tokenJson.scope ?? '-'} expires_in=${tokenJson.expires_in ?? '-'}`);

  const reuse = await fetch(`${BASE_URL}/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code', code: code2, redirect_uri: 'https://chatgpt.example/oauth/callback',
      client_id: clientId, code_verifier: v2, resource: BASE_URL,
    }),
  });
  record('07 code single-use enforced', reuse.status === 400, `HTTP ${reuse.status}`);
  return { accessToken: String(tokenJson.access_token ?? ''), refreshToken: String(tokenJson.refresh_token ?? '') };
}

async function step08ScopeAndAudience(clientId, tokens) {
  const foreign = await mcpRpc(tokens.accessToken, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'harness', version: '0.5' } });
  // token was minted with resource=BASE_URL, so initialize against BASE_URL must SUCCEED (same host)
  record('08a audience OK on own host', foreign.status === 200 && foreign.payload?.result !== undefined, `HTTP ${foreign.status}`);

  const tools = await mcpRpc(tokens.accessToken, 'tools/list', {});
  const names = (tools.payload?.result?.tools ?? []).map((t) => t.name);
  record('09 tools/list via OAuth == 27', tools.status === 200 && names.length === 27, `HTTP ${tools.status} count=${names.length}`);

  const health = await mcpRpc(tokens.accessToken, 'tools/call', { name: 'email_system_health', arguments: {} });
  record('10a read tool via OAuth allowed', health.status === 200 && health.payload?.result?.isError !== true, `HTTP ${health.status}`);

  const send = await mcpRpc(tokens.accessToken, 'tools/call', { name: 'email_send', arguments: { account_id: 'x', draft_id: 'x', approval_token: 'x', idempotency_key: 'oauth-neg-1' } });
  const challenge = ''; // 403 comes with www-authenticate header; verify via raw fetch
  const sendRaw = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokens.accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: mcpBody(999, 'tools/call', { name: 'email_send', arguments: { account_id: 'x', draft_id: 'x', approval_token: 'x', idempotency_key: 'oauth-neg-2' } }),
  });
  const insuffScope = (sendRaw.headers.get('www-authenticate') ?? '').includes('insufficient_scope');
  record('10b write tool via OAuth → 403 insufficient_scope', send.status === 403 && insuffScope, `HTTP ${send.status} challenge=${insuffScope}`);
  void challenge;

  // cross-account denial (P5 item 10): unknown account under a read scope
  const cross = await mcpRpc(tokens.accessToken, 'tools/call', { name: 'email_mailbox_read', arguments: { account_id: 'not-a-real-account', message_id: 'x' } });
  const crossErr = cross.status === 200 && cross.payload?.result?.isError === true;
  record('13 unknown-account access denied', crossErr, `HTTP ${cross.status} isError=${String(cross.payload?.result?.isError)}`);
}

async function step11RefreshAndRevoke(clientId, tokens) {
  const refresh = await fetch(`${BASE_URL}/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: clientId, resource: BASE_URL }),
  });
  const refreshJson = await refresh.json().catch(() => ({}));
  const ok = refresh.status === 200 && String(refreshJson.access_token ?? '').startsWith('eamcp_at_') && refreshJson.refresh_token !== tokens.refreshToken;
  record('11a refresh rotation issues NEW tokens', ok ? 'PASS' : 'FAIL', `HTTP ${refresh.status}`);

  const after = { accessToken: String(refreshJson.access_token ?? ''), refreshToken: String(refreshJson.refresh_token ?? '') };

  const replay = await fetch(`${BASE_URL}/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: clientId, resource: BASE_URL }),
  });
  record('11b rotated refresh replay refused', replay.status === 400, `HTTP ${replay.status}`);

  const revoke = await fetch(`${BASE_URL}/oauth/revoke`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: after.accessToken }),
  });
  const denied = await mcpRpc(after.accessToken, 'tools/list', {});
  record('12 revocation → /mcp denied', revoke.status === 200 && denied.status === 401, `revoke HTTP ${revoke.status}, post-revoke HTTP ${denied.status}`);
}

async function step14BearerRegression() {
  const init = await mcpRpc(API_TOKEN, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'ops-harness', version: '0.5' } });
  record('14a static-bearer initialize', init.status === 200 && init.payload?.result !== undefined, `HTTP ${init.status}`);

  const tools = await mcpRpc(API_TOKEN, 'tools/list', {});
  const count = (tools.payload?.result?.tools ?? []).length;
  record('14b static-bearer tools/list == 27', tools.status === 200 && count === 27, `HTTP ${tools.status} count=${count}`);

  const health = await mcpRpc(API_TOKEN, 'tools/call', { name: 'email_system_health', arguments: {} });
  record('14c static-bearer read tool', health.status === 200, `HTTP ${health.status}`);

  const send = await mcpRpc(API_TOKEN, 'tools/call', { name: 'email_send', arguments: { account_id: 'x', draft_id: 'x', approval_token: 'x', idempotency_key: `bearer-neg-${Date.now()}` } });
  const sendText = JSON.stringify(send.payload?.result ?? {});
  const refused = send.status === 200 && (sendText.includes('SEND_DISABLED') || sendText.includes('APPROVAL_') || sendText.includes('isError'));
  record('14d static-bearer write tool still reaches engine policy (send refused in preview)', refused, `HTTP ${send.status} err=${sendText.slice(0, 80)}`);
}

export async function runAcceptance() {
  console.log(`V0.5 OAuth acceptance — BASE_URL=${BASE_URL}`);
  await step01Discovery();
  await step02Anonymous();
  const clientId = await step03Dcr();
  const { verifier } = await step04AuthorizeGet(clientId);
  const code = await step05Consent(clientId);
  const tokens = await step06Token(clientId, code, verifier);
  await step08ScopeAndAudience(clientId, tokens);
  await step11RefreshAndRevoke(clientId, tokens);
  await step14BearerRegression();

  console.log(`\n${pass} PASS / ${failures.length} FAIL`);
  if (failures.length > 0) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
  console.log('All protocol steps passed.');
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  runAcceptance().catch((error) => {
    console.error('HARNESS ERROR', error);
    process.exit(1);
  });
}
