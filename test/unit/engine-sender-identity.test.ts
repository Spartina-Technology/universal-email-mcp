import assert from 'node:assert/strict';
import { test } from 'vitest';
import { EngineCore } from '../../src/engine/core.js';
import { JobQueue } from '../../src/engine/jobs.js';
import { handleApiRoute } from '../../src/http/router.js';
import { EngineWorker } from '../../src/engine/worker.js';
import type { ClaimedJob } from '../../src/engine/jobs.js';

const expected = { account_id: 'sales-fixture', project_id: 'project-fixture', address: 'approved@example.invalid' };

function fixture(actual: typeof expected | undefined, current = expected) {
  let send = 0;
  let budgets = 0;
  const provider = {
    capabilities: () => ({ send: true }),
    ...(actual === undefined ? {} : { getSenderIdentity: () => actual }),
    send: async () => { send += 1; return { providerMessageId: '<synthetic@example.invalid>' }; },
  };
  const worker = new EngineWorker({
    db: { get: async () => undefined, all: async () => [] },
    registry: {
      providerFor: async () => provider, remainingQuota: async () => 10, assertSendable: async () => {},
      resolvedConfigFor: async () => ({ id: current.account_id, projectId: current.project_id, email: current.address }),
      get: async () => ({ account_id: current.account_id, project_id: current.project_id, email: current.address }),
    },
    policy: { assertSendEnabled() {}, assertRecipients() {}, consumeRateLimit() {} },
    budget: { assertWithinAuthorizationWindow() {}, async consumeSubmission() { budgets += 1; } },
    options: {},
  } as unknown as ConstructorParameters<typeof EngineWorker>[0]);
  // Invoke the boundary with mock transport only, without starting the daemon.
  const run = (sender?: typeof expected) => Reflect.apply(
    (worker as unknown as { sendWithProvider(job: ClaimedJob): Promise<{ kind: string; errorCode?: string }> }).sendWithProvider,
    worker,
    [{
      jobId: 'job-fixture', accountId: expected.account_id, projectId: expected.project_id,
      jobType: 'send', attempts: 1, maxAttempts: 5, approvalTokenHash: null, grantId: null, draftId: null,
      payload: { mail_type: 'followup', subject: 'Synthetic', to: ['recipient@example.invalid'], text: 'Synthetic', ...(sender === undefined ? {} : { expected_sender: sender }) },
    }],
  ) as Promise<{ kind: string; errorCode?: string }>;
  return { run, counts: () => [send, budgets] };
}

test('bound job rejects changed provider address without consuming budget or sending', async () => {
  const f = fixture({ ...expected, address: 'other@example.invalid' });
  const result = await f.run(expected);
  assert.equal(result.kind, 'failed');
  assert.equal(result.errorCode, 'SENDER_IDENTITY_MISMATCH');
  assert.deepEqual(f.counts(), [0, 0]);
});

test('bound job rejects an unidentifiable provider and a stale registry project', async () => {
  for (const f of [fixture(undefined), fixture(expected, { ...expected, project_id: 'different-project' })]) {
    assert.equal((await f.run(expected)).errorCode, 'SENDER_IDENTITY_MISMATCH');
    assert.deepEqual(f.counts(), [0, 0]);
  }
});

test('matching sender and legacy jobs still use the fake transport once', async () => {
  const optIn = fixture(expected);
  assert.equal((await optIn.run(expected)).kind, 'sent');
  assert.deepEqual(optIn.counts(), [1, 1]);
  const legacy = fixture(undefined);
  assert.equal((await legacy.run()).kind, 'sent');
  assert.deepEqual(legacy.counts(), [1, 1]);
});

test('capability defaults off, disabled bound submit fails closed, and enabled request persists canonical identity', async () => {
  const key = 'EMAIL_SENDER_IDENTITY_BINDING_ENABLED';
  const prior = process.env[key];
  let writes = 0;
  const core = new EngineCore({
    db: { get: async () => undefined, all: async () => [] },
    registry: { get: async () => ({ ...expected, email: expected.address, account_status: 'active' }) },
    grants: { checkAuthorization: async () => ({ ok: true }) },
    jobs: { create: async (input: { payload: unknown }) => { writes += 1; return input; } },
  } as unknown as ConstructorParameters<typeof EngineCore>[0]);
  const caps = () => handleApiRoute(core, '/api/v1/system/capabilities', 'GET', new URLSearchParams(), {});
  const body = { account_id: expected.account_id, project_id: expected.project_id, mail_type: 'followup',
    subject: 'Synthetic', to: ['recipient@example.invalid'], expected_sender: expected };
  const submit = (values: Record<string, unknown>) => handleApiRoute(core, '/api/v1/jobs', 'POST', new URLSearchParams(), values);
  try {
    delete process.env[key];
    assert.equal(((await caps()).json as { sender_identity_binding: number | null }).sender_identity_binding, null);
    await assert.rejects(submit(body), { code: 'CAPABILITY_UNSUPPORTED' });
    assert.equal(writes, 0);
    process.env[key] = 'true';
    assert.equal(((await caps()).json as { sender_identity_binding: number }).sender_identity_binding, 1);
    await assert.rejects(submit({ ...body, expected_sender: { ...expected, address: 'different@example.invalid' } }), { code: 'SENDER_IDENTITY_MISMATCH' });
    await assert.rejects(submit({ ...body, expected_sender: null }), { code: 'INVALID_ARGUMENT' });
    assert.equal(writes, 0);
    const accepted = await submit({ ...body, expected_sender: { ...expected, address: 'approved@EXAMPLE.INVALID' } });
    assert.equal(accepted.status, 202);
    const persisted = (accepted.json as { payload: { expected_sender: typeof expected } }).payload.expected_sender;
    assert.equal(JSON.stringify(persisted), JSON.stringify(expected));
    assert.equal(writes, 1);
  } finally {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
});

test('idempotency does not allow a sender-bound job to be replayed without its expectation or against a different owner', async () => {
  const db = { get: async () => ({ job_id: 'existing' }), run: async () => { throw new Error('unexpected insert'); } };
  const queue = new JobQueue(db as unknown as ConstructorParameters<typeof JobQueue>[0], {} as ConstructorParameters<typeof JobQueue>[1]);
  queue.get = async () => ({ job_id: 'existing', account_id: expected.account_id, project_id: expected.project_id,
    payload: { expected_sender: expected } } as Awaited<ReturnType<JobQueue['get']>>);
  const input = { projectId: expected.project_id, accountId: expected.account_id, jobType: 'send' as const, idempotencyKey: 'synthetic',
    payload: { mail_type: 'followup', subject: 'Synthetic', to: ['recipient@example.invalid'] } };
  await assert.rejects(queue.create(input), { code: 'SENDER_IDENTITY_MISMATCH' });
  await assert.rejects(queue.create({ ...input, accountId: 'another', payload: { ...input.payload, expected_sender: expected } }), { code: 'SENDER_IDENTITY_MISMATCH' });
  await assert.rejects(queue.create({ ...input, payload: { ...input.payload, expected_sender: { ...expected, address: 'other@example.invalid' } } }), { code: 'SENDER_IDENTITY_MISMATCH' });
  assert.equal((await queue.create({ ...input, payload: { ...input.payload, expected_sender: expected } })).job_id, 'existing');
});
