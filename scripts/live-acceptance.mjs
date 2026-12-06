import { createHash } from 'node:crypto';

/**
 * V0.4.3 — NetEase live mailbox acceptance against the deployed Remote MCP.
 *
 * Zero-dependency (runs on a bare runner checkout of main; campus network
 * cannot reach *.vercel.app so the runner is the public-internet client).
 * MCP transport = stateless Streamable HTTP JSON-RPC over POST /mcp.
 * Output is sanitized: subjects truncated, addresses masked, bodies never
 * printed (length + sha256 prefix only), credentials never touched.
 */

const BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '');
const API_TOKEN = process.env.API_TOKEN;
const ACCOUNT_ID = process.env.ACCOUNT_ID || 'jinhong-sales';
if (!BASE_URL || !API_TOKEN) {
  console.error('BASE_URL / API_TOKEN required');
  process.exit(1);
}

const results = [];
function record(step, status, detail) {
  results.push({ step, status, detail });
  console.log(`[${status}] ${step} — ${detail}`);
}
function maskAddress(addr) {
  const [local, domain] = String(addr || '').split('@');
  if (!domain) return '***';
  const visible = String(local).slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(String(local).length - 2, 2))}@${domain}`;
}
function sanitizeText(text, max = 120) {
  return String(text || '').replace(/\s+/g, ' ').slice(0, max);
}
function bodyFingerprint(body) {
  if (!body) return '(empty)';
  const hash = createHash('sha256').update(String(body)).digest('hex').slice(0, 12);
  return `len=${String(body).length} sha256=${hash}… (content not printed)`;
}

async function rest(method, path, body) {
  const resp = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: { Authorization: `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}

let mcpId = 0;
async function callTool(name, args) {
  mcpId += 1;
  const body = { jsonrpc: '2.0', id: mcpId, method: 'tools/call', params: { name, arguments: args } };
  const resp = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  const raw = await resp.text();
  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    // SSE response: take the last data: line
    for (const line of raw.split('\n')) {
      if (line.startsWith('data:')) {
        try { payload = JSON.parse(line.slice(5).trim()); } catch { /* ignore */ }
      }
    }
  }
  if (!payload || payload.error || !payload.result) {
    const detail = payload?.error?.message || (payload ? JSON.stringify(payload).slice(0, 200) : raw.slice(0, 200));
    return { ok: false, json: {}, text: '', error: detail };
  }
  const result = payload.result;
  const text = (result.content || []).map((c) => c.text || '').join('');
  let json = {};
  try { json = JSON.parse(text); } catch { /* non-JSON content */ }
  return { ok: !result.isError, json, text };
}

async function listTools() {
  mcpId += 1;
  const body = { jsonrpc: '2.0', id: mcpId, method: 'tools/list' };
  const resp = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  const raw = await resp.text();
  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    for (const line of raw.split('\n')) {
      if (line.startsWith('data:')) {
        try { payload = JSON.parse(line.slice(5).trim()); } catch { /* ignore */ }
      }
    }
  }
  return payload?.result?.tools || [];
}

// ---------------------------------------------------------------- P0-03 register
const payload = {
  account_id: ACCOUNT_ID,
  project_id: 'jinhong',
  provider: 'imap-smtp',
  preset: 'netease-enterprise',
  email: 'jinhong.sales@spartina.tech',
  username: 'jinhong.sales@spartina.tech',
  credential_ref: 'EMAIL_JINHONG_CLIENT_PASSWORD',
  status: 'active',
  daily_limit: 5,
};
const reg = await rest('POST', '/api/v1/accounts', payload).catch((e) => ({ status: 0, json: { error: String(e.message) } }));
record('register jinhong-sales', reg.status === 201 || reg.status === 200 ? 'PASS' : 'FAIL',
  `HTTP ${reg.status} ${JSON.stringify(reg.json).slice(0, 220)}`);

const list1 = await rest('GET', '/api/v1/accounts');
const accounts1 = Array.isArray(list1.json.accounts) ? list1.json.accounts : [];
const mine1 = accounts1.filter((a) => a.account_id === ACCOUNT_ID);
record('accounts persisted (request #1)', mine1.length === 1 ? 'PASS' : 'FAIL',
  `total=${accounts1.length} matches=${mine1.length} email=${mine1[0]?.email} cred_ref=${mine1[0]?.credential_ref}`);

const list2 = await rest('GET', '/api/v1/accounts');
const accounts2 = Array.isArray(list2.json.accounts) ? list2.json.accounts : [];
const mine2 = accounts2.filter((a) => a.account_id === ACCOUNT_ID);
record('accounts persisted across requests (#2, new serverless instance)',
  accounts2.length === accounts1.length && mine2.length === 1 ? 'PASS' : 'FAIL',
  `total=${accounts2.length} matches=${mine2.length}`);

// ------------------------------------------------------------- P0-05 MCP client
const tools = await listTools();
record('mcp tools/list', tools.length === 27 ? 'PASS' : 'FAIL', `${tools.length} tools`);
const toolNames = new Set(tools.map((t) => t.name));

const accountsViaMcp = await callTool('email_accounts_list', {});
record('mcp email_accounts_list', accountsViaMcp.ok ? 'PASS' : 'FAIL',
  JSON.stringify(accountsViaMcp.json).slice(0, 220) || accountsViaMcp.error || '');

const health = await callTool('email_account_health', { account_id: ACCOUNT_ID });
const imapOk = health.ok && ['ok', 'degraded'].includes(String(health.json.imap_status || health.json.status || '').toLowerCase());
record('mcp email_account_health (live IMAP probe)', imapOk ? 'PASS' : 'FAIL',
  JSON.stringify(health.json).slice(0, 260) || health.error || '');

const folders = await callTool('email_folders_list', { account_id: ACCOUNT_ID });
const folderList = Array.isArray(folders.json.folders) ? folders.json.folders : [];
record('mcp email_folders_list', folders.ok && folderList.length > 0 ? 'PASS' : 'FAIL',
  `count=${folderList.length} paths=${folderList.map((f) => f.path).slice(0, 12).join(', ') || folders.error || JSON.stringify(folders.json).slice(0, 180)}`);

const inbox = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, limit: 10 });
const messages = Array.isArray(inbox.json.messages) ? inbox.json.messages : [];
record('mcp email_mailbox_list (INBOX last 10)', inbox.ok && messages.length > 0 ? 'PASS' : 'FAIL',
  `count=${messages.length}` + (messages.length
    ? ` newest=${sanitizeText(messages[0].subject, 60)} from=${maskAddress(messages[0].from || '')} date=${messages[0].date}`
    : ` ${JSON.stringify(inbox.json).slice(0, 200)}`));

const firstMessageId = messages[0]?.message_id;
if (firstMessageId) {
  const searched = await callTool('email_mailbox_search', {
    account_id: ACCOUNT_ID,
    query: (sanitizeText(messages[0].subject, 40).split(' ')[0]) || 'the',
  });
  const hits = Array.isArray(searched.json.messages) ? searched.json.messages : [];
  record('mcp email_mailbox_search', searched.ok ? 'PASS' : 'FAIL', `hits=${hits.length} (server-side search)`);

  const read = await callTool('email_mailbox_read', {
    account_id: ACCOUNT_ID, message_id: firstMessageId, include_headers: true,
  });
  const bodies = read.json.body || read.json.text_body || read.json.body_text || null;
  record('mcp email_mailbox_read (body + RFC 5322 headers)',
    read.ok ? 'PASS' : 'FAIL',
    `subject=${sanitizeText(read.json.subject, 60)} body=${bodyFingerprint(bodies)} has_headers=${Boolean(read.json.headers || read.json.raw_headers)} attachments=${(read.json.attachments || []).length}`);

  const thread = await callTool('email_mailbox_thread', { account_id: ACCOUNT_ID, message_id: firstMessageId });
  const threadMsgs = Array.isArray(thread.json.messages) ? thread.json.messages : null;
  record('mcp email_mailbox_thread', thread.ok ? 'PASS' : 'FAIL',
    `messages=${threadMsgs ? threadMsgs.length : JSON.stringify(thread.json).slice(0, 120)}`);

  const att = read.json.attachments || [];
  if (att.length > 0) {
    const got = await callTool('email_attachment_get', { account_id: ACCOUNT_ID, message_id: firstMessageId, index: 0 });
    record('mcp email_attachment_get', got.ok ? 'PASS' : 'FAIL',
      got.ok ? `name=${att[0].filename || att[0].name} bytes=${(got.json.data || '').length}` : String(got.error || JSON.stringify(got.json).slice(0, 150)));
  } else {
    record('mcp email_attachment_get', 'SKIP', 'no attachments in newest message');
  }

  // 状态一致性：重复读取同一封邮件
  const reread = await callTool('email_mailbox_read', { account_id: ACCOUNT_ID, message_id: firstMessageId });
  const stable = reread.ok && bodyFingerprint(bodies) === bodyFingerprint(reread.json.body || reread.json.text_body || reread.json.body_text || null);
  record('re-read consistency (same fingerprint)', stable ? 'PASS' : 'FAIL', bodyFingerprint(reread.json.body || reread.json.text_body || null));
} else {
  record('mcp email_mailbox_search / read / thread / attachment / consistency', 'SKIP', 'INBOX empty or unreachable');
}

const sentFolder = folderList.map((f) => f.path).find((p) => /sent/i.test(p));
if (sentFolder) {
  const sent = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: sentFolder, limit: 5 });
  const sentMsgs = Array.isArray(sent.json.messages) ? sent.json.messages : [];
  record('mcp email_mailbox_list (Sent folder)', sent.ok ? 'PASS' : 'FAIL', `folder=${sentFolder} count=${sentMsgs.length}`);
} else {
  record('mcp email_mailbox_list (Sent folder)', 'SKIP', folderList.length ? `no Sent-like folder in [${folderList.map((f) => f.path).join(', ')}]` : 'folders unavailable');
}

const failed = results.filter((r) => r.status === 'FAIL');
console.log(`\n=== SUMMARY: ${results.filter((r) => r.status === 'PASS').length} PASS / ${failed.length} FAIL / ${results.filter((r) => r.status === 'SKIP').length} SKIP ===`);
for (const f of failed) console.log(`  FAIL ${f.step}: ${f.detail}`);
// 基础设施步骤失败才退出非零；IMAP 相关 FAIL（凭证未就绪时预期发生）只记录，
// 由邮箱凭证修复后的重跑收敛。
const infraFail = failed.find((r) => r.step.startsWith('register') || r.step.startsWith('accounts persisted') || r.step.startsWith('mcp tools/list') || r.step.startsWith('mcp email_accounts_list'));
process.exit(infraFail ? 1 : 0);
