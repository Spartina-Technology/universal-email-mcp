/**
 * V0.4.4 ops — manual engine cron tick: mailbox sync + job queue dispatch
 * (the same two batches the 5-minute scheduler runs). Used when GitHub
 * schedule ticks are delayed; safe to call any time.
 */
import { cronDispatch, record, finish } from './lib.mjs';

async function cronSync() {
  const secret = process.env.CRON_SECRET || '';
  if (secret.trim().length === 0) throw new Error('CRON_SECRET missing on the runner');
  const resp = await fetch(`${(process.env.BASE_URL || '').replace(/\/$/, '')}/api/v1/cron/sync`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}

const sync = await cronSync();
record('C1 cron sync (mailbox → Neon)', String(sync.status).startsWith('2') ? 'PASS' : 'FAIL',
  `HTTP ${sync.status} ${JSON.stringify(sync.json?.stats ?? sync.json).slice(0, 250)}`);

const result = await cronDispatch();
record('C2 cron dispatch (job queue)', String(result.status).startsWith('2') ? 'PASS' : 'FAIL',
  `HTTP ${result.status} ${JSON.stringify(result.json).slice(0, 300)}`);
finish();
