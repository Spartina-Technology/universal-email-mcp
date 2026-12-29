import { createHash } from 'node:crypto';

import type { EmailStore } from './db.js';
import { nowIso } from './ids.js';
import { EmailMcpError } from '../core/errors.js';
import { parseMailbox } from '../core/validate.js';
import { listHoldKey, listIdentity } from './one-click.js';

/**
 * Outbound safety guards: suppression checks (opt-out / bounce / SHA-256 holds),
 * NDR bounce-recipient extraction, and outreach unsubscribe-line enforcement.
 */

/**
 * Accepted unsubscribe / opt-out markers. Every alternative is an explicit
 * stop-mailing/stop-contact instruction; ordinary words such as "baja" or
 * "cancelar" alone are not sufficient.
 */
export const UNSUBSCRIBE_LINE_RE = new RegExp(
  [
    'unsubscribe',
    'opt[- ]?out',
    'reply\\s+stop',
    'do\\s+not\\s+contact',
    '退订',
    '停止接收',
    // Spanish
    'darse\\s+de\\s+baja',
    'cancelar\\s+(?:(?:la|su)\\s+)?suscripci[óo]n',
    'no\\s+(?:desea(?:r)?|recibir)\\s+(?:recibir\\s+)?m[áa]s\\s+(?:correos?|mensajes|e-?mails?)',
    'no\\s+desea(?:r)?\\s+recibir\\s+nuevos?\\s+(?:mensajes|correos)',
    'dejar\\s+de\\s+recibir',
    'dej(?:aremos|en|ad|ar|e)\\s+de\\s+contactar',
    '(?:responda|responder|responde)\\s+(?:a\\s+este\\s+correo\\s+)?(?:con\\s+)?(?:la\\s+palabra\\s+)?baja',
    // Portuguese
    'n[ãa]o\\s+(?:receber|deseja|quer)\\s+(?:receber\\s+)?mais',
    'cancelar\\s+(?:(?:a|sua)\\s+)?(?:inscri[çc][aã]o|assinatura)',
    'cancelar\\s+(?:o\\s+)?recebimento',
    'deixar\\s+de\\s+receber',
    'deixaremos\\s+de\\s+entrar\\s+em\\s+contato',
    'descadastr',
    '(?:responda|responder)\\s+(?:a\\s+este\\s+e-?mail\\s+)?(?:com\\s+)?(?:a\\s+palavra\\s+)?(?:cancelar|sair|remover)',
    'remover\\s+(?:da|de)\\s+(?:lista|mailing)',
    'sair\\s+(?:da|de)\\s+(?:lista|mailing)',
  ].join('|'),
  'i',
);

export function normalizeRecipientAddress(address: string): string {
  return address.trim().toLowerCase();
}

export function sha256Hex24(address: string): string {
  return createHash('sha256')
    .update(normalizeRecipientAddress(address), 'utf8')
    .digest('hex')
    .slice(0, 24);
}

export function assertOutreachUnsubscribe(
  mailType: string,
  text?: string | null,
  html?: string | null,
): void {
  if (mailType !== 'outreach') {
    return;
  }
  const combined = `${text ?? ''}\n${html ?? ''}`;
  if (!UNSUBSCRIBE_LINE_RE.test(combined)) {
    throw new EmailMcpError(
      'UNSUBSCRIBE_LINE_REQUIRED',
      'outreach messages must include an unsubscribe or opt-out line',
    );
  }
}

export async function addSuppression(
  db: EmailStore,
  projectId: string,
  address: string,
  reason: string,
  accountId?: string | null,
): Promise<void> {
  const norm = normalizeRecipientAddress(address);
  if (!norm.includes('@')) {
    return;
  }
  const now = nowIso();
  await db.run(
    `INSERT INTO suppressions (project_id, account_id, address, reason, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id, address) DO NOTHING`,
    projectId,
    accountId ?? null,
    norm,
    reason,
    now,
  );
  await db.run(
    `INSERT INTO engine_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO NOTHING`,
    `suppression:${norm}`,
    `${reason}:${now}`,
  );
}

export async function addSuppressionHashes(
  db: EmailStore,
  hashes: readonly string[],
  reason: string,
): Promise<number> {
  let added = 0;
  const now = nowIso();
  for (const raw of hashes) {
    const hash = raw.trim().toLowerCase();
    if (!/^[a-f0-9]{24,64}$/.test(hash)) {
      continue;
    }
    const res = await db.run(
      `INSERT INTO engine_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO NOTHING`,
      `suppression_sha256:${hash.slice(0, 24)}`,
      `${reason}:${now}`,
    );
    added += res.affected;
  }
  return added;
}

export async function isRecipientSuppressed(
  db: EmailStore,
  projectId: string,
  address: string,
): Promise<string | null> {
  const norm = normalizeRecipientAddress(address.includes('<') ? parseMailbox(address).address : address);
  if (!norm) {
    return null;
  }
  const row = await db.get(
    `SELECT reason FROM suppressions WHERE project_id = ? AND lower(address) = ? LIMIT 1`,
    projectId,
    norm,
  );
  if (row !== undefined) {
    return String(row.reason ?? 'suppressed');
  }
  const hash24 = sha256Hex24(norm);
  const metaRows = await db.all(
    `SELECT key, value FROM engine_meta WHERE key IN (?, ?, ?)`,
    `suppression:${norm}`,
    `suppression_sha256:${hash24}`,
    listHoldKey(listIdentity(projectId, norm)),
  );
  if (metaRows.length > 0) {
    if (metaRows.some((record) => String(record.key).startsWith('list_hold:'))) return 'list_unsubscribe';
    return String(metaRows[0]?.key ?? 'suppressed');
  }
  const inbound = await db.get(
    `SELECT classification, is_bounce FROM messages
     WHERE project_id = ? AND direction = 'inbound' AND lower(from_addr) = ?
       AND (classification IN ('opt_out', 'bounce') OR is_bounce = 1)
     LIMIT 1`,
    projectId,
    norm,
  );
  if (inbound !== undefined) {
    return String(inbound.classification ?? 'inbound_hold');
  }
  return null;
}

export async function listSuppressions(
  db: EmailStore,
  projectId?: string,
): Promise<{ suppressions: Array<Record<string, unknown>>; sha256_holds: number; one_click_holds: number }> {
  const rows =
    projectId === undefined
      ? await db.all(
          `SELECT suppression_id, project_id, account_id, address, reason, created_at
           FROM suppressions ORDER BY created_at DESC LIMIT 500`,
        )
      : await db.all(
          `SELECT suppression_id, project_id, account_id, address, reason, created_at
           FROM suppressions WHERE project_id = ? ORDER BY created_at DESC LIMIT 500`,
          projectId,
        );
  const hashRow = await db.get(
    `SELECT COUNT(*) AS n FROM engine_meta WHERE key LIKE 'suppression_sha256:%'`,
  );
  const oneClickRow = await db.get(
    `SELECT COUNT(*) AS n FROM engine_meta WHERE key LIKE 'list_hold:%'`,
  );
  return {
    suppressions: rows,
    sha256_holds: Number(hashRow?.n ?? 0),
    one_click_holds: Number(oneClickRow?.n ?? 0),
  };
}

const NDR_RECIPIENT_RE =
  /(?:final-recipient:\s*rfc822;\s*|original-recipient:\s*rfc822;\s*|x-failed-recipients:\s*|failed\s+(?:to\s+deliver\s+to|recipient)[:\s]+|delivery\s+has\s+failed\s+to[^a-z0-9@]*|could\s+not\s+be\s+delivered\s+to[^a-z0-9@]*)([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/gi;

export function extractBounceRecipients(text: string): string[] {
  const found = new Set<string>();
  let match: RegExpExecArray | null;
  NDR_RECIPIENT_RE.lastIndex = 0;
  while ((match = NDR_RECIPIENT_RE.exec(text)) !== null) {
    const addr = normalizeRecipientAddress(match[1] ?? '');
    if (
      addr.includes('@') &&
      !/^(?:postmaster|mailer-daemon)@/i.test(addr) &&
      !addr.endsWith('@spartina.tech')
    ) {
      found.add(addr);
    }
  }
  return [...found];
}
