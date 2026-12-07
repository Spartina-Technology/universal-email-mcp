/**
 * V0.4.4 closure P0 — inspect the owner's Gmail replies in the live INBOX
 * (read-only): Message-ID / In-Reply-To / References threading, body
 * fingerprint and attachment presence. No sends.
 */
import { createHash } from 'node:crypto';
import { ACCOUNT_ID, callTool, record, maskAddress, finish } from './lib.mjs';

const list = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: 'INBOX', limit: 10 });
const replies = (list.json.messages ?? []).filter((m) => {
  const from = JSON.stringify(m.from ?? []);
  const subject = String(m.subject ?? '');
  return from.includes('gmail.com') && subject.startsWith('Re: [Universal Email MCP V0.4');
});
record('P0-1 locate Gmail replies', replies.length > 0 ? 'PASS' : 'FAIL',
  replies.map((m) => `subject=${String(m.subject).slice(0, 45)} date=${m.date} from=${maskAddress(m.from?.[0]?.address)} has_att=${m.has_attachments}`).join(' ; ').slice(0, 400));

const TEST01_MSGID = '<a071cd94-a7fc-4773-c871-ded4a09920af@spartina.tech>';
for (const reply of replies) {
  const read = await callTool('email_mailbox_read', { account_id: ACCOUNT_ID, message_id: reply.message_id, include_headers: true });
  const d = read.json.message ?? {};
  const body = String(d.text ?? '');
  const sha = createHash('sha256').update(body).digest('hex').slice(0, 12);
  const atts = d.attachments ?? [];
  record(`P0-2 reply ${reply.date}`,
    (d.in_reply_to ?? '').includes('a071cd94') || (JSON.stringify(d.references ?? [])).includes('a071cd94') ? 'PASS' : 'WARN',
    `msg_id=${String(d.message_id_header).slice(0, 70)} in_reply_to=${String(d.in_reply_to ?? 'none').slice(0, 60)} refs=${(d.references ?? []).length} thread_hit=${(d.in_reply_to ?? '').includes('a071cd94') || (JSON.stringify(d.references ?? [])).includes('a071cd94')} body_len=${body.length} sha=${sha} body_hint=${body.slice(0, 40).replace(/\s+/g, ' ')} attachments=${atts.map((a) => `${a.filename}:${a.size}B`).join(',') || 'none'}`);
}

// Neon sync check: replies searchable in the engine store
const found = await callTool('email_search', { query: 'V044 REPLY CONFIRMED', account_id: ACCOUNT_ID, limit: 10 });
const storeHits = (found.json.messages ?? found.json.results ?? []).filter((m) => String(m.subject ?? '').startsWith('Re: [Universal Email MCP V0.4'));
record('P0-3 replies synced to Neon store', storeHits.length > 0 ? 'PASS' : 'FAIL', `store_hits=${storeHits.length}`);

finish();
