import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import handler from '../../api/index.js';
import { silentLogger } from '../../src/core/logger.js';
import type { OutgoingMessage } from '../../src/core/types.js';
import type { ClaimedJob } from '../../src/engine/jobs.js';
import {
  buildRfc8058Headers,
  DEFAULT_UNSUBSCRIBE_ORIGIN,
  DKIM_COVERED_HEADERS,
  listHoldKey,
  listIdentity,
  personalizeOptOut,
} from '../../src/engine/one-click.js';
import { isRecipientSuppressed, listSuppressions } from '../../src/engine/safety.js';
import { handleApiRoute } from '../../src/http/router.js';
import { createHttpServer } from '../../src/http/server.js';
import { receiptPath, studioReceipts } from '../../src/http/studio-receipts.js';
import { SmtpSender } from '../../src/providers/imap-smtp/smtp-sender.js';
import { NodemailerSmtpTransport } from '../../src/providers/imap-smtp/smtp-transport.js';
import type { MockEmailProvider } from '../../src/providers/mock/mock-provider.js';
import { createServerlessRuntime, resetServerlessRuntimeCache } from '../../src/runtime/serverless.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('RFC 8058 one-click outreach headers, POST suppression, and transactional receipt isolation', () => {
  it('emits List-Unsubscribe + List-Unsubscribe-Post and DKIM header coverage on marker-less Dual-MIME outreach without altering body bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rfc8058-outreach-'));
    resetServerlessRuntimeCache();
    const runtime = await createServerlessRuntime(
      {
        EMAIL_ENGINE_DB_URL: join(dir, 'test.db'),
        EMAIL_ENGINE_TMP_DIR: dir,
        EMAIL_ENABLE_SEND: 'true',
      },
      silentLogger(),
    );

    try {
      const dualMimeOutreach: OutgoingMessage = {
        subject: 'Flexible Plumbing Connectors — Ningbo Jinhong',
        to: [{ name: 'Compras LATAM', address: 'Buyer@Distributor.Example' }],
        cc: [],
        bcc: [],
        text: 'Hello,\n\nSharing our braided hose specification sheet.\n\nIf you prefer no further emails, reply unsubscribe.',
        html: '<p>Hello,</p><p>Sharing our braided hose specification sheet.</p><p>If you prefer no further emails, reply unsubscribe.</p>',
        inReplyTo: null,
        references: [],
      };
      const outreachJob: ClaimedJob = {
        jobId: 'job-jinhong-outreach-1',
        accountId: 'jinhong-sales-01',
        projectId: 'jinhong',
        jobType: 'send',
        payload: {
          mail_type: 'outreach',
          subject: dualMimeOutreach.subject,
          to: ['Buyer@Distributor.Example'],
          text: dualMimeOutreach.text ?? undefined,
          html: dualMimeOutreach.html ?? undefined,
        },
        attempts: 1,
        maxAttempts: 3,
        grantId: 'grant-jinhong-1',
        draftId: null,
        approvalTokenHash: null,
      };

      const personalized = await personalizeOptOut(runtime.core.db, outreachJob, dualMimeOutreach, {
        EMAIL_UNSUBSCRIBE_ORIGIN: DEFAULT_UNSUBSCRIBE_ORIGIN,
      });

      expect(personalized.text).toBe(dualMimeOutreach.text);
      expect(personalized.html).toBe(dualMimeOutreach.html);
      expect(personalized.listUnsubscribeUrl).toMatch(
        /^https:\/\/email\.spartina\.tech\/unsubscribe\/[A-Za-z0-9_-]{43}$/,
      );

      const link = personalized.listUnsubscribeUrl!;
      expect(buildRfc8058Headers(link)).toEqual({
        'List-Unsubscribe': `<${link}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      });

      const { privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      });

      const realCreateTransport = nodemailer.createTransport.bind(nodemailer);
      let capturedOptions: Record<string, unknown> | undefined;
      let sinkSendMail: ReturnType<typeof vi.spyOn> | undefined;
      vi.spyOn(nodemailer, 'createTransport').mockImplementation(((opts: unknown) => {
        capturedOptions = opts as Record<string, unknown>;
        const dkim = (opts as { dkim?: unknown })?.dkim;
        const streamSink = realCreateTransport({
          streamTransport: true,
          buffer: true,
          newline: 'windows',
          ...(dkim ? { dkim } : {}),
        } as Parameters<typeof realCreateTransport>[0]);
        sinkSendMail = vi.spyOn(streamSink, 'sendMail');
        return streamSink;
      }) as typeof nodemailer.createTransport);

      const smtp = { host: 'smtp.spartina.invalid', port: 465, secure: true, requireTls: false };
      const transport = new NodemailerSmtpTransport({
        endpoint: smtp,
        username: 'sales@nb-jhwy.example',
        password: 'synthetic-password',
        dkim: {
          domainName: 'spartina.tech',
          keySelector: 's1',
          privateKey,
        },
      });
      const sender = new SmtpSender(
        {
          id: 'jinhong-sales-01',
          label: 'Jinhong 01',
          provider: 'imap-smtp',
          preset: null,
          email: 'sales@spartina.tech',
          username: 'sales@spartina.tech',
          password: null,
          smtp,
          imap: null,
          enabled: true,
          sendEnabled: true,
          verificationStatus: 'configured',
          mockFixture: null,
        },
        transport,
      );

      await expect(sender.send(personalized)).rejects.toMatchObject({ code: 'SMTP_SEND_FAILED' });
      expect(capturedOptions?.dkim).toMatchObject({
        domainName: 'spartina.tech',
        keySelector: 's1',
        headerFieldNames: DKIM_COVERED_HEADERS.join(':'),
      });
      expect(sinkSendMail).toBeDefined();
      const rendered = (await sinkSendMail!.mock.results[0]?.value) as { message: Buffer };
      const rawWire = rendered.message.toString('utf8');
      const parsed = await simpleParser(rendered.message);

      expect(
        parsed.headerLines.find(({ key }) => key === 'list-unsubscribe')?.line.replace(/\r\n\s+/g, ' '),
      ).toBe(`List-Unsubscribe: <${link}>`);
      expect(parsed.headerLines.find(({ key }) => key === 'list-unsubscribe-post')?.line).toBe(
        'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
      );
      expect(rawWire).toMatch(/DKIM-Signature:/i);
      const dkimBlock = rawWire.split(/\r\n\r\n/)[0] ?? '';
      expect(dkimBlock.toLowerCase()).toContain('list-unsubscribe');
      expect(dkimBlock.toLowerCase()).toContain('list-unsubscribe-post');

      await sender.close();
    } finally {
      await runtime.close();
      resetServerlessRuntimeCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles RFC 8058 one-click POST (including trailing CRLF), HEAD empty body, hashed zero-PII hold count, and outreach queue blocking', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rfc8058-e2e-'));
    vi.stubEnv('EMAIL_UNSUBSCRIBE_ORIGIN', DEFAULT_UNSUBSCRIBE_ORIGIN);
    resetServerlessRuntimeCache();
    const runtime = await createServerlessRuntime(
      {
        EMAIL_ENGINE_DB_URL: join(dir, 'test.db'),
        EMAIL_ENGINE_TMP_DIR: dir,
        EMAIL_ENABLE_SEND: 'true',
        EMAIL_UNSUBSCRIBE_ORIGIN: DEFAULT_UNSUBSCRIBE_ORIGIN,
      },
      silentLogger(),
    );

    const { server } = createHttpServer({
      core: runtime.core,
      logger: silentLogger(),
      apiToken: 'admin-token-for-test-only',
      host: '127.0.0.1',
      port: 0,
    });

    try {
      await once(server, 'listening');
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('expected bound TCP port');
      const localOrigin = `http://127.0.0.1:${addr.port}`;

      const caps = await handleApiRoute(
        runtime.core,
        '/api/v1/system/capabilities',
        'GET',
        new URLSearchParams(),
        {},
      );
      expect(caps.status).toBe(200);
      expect(caps.json).toMatchObject({
        rfc8058_one_click: 1,
        unsubscribe_origin_configured: 1,
      });

      runtime.core.registry.setProviderOptions({
        env: { EMAIL_UNSUBSCRIBE_ORIGIN: DEFAULT_UNSUBSCRIBE_ORIGIN },
        mockSeeds: { empty: { folders: ['INBOX', 'Sent'], messages: [] } },
      });
      await runtime.core.registry.upsert({
        accountId: 'jinhong-sales-01',
        projectId: 'jinhong',
        provider: 'mock',
        email: 'sales01@nb-jhwy.example',
        mockFixture: 'empty',
        dailyLimit: 20,
      });
      await runtime.core.grants.create({
        accountId: 'jinhong-sales-01',
        projectId: 'jinhong',
        name: 'jinhong outreach test grant',
        mailTypes: ['outreach'],
        recipientScope: 'campaign_outreach',
        dailyCap: 10,
        autoSend: true,
        validFrom: new Date(Date.now() - 5_000).toISOString(),
        validUntil: new Date(Date.now() + 3_600_000).toISOString(),
      });

      const firstJob = await runtime.core.jobCreate({
        account_id: 'jinhong-sales-01',
        project_id: 'jinhong',
        mail_type: 'outreach',
        subject: 'Angle valves catalog',
        to: ['Compras@Buyer-Latam.Example'],
        text: 'Hello, attached is our catalog. Reply unsubscribe to opt out.',
        html: '<p>Hello, attached is our catalog.</p><p>Reply unsubscribe to opt out.</p>',
        idempotency_key: 'jinhong-rfc8058-1',
      });
      expect(await runtime.worker.tick()).toBe(1);
      expect((await runtime.core.jobStatus(firstJob.job_id)).status).toBe('SENT');

      const mockProvider = (await runtime.core.registry.providerFor('jinhong-sales-01')) as MockEmailProvider;
      const outbox = mockProvider.getOutbox();
      expect(outbox).toHaveLength(1);
      const link = outbox[0]?.listUnsubscribeUrl ?? '';
      expect(link).toMatch(/^https:\/\/email\.spartina\.tech\/unsubscribe\/[A-Za-z0-9_-]{43}$/);
      expect(outbox[0]?.headers['List-Unsubscribe']).toBe(`<${link}>`);
      expect(outbox[0]?.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');

      const unsubPath = new URL(link).pathname;

      // HEAD must not mutate state and must return an empty body over HTTP
      const headRes = await fetch(localOrigin + unsubPath, { method: 'HEAD' });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('cache-control')).toBe('no-store');
      expect(await headRes.text()).toBe('');
      expect(await isRecipientSuppressed(runtime.core.db, 'jinhong', 'compras@buyer-latam.example')).toBeNull();

      // Queue a follow-up outreach job BEFORE the recipient clicks One-Click Unsubscribe
      const queuedFollowup = await runtime.core.jobCreate({
        account_id: 'jinhong-sales-01',
        project_id: 'jinhong',
        mail_type: 'outreach',
        subject: 'Follow-up on angle valves',
        to: ['compras@buyer-latam.example'],
        text: 'Following up on our catalog. Reply unsubscribe to opt out.',
        idempotency_key: 'jinhong-rfc8058-2',
      });

      // Simulate Gmail / Yahoo MTA one-click POST with trailing CRLF in form body
      const postRes = await fetch(localOrigin + unsubPath, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: 'List-Unsubscribe=One-Click\r\n',
      });
      expect(postRes.status).toBe(200);

      // Idempotent repeat POST via serverless handler
      const repeatRes = await handler(
        new Request(link, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'List-Unsubscribe=One-Click',
        }),
      );
      expect(repeatRes.status).toBe(200);

      // Verify hashed zero-PII storage and listSuppressions().one_click_holds counter
      const metaRows = await runtime.core.db.all(
        "SELECT key, value FROM engine_meta WHERE key LIKE 'list_link:%' OR key LIKE 'list_hold:%'",
      );
      const serialized = JSON.stringify(metaRows);
      expect(serialized.toLowerCase()).not.toContain('buyer-latam.example');
      expect(serialized.toLowerCase()).not.toContain('compras');
      expect(serialized).not.toContain(unsubPath.split('/').at(-1)!);

      const expectedHoldKey = listHoldKey(listIdentity('jinhong', 'Compras@Buyer-Latam.Example'));
      expect(metaRows.some((r) => r.key === expectedHoldKey)).toBe(true);

      const sup = await listSuppressions(runtime.core.db, 'jinhong');
      expect(sup.one_click_holds).toBe(1);
      expect(await isRecipientSuppressed(runtime.core.db, 'jinhong', 'compras@buyer-latam.example')).toBe(
        'list_unsubscribe',
      );
      expect(await isRecipientSuppressed(runtime.core.db, 'ailandao', 'compras@buyer-latam.example')).toBeNull();

      // Queued outreach job fails closed with RECIPIENT_SUPPRESSED before SMTP/provider send
      await runtime.worker.tick();
      expect((await runtime.core.jobStatus(queuedFollowup.job_id)).error_code).toBe('RECIPIENT_SUPPRESSED');
      expect(mockProvider.getOutbox()).toHaveLength(1);

      // Subsequent enqueue attempt is rejected immediately
      await expect(
        runtime.core.jobCreate({
          account_id: 'jinhong-sales-01',
          project_id: 'jinhong',
          mail_type: 'outreach',
          subject: 'Third attempt',
          to: ['compras@buyer-latam.example'],
          text: 'Hello again. Reply unsubscribe to opt out.',
          idempotency_key: 'jinhong-rfc8058-3',
        }),
      ).rejects.toMatchObject({ code: 'RECIPIENT_SUPPRESSED' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.close();
      resetServerlessRuntimeCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never attaches RFC 8058 unsubscribe headers to transactional Spartina Studio order receipts, even for outreach-unsubscribed customers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rfc8058-studio-receipt-'));
    const projectId = 'spartina-studio';
    const accountId = 'spartina-studio-01';
    const customer = 'collector@patron.example';

    vi.stubEnv('EMAIL_UNSUBSCRIBE_ORIGIN', DEFAULT_UNSUBSCRIBE_ORIGIN);
    vi.stubEnv('EMAIL_RFC8058_OUTREACH_HEADERS', 'true');
    vi.stubEnv('EMAIL_SENDER_IDENTITY_BINDING_ENABLED', 'true');
    vi.stubEnv('EMAIL_REQUIRED_PROJECT_SENDERS', JSON.stringify({ [projectId]: 'studio@spartina.tech' }));

    resetServerlessRuntimeCache();
    const runtime = await createServerlessRuntime(
      {
        EMAIL_ENGINE_DB_URL: join(dir, 'test.db'),
        EMAIL_ENGINE_TMP_DIR: dir,
        EMAIL_ENABLE_SEND: 'true',
        EMAIL_UNSUBSCRIBE_ORIGIN: DEFAULT_UNSUBSCRIBE_ORIGIN,
        EMAIL_RFC8058_OUTREACH_HEADERS: 'true',
      },
      silentLogger(),
    );

    try {
      runtime.core.registry.setProviderOptions({
        env: {
          EMAIL_UNSUBSCRIBE_ORIGIN: DEFAULT_UNSUBSCRIBE_ORIGIN,
          EMAIL_RFC8058_OUTREACH_HEADERS: 'true',
        },
        mockSeeds: { empty: { folders: ['INBOX', 'Sent'], messages: [] } },
      });
      await runtime.core.registry.upsert({
        accountId,
        projectId,
        provider: 'mock',
        email: 'studio@spartina.tech',
        mockFixture: 'empty',
        dailyLimit: 25,
      });
      await runtime.core.grants.create({
        accountId,
        projectId,
        name: 'studio transactional receipts',
        mailTypes: ['transactional'],
        recipientExact: [customer],
        recipientDomains: [],
        dailyCap: 15,
        autoSend: true,
        validFrom: new Date(Date.now() - 5_000).toISOString(),
        validUntil: new Date(Date.now() + 3_600_000).toISOString(),
      });

      // Pre-record one-click outreach holds on campaign lists ('studio' and 'spartina_b2b') for this customer
      for (const list of ['studio', 'spartina_b2b']) {
        await runtime.core.db.run(
          'INSERT INTO engine_meta (key, value) VALUES (?, ?)',
          listHoldKey(listIdentity(list, customer)),
          new Date().toISOString(),
        );
      }
      expect(await isRecipientSuppressed(runtime.core.db, 'studio', customer)).toBe('list_unsubscribe');
      expect(await isRecipientSuppressed(runtime.core.db, projectId, customer)).toBeNull();

      // Bind mock provider sender identity and allow studioReceipts preflight to see imap-smtp
      const mockProvider = (await runtime.core.registry.providerFor(accountId)) as MockEmailProvider;
      Object.assign(mockProvider, {
        getSenderIdentity: () => ({
          account_id: accountId,
          project_id: projectId,
          address: 'studio@spartina.tech',
        }),
      });
      const account = await runtime.core.registry.get(accountId);
      vi.spyOn(runtime.core.registry, 'get').mockResolvedValueOnce({ ...account, provider: 'imap-smtp' });

      const orderUrl = 'https://studio.spartina.tech/order/ord_v16_test';
      const receiptBody = {
        key: 'b'.repeat(64),
        to: customer,
        subject: 'Your Spartina Studio Order Receipt',
        text: `SPARTINA STUDIO\nOrder Receipt (Passwordless): ${orderUrl}`,
        html: `<p>Thank you for your order.</p><p><a href="${orderUrl}">View Receipt</a></p>`,
      };

      const res = await studioReceipts(runtime.core, 'POST', receiptPath, receiptBody, (jobId) =>
        runtime.worker.dispatchJob(jobId),
      );
      expect(res.status).toBe(202);
      expect(res.json).toMatchObject({ status: 'SENT' });

      const linkRows = await runtime.core.db.all("SELECT key FROM engine_meta WHERE key LIKE 'list_link:%'");
      expect(linkRows).toHaveLength(0);

      const sentEntries = mockProvider.getOutbox();
      expect(sentEntries).toHaveLength(1);
      expect(sentEntries[0]?.listUnsubscribeUrl).toBeUndefined();
      expect(sentEntries[0]?.headers['List-Unsubscribe']).toBeUndefined();
      expect(sentEntries[0]?.headers['List-Unsubscribe-Post']).toBeUndefined();
      expect(sentEntries[0]?.headers['X-Mailer']).toMatch(/^universal-email-mcp\//);
    } finally {
      await runtime.close();
      resetServerlessRuntimeCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
