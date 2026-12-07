/**
 * V0.5 — Preview seed + owner-acceptance chain verification.
 *
 * Seeds one SYNTHETIC mock account (fixture `demo-a` — invented example.com
 * data, no network, no real mailbox credentials) into the isolated preview
 * database, then verifies the exact chain ChatGPT will exercise:
 *
 *   REST (static bearer):  account upsert → inbox sync → accounts list
 *   OAuth (open mode):     DCR → consent page WITHOUT password field
 *                          → passwordless consent POST (确认授权 click)
 *                          → PKCE token → MCP initialize → tools/list == 27
 *                          → read-only tools/call on the synthetic account
 *                          (email_accounts_list / email_search / email_read)
 *
 * Runs on a GitHub Actions runner (campus network cannot reach *.vercel.app).
 * Required env: BASE_URL, API_TOKEN. CONSOLE_PASSWORD is accepted but ignored
 * by open-mode consent (passwordless preview; the click IS the confirmation).
 */
import { createHash, randomBytes } from 'node:crypto';

const BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '');
const API_TOKEN = process.env.API_TOKEN || '';

if (!BASE_URL || !API_TOKEN) {
  console.error('BASE_URL / API_TOKEN required');
  process.exit(1);
}

const SEED = {
  account_id: 'demo-a',
  provider: 'mock',
  email: 'alex@example.com',
  mock_fixture: 'demo-a',
  status: 'active',
};

const failures = [];
let pass = 0;
function record(step, ok, detail) {
  const resolved = typeof ok === 'boolean' ? (ok ? 'PASS' : 'FAIL') : ok;
  console.log(`[${resolved}] ${step} — ${detail}`);
  if (resolved === 'PASS') pass += 1;
  if (resolved === 'FAIL') failures.push(`${step}: ${detail}`);
}

function pkce() {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function mcpBody(id, method, params) {
  return JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
}

async function rest(path, init = {}) {
  const resp = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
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
  return { status: resp.status, payload };
}

function resultText(rpc) {
  const c = rpc.payload?.result?.content;
  return Array.isArray(c) ? c.map((b) => b.text ?? '').join('\n') : JSON.stringify(rpc.payload?.result ?? {});
}

// ---------------------------------------------------------------- seed (REST)
async function seedSyntheticAccount() {
  const upsert = await rest('/api/v1/accounts', { method: 'POST', body: JSON.stringify(SEED) });
  record('S1 seed synthetic account (mock fixture demo-a)', upsert.status === 201 || upsert.status === 200,
    `HTTP ${upsert.status} account=${upsert.json?.account_id ?? '-'} provider=${upsert.json?.provider ?? '-'}`);

  const sync = await rest('/api/v1/inbox/sync', { method: 'POST', body: JSON.stringify({}) });
  // SyncPassResult serializes camelCase (accountId/stored/errors) over REST
  const demoSync = (sync.json?.results ?? []).find((r) => (r.account_id ?? r.accountId) === SEED.account_id);
  const stored = Number(demoSync?.stored ?? demoSync?.storedCount ?? 0);
  const syncErrors = demoSync?.errors ?? [];
  const synced = sync.status === 200 && demoSync !== undefined && (!Array.isArray(syncErrors) || syncErrors.length === 0);
  record('S2 inbox sync pulls fixture mail into engine store', synced,
    `HTTP ${sync.status} stored=${stored} errors=${JSON.stringify(syncErrors).slice(0, 120)}`);

  const list = await rest('/api/v1/accounts');
  const found = (list.json?.accounts ?? []).find((a) => a.account_id === SEED.account_id);
  record('S3 accounts list contains synthetic account', list.status === 200 && found?.provider === 'mock',
    `HTTP ${list.status} provider=${found?.provider ?? '-'} status=${found?.account_status ?? '-'}`);
}

// ------------------------------------------------- OAuth chain (open mode)
async function oauthChainAndReads() {
  const reg = await rest('/oauth/register', {
    method: 'POST',
    body: JSON.stringify({
      client_name: 'V0.5 preview seed verify',
      redirect_uris: ['https://chatgpt.example/oauth/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  const clientId = String(reg.json?.client_id ?? '');
  record('O1 DCR (RFC 7591)', reg.status === 201 && clientId.length > 0, `HTTP ${reg.status} client=${clientId.slice(0, 18)}…`);

  const { verifier, challenge } = pkce();
  const consentQuery = new URLSearchParams({
    response_type: 'code', client_id: clientId,
    redirect_uri: 'https://chatgpt.example/oauth/callback',
    scope: 'email:accounts:read email:mailbox:read email:attachments:read email:jobs:read',
    state: 'seed-verify', code_challenge: challenge, code_challenge_method: 'S256',
    resource: BASE_URL,
  });
  const consentPage = await fetch(`${BASE_URL}/oauth/authorize?${consentQuery}`);
  const html = await consentPage.text();
  record('O2 consent page rendered, NO password field (open mode)',
    consentPage.status === 200 && html.includes('授权确认') && !html.includes('name="password"'),
    `HTTP ${consentPage.status} len=${html.length} password-field=${html.includes('name="password"')}`);

  const consentPost = await fetch(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    redirect: 'manual',
    body: new URLSearchParams({ ...Object.fromEntries(consentQuery) }), // no password — the click IS the confirmation
  });
  const location = consentPost.headers.get('location') ?? '';
  const code = new URL(location, BASE_URL).searchParams.get('code') ?? '';
  record('O3 passwordless consent issues code (PKCE bound)', consentPost.status === 302 && code.startsWith('eamcp_ac_'),
    `HTTP ${consentPost.status} code=${code.slice(0, 12)}…`);

  const token = await rest('/oauth/token', {
    method: 'POST',
    body: JSON.stringify({
      grant_type: 'authorization_code', code,
      redirect_uri: 'https://chatgpt.example/oauth/callback',
      client_id: clientId, code_verifier: verifier, resource: BASE_URL,
    }),
  });
  const accessToken = String(token.json?.access_token ?? '');
  const scopes = String(token.json?.scope ?? '').split(/\s+/);
  record('O4 token issued (read-only scopes, audience-bound)', token.status === 200
    && accessToken.startsWith('eamcp_at_') && scopes.length === 4 && scopes.every((s) => s.endsWith(':read')),
    `HTTP ${token.status} scope=${token.json?.scope ?? '-'}`);

  const init = await mcpRpc(accessToken, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'seed-verify', version: '0.5' } });
  record('O5 MCP initialize', init.status === 200 && init.payload?.result !== undefined, `HTTP ${init.status}`);

  const tools = await mcpRpc(accessToken, 'tools/list', {});
  const count = (tools.payload?.result?.tools ?? []).length;
  record('O6 tools/list == 27', tools.status === 200 && count === 27, `HTTP ${tools.status} count=${count}`);

  const accounts = await mcpRpc(accessToken, 'tools/call', { name: 'email_accounts_list', arguments: {} });
  const accountsText = resultText(accounts);
  record('O7 tools/call email_accounts_list shows synthetic account',
    accounts.status === 200 && accounts.payload?.result?.isError !== true && accountsText.includes(SEED.account_id),
    `HTTP ${accounts.status} mentions=${accountsText.includes(SEED.account_id)}`);

  const search = await mcpRpc(accessToken, 'tools/call', {
    name: 'email_search', arguments: { query: 'kickoff', account_id: SEED.account_id },
  });
  let returned = 0;
  let messagePk = '';
  try {
    const parsed = JSON.parse(resultText(search));
    returned = Number(parsed.returned ?? 0);
    messagePk = String(parsed.messages?.[0]?.message_pk ?? '');
  } catch { /* non-JSON content — read step below reports the miss */ }
  record('O8 tools/call email_search finds fixture mail', search.status === 200
    && search.payload?.result?.isError !== true && returned >= 1,
    `HTTP ${search.status} returned=${returned}`);

  if (messagePk !== '') {
    const read = await mcpRpc(accessToken, 'tools/call', { name: 'email_read', arguments: { message_pk: messagePk } });
    const readText = resultText(read);
    record('O9 tools/call email_read returns full fixture message', read.status === 200
      && read.payload?.result?.isError !== true && readText.includes('Project kickoff'),
      `HTTP ${read.status}`);
  } else {
    record('O9 tools/call email_read returns full fixture message', false, 'no message_pk from search');
  }
}

export async function runSeedVerify() {
  console.log(`V0.5 preview seed+verify — BASE_URL=${BASE_URL}`);
  await seedSyntheticAccount();
  await oauthChainAndReads();
  console.log(`\n${pass} PASS / ${failures.length} FAIL`);
  if (failures.length > 0) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
  console.log('Preview seed + ChatGPT-style chain verified.');
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  runSeedVerify().catch((error) => {
    console.error('HARNESS ERROR', error);
    process.exit(1);
  });
}
