import { describe, expect, it, onTestFinished } from 'vitest';

import { silentLogger } from '../../src/core/logger.js';
import { EngineDatabase } from '../../src/engine/db.js';
import { GrantService, type GrantRecipientScope } from '../../src/engine/grants.js';
import { JobQueue } from '../../src/engine/jobs.js';
import { AccountRegistry } from '../../src/engine/registry.js';

const accountId = 'mock-account';
const recipients = ['recipient@example.invalid'];
const request = { accountId, recipients, mailType: 'followup', requireAutoSend: true };

function fixture() {
  const logger = silentLogger();
  const db = new EngineDatabase(':memory:', logger);
  onTestFinished(() => db.close());
  const registry = new AccountRegistry(db, logger);
  const grants = new GrantService(db);
  const jobs = new JobQueue(db, grants);
  const register = (projectId?: string) =>
    registry.upsert({ accountId, projectId, provider: 'mock', email: 'sender@example.invalid' });
  const grant = (projectId: string, recipientScope: GrantRecipientScope = 'scoped') => grants.create({
    accountId, projectId, recipientScope, name: 'Synthetic', mailTypes: [request.mailType],
    recipientExact: recipients, dailyCap: 10, autoSend: true,
    validFrom: new Date(Date.now() - 60_000).toISOString(),
    validUntil: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const enqueue = (projectId: string, grantId?: string) => jobs.create({
    accountId, projectId, grantId, jobType: 'send',
    payload: { mail_type: request.mailType, subject: 'Synthetic', to: recipients, text: 'Test' },
  });
  return { db, grants, jobs, register, grant, enqueue };
}

describe('grant project binding', () => {
  it('excludes an old grant from preflight and both claim paths after transfer', async () => {
    const { grants, jobs, register, grant, enqueue } = fixture();
    await register('old');
    const first = await grant('old', 'campaign_outreach');
    expect(await grants.checkAuthorization(request)).toEqual({ ok: true, grantId: first.grant_id });
    const oldJob = await enqueue('old');

    await register('current');
    expect(await grants.checkAuthorization(request)).toEqual({ ok: false, reason: 'NO_ACTIVE_GRANT' });
    const newJob = await enqueue('current');
    expect(await jobs.claimById(newJob.job_id, new Date())).toBeNull();
    expect(await jobs.claimNext(new Date())).toBeNull();

    const current = await grant('current');
    expect(await grants.checkAuthorization(request)).toEqual({ ok: true, grantId: current.grant_id });
    expect(await jobs.claimById(oldJob.job_id, new Date())).toBeNull();
    expect(await jobs.claimNext(new Date())).toMatchObject({
      jobId: newJob.job_id, projectId: 'current', grantId: current.grant_id,
    });
    expect(await jobs.get(oldJob.job_id)).toMatchObject({ status: 'QUEUED', attempts: 0 });
  });

  it.each(['APPROVED', 'DEFERRED'])('rechecks and records the correct grant on a %s job', async status => {
    const { db, jobs, register, grant, enqueue } = fixture();
    await register('old');
    const stale = await grant('old');
    await register('current');
    // Simulate a job persisted with a mismatched grant before project filtering.
    const job = await enqueue('current', stale.grant_id);
    await db.run('UPDATE jobs SET status = ? WHERE job_id = ?', status, job.job_id);
    expect(await jobs.claimById(job.job_id, new Date())).toBeNull();
    expect(await jobs.get(job.job_id)).toMatchObject({ status, attempts: 0 });

    const current = await grant('current');
    expect(await jobs.claimById(job.job_id, new Date())).toMatchObject({ grantId: current.grant_id });
    expect(await jobs.get(job.job_id)).toMatchObject({
      status: 'SENDING', grant_id: current.grant_id, attempts: 1,
    });
  });

  it('treats the default project as a real scope, not a wildcard', async () => {
    const { grants, register, grant } = fixture();
    await register();
    await grant('other');
    expect(await grants.checkAuthorization(request)).toEqual({ ok: false, reason: 'NO_ACTIVE_GRANT' });
    const legacy = await grant('default');
    expect(await grants.checkAuthorization(request)).toEqual({ ok: true, grantId: legacy.grant_id });
  });

  it('still matches legacy grants without an account row only to jobs in their project', async () => {
    const { jobs, grant, enqueue } = fixture();
    const legacy = await grant('legacy');
    const unrelated = await enqueue('other');
    const matching = await enqueue('legacy');
    expect(await jobs.claimById(unrelated.job_id, new Date())).toBeNull();
    expect(await jobs.claimNext(new Date())).toMatchObject({
      jobId: matching.job_id, grantId: legacy.grant_id,
    });
  });
});
