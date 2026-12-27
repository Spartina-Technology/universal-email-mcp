import { createHash, randomBytes } from 'node:crypto';

import { EmailMcpError } from '../core/errors.js';
import type { OutgoingMessage } from '../core/types.js';
import { parseMailbox, validateBodySizes } from '../core/validate.js';
import type { EmailStore } from './db.js';
import type { ClaimedJob } from './jobs.js';

export const OPT_OUT_MARKER = '{{unsubscribe_url}}';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function listIdentity(projectId: string, address: string): string {
  // Do not place an address, job ID, project name or bearer token in the URL or the mapping.
  return digest(JSON.stringify([projectId, address.trim().toLowerCase()]));
}

export function listHoldKey(identity: string): string {
  return 'list_hold:' + identity;
}

export function tokenKey(token: string): string {
  return 'list_link:' + digest(token);
}

function reject(): never {
  throw new EmailMcpError('INVALID_ARGUMENT', 'One-click requires enabled, single-recipient inline outreach and a link in each MIME part');
}

export async function personalizeOptOut(
  db: EmailStore,
  job: ClaimedJob,
  outgoing: OutgoingMessage,
  env: NodeJS.ProcessEnv,
): Promise<OutgoingMessage> {
  const { text, html, subject, to, cc, bcc } = outgoing;
  const hasMarker = (part: string | null) => part?.includes(OPT_OUT_MARKER) === true;
  const projects = (env.EMAIL_ONE_CLICK_PROJECTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const enabled = projects.includes(job.projectId) && job.payload.mail_type === 'outreach';
  if (!hasMarker(text) && !hasMarker(html) && !hasMarker(subject) && !enabled) return outgoing;

  // Never rewrite the bytes covered by a manual draft approval.
  if (!enabled || job.draftId !== null || !job.grantId || hasMarker(subject)
    || !to[0] || to.length !== 1 || cc.length || bcc.length
    || !text || !html || text.split(OPT_OUT_MARKER).length !== 2 || html.split(OPT_OUT_MARKER).length !== 2
    || !/<a\b[^>]*\shref\s*=\s*(["'])\{\{unsubscribe_url\}\}\1/i.test(html)
    || !/(?:^|\s)\{\{unsubscribe_url\}\}(?:$|\s)/.test(text)) reject();
  // Require a stable configured HTTPS origin. Never use Host or a caller-supplied URL.
  const origin = env.EMAIL_UNSUBSCRIBE_ORIGIN ?? '';
  if (!/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(origin) || new URL(origin).origin !== origin) reject();

  const recipient = parseMailbox(to[0].address).address;
  const token = randomBytes(32).toString('base64url');
  const link = origin + '/unsubscribe/' + token;
  const plain = text.replace(OPT_OUT_MARKER, link);
  const rich = html.replace(OPT_OUT_MARKER, link);
  validateBodySizes(plain, rich);
  // Persist before SMTP, including uncertain deliveries. Holds survive queue cleanup.
  await db.run('INSERT INTO engine_meta (key, value) VALUES (?, ?)', tokenKey(token), listIdentity(job.projectId, recipient));
  return { ...outgoing, text: plain, html: rich, listUnsubscribeUrl: link };
}
