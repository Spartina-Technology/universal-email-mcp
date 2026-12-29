import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApprovalService } from '../../src/core/approval.js';
import { DraftStore } from '../../src/core/draft-store.js';
import { silentLogger } from '../../src/core/logger.js';
import { SendPolicy } from '../../src/core/policy.js';
import type { EmailProvider } from '../../src/core/types.js';
import { EngineCore } from '../../src/engine/core.js';
import type { EmailStore } from '../../src/engine/db.js';
import { EventService } from '../../src/engine/events.js';
import { GrantService } from '../../src/engine/grants.js';
import { JobQueue } from '../../src/engine/jobs.js';
import { AccountRegistry } from '../../src/engine/registry.js';
import { computeSnapshot } from '../../src/engine/reports.js';
import { createEngineDatabase } from '../../src/engine/store-factory.js';
import { InboxSyncService } from '../../src/engine/sync.js';
import { registerEngineTools } from '../../src/tools/engine-tools.js';

let tempDir: string;

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'uem-v181-telemetry-'));
});

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function makeHarness(name: string): Promise<{
  db: EmailStore;
  registry: AccountRegistry;
  events: EventService;
  sync: InboxSyncService;
  core: EngineCore;
}> {
  const logger = silentLogger();
  const db = await createEngineDatabase({ url: join(tempDir, name), logger });
  const registry = new AccountRegistry(db, logger);
  const grants = new GrantService(db);
  const jobs = new JobQueue(db, grants);
  const events = new EventService(db);
  const sync = new InboxSyncService({
    db,
    registry,
    grants,
    events,
    logger,
    options: { maxMessagesPerPass: 20, maxBodyChars: 2000 },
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
    drafts: new DraftStore({ dataDir: tempDir }),
    approvals: new ApprovalService({ dataDir: tempDir, logger }),
    policy: new SendPolicy({ globalSendEnabled: true }),
    logger,
  });
  return { db, registry, events, sync, core };
}

function payloadOf(result: unknown): Record<string, unknown> {
  const content = (result as CallToolResult).content as Array<{ type: string; text?: string }>;
  const text = content.find((item) => item.type === 'text')?.text;
  expect(text).toBeDefined();
  return JSON.parse(text as string) as Record<string, unknown>;
}

describe('V18.1 telemetry — stale IMAP last_error clearing', () => {
  it('clears stale IMAP TLS last_error on healthy SMTP account when IMAP succeeds', async () => {
    const { db, registry } = await makeHarness('imap-clear-healthy.db');
    try {
      await registry.upsert({
        accountId: 'jinhong-sales-03',
        projectId: 'jinhong',
        provider: 'mock',
        email: 'jinhong.sales03@spartina.tech',
        dailyLimit: 30,
        weeklyLimit: 150,
      });
      await registry.recordSendSuccess('jinhong-sales-03');
      await registry.setStatus('jinhong-sales-03', {
        imapStatus: 'unreachable',
        lastError: 'IMAP TLS connection could not be established securely',
      });

      const before = await registry.get('jinhong-sales-03');
      expect(before.smtp_status).toBe('ok');
      expect(before.imap_status).toBe('unreachable');
      expect(before.consecutive_failures).toBe(0);
      expect(before.last_error).toBe('IMAP TLS connection could not be established securely');

      await registry.recordImapSuccess('jinhong-sales-03');

      const after = await registry.get('jinhong-sales-03');
      expect(after.imap_status).toBe('ok');
      expect(after.smtp_status).toBe('ok');
      expect(after.last_imap_success_at).not.toBeNull();
      expect(after.last_error).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('clears stale IMAP error on never-sent account (smtp_status=unknown) and non-IMAP stale error when both SMTP & IMAP are ok with 0 failures', async () => {
    const { db, registry } = await makeHarness('imap-clear-variants.db');
    try {
      await registry.upsert({
        accountId: 'fresh-acct',
        projectId: 'studio',
        provider: 'mock',
        email: 'studio@spartina.tech',
      });
      await registry.setStatus('fresh-acct', {
        imapStatus: 'unreachable',
        lastError: 'IMAP operation timed out',
      });
      await registry.recordImapSuccess('fresh-acct');
      const freshAfter = await registry.get('fresh-acct');
      expect(freshAfter.imap_status).toBe('ok');
      expect(freshAfter.smtp_status).toBe('unknown');
      expect(freshAfter.last_error).toBeNull();

      await registry.upsert({
        accountId: 'healthy-both',
        projectId: 'jinhong',
        provider: 'mock',
        email: 'jinhong.sales04@spartina.tech',
      });
      await registry.recordSendSuccess('healthy-both');
      await registry.setStatus('healthy-both', {
        imapStatus: 'unreachable',
        lastError: 'Command failed: socket closed unexpectedly',
      });
      await registry.recordImapSuccess('healthy-both');
      const healthyAfter = await registry.get('healthy-both');
      expect(healthyAfter.imap_status).toBe('ok');
      expect(healthyAfter.smtp_status).toBe('ok');
      expect(healthyAfter.consecutive_failures).toBe(0);
      expect(healthyAfter.last_error).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('preserves active SMTP errors (error/auth_failed/unreachable/bounce cooldown) when IMAP succeeds', async () => {
    const { db, registry } = await makeHarness('imap-preserve-smtp.db');
    try {
      for (const id of ['smtp-err', 'smtp-auth', 'smtp-unreach', 'smtp-bounce']) {
        await registry.upsert({
          accountId: id,
          projectId: 'jinhong',
          provider: 'mock',
          email: `${id}@spartina.tech`,
        });
      }

      await registry.recordSendFailure('smtp-err', 'SMTP_REJECTED', '554 MI:STC daily cap reached');
      await registry.recordSendFailure('smtp-auth', 'AUTH_FAILED', 'Invalid client authorization password');
      await registry.recordSendFailure('smtp-unreach', 'CONNECTION_FAILED', 'connect ECONNREFUSED');
      await registry.recordBounceRateCooldown('smtp-bounce', 3, 20);

      for (const id of ['smtp-err', 'smtp-auth', 'smtp-unreach', 'smtp-bounce']) {
        await registry.recordImapSuccess(id);
      }

      const errView = await registry.get('smtp-err');
      expect(errView.imap_status).toBe('ok');
      expect(errView.smtp_status).toBe('error');
      expect(errView.last_error).toContain('554 MI:STC');
      expect(errView.consecutive_failures).toBe(1);

      const authView = await registry.get('smtp-auth');
      expect(authView.imap_status).toBe('ok');
      expect(authView.smtp_status).toBe('auth_failed');
      expect(authView.last_error).toContain('AUTH_FAILED');

      const unreachView = await registry.get('smtp-unreach');
      expect(unreachView.imap_status).toBe('ok');
      expect(unreachView.smtp_status).toBe('unreachable');
      expect(unreachView.last_error).toContain('CONNECTION_FAILED');

      const bounceView = await registry.get('smtp-bounce');
      expect(bounceView.imap_status).toBe('ok');
      expect(bounceView.smtp_status).toBe('error');
      expect(bounceView.last_error).toContain('BOUNCE_RATE_EXCEEDED');
    } finally {
      await db.close();
    }
  });

  it('clears stale IMAP error via InboxSyncService.syncAccount and EngineCore.accountHealth without masking SMTP faults', async () => {
    const { db, registry, sync, core } = await makeHarness('imap-sync-and-health.db');
    try {
      registry.setProviderOptions({
        env: {},
        mockSeeds: { empty: { folders: ['INBOX'], messages: [] } },
      });
      await registry.upsert({
        accountId: 'sync-ok',
        projectId: 'jinhong',
        provider: 'mock',
        email: 'sync-ok@spartina.tech',
        mockFixture: 'empty',
      });
      await registry.recordSendSuccess('sync-ok');
      await registry.setStatus('sync-ok', {
        imapStatus: 'unreachable',
        lastError: 'IMAP TLS connection could not be established securely',
      });

      const syncRes = await sync.syncAccount(await registry.get('sync-ok'));
      expect(syncRes.errors).toEqual([]);
      expect((await registry.get('sync-ok')).last_error).toBeNull();
      expect((await registry.get('sync-ok')).imap_status).toBe('ok');

      await registry.upsert({
        accountId: 'sync-smtp-bad',
        projectId: 'jinhong',
        provider: 'mock',
        email: 'sync-smtp-bad@spartina.tech',
        mockFixture: 'empty',
      });
      await registry.recordSendFailure('sync-smtp-bad', 'SMTP_SEND_FAILED', '550 DT:SPM rejected');
      const syncBadRes = await sync.syncAccount(await registry.get('sync-smtp-bad'));
      expect(syncBadRes.errors).toEqual([]);
      const badAfter = await registry.get('sync-smtp-bad');
      expect(badAfter.imap_status).toBe('ok');
      expect(badAfter.smtp_status).toBe('error');
      expect(badAfter.last_error).toContain('550 DT:SPM');

      // Exercise live EngineCore.accountHealth refresh path on an imap-smtp account.
      await registry.upsert({
        accountId: 'live-imap-probe',
        projectId: 'jinhong',
        provider: 'imap-smtp',
        email: 'live-imap@spartina.tech',
        imap: { host: 'imap.example.invalid', port: 993, secure: true },
        smtp: { host: 'smtp.example.invalid', port: 465, secure: true },
      });
      await registry.recordSendSuccess('live-imap-probe');
      await registry.setStatus('live-imap-probe', {
        imapStatus: 'unreachable',
        lastError: 'IMAP TLS connection could not be established securely',
      });
      const fakeProvider = {
        listFolders: async () => [{ path: 'INBOX', name: 'INBOX', delimiter: '/', specialUse: '\\Inbox' }],
        close: async () => undefined,
      } as unknown as EmailProvider;
      (registry as unknown as { providers: Map<string, EmailProvider> }).providers.set('live-imap-probe', fakeProvider);

      const health = await core.accountHealth('live-imap-probe');
      expect(health.imap_status).toBe('ok');
      expect(health.folders_seen).toBe(1);
      expect(health.last_error).toBeNull();
      expect(health.last_imap_success_at).not.toBeNull();
    } finally {
      await db.close();
    }
  });
});

describe('V18.1 telemetry — rolling 7-day weekly quota in email_daily_report', () => {
  it('exposes sent_week, weekly_limit, and weekly_quota_remaining in computeSnapshot and MCP email_daily_report with full backward compatibility', async () => {
    const { db, registry, events, core } = await makeHarness('daily-report-weekly.db');
    const server = new McpServer({ name: 'test-engine', version: '0.2.0' });
    registerEngineTools(server, core, silentLogger());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'v181-test-client', version: '1.0.0' });
    await client.connect(clientTransport);

    try {
      await registry.upsert({
        accountId: 'jinhong-sales-01',
        projectId: 'jinhong',
        provider: 'mock',
        email: 'jinhong.sales@spartina.tech',
        displayName: 'JinHong Sales 01',
        dailyLimit: 30,
        weeklyLimit: 150,
      });
      await registry.upsert({
        accountId: 'jinhong-sales-02',
        projectId: 'jinhong',
        provider: 'mock',
        email: 'jinhong.sales02@spartina.tech',
        dailyLimit: 30,
        weeklyLimit: 100,
      });
      await registry.upsert({
        accountId: 'studio-unlimited-week',
        projectId: 'studio',
        provider: 'mock',
        email: 'studio@spartina.tech',
        dailyLimit: 20,
        sendingEnabled: false,
      });

      await registry.recordSendSuccess('jinhong-sales-01');
      await registry.recordSendSuccess('jinhong-sales-01');

      // Simulate an expired 7-day rolling window (>7 days ago) on sales-02.
      await registry.recordSendSuccess('jinhong-sales-02');
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString().slice(0, 10);
      await db.run(
        'UPDATE accounts SET sent_week = 42, sent_week_start = ? WHERE account_id = ?',
        eightDaysAgo,
        'jinhong-sales-02',
      );

      const snapshot = await computeSnapshot({ db, registry, events, startedAt: Date.now() - 1000 });
      const snap01 = snapshot.accounts.find((a) => a.account_id === 'jinhong-sales-01');
      expect(snap01).toMatchObject({
        account_id: 'jinhong-sales-01',
        project_id: 'jinhong',
        display_name: 'JinHong Sales 01',
        status: 'active',
        sending_enabled: true,
        smtp_status: 'ok',
        imap_status: 'unknown',
        sent_today: 2,
        daily_limit: 30,
        sent_week: 2,
        weekly_limit: 150,
        weekly_quota_remaining: 148,
        consecutive_failures: 0,
        cooldown_until: null,
        last_error: null,
      });

      const toolResult = await client.callTool({ name: 'email_daily_report', arguments: {} });
      expect(toolResult.isError).toBeFalsy();
      const payload = payloadOf(toolResult);
      const stats = payload.stats as { accounts: Array<Record<string, unknown>> };
      expect(Array.isArray(stats.accounts)).toBe(true);

      const mcp01 = stats.accounts.find((a) => a.account_id === 'jinhong-sales-01')!;
      expect(mcp01.sent_week).toBe(2);
      expect(mcp01.weekly_limit).toBe(150);
      expect(mcp01.weekly_quota_remaining).toBe(148);
      // Verify backward-compatible keys remain present.
      for (const key of [
        'account_id',
        'project_id',
        'display_name',
        'status',
        'sending_enabled',
        'smtp_status',
        'imap_status',
        'sent_today',
        'daily_limit',
        'consecutive_failures',
        'cooldown_until',
        'last_error',
      ]) {
        expect(mcp01).toHaveProperty(key);
      }

      // Expired 7-day rolling window resets sent_week to 0 and restores full weekly quota.
      const mcp02 = stats.accounts.find((a) => a.account_id === 'jinhong-sales-02')!;
      expect(mcp02.sent_week).toBe(0);
      expect(mcp02.weekly_limit).toBe(100);
      expect(mcp02.weekly_quota_remaining).toBe(100);

      // Unset weekly_limit reports null weekly_limit and null weekly_quota_remaining.
      const mcpStudio = stats.accounts.find((a) => a.account_id === 'studio-unlimited-week')!;
      expect(mcpStudio.sent_week).toBe(0);
      expect(mcpStudio.weekly_limit).toBeNull();
      expect(mcpStudio.weekly_quota_remaining).toBeNull();
      expect(mcpStudio.sending_enabled).toBe(false);
    } finally {
      await client.close();
      await server.close();
      await db.close();
    }
  });
});
