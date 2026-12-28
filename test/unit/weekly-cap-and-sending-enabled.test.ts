import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/core/logger.js';
import type { EmailStore } from '../../src/engine/db.js';
import { AccountRegistry } from '../../src/engine/registry.js';
import { createEngineDatabase } from '../../src/engine/store-factory.js';
import { handleApiRoute } from '../../src/http/router.js';
import type { EngineCore } from '../../src/engine/core.js';

let tempDir: string;

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'uem-weekly-cap-'));
});

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function makeRegistry(name: string): Promise<{ db: EmailStore; registry: AccountRegistry }> {
  const logger = silentLogger();
  const db = await createEngineDatabase({ url: join(tempDir, name), logger });
  const registry = new AccountRegistry(db, logger);
  return { db, registry };
}

describe('sending_enabled INSERT fix & rolling 7-day weekly cap', () => {
  it('respects explicit sending_enabled=false on initial INSERT while defaulting omitted to true', async () => {
    const { db, registry } = await makeRegistry('insert-flag.db');
    try {
      const disabledOnCreate = await registry.upsert({
        accountId: 'studio-sales-01',
        projectId: 'studio',
        provider: 'mock',
        email: 'studio.sales01@spartina.tech',
        dailyLimit: 30,
        weeklyLimit: 150,
        sendingEnabled: false,
      });
      expect(disabledOnCreate.sending_enabled).toBe(false);
      expect(disabledOnCreate.weekly_limit).toBe(150);
      expect(disabledOnCreate.weekly_quota_remaining).toBe(150);
      await expect(registry.assertSendable('studio-sales-01')).rejects.toThrow(/sending is disabled/);

      const defaultOnCreate = await registry.upsert({
        accountId: 'studio-sales-02',
        projectId: 'studio',
        provider: 'mock',
        email: 'studio.sales02@spartina.tech',
        dailyLimit: 30,
      });
      expect(defaultOnCreate.sending_enabled).toBe(true);
      expect(defaultOnCreate.weekly_limit).toBeNull();
      expect(defaultOnCreate.weekly_quota_remaining).toBeNull();
      await expect(registry.assertSendable('studio-sales-02')).resolves.toBeUndefined();

      const refreshed = await registry.upsert({
        accountId: 'studio-sales-01',
        projectId: 'studio',
        provider: 'mock',
        email: 'studio.sales01@spartina.tech',
        dailyLimit: 25,
      });
      expect(refreshed.sending_enabled).toBe(false);
      expect(refreshed.weekly_limit).toBe(150);
      expect(refreshed.daily_limit).toBe(25);
    } finally {
      await db.close();
    }
  });

  it('enforces rolling 7-day weekly_limit, resets after 7 days, and isolates siblings', async () => {
    const { db, registry } = await makeRegistry('weekly-limit.db');
    try {
      await registry.upsert({
        accountId: 'jinhong-sales-01',
        projectId: 'jinhong',
        provider: 'mock',
        email: 'jinhong.sales@spartina.tech',
        dailyLimit: 30,
        weeklyLimit: 2,
      });
      await registry.upsert({
        accountId: 'jinhong-sales-02',
        projectId: 'jinhong',
        provider: 'mock',
        email: 'jinhong.sales02@spartina.tech',
        dailyLimit: 30,
        weeklyLimit: 2,
      });

      await registry.recordSendSuccess('jinhong-sales-01');
      await registry.recordSendSuccess('jinhong-sales-01');

      expect(await registry.remainingWeeklyQuota('jinhong-sales-01')).toBe(0);
      expect(await registry.remainingQuota('jinhong-sales-01')).toBe(0);
      await expect(registry.assertSendable('jinhong-sales-01')).rejects.toThrow(/rolling 7-day send limit/);

      expect(await registry.remainingWeeklyQuota('jinhong-sales-02')).toBe(2);
      await expect(registry.assertSendable('jinhong-sales-02')).resolves.toBeUndefined();

      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString().slice(0, 10);
      await db.run(
        'UPDATE accounts SET sent_week_start = ?, sent_today = 0 WHERE account_id = ?',
        eightDaysAgo,
        'jinhong-sales-01',
      );

      expect(await registry.remainingWeeklyQuota('jinhong-sales-01')).toBe(2);
      expect(await registry.remainingQuota('jinhong-sales-01')).toBe(2);
      await expect(registry.assertSendable('jinhong-sales-01')).resolves.toBeUndefined();

      await registry.recordSendSuccess('jinhong-sales-01');
      const afterRoll = await registry.get('jinhong-sales-01');
      expect(afterRoll.sent_week).toBe(1);
    } finally {
      await db.close();
    }
  });

  it('applies 24h cooldown on NetEase weekly cap without stalling siblings, while keeping MI:STC 60m', async () => {
    const { db, registry } = await makeRegistry('cooldown.db');
    try {
      await registry.upsert({ accountId: 'pool-01', projectId: 'jinhong', provider: 'mock', email: 'p1@spartina.tech' });
      await registry.upsert({ accountId: 'pool-02', projectId: 'jinhong', provider: 'mock', email: 'p2@spartina.tech' });
      await registry.upsert({ accountId: 'pool-03', projectId: 'jinhong', provider: 'mock', email: 'p3@spartina.tech' });

      const t0 = Date.now();
      await registry.recordSendFailure('pool-01', 'SMTP_REJECTED', '554 MI:STC weekly send limit exceeded');
      await registry.recordSendFailure('pool-02', 'SMTP_REJECTED', '554 MI:STC daily limit');

      const v1 = await registry.get('pool-01');
      const v2 = await registry.get('pool-02');
      const v1Hours = (Date.parse(v1.cooldown_until!) - t0) / 3_600_000;
      const v2Mins = (Date.parse(v2.cooldown_until!) - t0) / 60_000;

      expect(v1Hours).toBeGreaterThan(23.9);
      expect(v1Hours).toBeLessThan(24.1);
      expect(v2Mins).toBeGreaterThan(59);
      expect(v2Mins).toBeLessThan(61);

      await expect(registry.assertSendable('pool-01')).rejects.toThrow(/cooldown/);
      await expect(registry.assertSendable('pool-03')).resolves.toBeUndefined();
    } finally {
      await db.close();
    }
  });

  it('wires weekly_limit and sending_enabled=false end-to-end via POST /api/v1/accounts', async () => {
    const { db, registry } = await makeRegistry('router.db');
    try {
      const stubCore = {
        accountUpsert: async (input: Parameters<EngineCore['accountUpsert']>[0]) =>
          await registry.upsert({
            accountId: input.account_id,
            projectId: input.project_id,
            provider: input.provider,
            email: input.email,
            dailyLimit: input.daily_limit,
            weeklyLimit: input.weekly_limit,
            sendingEnabled: input.sending_enabled,
          }),
        accountHealth: async (accountId: string) => ({
          ...(await registry.get(accountId)),
          quota_remaining: await registry.remainingQuota(accountId),
          weekly_quota_remaining: await registry.remainingWeeklyQuota(accountId),
        }),
      } as unknown as EngineCore;

      const res = await handleApiRoute(
        stubCore,
        '/api/v1/accounts',
        'POST',
        new URLSearchParams(),
        {
          account_id: 'b2b-sales-01',
          project_id: 'spartina_b2b',
          provider: 'mock',
          email: 'b2b.sales01@spartina.tech',
          daily_limit: 30,
          weekly_limit: 150,
          sending_enabled: false,
        },
      );
      expect(res.status).toBe(201);
      expect((res.json as Record<string, unknown>).sending_enabled).toBe(false);
      expect((res.json as Record<string, unknown>).weekly_limit).toBe(150);

      const health = await handleApiRoute(
        stubCore,
        '/api/v1/accounts/b2b-sales-01/health',
        'GET',
        new URLSearchParams(),
        {},
      );
      expect(health.status).toBe(200);
      expect((health.json as Record<string, unknown>).weekly_quota_remaining).toBe(150);

      await expect(
        handleApiRoute(stubCore, '/api/v1/accounts', 'POST', new URLSearchParams(), {
          account_id: 'bad-weekly',
          project_id: 'studio',
          provider: 'mock',
          email: 'bad@spartina.tech',
          weekly_limit: -5,
        }),
      ).rejects.toThrow(/INVALID_ARGUMENT/);
    } finally {
      await db.close();
    }
  });
});
