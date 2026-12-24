import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createServerlessRuntime, resetServerlessRuntimeCache, type ServerlessRuntime } from '../../src/runtime/serverless.js';
import { handleApiRoute } from '../../src/http/router.js';
import { silentLogger } from '../../src/core/logger.js';

describe('POST /api/v1/jobs/:id/dispatch (targeted immediate dispatch)', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'email-dispatch-id-test-'));
  let runtime: ServerlessRuntime;

  beforeAll(async () => {
    resetServerlessRuntimeCache();
    runtime = await createServerlessRuntime(
      {
        EMAIL_ENGINE_DB_URL: join(dataDir, 'engine.db'),
        EMAIL_ENABLE_SEND: 'true',
        EMAIL_ENGINE_TMP_DIR: dataDir,
      },
      silentLogger(),
    );
    runtime.core.registry.setProviderOptions({ env: {}, mockSeeds: { empty: { folders: ['INBOX', 'Sent'], messages: [] } } });
    await runtime.core.registry.upsert({
      accountId: 'sales-a',
      projectId: 'jinhong',
      provider: 'mock',
      email: 'sales-a@example.tech',
      mockFixture: 'empty',
      dailyLimit: 100,
    });
    await runtime.core.registry.upsert({
      accountId: 'sales-b',
      projectId: 'ailandao',
      provider: 'mock',
      email: 'sales-b@example.tech',
      mockFixture: 'empty',
      dailyLimit: 100,
    });
    for (const [acc, proj] of [['sales-a', 'jinhong'], ['sales-b', 'ailandao']] as const) {
      await runtime.core.grants.create({
        projectId: proj,
        accountId: acc,
        name: `${proj} auto`,
        mailTypes: ['outreach'],
        recipientExact: [],
        recipientDomains: ['@buyer.example'],
        dailyCap: 100,
        autoSend: true,
        validFrom: new Date(Date.now() - 1000).toISOString(),
        validUntil: new Date(Date.now() + 86_400_000).toISOString(),
      });
    }
  });

  afterAll(async () => {
    await runtime.close();
    resetServerlessRuntimeCache();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('dispatches only the requested job without touching sibling queued jobs, and is idempotent', async () => {
    const first = await runtime.core.jobCreate({
      account_id: 'sales-b',
      project_id: 'ailandao',
      mail_type: 'outreach',
      subject: 'Sibling',
      to: ['other@buyer.example'],
      text: 'Hello\n\nReply STOP to unsubscribe.',
    });
    const second = await runtime.core.jobCreate({
      account_id: 'sales-a',
      project_id: 'jinhong',
      mail_type: 'outreach',
      subject: 'Target',
      to: ['target@buyer.example'],
      text: 'Hello\n\nReply STOP to unsubscribe.',
    });

    const dispatched = await handleApiRoute(
      runtime.core,
      `/api/v1/jobs/${second.job_id}/dispatch`,
      'POST',
      new URLSearchParams(),
      {},
      { dispatchJob: (id) => runtime.worker.dispatchJob(id) },
    );
    expect(dispatched.status).toBe(200);
    expect((dispatched.json as { status: string }).status).toBe('SENT');

    // Sibling job from another project must remain untouched (QUEUED).
    const siblingAfter = await runtime.core.jobStatus(first.job_id);
    expect(siblingAfter.status).toBe('QUEUED');

    // Calling dispatch a second time on a SENT job is a safe no-op returning SENT.
    const replay = await handleApiRoute(
      runtime.core,
      `/api/v1/jobs/${second.job_id}/dispatch`,
      'POST',
      new URLSearchParams(),
      {},
      { dispatchJob: (id) => runtime.worker.dispatchJob(id) },
    );
    expect(replay.status).toBe(200);
    expect((replay.json as { status: string; provider_message_id: string }).provider_message_id)
      .toBe((dispatched.json as { provider_message_id: string }).provider_message_id);
  });

  it('recovers a due DEFERRED job while keeping future and exhausted DEFERRED jobs parked', async () => {
    const due = await runtime.core.jobCreate({
      account_id: 'sales-a',
      project_id: 'jinhong',
      mail_type: 'outreach',
      subject: 'Deferred due',
      to: ['due@buyer.example'],
      text: 'Hello\n\nReply STOP to unsubscribe.',
    });
    const future = await runtime.core.jobCreate({
      account_id: 'sales-a',
      project_id: 'jinhong',
      mail_type: 'outreach',
      subject: 'Deferred future',
      to: ['future@buyer.example'],
      text: 'Hello\n\nReply STOP to unsubscribe.',
    });
    const exhausted = await runtime.core.jobCreate({
      account_id: 'sales-a',
      project_id: 'jinhong',
      mail_type: 'outreach',
      subject: 'Deferred exhausted',
      to: ['exhausted@buyer.example'],
      text: 'Hello\n\nReply STOP to unsubscribe.',
    });
    const pastIso = new Date(Date.now() - 5_000).toISOString();
    const futureIso = new Date(Date.now() + 600_000).toISOString();
    await runtime.db.run(
      `UPDATE jobs SET status = 'DEFERRED', attempts = 1, max_attempts = 5, next_attempt_at = ? WHERE job_id = ?`,
      pastIso,
      due.job_id,
    );
    await runtime.db.run(
      `UPDATE jobs SET status = 'DEFERRED', attempts = 1, max_attempts = 5, next_attempt_at = ? WHERE job_id = ?`,
      futureIso,
      future.job_id,
    );
    await runtime.db.run(
      `UPDATE jobs SET status = 'DEFERRED', attempts = 5, max_attempts = 5, next_attempt_at = ? WHERE job_id = ?`,
      pastIso,
      exhausted.job_id,
    );

    const resDue = await handleApiRoute(
      runtime.core,
      `/api/v1/jobs/${due.job_id}/dispatch`,
      'POST',
      new URLSearchParams(),
      {},
      { dispatchJob: (id) => runtime.worker.dispatchJob(id) },
    );
    expect(resDue.status).toBe(200);
    expect((resDue.json as { status: string; dispatched: boolean }).dispatched).toBe(true);
    expect((resDue.json as { status: string }).status).toBe('SENT');

    const resFuture = await handleApiRoute(
      runtime.core,
      `/api/v1/jobs/${future.job_id}/dispatch`,
      'POST',
      new URLSearchParams(),
      {},
      { dispatchJob: (id) => runtime.worker.dispatchJob(id) },
    );
    expect((resFuture.json as { status: string; dispatched: boolean }).dispatched).toBe(false);
    expect((resFuture.json as { status: string }).status).toBe('DEFERRED');

    const resExhausted = await handleApiRoute(
      runtime.core,
      `/api/v1/jobs/${exhausted.job_id}/dispatch`,
      'POST',
      new URLSearchParams(),
      {},
      { dispatchJob: (id) => runtime.worker.dispatchJob(id) },
    );
    expect((resExhausted.json as { status: string; dispatched: boolean }).dispatched).toBe(false);
    expect((resExhausted.json as { status: string }).status).toBe('DEFERRED');
  });

  it('returns 404 for unknown job IDs', async () => {
    await expect(
      handleApiRoute(
        runtime.core,
        '/api/v1/jobs/job_missing_000/dispatch',
        'POST',
        new URLSearchParams(),
        {},
        { dispatchJob: (id) => runtime.worker.dispatchJob(id) },
      ),
    ).rejects.toThrow(/NOT_FOUND/);
  });
});

describe('POST /api/v1/jobs/:id/dispatch EGM edge cases', () => {
  it('returns 501 when dispatchJob handler is not configured and 400 on malformed URI encoding', async () => {
    const stubCore = { jobStatus: async () => { throw new Error('should not reach'); } } as never;
    const noHandler = await handleApiRoute(stubCore, '/api/v1/jobs/job_1/dispatch', 'POST', new URLSearchParams(), {});
    expect(noHandler.status).toBe(501);

    const badEnc = await handleApiRoute(stubCore, '/api/v1/jobs/%E0%A4%A/dispatch', 'POST', new URLSearchParams(), {}, { dispatchJob: async () => false });
    expect(badEnc.status).toBe(400);
  });
});
