import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ApprovalService } from '../../src/core/approval.js';
import { DraftStore } from '../../src/core/draft-store.js';
import { silentLogger } from '../../src/core/logger.js';
import { SendPolicy } from '../../src/core/policy.js';
import { EngineCore } from '../../src/engine/core.js';
import type { EmailStore } from '../../src/engine/db.js';
import { EventService } from '../../src/engine/events.js';
import { GrantService } from '../../src/engine/grants.js';
import { JobQueue } from '../../src/engine/jobs.js';
import {
  currentLocalDateInTimeZone,
  localMidnightToUtc,
  nextResetUtcIso,
  resolveAccountResetTimeZone,
  windowStartUtcIso,
} from '../../src/engine/quotaWindow.js';
import { AccountRegistry } from '../../src/engine/registry.js';
import { computeSnapshot } from '../../src/engine/reports.js';
import { createEngineDatabase } from '../../src/engine/store-factory.js';
import { EngineWorker } from '../../src/engine/worker.js';
import { handleApiRoute } from '../../src/http/router.js';
import { createServerlessRuntime, resetServerlessRuntimeCache } from '../../src/runtime/serverless.js';
import { registerEngineTools } from '../../src/tools/engine-tools.js';

let tempDir: string;

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'uem-v183-cst-quota-'));
});

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function makeHarness(name: string, env: NodeJS.ProcessEnv = {}) {
  const logger = silentLogger();
  const db: EmailStore = await createEngineDatabase({ url: join(tempDir, name), logger });
  const registry = new AccountRegistry(db, logger, env);
  const grants = new GrantService(db);
  const jobs = new JobQueue(db, grants);
  const events = new EventService(db);
  const drafts = new DraftStore({ dataDir: tempDir });
  const approvals = new ApprovalService({ dataDir: tempDir, logger });
  const policy = new SendPolicy({ globalSendEnabled: true });
  const worker = new EngineWorker({
    db,
    jobs,
    registry,
    drafts,
    approvals,
    policy,
    env,
    events,
    logger,
    options: {
      pollIntervalMs: 0,
      backoffBaseMs: 30_000,
      backoffCapMs: 3_600_000,
      staleSendingRecoveryMs: 300_000,
      staleDeferredAfterMs: 2 * 60 * 60_000,
    },
  });
  const core = new EngineCore({
    db,
    registry,
    grants,
    jobs,
    events,
    sync: null,
    reports: null,
    drafts,
    approvals,
    policy,
    env,
    logger,
  });
  return { db, registry, grants, jobs, events, worker, core };
}

function payloadOf(result: unknown): Record<string, unknown> {
  const content = (result as CallToolResult).content as Array<{ type: string; text?: string }>;
  const text = content.find((item) => item.type === 'text')?.text;
  expect(text).toBeDefined();
  return JSON.parse(text as string) as Record<string, unknown>;
}

describe('V18.3 quotaWindow domain model (Intl DST-safe)', () => {
  it('resolves Asia/Shanghai for NetEase presets & SMTP hosts, UTC for mock/other, and honors explicit env override', () => {
    expect(resolveAccountResetTimeZone({ preset: 'netease-enterprise' }, {})).toBe('Asia/Shanghai');
    expect(resolveAccountResetTimeZone({ preset: 'netease-163' }, {})).toBe('Asia/Shanghai');
    expect(resolveAccountResetTimeZone({ preset: 'netease-126' }, {})).toBe('Asia/Shanghai');
    expect(
      resolveAccountResetTimeZone({ preset: null, smtp_endpoint: JSON.stringify({ host: 'smtp.qiye.163.com', port: 465, secure: true }) }, {}),
    ).toBe('Asia/Shanghai');
    expect(resolveAccountResetTimeZone({ preset: null, smtp: null }, {})).toBe('UTC');
    expect(resolveAccountResetTimeZone({ preset: 'custom', smtp: { host: 'smtp.gmail.com' } }, {})).toBe('UTC');
    expect(
      resolveAccountResetTimeZone({ preset: 'netease-enterprise' }, { EMAIL_DAILY_RESET_TIMEZONE: 'America/New_York' }),
    ).toBe('America/New_York');
    // Invalid env timezone falls back cleanly to preset/default without throwing.
    expect(
      resolveAccountResetTimeZone({ preset: 'netease-enterprise' }, { EMAIL_DAILY_RESET_TIMEZONE: 'Not/A_Valid_Zone' }),
    ).toBe('Asia/Shanghai');
  });

  it('computes CST 15:59Z -> 16:01Z boundary and DST spring-forward/fall-back transitions accurately', () => {
    const beforeCstMidnight = new Date('2027-01-01T15:59:00.000Z'); // 2027-01-01 23:59 CST
    const afterCstMidnight = new Date('2027-01-01T16:01:00.000Z'); // 2027-01-02 00:01 CST

    expect(currentLocalDateInTimeZone('Asia/Shanghai', beforeCstMidnight)).toBe('2027-01-01');
    expect(windowStartUtcIso('Asia/Shanghai', beforeCstMidnight)).toBe('2026-12-31T16:00:00.000Z');
    expect(nextResetUtcIso('Asia/Shanghai', beforeCstMidnight)).toBe('2027-01-01T16:00:00.000Z');

    expect(currentLocalDateInTimeZone('Asia/Shanghai', afterCstMidnight)).toBe('2027-01-02');
    expect(windowStartUtcIso('Asia/Shanghai', afterCstMidnight)).toBe('2027-01-01T16:00:00.000Z');
    expect(nextResetUtcIso('Asia/Shanghai', afterCstMidnight)).toBe('2027-01-02T16:00:00.000Z');

    // UTC does not roll at 16:01Z.
    expect(currentLocalDateInTimeZone('UTC', afterCstMidnight)).toBe('2027-01-01');
    expect(nextResetUtcIso('UTC', afterCstMidnight)).toBe('2027-01-02T00:00:00.000Z');

    // DST spring-forward day in America/New_York (2027-03-14: 23-hour day EST -> EDT).
    const nySpring = new Date('2027-03-14T12:00:00.000Z');
    expect(localMidnightToUtc('2027-03-14', 'America/New_York').toISOString()).toBe('2027-03-14T05:00:00.000Z');
    expect(nextResetUtcIso('America/New_York', nySpring)).toBe('2027-03-15T04:00:00.000Z');

    // DST fall-back day in America/New_York (2027-11-07: 25-hour day EDT -> EST).
    const nyFall = new Date('2027-11-07T12:00:00.000Z');
    expect(localMidnightToUtc('2027-11-07', 'America/New_York').toISOString()).toBe('2027-11-07T04:00:00.000Z');
    expect(nextResetUtcIso('America/New_York', nyFall)).toBe('2027-11-08T05:00:00.000Z');
  });
});

describe('V18.3 AccountRegistry CST rollover & MI:STC auto-recovery', () => {
  it('rolls NetEase accounts at 16:00Z (00:00 CST), auto-recovers expired MI:STC daily cap, and preserves auth_failed/unreachable/weekly/mock', async () => {
    const { db, registry, events, core } = await makeHarness('cst-rollover.db');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2027-01-01T14:00:00.000Z') }); // 22:00 CST
    try {
      await registry.upsert({
        accountId: 'jinhong-sales-01',
        projectId: 'jinhong',
        provider: 'imap-smtp',
        preset: 'netease-enterprise',
        email: 'jinhong.sales@spartina.tech',
        dailyLimit: 100,
      });
      await registry.upsert({
        accountId: 'jinhong-sales-late',
        projectId: 'jinhong',
        provider: 'imap-smtp',
        preset: 'netease-enterprise',
        email: 'jinhong.sales02@spartina.tech',
        dailyLimit: 100,
      });
      await registry.upsert({
        accountId: 'jinhong-auth-bad',
        projectId: 'jinhong',
        provider: 'imap-smtp',
        preset: 'netease-enterprise',
        email: 'jinhong.sales03@spartina.tech',
        dailyLimit: 100,
      });
      await registry.upsert({
        accountId: 'jinhong-unreachable',
        projectId: 'jinhong',
        provider: 'imap-smtp',
        preset: 'netease-enterprise',
        email: 'jinhong.sales04@spartina.tech',
        dailyLimit: 100,
      });
      await registry.upsert({
        accountId: 'jinhong-weekly-cap',
        projectId: 'jinhong',
        provider: 'imap-smtp',
        preset: 'netease-enterprise',
        email: 'jinhong.sales05@spartina.tech',
        dailyLimit: 100,
        weeklyLimit: 500,
      });
      await registry.upsert({
        accountId: 'mock-utc',
        projectId: 'default',
        provider: 'mock',
        email: 'mock@example.tech',
        dailyLimit: 50,
      });

      // Record sends on 2027-01-01 CST / 2027-01-01 UTC.
      for (const id of ['jinhong-sales-01', 'jinhong-sales-late', 'jinhong-auth-bad', 'jinhong-unreachable', 'jinhong-weekly-cap', 'mock-utc']) {
        await registry.recordSendSuccess(id);
      }

      // 22:00 CST (14:00Z): sales-01 hits daily MI:STC (60m cooldown expires 15:00Z).
      await registry.recordSendFailure('jinhong-sales-01', 'SMTP_SEND_FAILED', '554 5.5.0 MI:STC daily limit reached');
      await registry.recordSendFailure('jinhong-auth-bad', 'AUTH_FAILED', '535 authentication failed');
      await registry.recordSendFailure('jinhong-unreachable', 'CONNECTION_FAILED', 'connect ECONNREFUSED');
      await registry.recordSendFailure('jinhong-weekly-cap', 'SMTP_SEND_FAILED', '554 MI:STC weekly send limit exceeded');

      // 23:30 CST (15:30Z): sales-late hits daily MI:STC (60m cooldown expires 16:30Z = 00:30 CST).
      vi.setSystemTime(Date.parse('2027-01-01T15:30:00.000Z'));
      await registry.recordSendFailure('jinhong-sales-late', 'SMTP_SEND_FAILED', '554 5.5.0 MI:STC daily cap');

      // 23:59 CST (15:59Z): still same CST day — NO rollover yet!
      vi.setSystemTime(Date.parse('2027-01-01T15:59:00.000Z'));
      await registry.rollDailyCountersIfNeeded();

      const s01Before = await registry.get('jinhong-sales-01');
      expect(s01Before.sent_today).toBe(1);
      expect(s01Before.smtp_status).toBe('error');
      expect(s01Before.last_error).toContain('MI:STC');
      expect(s01Before.daily_reset_timezone).toBe('Asia/Shanghai');
      expect(s01Before.next_daily_reset_at).toBe('2027-01-01T16:00:00.000Z');

      const mockBefore = await registry.get('mock-utc');
      expect(mockBefore.sent_today).toBe(1);
      expect(mockBefore.daily_reset_timezone).toBe('UTC');
      expect(mockBefore.next_daily_reset_at).toBe('2027-01-02T00:00:00.000Z');

      // 00:01 CST (16:01Z): NetEase CST day rolls to 2027-01-02!
      vi.setSystemTime(Date.parse('2027-01-01T16:01:00.000Z'));
      await registry.rollDailyCountersIfNeeded();

      // sales-01 had expired MI:STC cooldown (15:00Z <= 16:01Z) -> auto-recovered cleanly!
      const s01After = await registry.get('jinhong-sales-01');
      expect(s01After.sent_today).toBe(0);
      expect(s01After.smtp_status).toBe('ok');
      expect(s01After.consecutive_failures).toBe(0);
      expect(s01After.cooldown_until).toBeNull();
      expect(s01After.last_error).toBeNull();
      expect(s01After.daily_reset_timezone).toBe('Asia/Shanghai');
      expect(s01After.next_daily_reset_at).toBe('2027-01-02T16:00:00.000Z');
      expect(await registry.remainingQuota('jinhong-sales-01')).toBe(100);

      // sales-late rolled sent_today to 0, but cooldown (16:30Z) is still active -> NOT cleared yet.
      const sLateAt0001 = await registry.get('jinhong-sales-late');
      expect(sLateAt0001.sent_today).toBe(0);
      expect(sLateAt0001.smtp_status).toBe('error');
      expect(sLateAt0001.cooldown_until).toBe('2027-01-01T16:30:00.000Z');

      // auth_failed, unreachable, and weekly MI:STC MUST NOT be cleared on daily rollover.
      const authAfter = await registry.get('jinhong-auth-bad');
      expect(authAfter.sent_today).toBe(0);
      expect(authAfter.smtp_status).toBe('auth_failed');
      expect(authAfter.last_error).toContain('AUTH_FAILED');

      const unreachAfter = await registry.get('jinhong-unreachable');
      expect(unreachAfter.sent_today).toBe(0);
      expect(unreachAfter.smtp_status).toBe('unreachable');
      expect(unreachAfter.last_error).toContain('CONNECTION_FAILED');

      const weeklyAfter = await registry.get('jinhong-weekly-cap');
      expect(weeklyAfter.sent_today).toBe(0);
      expect(weeklyAfter.smtp_status).toBe('error');
      expect(weeklyAfter.last_error).toContain('weekly send limit');
      expect(weeklyAfter.cooldown_until).not.toBeNull();

      // Mock account stays on UTC 2027-01-01 at 16:01Z (does NOT roll early!).
      const mockAt1601 = await registry.get('mock-utc');
      expect(mockAt1601.sent_today).toBe(1);
      expect(mockAt1601.daily_reset_timezone).toBe('UTC');
      expect(mockAt1601.next_daily_reset_at).toBe('2027-01-02T00:00:00.000Z');

      // Sending on sales-01 at 16:05Z (00:05 CST) writes sent_today_date='2027-01-02',
      // so a subsequent rollDailyCountersIfNeeded() does NOT wipe sent_today back to 0.
      vi.setSystemTime(Date.parse('2027-01-01T16:05:00.000Z'));
      await registry.recordSendSuccess('jinhong-sales-01');
      await registry.rollDailyCountersIfNeeded();
      expect((await registry.get('jinhong-sales-01')).sent_today).toBe(1);

      // 00:31 CST (16:31Z): sales-late prior-day MI:STC cooldown has now expired -> auto-recovers!
      vi.setSystemTime(Date.parse('2027-01-01T16:31:00.000Z'));
      await registry.rollDailyCountersIfNeeded();
      const sLateAt0031 = await registry.get('jinhong-sales-late');
      expect(sLateAt0031.smtp_status).toBe('ok');
      expect(sLateAt0031.consecutive_failures).toBe(0);
      expect(sLateAt0031.cooldown_until).toBeNull();
      expect(sLateAt0031.last_error).toBeNull();

      // Expose daily_reset_timezone and next_daily_reset_at in computeSnapshot & MCP email_daily_report.
      const snapshot = await computeSnapshot({ db, registry, events, startedAt: Date.now() - 5000 });
      const snapS01 = snapshot.accounts.find((a) => a.account_id === 'jinhong-sales-01')!;
      expect(snapS01.daily_reset_timezone).toBe('Asia/Shanghai');
      expect(snapS01.next_daily_reset_at).toBe('2027-01-02T16:00:00.000Z');

      const server = new McpServer({ name: 'v183-test', version: '0.2.0' });
      registerEngineTools(server, core, silentLogger());
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'v183-client', version: '1.0.0' });
      await client.connect(clientTransport);
      try {
        const res = await client.callTool({ name: 'email_daily_report', arguments: {} });
        expect(res.isError).toBeFalsy();
        const stats = payloadOf(res).stats as { accounts: Array<Record<string, unknown>> };
        const mcpS01 = stats.accounts.find((a) => a.account_id === 'jinhong-sales-01')!;
        const mcpMock = stats.accounts.find((a) => a.account_id === 'mock-utc')!;
        expect(mcpS01.daily_reset_timezone).toBe('Asia/Shanghai');
        expect(mcpS01.next_daily_reset_at).toBe('2027-01-02T16:00:00.000Z');
        expect(mcpMock.daily_reset_timezone).toBe('UTC');
        expect(mcpMock.next_daily_reset_at).toBe('2027-01-02T00:00:00.000Z');
      } finally {
        await client.close();
        await server.close();
      }

      // 00:01 UTC (2027-01-02T00:01Z): mock account rolls cleanly at UTC midnight.
      vi.setSystemTime(Date.parse('2027-01-02T00:01:00.000Z'));
      await registry.rollDailyCountersIfNeeded();
      expect((await registry.get('mock-utc')).sent_today).toBe(0);
      expect((await registry.get('mock-utc')).next_daily_reset_at).toBe('2027-01-03T00:00:00.000Z');
    } finally {
      vi.useRealTimers();
      await db.close();
    }
  });
});

describe('V18.3 stale DEFERRED job expiry & POST /api/v1/jobs/drain', () => {
  it('expires stale (>2h) & exhausted DEFERRED jobs, sends fresh due DEFERRED jobs, preserves future DEFERRED & UNKNOWN jobs', async () => {
    const { db, registry, grants, worker, core } = await makeHarness('deferred-drain.db');
    try {
      registry.setProviderOptions({ env: {}, mockSeeds: { empty: { folders: ['INBOX', 'Sent'], messages: [] } } });
      await registry.upsert({
        accountId: 'sales-drain',
        projectId: 'jinhong',
        provider: 'mock',
        email: 'sales@spartina.tech',
        mockFixture: 'empty',
        dailyLimit: 50,
      });
      await grants.create({
        projectId: 'jinhong',
        accountId: 'sales-drain',
        name: 'drain test',
        mailTypes: ['outreach'],
        recipientExact: [],
        recipientDomains: ['@buyer.example'],
        dailyCap: 50,
        autoSend: true,
        validFrom: new Date(Date.now() - 3600_000).toISOString(),
        validUntil: new Date(Date.now() + 86_400_000).toISOString(),
      });

      const mkJob = (suffix: string) =>
        core.jobCreate({
          account_id: 'sales-drain',
          project_id: 'jinhong',
          mail_type: 'outreach',
          subject: `Test ${suffix}`,
          to: [`${suffix}@buyer.example`],
          text: 'Hello\n\nReply STOP to unsubscribe.',
          idempotency_key: `drain-${suffix}`,
        });

      const staleRateLimited = await mkJob('stale-rl');
      const exhaustedDeferred = await mkJob('exhausted');
      const freshDueDeferred = await mkJob('fresh-due');
      const futureDeferred = await mkJob('future');
      const unknownJob = await mkJob('unknown');

      const sevenHoursAgo = new Date(Date.now() - 7 * 60 * 60_000).toISOString();
      const oneMinuteAgo = new Date(Date.now() - 60_000).toISOString();
      const tenMinutesAhead = new Date(Date.now() + 10 * 60_000).toISOString();

      await db.run(
        `UPDATE jobs SET status = 'DEFERRED', error_code = 'RATE_LIMITED', attempts = 1, max_attempts = 5, next_attempt_at = ? WHERE job_id = ?`,
        sevenHoursAgo,
        staleRateLimited.job_id,
      );
      await db.run(
        `UPDATE jobs SET status = 'DEFERRED', error_code = 'RATE_LIMITED', attempts = 5, max_attempts = 5, next_attempt_at = ? WHERE job_id = ?`,
        oneMinuteAgo,
        exhaustedDeferred.job_id,
      );
      await db.run(
        `UPDATE jobs SET status = 'DEFERRED', error_code = 'RATE_LIMITED', attempts = 1, max_attempts = 5, next_attempt_at = ? WHERE job_id = ?`,
        oneMinuteAgo,
        freshDueDeferred.job_id,
      );
      await db.run(
        `UPDATE jobs SET status = 'DEFERRED', error_code = 'RATE_LIMITED', attempts = 1, max_attempts = 5, next_attempt_at = ? WHERE job_id = ?`,
        tenMinutesAhead,
        futureDeferred.job_id,
      );
      await db.run(
        `UPDATE jobs SET status = 'UNKNOWN', error_code = 'RESULT_UNKNOWN', attempts = 1 WHERE job_id = ?`,
        unknownJob.job_id,
      );

      // First test expire_only mode on a copy? No — test full POST /api/v1/jobs/drain directly.
      const res = await handleApiRoute(
        core,
        '/api/v1/jobs/drain',
        'POST',
        new URLSearchParams(),
        { limit: 10 },
        { drainJobs: (opts) => worker.drainDueJobs(opts) },
      );
      expect(res.status).toBe(200);
      const body = res.json as {
        processed: number;
        expired_deferred: number;
        expired_job_ids: string[];
        remaining_deferred: number;
        remaining_pending: number;
      };
      expect(body.expired_deferred).toBe(2);
      expect(body.expired_job_ids.sort()).toEqual([staleRateLimited.job_id, exhaustedDeferred.job_id].sort());
      expect(body.processed).toBe(1);
      expect(body.remaining_deferred).toBe(1);
      expect(body.remaining_pending).toBe(1);

      const staleAfter = await core.jobStatus(staleRateLimited.job_id);
      expect(staleAfter.status).toBe('FAILED');
      expect(staleAfter.error_code).toBe('DEFERRED_EXPIRED');
      expect(staleAfter.next_attempt_at).toBeNull();
      expect(staleAfter.last_error).toContain('RATE_LIMITED');

      const exhaustedAfter = await core.jobStatus(exhaustedDeferred.job_id);
      expect(exhaustedAfter.status).toBe('FAILED');
      expect(exhaustedAfter.error_code).toBe('DEFERRED_EXPIRED');

      const freshAfter = await core.jobStatus(freshDueDeferred.job_id);
      expect(freshAfter.status).toBe('SENT');

      const futureAfter = await core.jobStatus(futureDeferred.job_id);
      expect(futureAfter.status).toBe('DEFERRED');

      const unknownAfter = await core.jobStatus(unknownJob.job_id);
      expect(unknownAfter.status).toBe('UNKNOWN');

      // Verify expire_only=true expires stale DEFERRED rows without dispatching fresh QUEUED jobs.
      const queuedFresh = await mkJob('queued-expire-only');
      const staleTwo = await mkJob('stale-expire-only');
      await db.run(
        `UPDATE jobs SET status = 'DEFERRED', error_code = 'RATE_LIMITED', attempts = 1, max_attempts = 5, next_attempt_at = ? WHERE job_id = ?`,
        sevenHoursAgo,
        staleTwo.job_id,
      );
      const expOnlyRes = await handleApiRoute(
        core,
        '/api/v1/jobs/drain',
        'POST',
        new URLSearchParams(),
        { expire_only: true },
        { drainJobs: (opts) => worker.drainDueJobs(opts) },
      );
      expect(expOnlyRes.status).toBe(200);
      expect(expOnlyRes.json).toMatchObject({
        processed: 0,
        expired_deferred: 1,
        expired_job_ids: [staleTwo.job_id],
      });
      expect((await core.jobStatus(staleTwo.job_id)).status).toBe('FAILED');
      expect((await core.jobStatus(queuedFresh.job_id)).status).toBe('QUEUED');

      // Validate 501 when drainJobs handler is absent & 400 on invalid arguments.
      const unconfigured = await handleApiRoute(core, '/api/v1/jobs/drain', 'POST', new URLSearchParams(), {});
      expect(unconfigured.status).toBe(501);
      await expect(
        handleApiRoute(
          core,
          '/api/v1/jobs/drain',
          'POST',
          new URLSearchParams(),
          { limit: 99 },
          { drainJobs: (opts) => worker.drainDueJobs(opts) },
        ),
      ).rejects.toThrow(/INVALID_ARGUMENT/);
    } finally {
      await db.close();
    }
  });

  it('expires stale DEFERRED jobs via serverless cron reconcile without touching UNKNOWN or sending', async () => {
    resetServerlessRuntimeCache();
    const runtime = await createServerlessRuntime(
      {
        EMAIL_ENGINE_DB_URL: join(tempDir, 'serverless-reconcile-deferred.db'),
        EMAIL_ENABLE_SEND: 'true',
        EMAIL_ENGINE_TMP_DIR: tempDir,
      },
      silentLogger(),
    );
    try {
      await runtime.core.registry.upsert({
        accountId: 'srv-sales',
        projectId: 'jinhong',
        provider: 'mock',
        email: 'srv@spartina.tech',
        dailyLimit: 50,
      });
      await runtime.core.grants.create({
        projectId: 'jinhong',
        accountId: 'srv-sales',
        name: 'srv grant',
        mailTypes: ['outreach'],
        recipientExact: [],
        recipientDomains: ['@buyer.example'],
        dailyCap: 50,
        autoSend: true,
        validFrom: new Date(Date.now() - 3600_000).toISOString(),
        validUntil: new Date(Date.now() + 86_400_000).toISOString(),
      });
      const stale = await runtime.core.jobCreate({
        account_id: 'srv-sales',
        project_id: 'jinhong',
        mail_type: 'outreach',
        subject: 'Old deferred',
        to: ['old@buyer.example'],
        text: 'Hello\n\nReply STOP to unsubscribe.',
        idempotency_key: 'srv-stale-1',
      });
      const sevenHoursAgo = new Date(Date.now() - 7 * 60 * 60_000).toISOString();
      await runtime.db.run(
        `UPDATE jobs SET status = 'DEFERRED', error_code = 'RATE_LIMITED', attempts = 1, max_attempts = 5, next_attempt_at = ? WHERE job_id = ?`,
        sevenHoursAgo,
        stale.job_id,
      );

      const rec = await runtime.cronTask('reconcile');
      expect(rec.ok).toBe(true);
      expect(rec.stats.expiredDeferred).toBe(1);
      expect(rec.stats.deferredJobs).toBe(0);
      expect((await runtime.core.jobStatus(stale.job_id)).status).toBe('FAILED');
      expect((await runtime.core.jobStatus(stale.job_id)).error_code).toBe('DEFERRED_EXPIRED');
    } finally {
      await runtime.close();
      resetServerlessRuntimeCache();
    }
  });
});
