import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { OutgoingMessage } from '../../src/core/types.js';
import type { EmailStore } from '../../src/engine/db.js';
import type { ClaimedJob } from '../../src/engine/jobs.js';
import { personalizeOptOut } from '../../src/engine/one-click.js';
import { handleListOptOut } from '../../src/http/one-click.js';
import handler from '../../api/index.js';
import { createServerlessRuntime, resetServerlessRuntimeCache } from '../../src/runtime/serverless.js';
import { isRecipientSuppressed } from '../../src/engine/safety.js';
import { silentLogger } from '../../src/core/logger.js';
import { SmtpSender } from '../../src/providers/imap-smtp/smtp-sender.js';
import { NodemailerSmtpTransport } from '../../src/providers/imap-smtp/smtp-transport.js';

const sample: OutgoingMessage = {
  subject: 'A sample', to: [{ address: 'recipient@buyer.example' }], cc: [], bcc: [],
  text: 'Unsubscribe: {{unsubscribe_url}}', html: '<a href="{{unsubscribe_url}}">Unsubscribe</a>',
  inReplyTo: null, references: [],
};
const job: ClaimedJob = {
  jobId: 'sample', accountId: 'account', projectId: 'shop', jobType: 'send',
  payload: { mail_type: 'outreach', subject: sample.subject, to: ['recipient@buyer.example'] },
  attempts: 1, maxAttempts: 2, grantId: 'granted', draftId: null, approvalTokenHash: null,
};
const env = { EMAIL_ONE_CLICK_PROJECTS: 'editorial,shop', EMAIL_UNSUBSCRIBE_ORIGIN: 'https://letters.example.org' };
const store = { run: vi.fn() } as unknown as EmailStore;
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

describe('one-click delivery boundary', () => {
  it('accepts a token on the public serverless path, not an API credential, and survives a cold start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'list-handler-'));
    const config = { EMAIL_ENGINE_DB_URL: join(dir, 'test.db'), EMAIL_ENGINE_TMP_DIR: dir, EMAIL_ENGINE_API_TOKEN: 'test-only' };
    resetServerlessRuntimeCache();
    let runtime = await createServerlessRuntime(config, silentLogger());
    try {
      const link = (await personalizeOptOut(runtime.core.db, job, sample, env)).listUnsubscribeUrl!;
      const request = new Request(link, { method: 'POST', body: new URLSearchParams({ 'List-Unsubscribe': 'One-Click' }) });
      expect((await handler(new Request(link))).status).toBe(200);
      expect((await handler(new Request(link, { method: 'DELETE' }))).status).toBe(405);
      expect((await handler(request)).status).toBe(200);
      await runtime.close();
      resetServerlessRuntimeCache();
      runtime = await createServerlessRuntime(config, silentLogger());
      expect(await isRecipientSuppressed(runtime.core.db, 'shop', 'recipient@buyer.example')).toBe('list_unsubscribe');
      expect(await isRecipientSuppressed(runtime.core.db, 'news', 'recipient@buyer.example')).toBeNull();
    } finally {
      await runtime.close();
      resetServerlessRuntimeCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves unconfigured lists unchanged; never silently sends unbound or mis-scoped links', async () => {
    const plain = { ...sample, text: 'Reply STOP to opt out.', html: null };
    await expect(personalizeOptOut(store, job, plain, {})).resolves.toBe(plain);
    await expect(personalizeOptOut(store, job, plain, env)).rejects.toThrow();
    for (const invalid of [
      { ...sample, to: [...sample.to, ...sample.to] }, { ...sample, cc: sample.to }, { ...sample, bcc: sample.to },
      { ...sample, html: null }, { ...sample, text: 'Reply STOP' }, { ...sample, text: 'https://tracker.example/{{unsubscribe_url}}' },
      { ...sample, html: '<img src="{{unsubscribe_url}}">' }, { ...sample, subject: '{{unsubscribe_url}}' },
    ]) await expect(personalizeOptOut(store, job, invalid, env)).rejects.toThrow();
    for (const invalid of [
      { ...job, draftId: 'approved' }, { ...job, grantId: null }, { ...job, projectId: 'different' },
      { ...job, payload: { ...job.payload, mail_type: 'reply' } },
    ]) await expect(personalizeOptOut(store, invalid, sample, env)).rejects.toThrow();
    for (const origin of ['', 'http://example.org', 'https://someone@example.org', 'https://ok.example/a', 'https://ok.example\r\nCc: test']) {
      await expect(personalizeOptOut(store, job, sample, { ...env, EMAIL_UNSUBSCRIBE_ORIGIN: origin })).rejects.toThrow();
    }
    expect(store.run).not.toHaveBeenCalled();
  });

  it('renders real multipart/alternative bytes and both list headers without network submission', async () => {
    const message = await personalizeOptOut(store, job, sample, env);
    const other = await personalizeOptOut(store, job, sample, env);
    const link = message.listUnsubscribeUrl!;
    expect(link).not.toBe(other.listUnsubscribeUrl);
    const sink = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
    const render = vi.spyOn(sink, 'sendMail');
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue(sink);
    const smtp = { host: 'smtp.invalid', port: 465, secure: true, requireTls: false };
    const transport = new NodemailerSmtpTransport({ endpoint: smtp, username: '', password: '' });
    const sender = new SmtpSender({
      id: 'account', label: 'Sample', provider: 'imap-smtp', preset: null, email: 'sender@example.org',
      username: '', password: null, smtp, imap: null, enabled: true, sendEnabled: true,
      verificationStatus: 'configured', mockFixture: null,
    }, transport);
    // A stream sink captures the wire bytes but deliberately cannot provide an SMTP acceptance receipt.
    await expect(sender.send(message)).rejects.toMatchObject({ code: 'SMTP_SEND_FAILED' });
    expect(render).toHaveBeenCalledOnce();
    const captured = await render.mock.results[0]?.value as { message: Buffer };
    const parsed = await simpleParser(captured.message);
    expect(parsed.headerLines.find(({ key }) => key === 'list-unsubscribe')?.line.replace(/\r\n\s+/g, ' ')).toBe('List-Unsubscribe: <' + link + '>');
    expect(parsed.headerLines.find(({ key }) => key === 'list-unsubscribe-post')?.line).toBe('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
    expect(parsed.text?.trim()).toBe('Unsubscribe: ' + link);
    expect(parsed.html).toContain('href="' + link + '"');
    await expect(sender.send({ ...message, listUnsubscribeUrl: link + '\r\nCc: other@example.org' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(render).toHaveBeenCalledOnce();
    await sender.close();
  });

  it('rejects oversized or duplicate fields, and never claims success if persistence fails', async () => {
    const base = env.EMAIL_UNSUBSCRIBE_ORIGIN + '/unsubscribe/' + 'A'.repeat(43);
    const db = { get: vi.fn().mockResolvedValue({ value: '0'.repeat(64) }),
      run: vi.fn().mockRejectedValue(new Error('private failure')) } as unknown as EmailStore;
    const call = (body: string) => handleListOptOut(db, new Request(base, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body,
    }));
    expect((await call('List-Unsubscribe=' + 'a'.repeat(4200))).status).toBe(400);
    expect((await call('List-Unsubscribe=One-Click&List-Unsubscribe=One-Click')).status).toBe(400);
    expect(db.get).not.toHaveBeenCalled();
    const result = await call('List-Unsubscribe=One-Click');
    expect(result.status).toBe(503);
    expect(await result.text()).not.toContain('private failure');
  });
});
