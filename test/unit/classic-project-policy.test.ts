import { describe, expect, it, vi } from 'vitest';

import { silentLogger } from '../../src/core/logger.js';
import { SendPolicy } from '../../src/core/policy.js';
import type { ExpectedSender } from '../../src/core/sender-identity.js';
import { EmailTools, type ToolDependencies } from '../../src/tools/handlers.js';

const sender = { account_id: 'sales', project_id: 'shop', address: 'Team@example.invalid' };
const mapping = { EMAIL_REQUIRED_PROJECT_SENDERS: JSON.stringify({ shop: 'Team@EXAMPLE.INVALID' }) };

function fixture(env: NodeJS.ProcessEnv, identity?: ExpectedSender) {
  const config = { id: sender.account_id, projectId: 'shop' as string | undefined, email: sender.address, sendEnabled: true };
  const draft = {
    id: 'draft', status: 'local_draft', contentHash: 'synthetic',
    to: [{ address: 'recipient@example.invalid' }], cc: [], bcc: [],
    subject: 'Follow-up', text: 'Ordinary reply', html: '<p>Ordinary reply</p>',
  };
  const consume = vi.fn(async () => undefined);
  const send = vi.fn(async () => ({ providerMessageId: 'synthetic', partial: false }));
  const provider = {
    capabilities: () => ({ send: true }), send,
    ...(identity && { getSenderIdentity: () => identity }),
  };
  const policy = new SendPolicy({ globalSendEnabled: true });
  const rate = vi.spyOn(policy, 'consumeRateLimit');
  const tools = new EmailTools({
    env, policy, logger: silentLogger(),
    accounts: { get: () => ({ config, provider }) },
    drafts: { get: async () => draft, markSent: async () => undefined },
    approvals: { consume },
  } as unknown as ToolDependencies);
  const submit = () => tools.sendDraft({
    account_id: sender.account_id, draft_id: draft.id, approval_token: 'synthetic-approval',
  });
  const blocked = async (code: string) => {
    await expect(submit()).rejects.toMatchObject({ code });
    expect(consume).not.toHaveBeenCalled();
    expect(rate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  };
  return { config, draft, submit, blocked, consume, send };
}

describe('classic approved draft policy', () => {
  it('checks the registered mailbox independently of the provider', async () => {
    const h = fixture(mapping, sender);
    h.config.email = 'team@example.invalid';
    await h.blocked('SENDER_IDENTITY_MISMATCH');
  });

  it('rejects an unidentifiable or mismatched provider before consuming approval', async () => {
    for (const identity of [
      undefined, { ...sender, account_id: 'other' }, { ...sender, project_id: 'other' },
      { ...sender, address: 'other@example.invalid' },
    ]) {
      await fixture(mapping, identity).blocked('SENDER_IDENTITY_MISMATCH');
    }
  });

  it('uses the default project for an unscoped config and fails closed on invalid policy', async () => {
    const h = fixture({ EMAIL_REQUIRED_PROJECT_SENDERS: JSON.stringify({ default: sender.address }) });
    h.config.projectId = undefined;
    await h.blocked('SENDER_IDENTITY_MISMATCH');
    await fixture({ EMAIL_REQUIRED_PROJECT_SENDERS: '{' }, sender).blocked('SENDER_IDENTITY_MISMATCH');
  });

  it('reserves configured one-click projects for the engine even without a marker', async () => {
    await fixture({ EMAIL_ONE_CLICK_PROJECTS: 'other, shop ' }).blocked('CAPABILITY_UNSUPPORTED');
  });

  it('holds unresolved markers and previously personalized links in each draft part', async () => {
    for (const field of ['subject', 'text', 'html'] as const) {
      for (const value of ['{{unsubscribe_url}}', 'https://mail.example.invalid/unsubscribe/' + 'x'.repeat(43)]) {
        const h = fixture({});
        h.draft[field] = value;
        await h.blocked('INVALID_ARGUMENT');
      }
    }
  });

  it('preserves approved manual sends for matching and unrelated projects', async () => {
    for (const h of [fixture(mapping, sender), fixture({}), fixture({
      EMAIL_REQUIRED_PROJECT_SENDERS: JSON.stringify({ other: sender.address }), EMAIL_ONE_CLICK_PROJECTS: 'other',
    })]) {
      await expect(h.submit()).resolves.toMatchObject({ status: 'sent' });
      expect(h.consume).toHaveBeenCalledTimes(1);
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ text: h.draft.text, html: h.draft.html }));
    }
  });
});
