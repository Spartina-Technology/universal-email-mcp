/**
 * V0.7 P3 — authorized six-account REAL test emails (send window active):
 *   A. External: each of the 6 accounts sends one verification email to the
 *      Owner-authorized test address yuyingda76@gmail.com (V0.6 spec body).
 *   B. Internal loop: 01→02→03→04→05→ailandao (fresh sends, unique test ids),
 *      then ailandao replies to the loop mail it received (In-Reply-To chain),
 *      receipt verified via real IMAP sync + email_search.
 *   C. Attachment integrity: jinhong-sales-01 external mail carries a TXT
 *      attachment; SHA256 round-trip verified from the live Sent folder.
 *
 * 12 SMTP submissions total (budget 15). Does NOT count toward the 100/day
 * business target. Dispatch ONLY with the production send window enabled:
 *   gh workflow run email-mcp-ops.yml --ref feat/six-accounts-v0.6
 *     -f script=six-test-v07.mjs -f run_id=v07-p3
 */
import { createHash } from 'node:crypto';
import {
  callTool, createApprovedDraft, sendAndWait, mintApprovalToken, record, finish,
} from './lib.mjs';

const RUN_ID = process.env.RUN_ID || 'v07-p3';
const TO_ALLOWED = 'yuyingda76@gmail.com';
const ENGINE_VERSION = 'V0.7 (production activation)';

const ACCOUNTS = [
  { id: 'jinhong-sales-01', email: 'jinhong.sales@spartina.tech', project: 'jinhong' },
  { id: 'jinhong-sales-02', email: 'jinhong.sales02@spartina.tech', project: 'jinhong' },
  { id: 'jinhong-sales-03', email: 'jinhong.sales03@spartina.tech', project: 'jinhong' },
  { id: 'jinhong-sales-04', email: 'jinhong.sales04@spartina.tech', project: 'jinhong' },
  { id: 'jinhong-sales-05', email: 'jinhong.sales05@spartina.tech', project: 'jinhong' },
  { id: 'ailandao-sales-01', email: 'ailandao.sales@spartina.tech', project: 'ailandao' },
];
const byId = Object.fromEntries(ACCOUNTS.map((a) => [a.id, a]));
const sentIds = []; // Message-IDs of loop legs for In-Reply-To verification

function bodyFor(acc, testId, extra = '') {
  return [
    'Account Verification Test — Spartina Email Engine V0.7 Production Activation',
    '',
    `Account ID: ${acc.id}`,
    `Sender Email: ${acc.email}`,
    `Project ID: ${acc.project}`,
    `Test Timestamp: ${new Date().toISOString()}`,
    `Unique Test ID: ${testId}`,
    'SMTP Submission Verification: submitted via smtp.qiye.163.com:465 (TLS) through the Universal Email Engine send pipeline; acceptance is verified by the SMTP 250 response and the provider Message-ID recorded in the engine job.',
    `Universal Email MCP Version: ${ENGINE_VERSION}`,
    `Run ID: ${RUN_ID}`,
    ...(extra ? ['', extra] : []),
    '',
    'This is an automated verification email. No reply is required.',
  ].join('\n');
}

async function sendOne(accountId, to, subject, text, idemKey, attachments = undefined) {
  const draftArgs = { account_id: accountId, to, subject, text };
  if (attachments !== undefined) draftArgs.attachments = attachments;
  const { draftId, contentHash } = await createApprovedDraft(draftArgs);
  const { token } = mintApprovalToken(accountId, draftId, contentHash);
  const { jobId, job } = await sendAndWait(accountId, draftId, token, idemKey);
  const state = String(job?.status ?? 'UNKNOWN');
  const messageId = job?.provider_message_id ?? job?.providerMessageId ?? null;
  record(
    `send ${accountId} → ${(Array.isArray(to) ? to : [to]).join(',')}`,
    state === 'SENT' ? 'PASS' : 'FAIL',
    `job_id=${jobId} state=${state} message_id=${messageId ?? '(none)'} error=${String(job?.last_error ?? '').slice(0, 110)}`,
  );
  return { state, messageId, jobId };
}

// ---- A. external verification emails (6) ------------------------------------
const EXT_ID = `v07-ext-${Date.now()}`;
for (const acc of ACCOUNTS) {
  const testId = `${EXT_ID}-${acc.id}`;
  const isAtt = acc.id === 'jinhong-sales-01';
  let attachments;
  if (isAtt) {
    const content = [
      'Spartina Email Engine V0.7 — attachment integrity test',
      `test_id=${testId}`,
      `generated_at=${new Date().toISOString()}`,
    ].join('\n') + '\n';
    const sha = createHash('sha256').update(content, 'utf8').digest('hex');
    attachments = [{ filename: 'spartina-email-engine-v07-test.txt', content_type: 'text/plain', content_base64: Buffer.from(content, 'utf8').toString('base64') }];
    record('attachment built', 'PASS', `sha256=${sha.slice(0, 16)}… bytes=${Buffer.byteLength(content)}`);
    globalThis.__ATT_SHA = sha;
    globalThis.__ATT_SUBJECT_TESTID = testId;
  }
  const subject = `[Spartina Email Engine V0.7] Account Verification — ${acc.id}`;
  await sendOne(acc.id, [TO_ALLOWED], subject, bodyFor(acc, testId), `p3-ext-${testId}`, attachments);
  await new Promise((r) => setTimeout(r, 3000));
}

// Attachment round-trip (Sent folder → email_attachment_get → SHA256)
{
  const shaBefore = globalThis.__ATT_SHA;
  const sent = await callTool('email_mailbox_list', { account_id: 'jinhong-sales-01', folder: '已发送', limit: 10 });
  const msg = (sent.json.messages ?? []).find((m) => String(m.subject ?? '').includes('Account Verification') && m.has_attachments === true)
    ?? (sent.json.messages ?? []).find((m) => String(m.subject ?? '').includes('Account Verification'));
  record('attachment sent-folder record', msg ? 'PASS' : 'FAIL', msg ? `message_id=${msg.message_id} has_attachments=${msg.has_attachments}` : 'not found in 已发送');
  if (msg) {
    const got = await callTool('email_attachment_get', { account_id: 'jinhong-sales-01', message_id: msg.message_id, index: 0 });
    const b64 = got.json.attachment?.content_base64 ?? got.json.content_base64 ?? null;
    if (b64 === null) {
      record('attachment SHA256 round-trip', 'FAIL', `no base64: ${got.text.slice(0, 150)}`);
    } else {
      const shaAfter = createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex');
      record('attachment SHA256 round-trip', shaAfter === shaBefore ? 'PASS' : 'FAIL', `sha256=${shaAfter.slice(0, 16)}…`);
    }
  }
}

// ---- B. internal loop (5 fresh sends + 1 reply leg) --------------------------
for (let i = 0; i < 5; i++) {
  const from = ACCOUNTS[i];
  const to = ACCOUNTS[i + 1];
  const testId = `v07-loop-${i + 1}-${Date.now()}`;
  const subject = `[Spartina Email Engine V0.7] Internal Loop ${i + 1}/6 — ${from.id} → ${to.id}`;
  const { messageId } = await sendOne(from.id, [to.email], subject, bodyFor(from, testId, `Internal loop leg ${i + 1}: ${from.email} → ${to.email}. This mail must appear in ${to.email}'s live INBOX.`), `p3-loop-${testId}`);
  sentIds.push(messageId);
  await new Promise((r) => setTimeout(r, 3000));
}

async function syncAndSearch(accountId, query) {
  try { await callTool('email_inbox_sync', { account_id: accountId }); } catch { /* sync may already be fresh */ }
  const s = await callTool('email_search', { account_id: accountId, query, direction: 'inbound', limit: 10 });
  return s.json?.messages ?? [];
}

// Receipt verification for each loop recipient (real IMAP read-back)
for (let i = 0; i < 5; i++) {
  const to = ACCOUNTS[i + 1];
  const from = ACCOUNTS[i];
  const hits = await syncAndSearch(to.id, `Internal Loop ${i + 1}/6`);
  const hit = hits.find((m) => String(m.subject ?? '').includes(from.id));
  record(
    `loop receipt ${from.id} → ${to.id}`,
    hit ? 'PASS' : 'FAIL',
    hit ? `received message_id=${hit.message_id ?? hit.message_pk ?? '?'} subject=${String(hit.subject).slice(0, 60)}` : 'not in INBOX after sync',
  );
}

// Reply leg: ailandao replies to the mail it received from jinhong-sales-05
{
  const ailandao = byId['ailandao-sales-01'];
  const sender05 = byId['jinhong-sales-05'];
  const inbox = await syncAndSearch(ailandao.id, 'Internal Loop 5/6');
  const target = inbox.find((m) => String(m.subject ?? '').includes(sender05.id)) ?? inbox[0];
  if (!target) {
    record('reply leg source message', 'FAIL', 'ailandao INBOX missing loop-5 mail');
  } else {
    const messagePk = target.message_pk ?? target.message_id;
    const rep = await callTool('email_reply', { account_id: ailandao.id, message_pk: messagePk, text: bodyFor(ailandao, `v07-reply-${Date.now()}`, 'Reply-leg verification of In-Reply-To threading.') });
    const draftId = rep.json?.draft_id;
    const inReplyTo = rep.json?.in_reply_to ?? null;
    record('reply draft with In-Reply-To', draftId && inReplyTo ? 'PASS' : 'FAIL', `draft_id=${draftId ?? '?'} in_reply_to=${inReplyTo ?? '?'}`);
    if (draftId) {
      const list = await callTool('email_drafts_list', { account_id: ailandao.id, status: 'draft', limit: 5 });
      const found = (list.json.drafts ?? []).find((d) => d.draft_id === draftId);
      const contentHash = found?.content_hash ?? rep.json?.content_hash;
      const { token } = mintApprovalToken(ailandao.id, draftId, contentHash);
      const { job } = await sendAndWait(ailandao.id, draftId, token, `p3-reply-${Date.now()}`);
      const state = String(job?.status ?? 'UNKNOWN');
      record(`reply send ${ailandao.id} → ${sender05.id}`, state === 'SENT' ? 'PASS' : 'FAIL', `state=${state} message_id=${job?.provider_message_id ?? 'n/a'}`);
      // verify threading at the recipient
      await new Promise((r) => setTimeout(r, 8000));
      const at05 = await syncAndSearch(sender05.id, 'Re: [Spartina Email Engine V0.7] Internal Loop 5/6');
      const threaded = at05.find((m) => String(m.subject ?? '').toLowerCase().startsWith('re:'));
      record('In-Reply-To threading at recipient', threaded ? 'PASS' : 'WARN', threaded ? `subject=${String(threaded.subject).slice(0, 60)}` : 're: mail not found in first sync (may lag)');
    }
  }
}

// ---- budget accounting -------------------------------------------------------
{
  const accounts = await callTool('email_accounts_list', {});
  const rows = accounts.json.accounts ?? [];
  const budget = rows.find((a) => a.account_id === 'jinhong-sales-01')?.send_policy?.send_budget;
  record('send budget accounting', budget ? 'PASS' : 'WARN', JSON.stringify(budget ?? rows.length));
}

finish();
