/**
 * V0.6 P1 — register the six-account production roster (idempotent upsert).
 *
 * Credentials are NEVER sent here: credential_ref names the Vercel
 * production environment variable that will hold each NetEase client
 * authorization password. Accounts whose env var is not yet provisioned
 * stay registered with unknown SMTP/IMAP status and refuse to send
 * (assertSendable + credential_env_missing) until the secret lands.
 *
 * Legacy compatibility: the CRM-facing `jinhong-sales` row is left exactly
 * as-is; `jinhong-sales-01` is the V0.6 canonical id for the same mailbox.
 *
 * Dispatch: gh workflow run email-mcp-ops.yml -f script=register-six-accounts.mjs
 */
import { callTool, rest, record, finish } from './lib.mjs';

const NETEASE = {
  imap: { host: 'imap.qiye.163.com', port: 993, secure: true },
  smtp: { host: 'smtp.qiye.163.com', port: 465, secure: true },
};

// Per-account daily budget. NetEase enforces its own provider-side caps; this
// value only shapes the engine-level budget (P5: never sum up to "unlimited").
const DAILY_LIMIT = Number(process.env.SIX_ACCOUNT_DAILY_LIMIT ?? 100);

const ROSTER = [
  { account_id: 'jinhong-sales-01', project_id: 'jinhong', email: 'jinhong.sales@spartina.tech', display_name: '锦宏销售01', credential_ref: 'EMAIL_JINHONG_CLIENT_PASSWORD' },
  { account_id: 'jinhong-sales-02', project_id: 'jinhong', email: 'jinhong.sales02@spartina.tech', display_name: '锦宏销售02', credential_ref: 'EMAIL_JINHONG_SALES_02_CLIENT_PASSWORD' },
  { account_id: 'jinhong-sales-03', project_id: 'jinhong', email: 'jinhong.sales03@spartina.tech', display_name: '锦宏销售03', credential_ref: 'EMAIL_JINHONG_SALES_03_CLIENT_PASSWORD' },
  { account_id: 'jinhong-sales-04', project_id: 'jinhong', email: 'jinhong.sales04@spartina.tech', display_name: '锦宏销售04', credential_ref: 'EMAIL_JINHONG_SALES_04_CLIENT_PASSWORD' },
  { account_id: 'jinhong-sales-05', project_id: 'jinhong', email: 'jinhong.sales05@spartina.tech', display_name: '锦宏销售05', credential_ref: 'EMAIL_JINHONG_SALES_05_CLIENT_PASSWORD' },
  { account_id: 'ailandao-sales-01', project_id: 'ailandao', email: 'ailandao.sales@spartina.tech', display_name: '艾岚岛销售01', credential_ref: 'EMAIL_AILANDAO_SALES_01_CLIENT_PASSWORD' },
];

for (const account of ROSTER) {
  const response = await rest('POST', '/api/v1/accounts', {
    ...account,
    provider: 'imap-smtp',
    imap: NETEASE.imap,
    smtp: NETEASE.smtp,
    daily_limit: DAILY_LIMIT,
  });
  const ok = response.status === 201 || response.status === 200;
  record(`register ${account.account_id}`, ok ? 'PASS' : 'FAIL', `HTTP ${response.status} project=${account.project_id} cred=${account.credential_ref}`);
}

const listed = await rest('GET', '/api/v1/accounts');
const count = Array.isArray(listed.json?.accounts) ? listed.json.accounts.length : -1;
record('accounts list', count >= 7 ? 'PASS' : 'FAIL', `count=${count} (expect >= 7: legacy jinhong-sales + 6 roster)`);

// Health check each roster account (live IMAP where credentials exist).
for (const account of ROSTER) {
  const health = await rest('GET', `/api/v1/accounts/${account.account_id}/health`);
  const h = health.json ?? {};
  record(
    `health ${account.account_id}`,
    health.status === 200 ? 'PASS' : 'FAIL',
    `imap=${h.imap_status} smtp=${h.smtp_status} cred_env=${h.credential_ref}`,
  );
}

finish();
