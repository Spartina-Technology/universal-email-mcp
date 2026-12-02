import type { EmailStore } from './db.js';
import type { AccountRegistry, RegistryAccountView } from './registry.js';
import type { GrantService } from './grants.js';
import type { JobQueue, JobView, JobPayload } from './jobs.js';
import type { EventService } from './events.js';
import type { InboxSyncService, SyncPassResult } from './sync.js';
import type { ReportService, SnapshotStats } from './reports.js';
import { computeSnapshot } from './reports.js';
import type { DraftStore } from '../core/draft-store.js';
import type { ApprovalService } from '../core/approval.js';
import type { SendPolicy } from '../core/policy.js';
import type { Logger } from '../core/logger.js';
import type { MailAddress, ProviderKind } from '../core/types.js';

/**
 * EngineCore — the shared high-level API used by BOTH the REST server and
 * the MCP tools. It owns the database, registry, grants, job queue and
 * supporting services; the daemon additionally runs the worker/sync/report
 * loops on top of it.
 */

export interface EngineCoreDeps {
  db: EmailStore;
  registry: AccountRegistry;
  grants: GrantService;
  jobs: JobQueue;
  events: EventService;
  sync: InboxSyncService | null;
  reports: ReportService | null;
  drafts: DraftStore;
  approvals: ApprovalService;
  policy: SendPolicy;
  logger: Logger;
}

export interface CreateJobRequest {
  account_id: string;
  project_id?: string;
  mail_type: string;
  subject: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  text?: string;
  html?: string;
  in_reply_to?: string | null;
  references?: string[];
  draft_id?: string;
  approval_token?: string;
  idempotency_key?: string;
  created_by?: string;
}

export class EngineCore {
  readonly db: EmailStore;
  readonly registry: AccountRegistry;
  readonly grants: GrantService;
  readonly jobs: JobQueue;
  readonly events: EventService;
  readonly sync: InboxSyncService | null;
  readonly reports: ReportService | null;
  readonly drafts: DraftStore;
  readonly approvals: ApprovalService;
  readonly policy: SendPolicy;
  readonly logger: Logger;

  constructor(deps: EngineCoreDeps) {
    this.db = deps.db;
    this.registry = deps.registry;
    this.grants = deps.grants;
    this.jobs = deps.jobs;
    this.events = deps.events;
    this.sync = deps.sync;
    this.reports = deps.reports;
    this.drafts = deps.drafts;
    this.approvals = deps.approvals;
    this.policy = deps.policy;
    this.logger = deps.logger;
  }

  // ------------------------------------------------------------------ accounts

  async accountsList(projectId?: string): Promise<Array<Record<string, unknown>>> {
    const accounts = await this.registry.list(projectId);
    return accounts.map((account) => ({
      ...account,
      send_policy: this.policy.status(),
    }));
  }

  async accountHealth(accountId: string): Promise<Record<string, unknown>> {
    const account = await this.registry.get(accountId);
    const health: Record<string, unknown> = { ...account };
    if (account.provider === 'imap-smtp' && account.account_status === 'active') {
      try {
        const provider = await this.registry.providerFor(accountId);
        const folders = await provider.listFolders();
        health.imap_status = 'ok';
        health.folders_seen = folders.length;
        await this.registry.setStatus(accountId, { imapStatus: 'ok' });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        health.imap_status = 'unreachable';
        health.imap_error = message.slice(0, 200);
        await this.registry.setStatus(accountId, { imapStatus: 'unreachable', lastError: message.slice(0, 200) });
      }
    }
    health.quota_remaining = await this.registry.remainingQuota(accountId);
    return health;
  }

  async accountUpsert(input: {
    account_id: string;
    project_id?: string;
    provider: ProviderKind;
    preset?: string | null;
    email: string;
    username?: string | null;
    credential_ref?: string | null;
    imap?: { host: string; port: number; secure: boolean } | null;
    smtp?: { host: string; port: number; secure: boolean } | null;
    mock_fixture?: string | null;
    daily_limit?: number;
    status?: 'active' | 'disabled';
  }): Promise<RegistryAccountView> {
    const view = await this.registry.upsert({
      accountId: input.account_id,
      projectId: input.project_id,
      provider: input.provider,
      preset: input.preset ?? null,
      email: input.email,
      username: input.username ?? null,
      credentialRef: input.credential_ref ?? null,
      imap: input.imap ?? null,
      smtp: input.smtp ?? null,
      mockFixture: input.mock_fixture ?? null,
      dailyLimit: input.daily_limit,
    });
    if (input.status !== undefined) {
      await this.registry.setStatus(input.account_id, { status: input.status });
    }
    await this.events.emit('info', 'account_upserted', input.account_id, `provider=${input.provider} project=${view.project_id}`);
    return await this.registry.get(input.account_id);
  }

  async accountSetStatus(accountId: string, status: 'active' | 'disabled'): Promise<RegistryAccountView> {
    await this.registry.setStatus(accountId, { status });
    await this.events.emit('info', 'account_status_changed', accountId, status);
    return await this.registry.get(accountId);
  }

  // ---------------------------------------------------------------------- jobs

  async jobCreate(request: CreateJobRequest): Promise<JobView> {
    const account = await this.registry.get(request.account_id);
    if (account.account_status !== 'active') {
      throw new Error(`ACCOUNT_DISABLED:${account.account_id}`);
    }
    const payload: JobPayload = {
      mail_type: request.mail_type,
      subject: request.subject,
      to: request.to,
      ...(request.cc === undefined ? {} : { cc: request.cc }),
      ...(request.bcc === undefined ? {} : { bcc: request.bcc }),
      ...(request.text === undefined ? {} : { text: request.text }),
      ...(request.html === undefined ? {} : { html: request.html }),
      in_reply_to: request.in_reply_to ?? null,
      ...(request.references === undefined ? {} : { references: request.references }),
      ...(request.draft_id === undefined ? {} : { draft_id: request.draft_id }),
    };
    // Honest pre-flight authorization check so the caller gets immediate
    // feedback; final enforcement happens at claim time in the worker.
    if (request.approval_token === undefined && request.draft_id === undefined) {
      const check = await this.grants.checkAuthorization({
        accountId: request.account_id,
        recipients: request.to,
        mailType: request.mail_type,
        requireAutoSend: true,
      });
      if (!check.ok) {
        throw new Error(`JOB_NOT_AUTHORIZED:${check.reason}`);
      }
    }
    return await this.jobs.create({
      projectId: request.project_id ?? account.project_id,
      accountId: request.account_id,
      jobType: 'send',
      payload,
      ...(request.idempotency_key === undefined ? {} : { idempotencyKey: request.idempotency_key }),
      ...(request.approval_token === undefined ? {} : { approvalToken: request.approval_token }),
      createdBy: request.created_by ?? 'api',
    });
  }

  async jobStatus(jobId: string): Promise<JobView> {
    return await this.jobs.get(jobId);
  }

  async jobCancel(jobId: string, reason: string): Promise<JobView> {
    const view = await this.jobs.cancel(jobId, reason);
    await this.events.emit('info', 'job_cancelled', jobId, reason.slice(0, 200));
    return view;
  }

  async jobSubmitDraft(input: {
    account_id: string;
    draft_id: string;
    approval_token: string;
    mail_type?: string;
    idempotency_key?: string;
    project_id?: string;
  }): Promise<JobView> {
    const draft = await this.drafts.get(input.account_id, input.draft_id);
    if (draft.status === 'sent') {
      throw new Error('DRAFT_ALREADY_SENT');
    }
    return await this.jobs.create({
      projectId: input.project_id ?? (await this.registry.get(input.account_id)).project_id,
      accountId: input.account_id,
      jobType: 'send',
      payload: {
        mail_type: input.mail_type ?? 'manual',
        subject: draft.subject,
        to: draft.to.map((address: MailAddress) => address.address),
        cc: draft.cc.map((address: MailAddress) => address.address),
        bcc: draft.bcc.map((address: MailAddress) => address.address),
        draft_id: draft.id,
        in_reply_to: draft.inReplyTo,
        references: draft.references,
      },
      idempotencyKey: input.idempotency_key,
      approvalToken: input.approval_token,
      createdBy: 'approval-cli',
    });
  }

  // -------------------------------------------------------------------- inbox

  async inboxSync(projectId?: string): Promise<SyncPassResult[]> {
    if (this.sync === null) {
      throw new Error('SYNC_NOT_AVAILABLE');
    }
    const accounts = projectId === undefined ? await this.registry.list() : await this.registry.list(projectId);
    const results: SyncPassResult[] = [];
    for (const account of accounts) {
      results.push(await this.sync.syncAccount(account));
    }
    return results;
  }

  async messagesList(options: {
    account_id?: string;
    project_id?: string;
    direction?: 'inbound' | 'outbound';
    classification?: string;
    limit?: number;
    since?: string;
  }): Promise<Array<Record<string, unknown>>> {
    const conditions: string[] = [];
    const params: import('./db.js').SqlParam[] = [];
    if (options.account_id !== undefined) {
      conditions.push('account_id = ?');
      params.push(options.account_id);
    }
    if (options.project_id !== undefined) {
      conditions.push('project_id = ?');
      params.push(options.project_id);
    }
    if (options.direction !== undefined) {
      conditions.push('direction = ?');
      params.push(options.direction);
    }
    if (options.classification !== undefined) {
      conditions.push('classification = ?');
      params.push(options.classification);
    }
    if (options.since !== undefined) {
      conditions.push('created_at >= ?');
      params.push(options.since);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await this.db.all(
      `SELECT message_pk, account_id, project_id, direction, folder, subject, from_addr, to_addrs,
         date, snippet, classification, classification_confidence, is_bounce, thread_id,
         message_id_header, in_reply_to, provider_message_id, has_attachments, created_at
       FROM messages ${where} ORDER BY created_at DESC LIMIT ?`,
      ...params,
      Math.min(options.limit ?? 50, 200),
    );
    return rows;
  }

  async messageGet(messagePk: string): Promise<Record<string, unknown> | null> {
    return await this.db.get('SELECT * FROM messages WHERE message_pk = ?', messagePk) ?? null;
  }

  async pendingItems(status: 'open' | 'resolved' | 'all' = 'open', limit = 100): Promise<Array<Record<string, unknown>>> {
    if (status === 'all') {
      return await this.db.all('SELECT * FROM pending_items ORDER BY created_at DESC LIMIT ?', Math.min(limit, 200));
    }
    return await this.db.all('SELECT * FROM pending_items WHERE status = ? ORDER BY created_at DESC LIMIT ?', status, Math.min(limit, 200));
  }

  // ------------------------------------------------------------------ reports

  async systemHealth(): Promise<SnapshotStats & { policy: ReturnType<SendPolicy['status']> }> {
    // For daemon mode, startedAt comes from the ReportService loop.
    // In stdio mode, use the earliest open engine_run (or process start).
    const openRun = await this.db.get('SELECT started_at FROM engine_runs WHERE stopped_at IS NULL ORDER BY run_id DESC LIMIT 1');
    const startedAt = openRun === undefined
      ? process.uptime() > 0 ? Date.now() - Math.round(process.uptime() * 1000) : Date.now()
      : Date.parse(String(openRun.started_at));
    const workerBeat = await this.db.get(`SELECT ts, pid FROM heartbeats WHERE role = 'worker'`);
    const workerAlive = workerBeat !== undefined && Date.now() - Date.parse(String(workerBeat.ts)) < 120_000;
    const stats = await computeSnapshot({ db: this.db, registry: this.registry, events: this.events, startedAt });
    return { ...stats, workerAlive, policy: this.policy.status() };
  }
}
