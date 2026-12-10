/**
 * Evergreen 001 — read-only inbound export for Jinhong acceptance.
 * Lists INBOX across the 5 jinhong accounts (or ACCOUNT_ID), classifies via
 * the engine's own email_reply_classify, writes /tmp/ev-inbound.json.
 * No sends, no mutations.
 */
import { writeFileSync } from 'node:fs';
import { ACCOUNT_ID, callTool } from './lib.mjs';

const accounts = ['jinhong-sales-01', 'jinhong-sales-02', 'jinhong-sales-03',
  'jinhong-sales-04', 'jinhong-sales-05'];
const only = process.env.EV_ALL_ACCOUNTS === '1' ? accounts : [ACCOUNT_ID];
const out = [];

for (const acct of only) {
  const list = await callTool('email_mailbox_list', { account_id: acct, folder: 'INBOX', limit: 20 });
  const msgs = list.json.messages ?? [];
  console.log(`ACCOUNT ${acct}: ${msgs.length} messages`);
  for (const m of msgs.slice(0, 12)) {
    const subject = String(m.subject || '');
    const from = m.from?.[0]?.address || (m.from || '');
    const date = m.date || m.received_at;
    let body = '';
    let headers = {};
    try {
      const read = await callTool('email_mailbox_read', {
        account_id: acct, message_id: m.message_id, include_headers: true });
      const d = read.json.message ?? {};
      body = String(d.text || '').slice(0, 2000);
      headers = {
        message_id_header: d.message_id_header, in_reply_to: d.in_reply_to,
        references: d.references, thread_id: d.thread_id,
      };
    } catch (e) { body = `[read failed: ${String(e).slice(0, 100)}]`; }
    let classification = null;
    try {
      const c = await callTool('email_reply_classify', { subject, text: body });
      classification = c.json;
    } catch (e) { classification = { error: String(e).slice(0, 100) }; }
    out.push({ account_id: acct, message_id: m.message_id, subject, from, date,
      body: body.slice(0, 800), classification, ...headers });
  }
}

writeFileSync('/tmp/ev-inbound.json', JSON.stringify({ exported_at: new Date().toISOString(), messages: out }, null, 1));
console.log('INBOUND_DONE', out.length);
for (const m of out.slice(0, 12)) {
  console.log(`- [${m.account_id}] ${String(m.subject).slice(0, 55)} | cls=${JSON.stringify(m.classification).slice(0, 90)}`);
}
