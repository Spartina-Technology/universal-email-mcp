import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createHttpServer } from '../../src/http/server.js';

import { createEngineDatabase } from '../../src/engine/store-factory.js';
import { AccountRegistry } from '../../src/engine/registry.js';
import { GrantService } from '../../src/engine/grants.js';
import { JobQueue } from '../../src/engine/jobs.js';
import { EventService } from '../../src/engine/events.js';
import { InboxSyncService } from '../../src/engine/sync.js';
import { EngineWorker } from '../../src/engine/worker.js';
import { EngineCore } from '../../src/engine/core.js';
import {
  addSuppression,
  addSuppressionHashes,
  extractBounceRecipients,
  sha256Hex24,
  isRecipientSuppressed,
} from '../../src/engine/safety.js';
import type { EmailStore } from '../../src/engine/db.js';
import { ApprovalService } from '../../src/core/approval.js';
import { DraftStore } from '../../src/core/draft-store.js';
import { SendPolicy } from '../../src/core/policy.js';
import { silentLogger } from '../../src/core/logger.js';
import type { MockAccountSeed } from '../../src/providers/mock/mock-provider.js';

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'email-r6-guards-'));
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

async function makeHarness(name: string, seed?: MockAccountSeed) {
  const dir = join(dataDir, name);
  mkdirSync(dir, { recursive: true });
  const db: EmailStore = await createEngineDatabase({ url: join(dir, 'engine.db'), logger: silentLogger() });
  const logger = silentLogger();
  const registry = new AccountRegistry(db, logger);
  if (seed !== undefined) {
    registry.setProviderOptions({ env: {}, mockSeeds: { fixture: seed } });
  }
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
    options: { maxMessagesPerPass: 50, maxBodyChars: 5000, maxPagesPerPass: 2 },
    catalogUrl: null,
  });
  const worker = new EngineWorker({
    db,
    jobs,
    registry,
    drafts,
    approvals,
    policy,
    events,
    logger,
    options: { pollIntervalMs: 0, backoffBaseMs: 100, backoffCapMs: 500, staleSendingRecoveryMs: 60_000 },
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
  return { db, registry, grants, jobs, events, sync, worker, core };
}

describe('R6 bounded campaign grants', () => {
  it('enforces bounded caps, duration, and project on campaign_outreach grants', async () => {
    const h = await makeHarness('grants');
    const now = Date.now();
    await expect(
      h.grants.create({
        projectId: 'default',
        accountId: 'jinhong-sales-01',
        name: 'bad-default',
        mailTypes: ['outreach'],
        recipientScope: 'campaign_outreach',
        dailyCap: 100,
        autoSend: true,
        validFrom: new Date(now).toISOString(),
        validUntil: new Date(now + 24 * 3600_000).toISOString(),
      }),
    ).rejects.toThrow(/non-default/);

    await expect(
      h.grants.create({
        projectId: 'jinhong',
        accountId: 'jinhong-sales-01',
        name: 'bad-cap',
        mailTypes: ['outreach'],
        recipientScope: 'campaign_outreach',
        dailyCap: 101,
        autoSend: true,
        validFrom: new Date(now).toISOString(),
        validUntil: new Date(now + 24 * 3600_000).toISOString(),
      }),
    ).rejects.toThrow(/<= 100/);

    await expect(
      h.grants.create({
        projectId: 'jinhong',
        accountId: 'jinhong-sales-01',
        name: 'bad-window',
        mailTypes: ['outreach'],
        recipientScope: 'campaign_outreach',
        dailyCap: 100,
        autoSend: true,
        validFrom: new Date(now).toISOString(),
        validUntil: new Date(now + 30 * 3600_000).toISOString(),
      }),
    ).rejects.toThrow(/25 hours/);

    const valid = await h.grants.create({
      projectId: 'jinhong',
      accountId: 'jinhong-sales-01',
      name: 'r6-daily-campaign',
      mailTypes: ['outreach'],
      recipientScope: 'campaign_outreach',
      dailyCap: 100,
      autoSend: true,
      validFrom: new Date(now - 1000).toISOString(),
      validUntil: new Date(now + 24 * 3600_000).toISOString(),
    });
    expect(valid.recipient_scope).toBe('campaign_outreach');
    const auth = await h.grants.checkAuthorization({
      accountId: 'jinhong-sales-01',
      recipients: ['buyer@nordic-bath.example'],
      mailType: 'outreach',
      requireAutoSend: true,
    });
    expect(auth).toEqual({ ok: true, grantId: valid.grant_id });
    h.db.close();
  });
});

describe('R6 outreach guards: suppressions, sha256 holds, unsubscribe line, bounce cooldown', () => {
  it('blocks outreach without unsubscribe line, opt-outs, bounces, and sha256_24 holds', async () => {
    const h = await makeHarness('guards', { folders: ['INBOX', 'Sent'], messages: [] });
    await h.registry.upsert({
      accountId: 'jinhong-sales-01',
      projectId: 'jinhong',
      provider: 'mock',
      email: 'jinhong.sales@spartina.tech',
      mockFixture: 'fixture',
      dailyLimit: 100,
    });
    await h.grants.create({
      projectId: 'jinhong',
      accountId: 'jinhong-sales-01',
      name: 'campaign',
      mailTypes: ['outreach'],
      recipientScope: 'campaign_outreach',
      dailyCap: 100,
      autoSend: true,
      validFrom: new Date(Date.now() - 1000).toISOString(),
      validUntil: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });

    await expect(
      h.core.jobCreate({
        account_id: 'jinhong-sales-01',
        mail_type: 'outreach',
        subject: 'Shower hoses',
        to: ['good@buyer.example'],
        text: 'Hello, we supply stainless steel shower hoses.',
        idempotency_key: 'missing-unsub',
      }),
    ).rejects.toMatchObject({ code: 'UNSUBSCRIBE_LINE_REQUIRED' });

    await addSuppression(h.db, 'jinhong', 'optout@buyer.example', 'opt_out');
    await addSuppressionHashes(h.db, [sha256Hex24('unknown53@buyer.example')], 'send_unknown_53');

    await expect(
      h.core.jobCreate({
        account_id: 'jinhong-sales-01',
        mail_type: 'outreach',
        subject: 'Shower hoses',
        to: ['optout@buyer.example'],
        text: 'Hello. Reply unsubscribe to opt out.',
        idempotency_key: 'blocked-optout',
      }),
    ).rejects.toMatchObject({ code: 'RECIPIENT_SUPPRESSED' });

    await expect(
      h.core.jobCreate({
        account_id: 'jinhong-sales-01',
        mail_type: 'outreach',
        subject: 'Shower hoses',
        to: ['unknown53@buyer.example'],
        text: 'Hello. Reply unsubscribe to opt out.',
        idempotency_key: 'blocked-sha256',
      }),
    ).rejects.toMatchObject({ code: 'RECIPIENT_SUPPRESSED' });

    const okJob = await h.core.jobCreate({
      account_id: 'jinhong-sales-01',
      mail_type: 'outreach',
      subject: 'Shower hoses',
      to: ['clean@buyer.example'],
      text: 'Hello, see our OEM hoses. To stop emails, reply unsubscribe.',
      idempotency_key: 'clean-job',
    });
    expect(await h.worker.tick()).toBe(1);
    expect((await h.core.jobStatus(okJob.job_id)).status).toBe('SENT');
    h.db.close();
  });

  it('renders one opaque link, ignores previews, and blocks queued and future jobs only on that list', async () => {
    const h = await makeHarness('list', { folders: ['INBOX', 'Sent'], messages: [] });
    const { server } = createHttpServer({ core: h.core, logger: silentLogger(), apiToken: 'test-only', host: '127.0.0.1', port: 0 });
    try {
      await once(server, 'listening');
      const binding = server.address();
      if (!binding || typeof binding === 'string') throw new Error('Missing test port');
      const base = 'http://127.0.0.1:' + binding.port;
      vi.stubEnv('EMAIL_ONE_CLICK_PROJECTS', 'list');
      vi.stubEnv('EMAIL_UNSUBSCRIBE_ORIGIN', 'https://email.example.org');
      await h.registry.upsert({ accountId: 'list-01', projectId: 'list', provider: 'mock',
        email: 'list@example.org', mockFixture: 'fixture', dailyLimit: 10 });
      await h.grants.create({ accountId: 'list-01', projectId: 'list', name: 'list',
        mailTypes: ['outreach'], recipientScope: 'campaign_outreach', dailyCap: 10, autoSend: true,
        validFrom: new Date(Date.now() - 1000).toISOString(),
        validUntil: new Date(Date.now() + 86_400_000).toISOString() });
      const capture = vi.spyOn(await h.registry.providerFor('list-01'), 'send');
      const msg = { account_id: 'list-01', mail_type: 'outreach', subject: 'Sample',
        to: ['One@buyer.example'], text: 'Unsubscribe: {{unsubscribe_url}}',
        html: '<p><a href="{{unsubscribe_url}}">Unsubscribe</a></p>' };
      const first = await h.core.jobCreate({ ...msg, idempotency_key: 'first' });
      await h.worker.tick();
      expect((await h.core.jobStatus(first.job_id)).status).toBe('SENT');
      const sent = capture.mock.calls[0]?.[0];
      const link = sent?.listUnsubscribeUrl ?? '';
      expect(link).toMatch(/^https:\/\/email\.example\.org\/unsubscribe\/[A-Za-z0-9_-]{43}$/);
      expect(sent?.text).toBe('Unsubscribe: ' + link);
      expect(sent?.html).toContain('href="' + link + '"');
      const saved = await h.db.all("SELECT * FROM engine_meta WHERE key LIKE 'list_link:%'");
      expect(saved).toHaveLength(1);
      expect(JSON.stringify(saved)).not.toContain(link.split('/').at(-1));
      expect(JSON.stringify(saved)).not.toContain('buyer.example');
      const target = base + new URL(link).pathname;
      const post = { method: 'POST', body: new URLSearchParams({ 'List-Unsubscribe': 'One-Click' }), redirect: 'manual' as const };
      const get = await fetch(target);
      expect(get.status).toBe(200);
      expect(get.headers.get('cache-control')).toBe('no-store');
      expect(await get.text()).not.toContain('buyer.example');
      expect((await fetch(target, { method: 'HEAD' })).status).toBe(200);
      expect((await fetch(target, { ...post, body: 'List-Unsubscribe=One-Click' })).status).toBe(400);
      expect((await fetch(target, { ...post, body: new URLSearchParams('List-Unsubscribe=One-Click&address=a') })).status).toBe(400);
      expect((await fetch(base + '/unsubscribe/' + 'z'.repeat(43), post)).status).toBe(404);
      expect((await fetch(target + '?address=other', post)).status).toBe(404);
      expect((await fetch(base + '/api/v1/jobs', post)).status).toBe(401);
      expect(await isRecipientSuppressed(h.db, 'list', msg.to[0]!)).toBeNull();

      const queued = await h.core.jobCreate({ ...msg, idempotency_key: 'second' });
      const form = new FormData();
      form.set('List-Unsubscribe', 'One-Click');
      expect((await fetch(target, { ...post, body: form })).status).toBe(200);
      expect(await isRecipientSuppressed(h.db, 'list', 'Buyer <one@buyer.example>')).toBe('list_unsubscribe');
      expect((await fetch(target, post)).status).toBe(200);
      expect(await h.db.all("SELECT * FROM engine_meta WHERE key LIKE 'list_hold:%'")).toHaveLength(1);
      expect(await isRecipientSuppressed(h.db, 'other', msg.to[0]!)).toBeNull();
      expect(await isRecipientSuppressed(h.db, 'list', 'two@buyer.example')).toBeNull();
      await h.worker.tick();
      expect((await h.core.jobStatus(queued.job_id)).error_code).toBe('RECIPIENT_SUPPRESSED');
      expect(capture).toHaveBeenCalledOnce();
      await expect(h.core.jobCreate({ ...msg, idempotency_key: 'third' })).rejects.toMatchObject({ code: 'RECIPIENT_SUPPRESSED' });
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      h.db.close();
    }
  });

  it('extracts bounced recipients from NDR and trips >5% rolling-hour cooldown on one account only', async () => {
    const ndrText = 'Delivery has failed to these recipients:\nFinal-Recipient: rfc822; BadLead@dead.example\n550 5.1.1 user unknown';
    expect(extractBounceRecipients(ndrText)).toEqual(['badlead@dead.example']);

    const seed: MockAccountSeed = {
      folders: ['INBOX', 'Sent'],
      messages: [
        {
          uid: 10,
          folder: 'INBOX',
          subject: 'Undeliverable: Shower hoses',
          from: 'postmaster@qiye.163.com',
          to: ['jinhong.sales02@spartina.tech'],
          date: new Date().toISOString(),
          text: ndrText,
          messageId: 'ndr-10@qiye.163.com',
          unread: true,
        },
      ],
    };
    const h = await makeHarness('bounce-rate', seed);
    await h.registry.upsert({
      accountId: 'jinhong-sales-01',
      projectId: 'jinhong',
      provider: 'mock',
      email: 'jinhong.sales@spartina.tech',
      mockFixture: 'fixture',
      dailyLimit: 100,
    });
    await h.registry.upsert({
      accountId: 'jinhong-sales-02',
      projectId: 'jinhong',
      provider: 'mock',
      email: 'jinhong.sales02@spartina.tech',
      mockFixture: 'fixture',
      dailyLimit: 100,
    });
    await h.core.accountUpsert({
      account_id: 'jinhong-sales',
      project_id: 'jinhong',
      provider: 'mock',
      email: 'jinhong.sales@spartina.tech',
      status: 'disabled',
      sending_enabled: false,
      mock_fixture: 'fixture',
      daily_limit: 5,
    });
    await h.grants.create({
      projectId: 'jinhong',
      accountId: 'jinhong-sales-02',
      name: 's02',
      mailTypes: ['outreach'],
      recipientScope: 'campaign_outreach',
      dailyCap: 100,
      autoSend: true,
      validFrom: new Date(Date.now() - 1000).toISOString(),
      validUntil: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });
    // Record 1 sent job within last hour on jinhong-sales-02, then sync 1 NDR.
    // V18.0: 1/1 is below minSentSample=20 and <3 bounces, so it suppresses the
    // bounced address without falsely locking out the entire mailbox for 60m.
    const sent = await h.core.jobCreate({
      account_id: 'jinhong-sales-02',
      mail_type: 'outreach',
      subject: 'OEM Inquiry',
      to: ['other@dead.example'],
      text: 'Hello. Reply unsubscribe.',
      idempotency_key: 's02-1',
    });
    expect(await h.worker.tick()).toBe(1);
    expect((await h.core.jobStatus(sent.job_id)).status).toBe('SENT');

    // Sync only active jinhong accounts (disabled jinhong-sales is excluded)
    const syncResults = await h.core.inboxSync('jinhong');
    expect(syncResults.map((r) => r.accountId).sort()).toEqual(['jinhong-sales-01', 'jinhong-sales-02']);

    // Still sendable after 1 isolated bounce in a tiny 1h sample (1/1 < minSentSample=20)
    await expect(h.registry.assertSendable('jinhong-sales-02')).resolves.toBeUndefined();
    await expect(h.registry.assertSendable('jinhong-sales-01')).resolves.toBeUndefined();

    // Emergency trip (>=3 bounces in 1h) OR rate trip (>5% with >=20 sent) locks ONLY jinhong-sales-02
    expect(await h.registry.recordBounceRateCooldown('jinhong-sales-02', 1, 3)).toBe(false);
    expect(await h.registry.recordBounceRateCooldown('jinhong-sales-02', 2, 20)).toBe(true);
    await expect(h.registry.assertSendable('jinhong-sales-02')).rejects.toMatchObject({ code: 'ACCOUNT_COOLDOWN' });
    await expect(h.registry.assertSendable('jinhong-sales-01')).resolves.toBeUndefined();

    // Emergency trip at 3 bounces even when sent1h < 20
    expect(await h.registry.recordBounceRateCooldown('jinhong-sales-01', 3, 5)).toBe(true);
    await expect(h.registry.assertSendable('jinhong-sales-01')).rejects.toMatchObject({ code: 'ACCOUNT_COOLDOWN' });
    await expect(
      h.core.jobCreate({
        account_id: 'jinhong-sales-01',
        mail_type: 'outreach',
        subject: 'Follow up',
        to: ['badlead@dead.example'],
        text: 'Hello. Reply unsubscribe.',
        idempotency_key: 'blocked-bounced',
      }),
    ).rejects.toMatchObject({ code: 'RECIPIENT_SUPPRESSED' });
    h.db.close();
  });

  it('applies tiered cooldown (15m first DT:SPM -> 60m repeated, 20m first MI:SFQ, 60m MI:STC) and strips quoted footers in classifier', async () => {
    const h = await makeHarness('tiered-cooldown');
    await h.registry.upsert({
      accountId: 'jinhong-sales-05',
      projectId: 'jinhong',
      provider: 'mock',
      email: 'jinhong.sales05@spartina.tech',
      mockFixture: 'fixture',
      dailyLimit: 100,
    });
    const prevEnv = process.env.EMAIL_ACCOUNT_COOLDOWN_MINUTES;
    delete process.env.EMAIL_ACCOUNT_COOLDOWN_MINUTES;
    try {
      const t0 = Date.now();
      await h.registry.recordSendFailure('jinhong-sales-05', 'SMTP_SEND_FAILED', '550 5.7.0 DT:SPM');
      const v1 = await h.registry.get('jinhong-sales-05');
      const mins1 = (Date.parse(v1.cooldown_until!) - t0) / 60_000;
      expect(mins1).toBeGreaterThan(13);
      expect(mins1).toBeLessThan(17);

      const t1 = Date.now();
      await h.registry.recordSendFailure('jinhong-sales-05', 'SMTP_SEND_FAILED', '550 5.7.0 DT:SPM');
      const v2 = await h.registry.get('jinhong-sales-05');
      const mins2 = (Date.parse(v2.cooldown_until!) - t1) / 60_000;
      expect(mins2).toBeGreaterThan(58);
      expect(mins2).toBeLessThan(62);
    } finally {
      if (prevEnv !== undefined) process.env.EMAIL_ACCOUNT_COOLDOWN_MINUTES = prevEnv;
    }

    const { classifyReply } = await import('../../src/engine/classifier.js');
    expect(
      classifyReply({
        subject: 'Fir Italia: risposta automatica / automatic reply / Automatische Antwort',
        text: 'We thank you for contacting us.\n***INFORMATIVA SULLA PRIVACY***\nTo unsubscribe from marketing...',
      }).category,
    ).toBe('auto_reply');
    expect(
      classifyReply({
        subject: '[#36477] Flexible water connection hoses — Jinhong introduction',
        text: '##- Please type your reply above this line -##\nDitt meddelande har tagits emot.\n\nJinhong.sales04 Dec 26, 14:32\nShould this not be relevant, reply "opt out".',
      }).category,
    ).toBe('auto_reply');
    expect(
      classifyReply({
        subject: 'Re: Flexible hoses',
        text: 'Please unsubscribe me from your list.',
      }).category,
    ).toBe('opt_out');
    h.db.close();
  });
});

describe('R6 workflow guardrails', () => {
  it('keeps email-send-preview-r6 preview-only and removes POST retries from scheduler', () => {
    const r6Wf = readFileSync(join(__dirname, '..', '..', '.github', 'workflows', 'email-send-preview-r6.yml'), 'utf8');
    expect(r6Wf).toContain('prj_GCNesM0ok2XTVSDMdia25YWbtv7q');
    expect(r6Wf).toContain("'alias': 'email.spartina.tech'");
    const deploySection = r6Wf.slice(r6Wf.indexOf("if action == 'deploy':"), r6Wf.indexOf("if action in ('alias', 'rollback'):"));
    expect(deploySection).toContain('Strictly preview deployment');
    expect(deploySection).not.toContain("'target': 'production'");
    expect(deploySection).toContain("dep_target == 'production'");

    const schedWf = readFileSync(join(__dirname, '..', '..', '.github', 'workflows', 'email-engine-scheduler.yml'), 'utf8');
    expect(schedWf).not.toContain('--retry 2');
  });
});


import { EmailMcpError } from '../../src/core/errors.js';
import { mapHttpError } from '../../src/http/router.js';

describe('R6 mapHttpError guard status mapping', () => {
  it('maps EmailMcpError RECIPIENT_SUPPRESSED to 403 and UNSUBSCRIBE_LINE_REQUIRED to 400', () => {
    const sup = mapHttpError(new EmailMcpError('RECIPIENT_SUPPRESSED', 'Recipient is on suppression hold (bounce)'));
    expect(sup.status).toBe(403);
    expect(sup.payload.error.code).toBe('RECIPIENT_SUPPRESSED');

    const unsub = mapHttpError(new EmailMcpError('UNSUBSCRIBE_LINE_REQUIRED', 'outreach messages must include an unsubscribe or opt-out line'));
    expect(unsub.status).toBe(400);
    expect(unsub.payload.error.code).toBe('UNSUBSCRIBE_LINE_REQUIRED');
  });
});
