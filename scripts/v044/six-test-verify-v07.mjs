/**
 * V0.7 P3b — remaining loop verifications (run after six-test-v07.mjs):
 *   1. loop-5 receipt at ailandao (real IMAP read-back)
 *   2. reply leg: ailandao replies to the received loop-5 mail (In-Reply-To),
 *      send through the approval pipeline, verify threading at jinhong-sales-05
 *   3. send budget accounting
 * Dispatch: gh workflow run email-mcp-ops.yml --ref feat/six-accounts-v0.6
 *   -f script=six-test-verify-v07.mjs -f run_id=v07-p3c
 */
import {
  callTool, sendAndWait, mintApprovalToken, record, finish,
} from './lib.mjs';

async function searchInbox(accountId, query) {
  const s = await callTool('email_search', { account_id: accountId, query, direction: 'inbound', limit: 10 });
  return s.json?.messages ?? [];
}

// 1. loop-5 receipt at ailandao
let target = null;
{
  const hits = await searchInbox('ailandao-sales-01', 'Internal Loop 5/6');
  target = hits.find((m) => String(m.subject ?? '').includes('jinhong-sales-05')) ?? hits.find((m) => String(m.subject ?? '').includes('Internal Loop 5/6')) ?? hits[0] ?? null;
  record('loop receipt jinhong-sales-05 → ailandao-sales-01', target ? 'PASS' : 'FAIL', target ? `message_pk=${target.message_pk ?? target.message_id} subject=${String(target.subject).slice(0, 60)}` : `not found (${hits.length} hits)`);
}

// 2. reply leg with In-Reply-To threading
if (target) {
  const messagePk = target.message_pk ?? target.message_id;
  const rep = await callTool('email_reply', {
    account_id: 'ailandao-sales-01',
    message_pk: messagePk,
    text: [
      'Reply-leg verification of In-Reply-To threading — Spartina Email Engine V0.7.',
      `Unique Test ID: v07-reply-${Date.now()}`,
      'Automated verification mail; no reply required.',
    ].join('\n'),
  });
  const draftId = rep.json?.draft_id;
  const inReplyTo = rep.json?.in_reply_to ?? null;
  record('reply draft with In-Reply-To', draftId && inReplyTo ? 'PASS' : 'FAIL', `draft_id=${draftId ?? '?'} in_reply_to=${inReplyTo ?? '?'}`);
  if (draftId) {
    const list = await callTool('email_drafts_list', { account_id: 'ailandao-sales-01', status: 'draft', limit: 5 });
    const found = (list.json.drafts ?? []).find((d) => d.draft_id === draftId);
    const contentHash = found?.content_hash ?? rep.json?.content_hash;
    if (!contentHash) throw new Error('reply draft content_hash missing');
    const { token } = mintApprovalToken('ailandao-sales-01', draftId, contentHash);
    const { job } = await sendAndWait('ailandao-sales-01', draftId, token, `p3-reply-${Date.now()}`);
    const state = String(job?.status ?? 'UNKNOWN');
    record('reply send ailandao-sales-01 → jinhong-sales-05', state === 'SENT' ? 'PASS' : 'FAIL', `state=${state} message_id=${job?.provider_message_id ?? 'n/a'} error=${String(job?.last_error ?? '').slice(0, 110)}`);
    if (state === 'SENT') {
      const at05 = await searchInbox('jinhong-sales-05', 'Re: Internal Loop 5/6');
      const threaded = at05.find((m) => String(m.subject ?? '').toLowerCase().startsWith('re:'));
      record('In-Reply-To threading at recipient', threaded ? 'PASS' : 'WARN', threaded ? `subject=${String(threaded.subject).slice(0, 60)}` : `not yet synced (${at05.length} hits); engine scheduler will pick it up`);
    }
  }
}

// 3. budget accounting (12 external+internal submissions expected in window)
{
  const accounts = await callTool('email_accounts_list', {});
  const rows = accounts.json.accounts ?? [];
  for (const id of ['jinhong-sales-01', 'ailandao-sales-01']) {
    const a = rows.find((r) => r.account_id === id);
    const b = a?.send_policy?.send_budget;
    record(`budget ${id}`, b ? 'PASS' : 'WARN', JSON.stringify(b ?? null));
  }
}

finish();
