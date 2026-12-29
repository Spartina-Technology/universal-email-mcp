import type { EmailStore } from '../engine/db.js';
import { nowIso } from '../engine/ids.js';
import { listHoldKey, tokenKey } from '../engine/one-click.js';

export const unsubscribePath = /^\/unsubscribe\/([A-Za-z0-9_-]{43})$/;
export const formLimit = 4096;

const SECURITY_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
} as const;

function page(status: number, body: string, headOnly = false): Response {
  const html = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Email preferences</title><main>' + body + '</main></html>';
  return new Response(headOnly ? null : html, {
    status,
    headers: SECURITY_HEADERS,
  });
}

async function validForm(request: Request): Promise<boolean> {
  const type = request.headers.get('content-type') ?? '';
  const base = type.split(';')[0]?.trim().toLowerCase();
  if (base !== 'application/x-www-form-urlencoded' && base !== 'multipart/form-data') return false;
  if (Number(request.headers.get('content-length')) > formLimit || !request.body) return false;
  try {
    const reader = request.body.getReader();
    const bytes = new Uint8Array(formLimit);
    let offset = 0;
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      if (offset + item.value.byteLength > formLimit) {
        await reader.cancel();
        return false;
      }
      bytes.set(item.value, offset);
      offset += item.value.byteLength;
    }
    const form = await new Response(bytes.subarray(0, offset), { headers: { 'content-type': type } }).formData();
    let count = 0;
    form.forEach(() => { count++; });
    const rawValue = form.get('List-Unsubscribe');
    const normalized = typeof rawValue === 'string' ? rawValue.replace(/\r?\n$/, '') : null;
    return count === 1 && normalized === 'One-Click';
  } catch {
    return false;
  }
}

export async function handleListOptOut(db: EmailStore, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const token = unsubscribePath.exec(url.pathname)?.[1];
  const isHead = request.method === 'HEAD';
  const missing = () => page(404, 'Invalid or unavailable unsubscribe link.', isHead);
  if (!token || url.search) return missing();
  if (!['GET', 'HEAD', 'POST'].includes(request.method)) return page(405, 'Method not allowed.');
  if (request.method === 'POST' && !(await validForm(request))) return page(400, 'Invalid unsubscribe request.');
  try {
    const row = await db.get('SELECT value FROM engine_meta WHERE key = ?', tokenKey(token));
    if (!row || typeof row.value !== 'string' || !/^[a-f0-9]{64}$/.test(row.value)) return missing();
    // Link previews and mail security scanners must not change subscription state.
    if (request.method !== 'POST') {
      return page(200, '<h1>Stop emails from this list?</h1><form method="post"><button name="List-Unsubscribe" value="One-Click">Unsubscribe</button></form>', isHead);
    }
    await db.run('INSERT INTO engine_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING', listHoldKey(row.value), nowIso());
    return page(200, '<h1>Unsubscribed</h1><p>You will no longer receive emails from this list.</p>');
  } catch {
    return page(503, 'Could not confirm your preference. Please try again.', isHead);
  }
}
