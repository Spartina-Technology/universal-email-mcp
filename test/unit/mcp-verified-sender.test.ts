import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';

import { silentLogger } from '../../src/core/logger.js';
import { EngineCore } from '../../src/engine/core.js';
import type { CreateJobInput } from '../../src/engine/jobs.js';
import { registerEngineTools } from '../../src/tools/engine-tools.js';

const flag = 'EMAIL_SENDER_IDENTITY_BINDING_ENABLED';
const sender = { account_id: 'acct', project_id: 'project', address: 'Approved@example.invalid' };
const job = {
  account_id: sender.account_id, mail_type: 'followup', subject: 'Synthetic',
  to: ['recipient@example.invalid'], idempotency_key: 'mock-key',
};

afterEach(() => { vi.unstubAllEnvs(); });

async function setup(authorized = true) {
  const create = vi.fn(async (input: CreateJobInput) => ({ job_id: 'mock-job', payload: input.payload }));
  const checkAuthorization = vi.fn(async () => ({ ok: authorized }));
  const core = new EngineCore({
    db: { get: async () => undefined, all: async () => [] },
    registry: { get: async () => ({ ...sender, email: sender.address, account_status: 'active' }) },
    grants: { checkAuthorization },
    jobs: { create },
  } as unknown as ConstructorParameters<typeof EngineCore>[0]);
  const jobCreate = vi.spyOn(core, 'jobCreate');
  const server = new McpServer({ name: 'mock-engine', version: '1' });
  registerEngineTools(server, core, silentLogger());
  const client = new Client({ name: 'mock-client', version: '1' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverSide);
  await client.connect(clientSide);
  const submit = (extra: Record<string, unknown> = {}) =>
    client.callTool({ name: 'email_job_create', arguments: { ...job, ...extra } });
  return { client, submit, jobCreate, create, checkAuthorization };
}

it('rejects a disabled binding without dropping it and still accepts legacy jobs', async () => {
  vi.stubEnv(flag, 'false');
  const { submit, jobCreate, create } = await setup();
  const rejected = await submit({ expected_sender: sender });
  expect(rejected.isError).toBe(true);
  expect(rejected.content).toMatchObject([{ text: expect.stringContaining('CAPABILITY_UNSUPPORTED') }]);
  expect(jobCreate).toHaveBeenCalledTimes(1);
  expect(create).not.toHaveBeenCalled();

  expect((await submit()).isError).not.toBe(true);
  expect(jobCreate.mock.calls[1]?.[0]).not.toHaveProperty('expected_sender');
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    createdBy: 'mcp', idempotencyKey: job.idempotency_key,
  }));
  expect(create.mock.calls[0]?.[0].payload).not.toHaveProperty('expected_sender');
});

it('passes the sender assertion through MCP and preserves normal grant checks and replay keys', async () => {
  vi.stubEnv(flag, 'true');
  const { client, submit, create, checkAuthorization } = await setup();
  const tool = (await client.listTools()).tools.find(t => t.name === 'email_job_create');
  expect(tool?.inputSchema.properties).toHaveProperty('expected_sender');
  const result = await submit({ expected_sender: { ...sender, address: 'Approved@EXAMPLE.INVALID' } });
  expect(result.isError).not.toBe(true);
  expect(checkAuthorization).toHaveBeenCalledWith({
    accountId: job.account_id, mailType: job.mail_type, recipients: job.to, requireAutoSend: true,
  });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    accountId: sender.account_id, projectId: sender.project_id, createdBy: 'mcp',
    idempotencyKey: job.idempotency_key, payload: expect.objectContaining({ expected_sender: sender }),
  }));
});

it('fails closed on unknown or malformed input before calling the core', async () => {
  vi.stubEnv(flag, 'true');
  const { submit, jobCreate, create } = await setup();
  for (const extra of [
    { expectedSender: sender },
    { expected_sender: null },
    { expected_sender: [sender] },
    { expected_sender: { ...sender, from: sender.address } },
    { expected_sender: { account_id: sender.account_id, address: sender.address } },
    { expected_sender: { ...sender, account_id: 123 } },
    { expected_sender: { ...sender, project_id: 'invalid project' } },
    { expected_sender: { ...sender, address: 'bad-address' } },
    { expected_sender: sender, approval_token: 'unsupported' },
  ]) {
    expect((await submit(extra)).isError).toBe(true);
  }
  expect(jobCreate).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

it('rejects sender mismatches and still requires an auto-send grant for a match', async () => {
  vi.stubEnv(flag, 'true');
  const { submit, create, checkAuthorization } = await setup(false);
  for (const change of [
    { account_id: 'other' },
    { project_id: 'other' },
    { address: 'approved@example.invalid' },
  ]) {
    const mismatch = await submit({ expected_sender: { ...sender, ...change } });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.content).toMatchObject([{ text: expect.stringContaining('SENDER_IDENTITY_MISMATCH') }]);
  }
  expect(checkAuthorization).not.toHaveBeenCalled();
  const denied = await submit({ expected_sender: sender });
  expect(denied.isError).toBe(true);
  expect(denied.content).toMatchObject([{ text: expect.stringContaining('FORBIDDEN') }]);
  expect(checkAuthorization).toHaveBeenCalledTimes(1);
  expect(create).not.toHaveBeenCalled();
});
