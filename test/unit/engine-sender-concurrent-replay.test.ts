import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';

import { silentLogger } from '../../src/core/logger.js';
import type { EmailStore, SqlParam } from '../../src/engine/db.js';
import type { GrantService } from '../../src/engine/grants.js';
import { JobQueue, type CreateJobInput } from '../../src/engine/jobs.js';
import { createEngineDatabase } from '../../src/engine/store-factory.js';

const sender = { account_id: 'sender-a', project_id: 'project-a', address: 'approved@example.invalid' };
const base: CreateJobInput = {
  accountId: sender.account_id, projectId: sender.project_id, jobType: 'send', idempotencyKey: 'same-key',
  payload: { mail_type: 'followup', subject: 'Synthetic', to: ['recipient@example.invalid'], expected_sender: sender },
};

async function inFixture(run: (queue: JobQueue, db: EmailStore) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'email-opt-in-key-race-'));
  const db = await createEngineDatabase({ url: join(dir, 'fixture.sqlite'), logger: silentLogger() });
  let lookups = 0;
  let release!: () => void;
  const bothRead = new Promise<void>(resolve => { release = resolve; });
  // Both requests see the absent key before either attempts the real SQLite INSERT.
  const store = new Proxy(db, {
    get(target, prop) {
      if (prop === 'get') {
        return async (sql: string, ...params: SqlParam[]) => {
          const result = await target.get(sql, ...params);
          if (sql === 'SELECT job_id FROM jobs WHERE idempotency_key = ?' && lookups < 2) {
            lookups += 1;
            if (lookups === 2) release();
            await bothRead;
          }
          return result;
        };
      }
      const member: unknown = Reflect.get(target, prop);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
  try { await run(new JobQueue(store, {} as GrantService), db); }
  finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

test('parallel identical sender-bound creates converge on one durable queued job', async () => {
  await inFixture(async (queue, db) => {
    const [first, second] = await Promise.all([queue.create(base), queue.create(base)]);
    assert.equal(second.job_id, first.job_id);
    assert.equal((await db.get('SELECT COUNT(*) AS total FROM jobs'))?.total, 1);
    assert.equal(first.status, 'QUEUED');
  });
});

test('losing concurrent sender mismatch, downgrade, and cross-project replay expose no winner', async () => {
  const other = { account_id: 'sender-b', project_id: 'project-b', address: 'other@example.invalid' };
  const legacy = { mail_type: 'followup', subject: 'Synthetic', to: ['recipient@example.invalid'] };
  const cases: readonly [CreateJobInput, CreateJobInput][] = [
    [base, { ...base, accountId: other.account_id, projectId: other.project_id, payload: { ...base.payload, expected_sender: other } }],
    [base, { ...base, payload: legacy }],
    [{ ...base, payload: legacy }, { ...base, projectId: other.project_id, payload: legacy }],
  ];
  for (const [expected, conflicting] of cases) {
    await inFixture(async (queue, db) => {
      const [winner, loser] = await Promise.allSettled([queue.create(expected), queue.create(conflicting)]);
      assert.equal(winner.status, 'fulfilled');
      assert.equal(loser.status, 'rejected');
      if (loser.status === 'rejected') assert.equal(loser.reason?.code, 'SENDER_IDENTITY_MISMATCH');
      assert.equal((await db.get('SELECT COUNT(*) AS total FROM jobs'))?.total, 1);
    });
  }
});
