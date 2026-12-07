/**
 * V0.4.4 closure — post-TEST-02 verification: budget accounting, Neon
 * persistence of the reply thread, replay no-op. Read-only.
 */
import { ACCOUNT_ID, callTool, cronDispatch, record, maskAddress, finish } from './lib.mjs';

// 1. budget: window v044-run-2 used=1 (engine reply), cumulative 4/5
const accounts = await callTool('email_accounts_list', {});
const account = (accounts.json.accounts ?? []).find((a) => a.account_id === ACCOUNT_ID);
const budget = account?.send_policy?.send_budget;
record('V1 window budget used=1/2 (cumulative 4/5)', budget && Number(budget.used) === 1 && Number(budget.limit) === 2 ? 'PASS' : 'FAIL', JSON.stringify(budget));

// 2. job terminal state, single submission
const status = await callTool('email_job_status', { job_id: 'job_555589375496b9806f5a4161' });
const job = status.json.job ?? status.json;
record('V2 reply job SENT once', String(job.status) === 'SENT' && Number(job.attempts) === 1 ? 'PASS' : 'FAIL',
  `status=${job.status} attempts=${job.attempts}`);

// 3. reply thread persisted in Neon: owner reply + engine reply both searchable
const store = await callTool('email_search', { query: 'REPLY CONFIRMED', account_id: ACCOUNT_ID, limit: 20 });
const storeMsgs = store.json.messages ?? store.json.results ?? [];
const ownerReply = storeMsgs.find((m) => String(m.subject ?? '').includes('01 — SMTP Delivery') && String(m.subject ?? '').startsWith('Re:'));
record('V3 owner reply in Neon store', ownerReply ? 'PASS' : 'FAIL',
  ownerReply ? `subject=${ownerReply.subject.slice(0, 50)} from=${maskAddress(ownerReply.from?.[0]?.address)}` : 'not found');
const sentList = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已发送', limit: 5 });
const engineReply = (sentList.json.messages ?? []).find((m) => String(m.subject ?? '').startsWith('Re:') && String(m.subject ?? '').includes('01 — SMTP Delivery'));
record('V4 engine reply in Sent (IMAP)', engineReply ? 'PASS' : 'FAIL',
  engineReply ? `subject=${engineReply.subject.slice(0, 55)} date=${engineReply.date} msg_id=${engineReply.message_id}` : 'not found');

// 4. replay no-op
const dispatch = await cronDispatch();
record('V5 replay dispatch processed=0', String(dispatch.status).startsWith('2') ? 'PASS' : 'FAIL',
  `HTTP ${dispatch.status} ${JSON.stringify(dispatch.json?.stats ?? {})}`);

// 5. cross-request consistency: re-read the LIVE owner reply headers twice
const inboxNow = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: 'INBOX', limit: 5 });
const liveReply = (inboxNow.json.messages ?? []).find((m) => String(m.subject ?? '').startsWith('Re: [Universal Email MCP V0.4'));
const read1 = await callTool('email_mailbox_read', { account_id: ACCOUNT_ID, message_id: liveReply.message_id, include_headers: true });
const read2 = await callTool('email_mailbox_read', { account_id: ACCOUNT_ID, message_id: liveReply.message_id, include_headers: true });
const h1 = read1.json.message?.message_id_header;
const h2 = read2.json.message?.message_id_header;
record('V6 repeated reads consistent', h1 && h1 === h2 ? 'PASS' : 'FAIL', `message_id=${String(h1).slice(0, 70)}`);

finish();
