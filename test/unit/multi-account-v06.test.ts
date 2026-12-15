import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createEngineDatabase } from '../../src/engine/store-factory.js';
import { AccountRegistry } from '../../src/engine/registry.js';
import { SendBudget } from '../../src/engine/send-budget.js';
import { isEmailMcpError } from '../../src/core/errors.js';
import { silentLogger } from '../../src/core/logger.js';
import type { EmailStore } from '../../src/engine/db.js';

/**
 * V0.6 — six-account production regression tests (P11 subset):
 *   - per-account credentials / health / quota (independent authentication)
 *   - account-id backward compatibility (jinhong-sales + jinhong-sales-01)
 *   - project-level data isolation (jinhong vs ailandao)
 *   - enterprise-domain daily budget shared by sibling accounts
 *   - single-account fault isolation via cooldown
 *   - credential redaction on every view surface
 */

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'email-v06-multiaccount-'));
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

async function makeDb(name: string): Promise<EmailStore> {
  return await createEngineDatabase({ url: join(dataDir, name), logger: silentLogger() });
}

const NETEASE = {
  imap: { host: 'imap.qiye.163.com', port: 993, secure: true },
  smtp: { host: 'smtp.qiye.163.com', port: 465, secure: true },
};

async function seedSixAccounts(registry: AccountRegistry): Promise<void> {
  const defs = [
    { id: 'jinhong-sales-01', email: 'jinhong.sales@spartina.tech', project: 'jinhong' },
    { id: 'jinhong-sales-02', email: 'jinhong.sales02@spartina.tech', project: 'jinhong' },
    { id: 'jinhong-sales-03', email: 'jinhong.sales03@spartina.tech', project: 'jinhong' },
    { id: 'jinhong-sales-04', email: 'jinhong.sales04@spartina.tech', project: 'jinhong' },
    { id: 'jinhong-sales-05', email: 'jinhong.sales05@spartina.tech', project: 'jinhong' },
    { id: 'ailandao-sales-01', email: 'ailandao.sales@spartina.tech', project: 'ailandao' },
  ];
  for (const def of defs) {
    await registry.upsert({
      accountId: def.id,
      projectId: def.project,
      provider: 'imap-smtp',
      email: def.email,
      credentialRef: `CRED_${def.id.toUpperCase().replace(/-/g, '_')}`,
      imap: NETEASE.imap,
      smtp: NETEASE.smtp,
      dailyLimit: 100,
      displayName: def.id,
    });
  }
}

describe('V0.6 account registry — six-account production', () => {
  it('seeds project, credential reference and send gate from resolved config', async () => {
    const db = await makeDb('config-seed.db');
    const registry = new AccountRegistry(db, silentLogger());
    await registry.seedFromResolved([{
      id: 'seeded-01',
      projectId: 'jinhong',
      credentialEnv: 'SEEDED_MAIL_PASSWORD',
      label: 'Seeded mailbox',
      email: 'seeded@example.tech',
      provider: 'imap-smtp',
      preset: 'netease-enterprise',
      username: 'seeded@example.tech',
      password: 'in-memory-only',
      imap: { ...NETEASE.imap, requireTls: true },
      smtp: { ...NETEASE.smtp, requireTls: true },
      enabled: true,
      sendEnabled: false,
      mockFixture: null,
      verificationStatus: 'documented',
    }]);
    const view = await registry.get('seeded-01');
    expect(view.project_id).toBe('jinhong');
    expect(view.display_name).toBe('Seeded mailbox');
    expect(view.sending_enabled).toBe(false);
    const row = await db.get('SELECT credential_ref FROM accounts WHERE account_id = ?', 'seeded-01');
    expect(row?.credential_ref).toBe('SEEDED_MAIL_PASSWORD');
    await db.close();
  });

  it('registers six accounts with per-account endpoints, project and credentials', async () => {
    const db = await makeDb('six.db');
    const registry = new AccountRegistry(db, silentLogger());
    await seedSixAccounts(registry);
    const all = await registry.list();
    expect(all).toHaveLength(6);
    const ailandao = await registry.get('ailandao-sales-01');
    expect(ailandao.project_id).toBe('ailandao');
    expect(ailandao.email).toBe('ailandao.sales@spartina.tech');
    expect(ailandao.display_name).toBe('ailandao-sales-01');
    expect(ailandao.sending_enabled).toBe(true);
    expect(ailandao.daily_limit).toBe(100);
    const view = await registry.get('jinhong-sales-01');
    expect(view.last_smtp_success_at).toBeNull();
    expect(view.consecutive_failures).toBe(0);
    await db.close();
  });

  it('keeps account-id backward compatibility (legacy jinhong-sales coexists with jinhong-sales-01)', async () => {
    const db = await makeDb('legacy-id.db');
    const registry = new AccountRegistry(db, silentLogger());
    // The CRM-facing legacy id registers first with the same mailbox.
    await registry.upsert({
      accountId: 'jinhong-sales',
      projectId: 'jinhong',
      provider: 'imap-smtp',
      email: 'jinhong.sales@spartina.tech',
      credentialRef: 'EMAIL_CLIENT_AUTH_PASSWORD',
      dailyLimit: 5,
    });
    await registry.upsert({
      accountId: 'jinhong-sales-01',
      projectId: 'jinhong',
      provider: 'imap-smtp',
      email: 'jinhong.sales@spartina.tech',
      credentialRef: 'EMAIL_CLIENT_AUTH_PASSWORD',
      dailyLimit: 100,
    });
    const legacy = await registry.get('jinhong-sales');
    const canonical = await registry.get('jinhong-sales-01');
    expect(legacy.email).toBe(canonical.email);
    expect(legacy.daily_limit).toBe(5); // untouched by the -01 upsert
    expect(canonical.daily_limit).toBe(100);
    await db.close();
  });

  it('isolates projects (ailandao never appears in jinhong listings)', async () => {
    const db = await makeDb('projects.db');
    const registry = new AccountRegistry(db, silentLogger());
    await seedSixAccounts(registry);
    const jinhong = await registry.listByProject('jinhong');
    expect(jinhong).toHaveLength(5);
    expect(jinhong.every((a) => a.project_id === 'jinhong')).toBe(true);
    const ailandao = await registry.listByProject('ailandao');
    expect(ailandao).toHaveLength(1);
    await db.close();
  });

  it('updates credentials without resetting health state or the send switch', async () => {
    const db = await makeDb('cred-rotate.db');
    const registry = new AccountRegistry(db, silentLogger());
    await seedSixAccounts(registry);
    await registry.recordSendSuccess('jinhong-sales-02');
    await registry.recordImapSuccess('jinhong-sales-02');
    // Credential rotation upsert omits sendingEnabled/displayName → preserved.
    await registry.upsert({
      accountId: 'jinhong-sales-02',
      projectId: 'jinhong',
      provider: 'imap-smtp',
      email: 'jinhong.sales02@spartina.tech',
      credentialRef: 'CRED_JINHONG_SALES_02_ROTATED',
      imap: NETEASE.imap,
      smtp: NETEASE.smtp,
    });
    const view = await registry.get('jinhong-sales-02');
    expect(view.last_smtp_success_at).not.toBeNull();
    expect(view.last_imap_success_at).not.toBeNull();
    expect(view.sending_enabled).toBe(true);
    expect(view.display_name).toBe('jinhong-sales-02');
    await db.close();
  });

  it('respects the per-account send switch (sending_enabled=0 refuses, siblings unaffected)', async () => {
    const db = await makeDb('send-switch.db');
    const registry = new AccountRegistry(db, silentLogger());
    await seedSixAccounts(registry);
    await registry.upsert({
      accountId: 'jinhong-sales-03',
      projectId: 'jinhong',
      provider: 'imap-smtp',
      email: 'jinhong.sales03@spartina.tech',
      sendingEnabled: false,
      imap: NETEASE.imap,
      smtp: NETEASE.smtp,
    });
    await expect(registry.assertSendable('jinhong-sales-03')).rejects.toMatchObject({ code: 'ACCOUNT_SEND_DISABLED' });
    await expect(registry.assertSendable('jinhong-sales-04')).resolves.toBeUndefined();
    const view = await registry.get('jinhong-sales-03');
    expect(view.sending_enabled).toBe(false);
    await db.close();
  });

  it('puts a provider-restricted account into cooldown without blocking siblings', async () => {
    const db = await makeDb('cooldown.db');
    const registry = new AccountRegistry(db, silentLogger());
    await seedSixAccounts(registry);
    await registry.recordSendFailure('jinhong-sales-05', 'RECIPIENT_REJECTED', '554 5.5.0 MI:STC daily cap reached');
    const restricted = await registry.get('jinhong-sales-05');
    expect(restricted.consecutive_failures).toBe(1);
    expect(restricted.cooldown_until).not.toBeNull();
    await expect(registry.assertSendable('jinhong-sales-05')).rejects.toSatisfy((error: unknown) =>
      isEmailMcpError(error) && error.code === 'ACCOUNT_COOLDOWN',
    );
    // Sibling accounts (same domain) keep sending — fault isolation.
    await expect(registry.assertSendable('jinhong-sales-01')).resolves.toBeUndefined();
    await expect(registry.assertSendable('ailandao-sales-01')).resolves.toBeUndefined();
    // A later success clears the cooldown and the failure counter.
    await registry.recordSendSuccess('jinhong-sales-05');
    const recovered = await registry.get('jinhong-sales-05');
    expect(recovered.consecutive_failures).toBe(0);
    await expect(registry.assertSendable('jinhong-sales-05')).resolves.toBeUndefined();
    await db.close();
  });

  it('never exposes credential values on any view surface', async () => {
    const db = await makeDb('redaction.db');
    const registry = new AccountRegistry(db, silentLogger());
    await seedSixAccounts(registry);
    const views = await registry.list();
    for (const view of views) {
      expect(JSON.stringify(view)).not.toContain('password');
      expect(Object.keys(view)).not.toContain('credential_ref');
    }
    await db.close();
  });
});

describe('V0.6 enterprise-domain daily budget', () => {
  const RECORD = {
    jobId: 'job_domain',
    accountId: 'jinhong-sales-01',
    attempt: 1,
    subject: 'Domain budget test',
    recipients: ['buyer@example.com'],
  };

  it('shares one daily cap across sibling accounts of the same sending domain', async () => {
    const db = await makeDb('domain-budget.db');
    const budget = new SendBudget({ limit: null, windowKey: 'w1', expiresAt: null, domainDailyLimit: 3 });
    for (let i = 1; i <= 3; i += 1) {
      await budget.consumeSubmission(db, { ...RECORD, jobId: `job_${i}`, accountId: i % 2 === 0 ? 'jinhong-sales-02' : 'jinhong-sales-01', senderDomain: 'spartina.tech' });
    }
    // The third sibling account is refused even though ITS account counter is empty.
    await expect(
      budget.consumeSubmission(db, { ...RECORD, jobId: 'job_4', accountId: 'jinhong-sales-03', senderDomain: 'spartina.tech' }),
    ).rejects.toSatisfy((error: unknown) => isEmailMcpError(error) && error.code === 'DOMAIN_BUDGET_EXHAUSTED');
    const usage = await budget.domainUsage(db, 'spartina.tech');
    expect(usage.used).toBe(3);
    expect(usage.remaining).toBe(0);
    // A different sending domain (ailandao) is unaffected.
    await expect(
      budget.consumeSubmission(db, { ...RECORD, jobId: 'job_al_1', accountId: 'ailandao-sales-01', senderDomain: 'spartina.tech' }),
    ).rejects.toSatisfy((error: unknown) => isEmailMcpError(error) && error.code === 'DOMAIN_BUDGET_EXHAUSTED');
    await budget.consumeSubmission(db, { ...RECORD, jobId: 'job_al_2', accountId: 'ailandao-sales-01', senderDomain: 'ailandao.example' });
    const ailandaoUsage = await budget.domainUsage(db, 'ailandao.example');
    expect(ailandaoUsage.used).toBe(1);
    await db.close();
  });

  it('records the audit row even when no limits are configured (backward compatible)', async () => {
    const db = await makeDb('domain-budget-unlimited.db');
    const budget = new SendBudget({ limit: null, windowKey: '', expiresAt: null });
    await budget.consumeSubmission(db, { ...RECORD, senderDomain: 'spartina.tech' });
    const audit = await db.all('SELECT * FROM send_submissions');
    expect(audit).toHaveLength(1);
    const usage = await budget.domainUsage(db, 'spartina.tech');
    expect(usage.limit).toBeNull();
    await db.close();
  });
});
