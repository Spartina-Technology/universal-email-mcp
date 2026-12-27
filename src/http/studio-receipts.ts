import { createHash, timingSafeEqual } from 'node:crypto';

import { projectSenderRequirement, sameSender, senderIdentityBindingEnabled } from '../core/sender-identity.js';
import type { EngineCore } from '../engine/core.js';
import type { JobView } from '../engine/jobs.js';
import type { RouteResult } from './router.js';

export const receiptPath = '/api/v1/studio/receipts';
const project = 'spartina-studio';
const accountId = 'spartina-studio-01';
const actor = 'studio-order-client-v1';
const keyPattern = /^[0-9a-f]{64}$/;
function receiptIdentity() {
  const sender = projectSenderRequirement(process.env, accountId, project);
  if (!sender?.address.startsWith('studio@')) return null;
  const domain = sender.address.slice('studio@'.length);
  return { sender, origin: 'https://studio.' + domain };
}
type Identity = NonNullable<ReturnType<typeof receiptIdentity>>;

export function receiptAccess(token: string, configured: string | undefined, admin: string): boolean {
  if (!configured || !admin || configured === admin || !/^[A-Za-z0-9_-]{32,128}$/.test(configured)) return false;
  const incoming = Buffer.from(token);
  const expected = Buffer.from(configured);
  return incoming.length === expected.length && timingSafeEqual(incoming, expected);
}

type Receipt = { key: string; to: string; subject: string; text: string; html: string };

function validReceipt(body: unknown, origin: string): body is Receipt {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const input = body as Record<string, unknown>;
  if (Object.keys(input).length !== 5 ||
      !['key', 'to', 'subject', 'text', 'html'].every(k => typeof input[k] === 'string')) return false;
  const { key, to, subject, text, html } = body as Receipt;
  const receiptPrefix = origin + '/order/';
  const otherLink = [...(text + '\n' + html).matchAll(/https?:\/\/[^/\s"'<>]+/gi)]
    .some(match => match[0] !== origin);
  return keyPattern.test(key) && to.length <= 254 &&
    /^[a-zA-Z0-9!#$%&'*+/=?^_{}|~.-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(to) &&
    /^(Your )?Spartina Studio /.test(subject) && !/[\r\n]/.test(subject) && subject.length <= 256 &&
    text.length <= 65536 && html.length <= 131072 &&
    text.startsWith('SPARTINA STUDIO') && text.includes('Order Receipt (Passwordless): ' + receiptPrefix) &&
    html.includes('href="' + receiptPrefix) &&
    !otherLink && !/<(?:script|iframe|object|form|img)\b|\b(?:src|on\w+)\s*=/i.test(html) &&
    ![...html.matchAll(/\bhref\s*=\s*([^\s>]+)/gi)].some(match => !match[1]?.startsWith('"' + origin + '/'));
}

function fingerprint(input: Receipt): string {
  return createHash('sha256').update(JSON.stringify([input.key, input.to, input.subject, input.text, input.html])).digest('hex');
}

function jobFingerprint(job: JobView, key: string, { sender, origin }: Identity): string | null {
  const p = job.payload;
  if (job.job_type !== 'send' || job.created_by !== actor || job.account_id !== sender.account_id ||
      job.project_id !== sender.project_id || !sameSender(sender, p.expected_sender) ||
      p.mail_type !== 'transactional' || p.to.length !== 1 || p.cc?.length || p.bcc?.length ||
      p.draft_id || job.draft_id || p.in_reply_to || p.references?.length) return null;
  const input = { key, to: p.to[0], subject: p.subject, text: p.text, html: p.html };
  return validReceipt(input, origin) ? fingerprint(input) : null;
}

function failure(status: number, code: string): RouteResult {
  return { status, json: { error: { code } } };
}

// No access to general REST methods, account lists, queue drains, or message bodies.
export async function studioReceipts(
  core: EngineCore, method: string, path: string, body: unknown, dispatch?: (id: string) => Promise<boolean>,
): Promise<RouteResult> {
  try {
    const lookup = /^\/api\/v1\/studio\/receipts\/([a-f0-9]{64})$/.exec(path)?.[1];
    const submit = method === 'POST' && path === receiptPath;
    if (!submit && !(method === 'GET' && (lookup || path === receiptPath))) return failure(404, 'NOT_FOUND');
    const identity = receiptIdentity();
    if (!identity) return failure(503, 'NOT_READY');
    const { sender, origin } = identity;
    if (!lookup) {
      if (!senderIdentityBindingEnabled() || !core.policy.status().global_send_enabled) return failure(503, 'NOT_READY');
      const account = await core.registry.get(sender.account_id);
      if (account.provider !== 'imap-smtp' || !sameSender(sender, {
        project_id: account.project_id, account_id: account.account_id, address: account.email,
      })) return failure(503, 'NOT_READY');
      await core.registry.assertSendable(sender.account_id);
      if (await core.registry.remainingQuota(sender.account_id) <= 0) return failure(503, 'NOT_READY');
      if (!submit) return { status: 200, json: { studio_receipts_v1: 1, studio_origin: origin, sender_identity_binding: 1 } };
    }

    let key: string;
    let job: JobView;
    if (lookup) {
      key = lookup;
      const row = await core.db.get('SELECT job_id FROM jobs WHERE idempotency_key = ?', 'studio-order-' + key);
      if (!row) return failure(404, 'NOT_FOUND');
      job = await core.jobStatus(String(row.job_id));
    } else {
      if (!validReceipt(body, origin)) return failure(400, 'INVALID_RECEIPT');
      key = body.key;
      job = await core.jobCreate({
        account_id: sender.account_id, project_id: sender.project_id, expected_sender: sender,
        mail_type: 'transactional', subject: body.subject, text: body.text, html: body.html, to: [body.to],
        idempotency_key: 'studio-order-' + key, created_by: actor,
      });
      // A reused key is not proof that the existing message has the same recipient or content.
      if (jobFingerprint(job, key, identity) !== fingerprint(body)) return failure(409, 'RECEIPT_CONFLICT');
      if (dispatch && job.status === 'QUEUED' && job.attempts === 0) {
        await dispatch(job.job_id);
        job = await core.jobStatus(job.job_id);
      }
    }
    const digest = jobFingerprint(job, key, identity);
    if (!digest) return failure(404, 'NOT_FOUND');
    return { status: submit ? 202 : 200, json: {
      key, digest, job_id: job.job_id, status: job.status,
      provider_message_id: job.provider_message_id, sent_at: job.sent_at,
    } };
  } catch {
    // A timeout may follow a successful enqueue. The caller must look up the same key.
    return failure(503, 'RECEIPT_UNCONFIRMED');
  }
}
