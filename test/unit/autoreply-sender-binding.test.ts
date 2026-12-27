import { describe, expect, it, onTestFinished } from 'vitest';

import { silentLogger } from '../../src/core/logger.js';
import { EngineDatabase } from '../../src/engine/db.js';
import { EventService } from '../../src/engine/events.js';
import { GrantService } from '../../src/engine/grants.js';
import { JobQueue } from '../../src/engine/jobs.js';
import { AccountRegistry } from '../../src/engine/registry.js';
import { InboxSyncService } from '../../src/engine/sync.js';

const mailbox = {
  accountId: 'shop-team', projectId: 'shop', email: 'Team@example.invalid',
  provider: 'mock' as const, mockFixture: 'catalog',
};
const buyer = 'customer@example.invalid';
const mapping = { EMAIL_REQUIRED_PROJECT_SENDERS: JSON.stringify({ shop: 'Team@EXAMPLE.INVALID' }) };

async function fixture(env: NodeJS.ProcessEnv) {
  const logger = silentLogger();
  const db = new EngineDatabase(':memory:', logger);
  const registry = new AccountRegistry(db, logger);
  onTestFinished(async () => {
    await registry.closeAll();
    db.close();
  });
  registry.setProviderOptions({
    env: {},
    mockSeeds: { catalog: { messages: [{
      uid: 1, folder: 'INBOX', subject: 'Catalog request', text: 'Please send your catalog.',
      from: buyer, to: [mailbox.email], date: '2026-01-01T00:00:00Z',
    }] } },
  });
  const account = await registry.upsert(mailbox);
  const grants = new GrantService(db);
  const jobs = new JobQueue(db, grants);
  const sync = new InboxSyncService({
    db, registry, grants, logger, env, events: new EventService(db),
    options: { maxMessagesPerPass: 5, maxBodyChars: 2000 }, catalogUrl: null,
  });
  const authorize = (projectId = mailbox.projectId) => grants.create({
    projectId, accountId: mailbox.accountId, name: 'Synthetic', mailTypes: ['auto_reply'],
    recipientExact: [buyer], autoSend: true, dailyCap: 2,
    validFrom: new Date(Date.now() - 60_000).toISOString(),
    validUntil: new Date(Date.now() + 3_600_000).toISOString(),
  });
  return { authorize, registry, run: () => sync.syncAccount(account), jobs };
}

describe('auto-reply sender binding', () => {
  it('persists the canonical project sender with the authorized account and inbound recipient', async () => {
    const h = await fixture(mapping);
    const grant = await h.authorize();
    expect(await h.run()).toMatchObject({ stored: 1, autoRepliesQueued: 1, errors: [] });
    expect(await h.run()).toMatchObject({ stored: 0, autoRepliesQueued: 0, errors: [] });
    expect(await h.jobs.list()).toMatchObject([{
      status: 'QUEUED', account_id: mailbox.accountId, project_id: mailbox.projectId, grant_id: grant.grant_id,
      payload: {
        mail_type: 'auto_reply', to: [buyer],
        expected_sender: { account_id: mailbox.accountId, project_id: mailbox.projectId, address: mailbox.email },
      },
    }]);
  });

  it('leaves an unrelated project unbound', async () => {
    const h = await fixture({ EMAIL_REQUIRED_PROJECT_SENDERS: JSON.stringify({ other: mailbox.email }) });
    await h.authorize();
    expect(await h.run()).toMatchObject({ autoRepliesQueued: 1, errors: [] });
    const [job] = await h.jobs.list();
    expect(job?.payload).not.toHaveProperty('expected_sender');
  });

  it('keeps the inbound message but never queues a mismatched sender', async () => {
    const h = await fixture({ EMAIL_REQUIRED_PROJECT_SENDERS: JSON.stringify({ shop: 'team@example.invalid' }) });
    await h.authorize();
    expect(await h.run()).toMatchObject({ stored: 1, autoRepliesQueued: 0, errors: [] });
    expect(await h.jobs.list()).toEqual([]);
  });

  it('does not substitute a sender rule for an auto-send grant', async () => {
    const h = await fixture(mapping);
    expect(await h.run()).toMatchObject({ stored: 1, autoRepliesQueued: 0, errors: [] });
    expect(await h.jobs.list()).toEqual([]);
  });

  it('does not apply a new project grant to a stale sync account snapshot', async () => {
    const h = await fixture(mapping);
    await h.registry.upsert({ ...mailbox, projectId: 'other' });
    await h.authorize('other');
    expect(await h.run()).toMatchObject({ stored: 1, autoRepliesQueued: 0, errors: [] });
    expect(await h.jobs.list()).toEqual([]);
  });
});
