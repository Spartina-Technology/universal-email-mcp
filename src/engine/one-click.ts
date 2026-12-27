import { createHash, randomBytes } from 'node:crypto';

import { EmailMcpError } from '../core/errors.js';
import type { OutgoingMessage } from '../core/types.js';
import { parseMailbox, validateBodySizes } from '../core/validate.js';
import type { EmailStore } from './db.js';
import type { ClaimedJob, JobPayload } from './jobs.js';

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

type TemplateFields = 'text' | 'html' | 'subject' | 'to' | 'cc' | 'bcc';
type Template = Pick<JobPayload, TemplateFields> | Pick<OutgoingMessage, TemplateFields>;
type ListContext = { projectId: string; mailType: string; inlineGrant: boolean };
type DraftParts = Partial<Pick<OutgoingMessage, 'text' | 'html' | 'subject'>>;
const hasMarker = (part: string | null | undefined) => part?.includes(OPT_OUT_MARKER) === true;

// A classic sender may not have an origin configured. Match only the engine's
// absolute link format, and restrict it to the configured origin when known.
const engineLink = /\b(https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+)\/unsubscribe\/[a-z0-9_-]{43}(?![a-z0-9_/-]|\.[a-z0-9])/gi;

function assertNoPersonalizedLink({ text, html, subject }: DraftParts, env: NodeJS.ProcessEnv): void {
  const origin = env.EMAIL_UNSUBSCRIBE_ORIGIN?.toLowerCase();
  for (const part of [text, html, subject]) {
    if (!part) continue;
    for (const match of part.matchAll(engineLink)) {
      if (!origin || match[1]?.toLowerCase() === origin) {
        throw new EmailMcpError('INVALID_ARGUMENT', 'Remove the personalized unsubscribe link before sending');
      }
    }
  }
}

export function assertUnpersonalizedDraft(draft: DraftParts, env: NodeJS.ProcessEnv = process.env): void {
  assertNoPersonalizedLink(draft, env);
  if (hasMarker(draft.text) || hasMarker(draft.html) || hasMarker(draft.subject)) reject();
}

function prepareOptOut(
  message: Template,
  context: ListContext,
  env: NodeJS.ProcessEnv,
  makeToken: () => string,
) {
  const { text, html, subject, to, cc, bcc } = message;
  assertNoPersonalizedLink(message, env);
  const projects = (env.EMAIL_ONE_CLICK_PROJECTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const enabled = projects.includes(context.projectId) && context.mailType === 'outreach';
  if (!hasMarker(text) && !hasMarker(html) && !hasMarker(subject) && !enabled) return null;

  // Never rewrite the bytes covered by a manual draft approval.
  if (!enabled || !context.inlineGrant || hasMarker(subject)
    || !to[0] || to.length !== 1 || cc?.length || bcc?.length
    || !text || !html || text.split(OPT_OUT_MARKER).length !== 2 || html.split(OPT_OUT_MARKER).length !== 2
    || !/<a\b[^>]*\shref\s*=\s*(["'])\{\{unsubscribe_url\}\}\1/i.test(html)
    || !/(?:^|\s)\{\{unsubscribe_url\}\}(?:$|\s)/.test(text)) reject();
  // Require a stable configured HTTPS origin. Never use Host or a caller-supplied URL.
  const origin = env.EMAIL_UNSUBSCRIBE_ORIGIN ?? '';
  if (!/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(origin) || !URL.canParse(origin) || new URL(origin).origin !== origin) reject();

  const recipient = parseMailbox(typeof to[0] === 'string' ? to[0] : to[0].address).address;
  const token = makeToken();
  const link = origin + '/unsubscribe/' + token;
  const plain = text.replace(OPT_OUT_MARKER, link);
  const rich = html.replace(OPT_OUT_MARKER, link);
  validateBodySizes(plain, rich);
  return { token, recipient, link, plain, rich };
}

export function preflightOptOut(message: Template, context: ListContext, env: NodeJS.ProcessEnv): void {
  // A 32-byte base64url token occupies 43 ASCII bytes. Check the final sizes without issuing a link.
  prepareOptOut(message, context, env, () => 'x'.repeat(43));
}

export async function personalizeOptOut(
  db: EmailStore,
  job: ClaimedJob,
  outgoing: OutgoingMessage,
  env: NodeJS.ProcessEnv,
): Promise<OutgoingMessage> {
  const prepared = prepareOptOut(outgoing, {
    projectId: job.projectId, mailType: job.payload.mail_type, inlineGrant: job.draftId === null && !!job.grantId,
  }, env, () => randomBytes(32).toString('base64url'));
  if (!prepared) return outgoing;
  const { token, recipient, link, plain, rich } = prepared;
  // Persist before SMTP, including uncertain deliveries. Holds survive queue cleanup.
  await db.run('INSERT INTO engine_meta (key, value) VALUES (?, ?)', tokenKey(token), listIdentity(job.projectId, recipient));
  return { ...outgoing, text: plain, html: rich, listUnsubscribeUrl: link };
}
