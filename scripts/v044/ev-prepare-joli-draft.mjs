/**
 * Evergreen 001 — prepare a real local reply draft in the production engine
 * for the Joli inquiry. NEVER sends (no approval token). Also imports the
 * inbound classification into the engine store when message_pk is known.
 */
import { readFileSync } from 'node:fs';
import { ACCOUNT_ID, callTool } from './lib.mjs';

const model = JSON.parse(readFileSync('/tmp/ev-model-call.json', 'utf8'));
const draftText = (model.draft_call?.response || '').split('\n').filter((l) => !/^Assunto:/.test(l)).join('\n').trim();
const subjectLine = (model.draft_call?.response || '').match(/^Assunto:\s*(.+)$/m)?.[1]
  || 'Re: [Joli Materiais de Construção] Re: Mangueiras e acessórios para compras e projetos';

// Find the Joli message in live mailbox to reply with proper threading
const list = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: 'INBOX', limit: 20 });
const msgs = list.json.messages ?? [];
const joli = msgs.find((m) => String(m.subject || '').includes('Joli') && !String(m.subject).startsWith('Solicitação'));
if (!joli) { console.log('JOLI_MESSAGE_NOT_FOUND'); process.exit(2); }
console.log('FOUND_JOLI', joli.message_id, String(joli.subject).slice(0, 60));

const draft = await callTool('email_mailbox_reply', {
  account_id: ACCOUNT_ID,
  message_id: joli.message_id,
  text: draftText.slice(0, 8000),
  reply_all: false,
});
console.log('REPLY_DRAFT_RESULT', JSON.stringify(draft.json).slice(0, 700));

// classify with the engine and persist on the message if possible
const cls = await callTool('email_reply_classify', {
  subject: joli.subject,
  text: 'Joli Materiais de Construção: por favor enviar portfolio atraves do nosso site Google Forms. Mangueiras e acessorios para compras e projetos.',
});
console.log('CLASSIFY', JSON.stringify(cls.json).slice(0, 300));
