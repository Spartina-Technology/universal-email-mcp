import { afterEach, describe, expect, it, vi } from 'vitest';

import { silentLogger } from '../../src/core/logger.js';
import { mintApprovalToken } from '../../src/engine/approval-token.js';
import { EngineCore, type EngineCoreDeps } from '../../src/engine/core.js';
import type { ClaimedJob, CreateJobInput, JobPayload } from '../../src/engine/jobs.js';
import { EngineWorker } from '../../src/engine/worker.js';

const senders = { studio: 'partners@example.org', spartina_b2b: 'b2b@example.org' };
const mapping = JSON.stringify(senders);
const message = { mail_type: 'followup', subject: 'Sample', to: ['reader@example.invalid'], text: 'Hello' };
const request = { ...message, account_id: 'fixture' };
const draft = {
  id: 'draft', status: 'draft', contentHash: 'a'.repeat(64), subject: message.subject,
  to: [{ address: message.to[0]! }], cc: [], bcc: [], text: message.text, html: null, inReplyTo: null, references: [],
};

afterEach(() => { vi.unstubAllEnvs(); });

function fixture(project = 'studio', address = senders.studio, rule: string | null = mapping) {
  const identity = { account_id: request.account_id, project_id: project, address };
  const env: NodeJS.ProcessEnv = rule === null ? {} : { EMAIL_REQUIRED_PROJECT_SENDERS: rule };
  const send = vi.fn().mockResolvedValue({ providerMessageId: 'mock' });
  const getSenderIdentity = vi.fn().mockReturnValue(identity);
  const jobs = {
    create: vi.fn(async (input: CreateJobInput) => input), claimById: vi.fn(),
    markSent: vi.fn(), markFailed: vi.fn(), markDeferred: vi.fn(),
  };
  const deps = {
    env, jobs, logger: silentLogger(), events: { emit: vi.fn() },
    db: { get: vi.fn(), all: vi.fn().mockResolvedValue([]), run: vi.fn() },
    policy: { assertSendEnabled: vi.fn(), assertRecipients: vi.fn(), consumeRateLimit: vi.fn() },
    grants: { checkAuthorization: vi.fn().mockResolvedValue({ ok: true, grantId: 'grant' }) },
    drafts: { get: vi.fn().mockResolvedValue(draft) },
    registry: {
      get: vi.fn().mockResolvedValue({ ...identity, email: address, account_status: 'active' }),
      resolvedConfigFor: vi.fn().mockResolvedValue({ id: identity.account_id, projectId: project, email: address }),
      providerFor: vi.fn().mockResolvedValue({ capabilities: () => ({ send: true }), getSenderIdentity, send }),
      remainingQuota: vi.fn().mockResolvedValue(5), assertSendable: vi.fn(), rollDailyCountersIfNeeded: vi.fn(),
      recordSendSuccess: vi.fn(), recordSendFailure: vi.fn(),
    },
  };
  const core = () => new EngineCore(deps as unknown as EngineCoreDeps);
  const consumeSubmission = vi.fn();
  async function dispatch(payload: JobPayload) {
    const job: ClaimedJob = {
      jobId: 'job', jobType: 'send', accountId: identity.account_id, projectId: project, payload,
      grantId: 'grant', approvalTokenHash: null, draftId: null, attempts: 1, maxAttempts: 2,
    };
    jobs.claimById.mockResolvedValue(job);
    const worker = new EngineWorker({
      ...deps, budget: { assertWithinAuthorizationWindow: vi.fn(), consumeSubmission },
      options: { pollIntervalMs: 0, backoffBaseMs: 1, backoffCapMs: 2, staleSendingRecoveryMs: 1 },
    } as unknown as ConstructorParameters<typeof EngineWorker>[0]);
    await worker.dispatchJob(job.jobId);
  }
  return { core, dispatch, identity, env, jobs, send, getSenderIdentity, consumeSubmission };
}

describe('required project senders', () => {
  it.each([
    ['studio', senders.studio, 'followup'],
    ['spartina_b2b', senders.spartina_b2b, 'manual'],
  ])('binds the configured %s sender without a caller expectation', async (project, address, mailType) => {
    const f = fixture(project, address);
    await f.core().jobCreate({ ...request, mail_type: mailType });
    const queued = f.jobs.create.mock.calls[0]![0].payload;
    expect(queued.expected_sender).toEqual(f.identity);
    await f.dispatch(queued);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.jobs.markSent).toHaveBeenCalledOnce();
  });

  it('binds an approved manual draft at the queue boundary', async () => {
    const f = fixture();
    const key = 'synthetic-draft-test-only';
    vi.stubEnv('APPROVAL_TOKEN_SECRET', key);
    f.env.APPROVAL_TOKEN_SECRET = key;
    const { token } = mintApprovalToken(key, request.account_id, draft.id, draft.contentHash);
    await f.core().jobSubmitDraft({ account_id: request.account_id, draft_id: draft.id, approval_token: token });
    expect(f.jobs.create.mock.calls[0]![0].payload).toMatchObject({
      draft_id: draft.id, mail_type: 'manual', expected_sender: f.identity,
    });
  });

  it('rejects an explicit sender even when the registry agrees with that wrong address', async () => {
    vi.stubEnv('EMAIL_SENDER_IDENTITY_BINDING_ENABLED', 'true');
    const f = fixture('studio', senders.spartina_b2b);
    f.env.EMAIL_SENDER_IDENTITY_BINDING_ENABLED = 'true';
    await expect(f.core().jobCreate({ ...request, expected_sender: f.identity })).rejects.toThrow();
    expect(f.jobs.create).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'bound', registered: senders.studio, bound: true },
    { kind: 'legacy unbound', registered: senders.studio, bound: false },
    { kind: 'stale binding and registry', registered: senders.spartina_b2b, bound: true },
  ])('holds a wrong provider address ($kind)', async ({ registered, bound }) => {
    const f = fixture('studio', registered);
    f.getSenderIdentity.mockReturnValue({ ...f.identity, address: senders.spartina_b2b });
    await f.dispatch(bound ? { ...message, expected_sender: f.identity } : message);
    expect(f.jobs.markFailed.mock.calls.length + f.jobs.markDeferred.mock.calls.length).toBe(1);
    expect(f.jobs.markSent).not.toHaveBeenCalled();
    expect(f.consumeSubmission).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([
    { project: 'default', rule: mapping },
    { project: 'studio', rule: null },
  ])('keeps legacy sending for $project without an applicable rule', async ({ project, rule }) => {
    const f = fixture(project, 'legacy@example.invalid', rule);
    f.getSenderIdentity.mockReturnValue(undefined);
    await f.core().jobCreate(request);
    const queued = f.jobs.create.mock.calls[0]![0].payload;
    expect(queued.expected_sender).toBeUndefined();
    await f.dispatch(queued);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.jobs.markSent).toHaveBeenCalledOnce();
  });

  it('does not queue when the configured JSON is malformed', async () => {
    const f = fixture('studio', senders.studio, '{"studio":');
    await expect(async () => f.core().jobCreate(request)).rejects.toThrow();
    expect(f.jobs.create).not.toHaveBeenCalled();
  });

  it('cannot send an older job when the configured JSON is malformed', async () => {
    const f = fixture('studio', senders.studio, '{"studio":');
    // Rejecting configuration at startup and holding the job at dispatch are both safe.
    const [result] = await Promise.allSettled([f.dispatch(message)]);
    if (result.status === 'fulfilled') {
      expect(f.jobs.markFailed.mock.calls.length + f.jobs.markDeferred.mock.calls.length).toBe(1);
    } else {
      expect(result.reason).toBeInstanceOf(Error);
    }
    expect(f.jobs.markSent).not.toHaveBeenCalled();
    expect(f.consumeSubmission).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
});
