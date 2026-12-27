import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import handler from '../../api/index.js';
import { silentLogger } from '../../src/core/logger.js';
import { receiptAccess, receiptPath, studioReceipts } from '../../src/http/studio-receipts.js';
import { createServerlessRuntime, resetServerlessRuntimeCache, type ServerlessRuntime } from '../../src/runtime/serverless.js';

const link = 'https://studio.example.org/order/synthetic';
const receipt = {
  key: 'a'.repeat(64), to: 'owner@example.org', subject: 'Spartina Studio receipt',
  text: 'SPARTINA STUDIO\nOrder Receipt (Passwordless): ' + link,
  html: '<a href="' + link + '">Receipt</a>',
};
const accountId = 'spartina-studio-01';
const projectId = 'spartina-studio';

describe('isolated order receipts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-test-'));
  let runtime: ServerlessRuntime;

  beforeAll(async () => {
    resetServerlessRuntimeCache();
    runtime = await createServerlessRuntime({
      EMAIL_ENGINE_DB_URL: join(dir, 'test.db'), EMAIL_ENGINE_TMP_DIR: dir, EMAIL_ENABLE_SEND: 'true',
    }, silentLogger());
    runtime.core.registry.setProviderOptions({ env: {}, mockSeeds: { empty: { folders: ['INBOX', 'Sent'], messages: [] } } });
    await runtime.core.registry.upsert({
      accountId, projectId, provider: 'mock', email: 'studio@example.org', mockFixture: 'empty', dailyLimit: 20,
    });
    await runtime.core.grants.create({
      accountId, projectId, name: 'test receipts', mailTypes: ['transactional'],
      recipientExact: ['owner@example.org', 'second@example.org'], recipientDomains: [], dailyCap: 10,
      autoSend: true, validFrom: new Date(Date.now() - 5000).toISOString(),
      validUntil: new Date(Date.now() + 3600000).toISOString(),
    });
  });

  beforeEach(() => { vi.stubEnv('EMAIL_REQUIRED_PROJECT_SENDERS', JSON.stringify({ [projectId]: 'studio@example.org' })); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    await runtime.close();
    resetServerlessRuntimeCache();
    rmSync(dir, { recursive: true, force: true });
  });

  // Only the preflight sees a configured transport. Delivery always uses the in-memory mock.
  async function ready() {
    vi.stubEnv('EMAIL_SENDER_IDENTITY_BINDING_ENABLED', 'true');
    const account = await runtime.core.registry.get(accountId);
    vi.spyOn(runtime.core.registry, 'get').mockResolvedValueOnce({ ...account, provider: 'imap-smtp' });
  }

  it('requires its own strong credential, distinct from the admin key', () => {
    const token = 'x'.repeat(44);
    for (const config of [undefined, '', 'short', 'admin', token + '\n']) {
      expect(receiptAccess(config ?? '', config, 'admin')).toBe(false);
    }
    expect(receiptAccess(token, token, token)).toBe(false);
    expect(receiptAccess(token, token, '')).toBe(false);
    expect(receiptAccess('y'.repeat(44), token, 'admin')).toBe(false);
    expect(receiptAccess(token, token, 'admin')).toBe(true);
  });

  it('keeps both credential classes separate in the deployed entrypoint', async () => {
    const token = 'r'.repeat(43);
    const master = 'm'.repeat(43);
    vi.stubEnv('EMAIL_STUDIO_ORDER_TOKEN', token);
    vi.stubEnv('EMAIL_ENGINE_API_TOKEN', master);
    const request = (path: string, credential: string) => handler(new Request('https://mail.example.org' + path, {
      headers: { authorization: 'Bearer ' + credential },
    }));
    expect((await request('/api/v1/accounts', token)).status).toBe(401);
    expect((await request(receiptPath, master)).status).toBe(401);
    expect((await request(receiptPath + '?token=' + token, '')).status).toBe(401);
    vi.stubEnv('EMAIL_REQUIRED_PROJECT_SENDERS', '{}');
    expect((await request(receiptPath, token)).status).toBe(503);
    vi.stubEnv('EMAIL_REQUIRED_PROJECT_SENDERS', JSON.stringify({ [projectId]: 'studio@other.example' }));
    await ready();
    expect((await request(receiptPath, token)).status).toBe(503);
    vi.stubEnv('EMAIL_REQUIRED_PROJECT_SENDERS', JSON.stringify({ [projectId]: 'studio@example.org' }));
    await ready();
    const res = await request(receiptPath, token);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toEqual('no-store');
    expect(await res.json()).toEqual({
      studio_receipts_v1: 1, sender_identity_binding: 1, studio_origin: 'https://studio.example.org',
    });
  });

  it('does not serve generic engine routes, disabled bindings or unconfigured transports', async () => {
    const core = runtime.core;
    expect((await studioReceipts(core, 'GET', '/api/v1/accounts', null)).status).toBe(404);
    vi.stubEnv('EMAIL_SENDER_IDENTITY_BINDING_ENABLED', 'false');
    expect((await studioReceipts(core, 'GET', receiptPath, null)).status).toBe(503);
    vi.stubEnv('EMAIL_SENDER_IDENTITY_BINDING_ENABLED', 'true');
    expect((await studioReceipts(core, 'GET', receiptPath, null)).status).toBe(503);
    await ready();
    expect((await studioReceipts(core, 'GET', receiptPath, null)).status).toBe(200);
  });

  it('refuses additional recipients, reply headers, alternate scopes, other hosts and invalid keys', async () => {
    const create = vi.spyOn(runtime.core, 'jobCreate');
    for (const changes of [
      { cc: [] }, { bcc: ['other@example.org'] }, { project_id: 'other' }, { mail_type: 'outreach' },
      { to: 'one@example.org,second@example.org' }, { subject: 'Spartina Studio \nBcc: bad' },
      { text: receipt.text + ' https://studio.example.org.evil.example' },
      { html: receipt.html + '<a href="//example.org">' }, { key: '../bad' },
    ]) {
      await ready();
      expect((await studioReceipts(runtime.core, 'POST', receiptPath, { ...receipt, ...changes })).status).toBe(400);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it('checks scoped grants at submission and never dispatches denied jobs', async () => {
    await ready();
    const send = vi.fn();
    const result = await studioReceipts(runtime.core, 'POST', receiptPath, { ...receipt, to: 'other@example.org' }, send);
    expect(result.status).toBe(503);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a stale transport even when the registry and grant look healthy', async () => {
    const { core, worker } = runtime;
    const provider = await core.registry.providerFor(accountId);
    Object.assign(provider, {
      getSenderIdentity: () => ({ account_id: accountId, project_id: projectId, address: 'wrong@example.org' }),
    });
    await ready();
    const result = await studioReceipts(core, 'POST', receiptPath, { ...receipt, key: 'c'.repeat(64) },
      id => worker.dispatchJob(id));
    expect(result.json).toMatchObject({ status: 'FAILED', provider_message_id: null });
    const job = await core.jobStatus((result.json as { job_id: string }).job_id);
    expect(job.error_code).toBe('SENDER_IDENTITY_MISMATCH');
  });

  it('recovers a lost dispatch response, does not expose payload, never replays a completed job', async () => {
    const core = runtime.core;
    const provider = await core.registry.providerFor(accountId);
    Object.assign(provider, {
      getSenderIdentity: () => ({ account_id: accountId, project_id: projectId, address: 'studio@example.org' }),
    });
    const send = vi.fn(async (id: string) => {
      expect(await runtime.worker.dispatchJob(id)).toBe(true);
      throw Error('connection lost after dispatch');
    });
    await ready();
    expect((await studioReceipts(core, 'POST', receiptPath, receipt, send)).status).toBe(503);
    const result = await studioReceipts(core, 'GET', receiptPath + '/' + receipt.key, null);
    const job = await core.jobStatus((result.json as { job_id: string }).job_id);
    expect(job.error_code).toBeNull();
    expect(result.json).toMatchObject({ status: 'SENT', key: receipt.key, provider_message_id: expect.any(String) });
    expect(JSON.stringify(result.json)).not.toMatch(/owner@|Passwordless|href|subject|payload/);
    await ready();
    const replay = await studioReceipts(core, 'POST', receiptPath, receipt, send);
    expect(replay.json).toEqual(result.json);
    expect(send).toHaveBeenCalledOnce();
  });

  it('cannot dispatch a queued message under a reused key with a new body or address', async () => {
    const data = { ...receipt, key: 'b'.repeat(64) };
    await ready();
    const queued = await studioReceipts(runtime.core, 'POST', receiptPath, data);
    expect(queued.json).toMatchObject({ status: 'QUEUED' });
    const send = vi.fn();
    for (const changes of [{ text: data.text + '!' }, { to: 'second@example.org' }]) {
      await ready();
      const result = await studioReceipts(runtime.core, 'POST', receiptPath, { ...data, ...changes }, send);
      expect(result.status).toBe(409);
    }
    expect(send).not.toHaveBeenCalled();
  });
});
