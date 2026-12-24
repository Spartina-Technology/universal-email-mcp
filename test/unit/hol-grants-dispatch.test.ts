import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApprovalService } from '../../src/core/approval.js';
import { DraftStore } from '../../src/core/draft-store.js';
import { createLogger, silentLogger } from '../../src/core/logger.js';
import { SendPolicy } from '../../src/core/policy.js';
import { EngineCore } from '../../src/engine/core.js';
import type { EmailStore, SqlParam } from '../../src/engine/db.js';
import { EventService } from '../../src/engine/events.js';
import { GrantService } from '../../src/engine/grants.js';
import { CLAIM_SCAN_LIMIT, JobQueue } from '../../src/engine/jobs.js';
import { AccountRegistry } from '../../src/engine/registry.js';
import { createEngineDatabase } from '../../src/engine/store-factory.js';
import { InboxSyncService } from '../../src/engine/sync.js';
import { handleApiRoute, mapHttpError } from '../../src/http/router.js';
import { resolveMaxDispatchJobs } from '../../src/runtime/serverless.js';

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'email-hol-grants-'));
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

async function makeHarness(name: string) {
  const dir = join(dataDir, name);
  mkdirSync(dir, { recursive: true });
  const logger = silentLogger();
  const db: EmailStore = await createEngineDatabase({ url: join(dir, 'engine.db'), logger });
  const registry = new AccountRegistry(db, logger);
  const grants = new GrantService(db);
  const jobs = new JobQueue(db, grants);
  const events = new EventService(db);
  const drafts = new DraftStore({ dataDir: dir });
  const approvals = new ApprovalService({ dataDir: dir, logger });
  const policy = SendPolicy.fromEnv({ EMAIL_ENABLE_SEND: 'true' });
  const sync = new InboxSyncService({
    db,
    registry,
    grants,
    events,
    logger,
    options: { maxMessagesPerPass: 10, maxBodyChars: 2000 },
    catalogUrl: null,
  });
  const core = new EngineCore({
    db,
    registry,
    grants,
    jobs,
    events,
    sync,
    reports: null,
    drafts,
    approvals,
    policy,
    logger,
  });
  return { db, registry, grants, jobs, core };
}

describe('claimNext Head-of-Line fix', () => {
  it('skips unauthorized or capped oldest QUEUED job and claims newer authorized job', async () => {
    const h = await makeHarness('hol-skip');
    try {
      const now = Date.now();

      // account-a has a grant whose daily_cap=1 is already exhausted by a SENT job today.
      const grantA = await h.grants.create({
        projectId: 'proj-a',
        accountId: 'account-a',
        name: 'cap-one',
        mailTypes: ['followup'],
        recipientDomains: ['buyer.example'],
        dailyCap: 1,
        autoSend: true,
        validFrom: new Date(now - 3600_000).toISOString(),
        validUntil: new Date(now + 3600_000).toISOString(),
      });
      const sentJob = await h.jobs.create({
        projectId: 'proj-a',
        accountId: 'account-a',
        jobType: 'send',
        payload: { mail_type: 'followup', subject: 'already sent', to: ['x@buyer.example'], text: 'ok' },
        grantId: grantA.grant_id,
      });
      await h.jobs.markSent(sentJob.job_id, '<msg-1@example>', new Date(now).toISOString());

      // Oldest QUEUED job on account-a (capped -> unauthorized at claim time).
      const oldestBlocked = await h.jobs.create({
        projectId: 'proj-a',
        accountId: 'account-a',
        jobType: 'send',
        payload: { mail_type: 'followup', subject: 'blocked by cap', to: ['y@buyer.example'], text: 'hi' },
      });
      await h.db.run(
        `UPDATE jobs SET created_at = ?, next_attempt_at = ? WHERE job_id = ?`,
        new Date(now - 10_000).toISOString(),
        new Date(now - 10_000).toISOString(),
        oldestBlocked.job_id,
      );

      // Second oldest QUEUED job on account-c (no grant at all).
      const secondBlocked = await h.jobs.create({
        projectId: 'proj-c',
        accountId: 'account-c',
        jobType: 'send',
        payload: { mail_type: 'followup', subject: 'no grant', to: ['z@other.example'], text: 'hi' },
      });
      await h.db.run(
        `UPDATE jobs SET created_at = ?, next_attempt_at = ? WHERE job_id = ?`,
        new Date(now - 5_000).toISOString(),
        new Date(now - 5_000).toISOString(),
        secondBlocked.job_id,
      );

      // Newer QUEUED job on authorized account-b.
      const grantB = await h.grants.create({
        projectId: 'proj-b',
        accountId: 'account-b',
        name: 'active-b',
        mailTypes: ['followup'],
        recipientDomains: ['client.example'],
        dailyCap: 10,
        autoSend: true,
        validFrom: new Date(now - 3600_000).toISOString(),
        validUntil: new Date(now + 3600_000).toISOString(),
      });
      const newerAuthorized = await h.jobs.create({
        projectId: 'proj-b',
        accountId: 'account-b',
        jobType: 'send',
        payload: { mail_type: 'followup', subject: 'authorized', to: ['ok@client.example'], text: 'hi' },
      });
      await h.db.run(
        `UPDATE jobs SET created_at = ?, next_attempt_at = ? WHERE job_id = ?`,
        new Date(now - 1_000).toISOString(),
        new Date(now - 1_000).toISOString(),
        newerAuthorized.job_id,
      );

      const claimed = await h.jobs.claimNext(new Date(now));
      expect(claimed).not.toBeNull();
      expect(claimed?.jobId).toBe(newerAuthorized.job_id);
      expect(claimed?.grantId).toBe(grantB.grant_id);
      expect(claimed?.attempts).toBe(1);

      // Verify status transitions and that blocked rows remain untouched in QUEUED.
      expect((await h.jobs.get(oldestBlocked.job_id)).status).toBe('QUEUED');
      expect((await h.jobs.get(oldestBlocked.job_id)).attempts).toBe(0);
      expect((await h.jobs.get(secondBlocked.job_id)).status).toBe('QUEUED');
      expect((await h.jobs.get(secondBlocked.job_id)).attempts).toBe(0);
      expect((await h.jobs.get(newerAuthorized.job_id)).status).toBe('SENDING');

      // No remaining authorized candidates -> returns null.
      expect(await h.jobs.claimNext(new Date(now))).toBeNull();
    } finally {
      h.db.close();
    }
  });

  it('uses LIMIT 50 FOR UPDATE SKIP LOCKED when supportsRowLock is true', async () => {
    const queries: Array<{ sql: string; params: SqlParam[] }> = [];
    const fakeDb: EmailStore = {
      dialect: 'postgres',
      supportsRowLock: true,
      identity: 'mock@pg',
      run: async () => ({ affected: 0 }),
      get: async () => undefined,
      all: async (sql, ...params) => {
        queries.push({ sql, params });
        return [];
      },
      transaction: async (fn) => await fn(),
      close: () => undefined,
    };
    const queue = new JobQueue(fakeDb, new GrantService(fakeDb));
    expect(CLAIM_SCAN_LIMIT).toBe(50);
    const result = await queue.claimNext(new Date('2026-12-20T00:00:00.000Z'));
    expect(result).toBeNull();
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql.replace(/\s+/g, ' ').trim()).toBe(
      "SELECT * FROM jobs WHERE status IN ('APPROVED','QUEUED','DEFERRED') AND attempts < max_attempts AND next_attempt_at <= ? ORDER BY created_at ASC LIMIT 50 FOR UPDATE SKIP LOCKED",
    );
  });
});

describe('grants.list and GET /api/v1/grants?status=...', () => {
  it('filters active, expired, paused, revoked, omitted, and rejects bogus status with 400', async () => {
    const h = await makeHarness('grants-status');
    try {
      const now = Date.now();

      const activeGrant = await h.grants.create({
        projectId: 'jinhong',
        accountId: 'acc-1',
        name: 'active-now',
        mailTypes: ['followup'],
        recipientDomains: ['a.example'],
        dailyCap: 5,
        autoSend: true,
        validFrom: new Date(now - 3600_000).toISOString(),
        validUntil: new Date(now + 24 * 3600_000).toISOString(),
      });
      const expiredGrant = await h.grants.create({
        projectId: 'jinhong',
        accountId: 'acc-2',
        name: 'expired-active',
        mailTypes: ['followup'],
        recipientDomains: ['b.example'],
        dailyCap: 5,
        autoSend: true,
        validFrom: new Date(now - 48 * 3600_000).toISOString(),
        validUntil: new Date(now - 3600_000).toISOString(),
      });
      const pausedGrant = await h.grants.create({
        projectId: 'jinhong',
        accountId: 'acc-3',
        name: 'paused-one',
        mailTypes: ['followup'],
        recipientDomains: ['c.example'],
        dailyCap: 5,
        autoSend: true,
        validFrom: new Date(now - 3600_000).toISOString(),
        validUntil: new Date(now + 24 * 3600_000).toISOString(),
      });
      await h.grants.setStatus(pausedGrant.grant_id, 'paused', 'manual pause');
      const revokedGrant = await h.grants.create({
        projectId: 'jinhong',
        accountId: 'acc-4',
        name: 'revoked-one',
        mailTypes: ['followup'],
        recipientDomains: ['d.example'],
        dailyCap: 5,
        autoSend: true,
        validFrom: new Date(now - 48 * 3600_000).toISOString(),
        validUntil: new Date(now - 3600_000).toISOString(),
      });
      await h.grants.setStatus(revokedGrant.grant_id, 'revoked', 'done');

      const getGrants = async (qs: string) => {
        const res = await handleApiRoute(h.core, '/api/v1/grants', 'GET', new URLSearchParams(qs), {});
        expect(res.status).toBe(200);
        return ((res.json as { grants: Array<{ grant_id: string }> }).grants).map((g) => g.grant_id);
      };

      expect(await getGrants('status=active')).toEqual([activeGrant.grant_id]);
      expect(await getGrants('status=expired')).toEqual([expiredGrant.grant_id]);
      expect(await getGrants('status=paused')).toEqual([pausedGrant.grant_id]);
      expect(await getGrants('status=revoked')).toEqual([revokedGrant.grant_id]);
      expect((await getGrants('')).sort()).toEqual(
        [activeGrant.grant_id, expiredGrant.grant_id, pausedGrant.grant_id, revokedGrant.grant_id].sort(),
      );

      let caught: unknown;
      try {
        await handleApiRoute(h.core, '/api/v1/grants', 'GET', new URLSearchParams('status=bogus'), {});
      } catch (error) {
        caught = error;
      }
      const mapped = mapHttpError(caught);
      expect(mapped.status).toBe(400);
      expect(mapped.payload.error.code).toBe('INVALID_ARGUMENT');
      expect(mapped.payload.error.message).toContain('status must be active, paused, revoked, or expired');
    } finally {
      h.db.close();
    }
  });
});

describe('resolveMaxDispatchJobs', () => {
  it('defaults to 10, accepts valid ints, clamps to [1, 25], and falls back to 10 with warning on invalid values', () => {
    const warnings: string[] = [];
    const logger = createLogger({ level: 'warn', sink: (line) => warnings.push(line) });

    expect(resolveMaxDispatchJobs({}, logger)).toBe(10);
    expect(resolveMaxDispatchJobs({ EMAIL_CRON_MAX_DISPATCH_JOBS: '' }, logger)).toBe(10);
    expect(resolveMaxDispatchJobs({ EMAIL_CRON_MAX_DISPATCH_JOBS: '1' }, logger)).toBe(1);
    expect(resolveMaxDispatchJobs({ EMAIL_CRON_MAX_DISPATCH_JOBS: '20' }, logger)).toBe(20);
    expect(resolveMaxDispatchJobs({ EMAIL_CRON_MAX_DISPATCH_JOBS: '25' }, logger)).toBe(25);
    expect(resolveMaxDispatchJobs({ EMAIL_CRON_MAX_DISPATCH_JOBS: '99' }, logger)).toBe(25);
    expect(warnings).toHaveLength(0);

    expect(resolveMaxDispatchJobs({ EMAIL_CRON_MAX_DISPATCH_JOBS: 'abc' }, logger)).toBe(10);
    expect(resolveMaxDispatchJobs({ EMAIL_CRON_MAX_DISPATCH_JOBS: '0' }, logger)).toBe(10);
    expect(resolveMaxDispatchJobs({ EMAIL_CRON_MAX_DISPATCH_JOBS: '-5' }, logger)).toBe(10);
    expect(resolveMaxDispatchJobs({ EMAIL_CRON_MAX_DISPATCH_JOBS: '12.5' }, logger)).toBe(10);
    expect(warnings).toHaveLength(4);
  });
});
