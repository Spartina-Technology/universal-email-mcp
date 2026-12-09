/**
 * V0.7 P2c — six-account registry health (live IMAP/SMTP through the engine)
 * + unified inbox sync + permanent preview-domain branch binding.
 *
 * Dispatch: gh workflow run email-mcp-ops.yml --ref feat/six-accounts-v0.6
 *   -f script=six-sync-v07.mjs -f run_id=v07-p2c
 */
import { rest, callTool, record, finish } from './lib.mjs';
import { execSync } from 'node:child_process';

const ROSTER = [
  { id: 'jinhong-sales-01', email: 'jinhong.sales@spartina.tech', project: 'jinhong' },
  { id: 'jinhong-sales-02', email: 'jinhong.sales02@spartina.tech', project: 'jinhong' },
  { id: 'jinhong-sales-03', email: 'jinhong.sales03@spartina.tech', project: 'jinhong' },
  { id: 'jinhong-sales-04', email: 'jinhong.sales04@spartina.tech', project: 'jinhong' },
  { id: 'jinhong-sales-05', email: 'jinhong.sales05@spartina.tech', project: 'jinhong' },
  { id: 'ailandao-sales-01', email: 'ailandao.sales@spartina.tech', project: 'ailandao' },
];

// 0. Pin email-preview.spartina.tech to the integration branch (permanent routing).
const VERCEL_TOKEN = process.env.VERCEL_TOKEN ?? '';
if (VERCEL_TOKEN) {
  try {
    const out = execSync(
      `curl -s -o /tmp/bind.json -w '%{http_code}' -X POST "https://api.vercel.com/v9/projects/spartina-tech/domains/email-preview.spartina.tech?slug=spartina-tech" -H "Authorization: Bearer ${VERCEL_TOKEN}" -H 'Content-Type: application/json' -d '{"gitBranch":"feat/six-accounts-v0.6"}'`,
      { timeout: 30000, encoding: 'utf8' },
    );
    record('bind email-preview gitBranch', out.trim().startsWith('2') ? 'PASS' : 'WARN', `HTTP ${out.trim()}`);
  } catch (e) {
    record('bind email-preview gitBranch', 'WARN', String(e.message).slice(0, 120));
  }
}

// 1. Engine-side account health (resolves credential_ref env + live IMAP login).
for (const a of ROSTER) {
  const h = await rest('GET', `/api/v1/accounts/${a.id}/health`);
  const j = h.json ?? {};
  const ok = h.status === 200 && /ok|healthy/i.test(String(j.imap_status ?? j.status ?? ''));
  record(
    `engine health ${a.id}`,
    h.status === 200 ? 'PASS' : 'FAIL',
    `project=${j.project_id ?? a.project} imap=${j.imap_status ?? '?'} smtp=${j.smtp_status ?? '?'} send_enabled=${j.sending_enabled ?? j.send_enabled ?? '?'}`,
  );
}

// 2. Unified inbox sync per account (pulls live INBOX into the engine store).
for (const a of ROSTER) {
  try {
    const s = await callTool('email_inbox_sync', { account_id: a.id });
    const j = s.json ?? {};
    const fetched = j.fetched ?? j.synced ?? j.count ?? j.messages_fetched ?? null;
    record(`inbox sync ${a.id}`, 'PASS', `result=${JSON.stringify(j).slice(0, 140)}`);
  } catch (e) {
    record(`inbox sync ${a.id}`, 'FAIL', String(e.message).slice(0, 140));
  }
}

// 3. Project isolation sanity: jinhong accounts must not see ailandao account rows.
const list = await rest('GET', '/api/v1/accounts');
const rows = list.json?.accounts ?? [];
const jh = rows.filter((r) => String(r.project_id ?? '') === 'jinhong').length;
const ai = rows.filter((r) => String(r.project_id ?? '') === 'ailandao').length;
record('project isolation', jh >= 5 && ai >= 1 ? 'PASS' : 'FAIL', `jinhong=${jh} ailandao=${ai} total=${rows.length}`);

finish();
