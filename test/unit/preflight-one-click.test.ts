import { describe, expect, it, vi } from 'vitest';

import { LIMITS } from '../../src/core/limits.js';
import { silentLogger } from '../../src/core/logger.js';
import { EngineCore, type EngineCoreDeps } from '../../src/engine/core.js';
import type { ClaimedJob } from '../../src/engine/jobs.js';
import { assertUnpersonalizedDraft } from '../../src/engine/one-click.js';
import { EngineWorker } from '../../src/engine/worker.js';

const template = {
  mail_type: 'outreach', subject: 'Example', to: ['reader@example.org'],
  text: 'Unsubscribe: {{unsubscribe_url}}', html: '<a href="{{unsubscribe_url}}">Unsubscribe</a>',
};
const request = { account_id: 'sender', ...template };
const env = { EMAIL_ONE_CLICK_PROJECTS: 'list', EMAIL_UNSUBSCRIBE_ORIGIN: 'https://mail.example.org' };
const priorToken = 'aB_-'.repeat(10) + '12Q';
const priorLink = env.EMAIL_UNSUBSCRIBE_ORIGIN + '/unsubscribe/' + priorToken;
const priorAnchor = '<a href="' + priorLink + '">Unsubscribe prior@example.invalid</a>';

function harness() {
  const db = { get: vi.fn(), all: vi.fn().mockResolvedValue([]), run: vi.fn() };
  const jobs = { create: vi.fn(), claimById: vi.fn(), markFailed: vi.fn() };
  const send = vi.fn();
  const policy = { assertSendEnabled: vi.fn(), assertRecipients: vi.fn(), consumeRateLimit: vi.fn() };
  const deps = {
    db, jobs, policy, env: { ...env }, logger: silentLogger(), events: { emit: vi.fn() },
    grants: { checkAuthorization: vi.fn().mockResolvedValue({ ok: true, grantId: 'grant' }) },
    registry: {
      get: vi.fn().mockResolvedValue({ account_status: 'active', project_id: 'list' }),
      resolvedConfigFor: vi.fn().mockResolvedValue({ projectId: 'list' }),
      providerFor: vi.fn().mockResolvedValue({ capabilities: () => ({ send: true }), send }),
      assertSendable: vi.fn(), remainingQuota: vi.fn().mockResolvedValue(1),
      rollDailyCountersIfNeeded: vi.fn(), recordSendFailure: vi.fn(),
    },
    drafts: { get: vi.fn().mockResolvedValue({
      ...template, id: 'draft', status: 'draft', to: [{ address: 'reader@example.org' }], cc: [], bcc: [],
    }) },
  };
  const core = new EngineCore(deps as unknown as EngineCoreDeps);
  const worker = new EngineWorker({
    ...deps, options: { pollIntervalMs: 0, backoffBaseMs: 1, backoffCapMs: 2, staleSendingRecoveryMs: 1 },
  } as unknown as ConstructorParameters<typeof EngineWorker>[0]);
  return { core, worker, send, ...deps };
}

describe('classic direct drafts', () => {
  it('refuses unresolved markers and copied personal links in either body without an origin setting', () => {
    for (const draft of [
      { text: template.text }, { html: template.html },
      { text: 'Unsubscribe: ' + priorLink + '.' }, { html: priorAnchor },
    ]) {
      expect(() => assertUnpersonalizedDraft(draft, {})).toThrow();
    }
  });

  it('keeps manual opt-outs and unrelated endpoints usable', async () => {
    const { core, jobs } = harness();
    for (const link of [
      'mailto:leave@example.invalid', env.EMAIL_UNSUBSCRIBE_ORIGIN + '/unsubscribe',
      env.EMAIL_UNSUBSCRIBE_ORIGIN + '/unsubscribe/preferences', priorLink + 'X',
      priorLink + '/settings', 'https://other.example.org/unsubscribe/' + priorToken,
    ]) {
      const body = { text: 'Unsubscribe: ' + link, html: '<a href="' + link + '">Unsubscribe</a>' };
      expect(() => assertUnpersonalizedDraft(body, env)).not.toThrow();
      await core.jobCreate({ ...request, mail_type: 'manual', ...body });
      expect(jobs.create).toHaveBeenLastCalledWith(expect.objectContaining({ payload: expect.objectContaining(body) }));
    }
  });
});

describe('one-click preflight', () => {
  it('refuses a prior recipient link even alongside a complete new template or outside the list', async () => {
    const { core, jobs, db, env } = harness();
    for (const change of [
      { text: template.text + '\n' + priorLink },
      { html: priorAnchor + template.html },
      { subject: priorLink },
    ]) {
      await expect(core.jobCreate({ ...request, ...change })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    env.EMAIL_ONE_CLICK_PROJECTS = '';
    await expect(core.jobCreate({ ...request, text: 'Unsubscribe: ' + priorLink, html: undefined }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(jobs.create).not.toHaveBeenCalled();
    expect(db.run).not.toHaveBeenCalled();
  });

  it('checks the stored manual draft for a copied link before recording its approval', async () => {
    const { core, drafts, jobs, db } = harness();
    drafts.get.mockResolvedValueOnce({
      id: 'draft', status: 'draft', subject: template.subject, to: [{ address: 'reader@example.org' }],
      cc: [], bcc: [], text: 'Message', html: priorAnchor,
    });
    await expect(core.jobSubmitDraft({
      account_id: 'sender', draft_id: 'draft', approval_token: 'unused',
    })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(jobs.create).not.toHaveBeenCalled();
    expect(db.run).not.toHaveBeenCalled();
  });

  it('queues the original template without binding a token and preserves unconfigured clients', async () => {
    const { core, jobs, db, env } = harness();
    await core.jobCreate(request);
    expect(jobs.create).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'list', payload: expect.objectContaining(template),
    }));
    env.EMAIL_ONE_CLICK_PROJECTS = 'elsewhere';
    await core.jobCreate({ account_id: 'sender', mail_type: 'outreach', subject: 'Legacy',
      to: template.to, text: 'Reply STOP to opt out.' });
    expect(jobs.create).toHaveBeenCalledTimes(2);
    expect(db.run).not.toHaveBeenCalled();
  });

  it('rejects ineligible jobs before queueing or registering a draft approval', async () => {
    const { core, jobs, db, env } = harness();
    for (const change of [
      { text: 'Reply STOP', html: undefined }, { html: '<p>{{unsubscribe_url}}</p>' },
      { cc: template.to }, { bcc: template.to }, { to: [...template.to, ...template.to] },
      { approval_token: 'unused' }, { draft_id: 'draft' }, { mail_type: 'manual' },
    ]) {
      await expect(core.jobCreate({ ...request, ...change })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await expect(core.jobSubmitDraft({
      account_id: 'sender', draft_id: 'draft', approval_token: 'unused',
    })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(core.jobCreate({
      ...request, text: template.text.padStart(LIMITS.maxBodyBytes, ' '),
    })).rejects.toMatchObject({ code: 'SIZE_LIMIT_EXCEEDED' });
    env.EMAIL_ONE_CLICK_PROJECTS = '';
    await expect(core.jobCreate(request)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    env.EMAIL_ONE_CLICK_PROJECTS = 'list';
    env.EMAIL_UNSUBSCRIBE_ORIGIN = 'http://mail.example.org';
    await expect(core.jobCreate(request)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(jobs.create).not.toHaveBeenCalled();
    expect(db.run).not.toHaveBeenCalled();
  });

  it('refuses an unrelated list before checking suppressions, approvals or grants', async () => {
    const { core, db, grants, jobs } = harness();
    await expect(core.jobCreate({ ...request, project_id: 'other' }))
      .rejects.toMatchObject({ code: 'SENDER_IDENTITY_MISMATCH' });
    await expect(core.jobSubmitDraft({
      account_id: 'sender', draft_id: 'draft', approval_token: 'unused', project_id: 'other',
    })).rejects.toMatchObject({ code: 'SENDER_IDENTITY_MISMATCH' });
    expect(db.get).not.toHaveBeenCalled();
    expect(db.run).not.toHaveBeenCalled();
    expect(grants.checkAuthorization).not.toHaveBeenCalled();
    expect(jobs.create).not.toHaveBeenCalled();
    await core.jobCreate({ ...request, project_id: 'list' });
    expect(jobs.create).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'list' }));
  });

  it('still applies unsubscribe, suppression and grant checks before queueing', async () => {
    const { core, db, grants, jobs } = harness();
    await expect(core.jobCreate({ ...request, text: 'Hello', html: undefined }))
      .rejects.toMatchObject({ code: 'UNSUBSCRIBE_LINE_REQUIRED' });
    db.get.mockResolvedValueOnce({ reason: 'opt_out' });
    await expect(core.jobCreate(request)).rejects.toMatchObject({ code: 'RECIPIENT_SUPPRESSED' });
    grants.checkAuthorization.mockResolvedValueOnce({ ok: false, reason: 'NO_ACTIVE_GRANT' });
    await expect(core.jobCreate(request)).rejects.toThrow('JOB_NOT_AUTHORIZED:NO_ACTIVE_GRANT');
    expect(jobs.create).not.toHaveBeenCalled();
  });
});

describe('one-click dispatch of already queued jobs', () => {
  const claimed: ClaimedJob = {
    jobId: 'job', jobType: 'send', accountId: 'sender', projectId: 'list', payload: template,
    draftId: null, grantId: 'grant', approvalTokenHash: null, attempts: 1, maxAttempts: 2,
  };

  it('rejects a queued mixed template before binding or sending and redacts the failure', async () => {
    const { worker, jobs, db, send, events, policy } = harness();
    jobs.claimById.mockResolvedValue({ ...claimed, payload: { ...template, html: template.html + priorAnchor } });
    await worker.dispatchJob(claimed.jobId);
    expect(jobs.markFailed).toHaveBeenCalledWith(claimed.jobId, 'INVALID_ARGUMENT', expect.any(String));
    const failures = JSON.stringify([jobs.markFailed.mock.calls, events.emit.mock.calls]);
    for (const value of [priorToken, 'prior@example.invalid', template.to[0]!]) expect(failures).not.toContain(value);
    expect(db.run.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO engine_meta'))).toBe(false);
    expect(policy.consumeRateLimit).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { html: '<p>Unsubscribe</p>', code: 'INVALID_ARGUMENT' },
    { html: template.html, code: 'UNSUBSCRIBE_UNAVAILABLE' },
  ])('fails closed with $code before submission', async ({ html, code }) => {
    const { worker, jobs, db, send, policy } = harness();
    jobs.claimById.mockResolvedValue({ ...claimed, payload: { ...template, html } });
    db.run.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO engine_meta')) throw new Error('private storage detail');
    });
    await worker.dispatchJob(claimed.jobId);
    expect(jobs.markFailed).toHaveBeenCalledWith(claimed.jobId, code, expect.not.stringContaining('private storage detail'));
    expect(db.run.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO engine_meta')))
      .toHaveLength(code === 'INVALID_ARGUMENT' ? 0 : 1);
    expect(policy.consumeRateLimit).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
