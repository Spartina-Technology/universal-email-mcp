import type { EmailStore } from './db.js';
import type { EventService } from './events.js';
import type { AccountRegistry } from './registry.js';
import type { JobQueue, ClaimedJob } from './jobs.js';
import { RETRYABLE_ERROR_CODES, resolveStaleDeferredMs } from './jobs.js';
import { nowIso } from './ids.js';
import { assertOutreachUnsubscribe, isRecipientSuppressed } from './safety.js';
import { personalizeOptOut } from './one-click.js';
import type { ApprovalService } from '../core/approval.js';
import type { DraftStore } from '../core/draft-store.js';
import { isEmailMcpError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import type { SendPolicy } from '../core/policy.js';
import type { OutgoingMessage, ResolvedAccountConfig, SendReceipt } from '../core/types.js';
import type { SendBudget } from './send-budget.js';
import { consumeApprovalByHashFromDb } from './db-approvals.js';
import { projectSenderRequirement, sameSender } from '../core/sender-identity.js';

/**
 * Engine worker — the ONLY component that performs SMTP sends.
 *
 * Runs as an independent loop inside the engine daemon. It survives Agent
 * exits because it lives in the daemon process, not in any MCP session.
 *
 * Backoff: retryable failures are deferred with exponential backoff
 * (base * 2^attempt, capped). Non-retryable failures (auth, rejected
 * recipient, policy) fail immediately. Uncertain outcomes (timeout after
 * the SMTP conversation may have accepted the message) are marked UNKNOWN
 * and never retried automatically — a human reconciles via the mailbox.
 */

export interface WorkerOptions {
  pollIntervalMs: number;
  backoffBaseMs: number;
  backoffCapMs: number;
  staleSendingRecoveryMs: number;
  staleDeferredAfterMs?: number;
}

export interface DrainJobsOptions {
  limit?: number;
  staleDeferredMs?: number;
  expireOnly?: boolean;
  deadlineMs?: number;
  now?: Date;
}

export interface DrainJobsResult {
  processed: number;
  expired_deferred: number;
  expired_job_ids: string[];
  stale_sending_recovered: number;
  remaining_deferred: number;
  remaining_pending: number;
  skipped_inflight?: boolean;
}

interface SendOutcome {
  kind: 'sent' | 'deferred' | 'failed' | 'unknown';
  providerMessageId?: string | null;
  errorCode?: string;
  message?: string;
  nextAttemptAt?: string;
}

export class EngineWorker {
  private readonly db: EmailStore;
  private readonly jobs: JobQueue;
  private readonly registry: AccountRegistry;
  private readonly drafts: DraftStore;
  private readonly approvals: ApprovalService;
  private readonly policy: SendPolicy;
  private readonly budget: SendBudget | null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly events: EventService;
  private readonly logger: Logger;
  private readonly options: WorkerOptions;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private inflight = false;

  constructor(deps: {
    db: EmailStore;
    jobs: JobQueue;
    registry: AccountRegistry;
    drafts: DraftStore;
    approvals: ApprovalService;
    policy: SendPolicy;
    budget?: SendBudget | null;
    env?: NodeJS.ProcessEnv;
    events: EventService;
    logger: Logger;
    options: WorkerOptions;
  }) {
    this.db = deps.db;
    this.jobs = deps.jobs;
    this.registry = deps.registry;
    this.drafts = deps.drafts;
    this.approvals = deps.approvals;
    this.policy = deps.policy;
    this.budget = deps.budget ?? null;
    this.env = deps.env ?? process.env;
    this.events = deps.events;
    this.logger = deps.logger;
    this.options = deps.options;
  }

  start(): void {
    this.running = true;
    const tick = async (): Promise<void> => {
      if (!this.running) {
        return;
      }
      try {
        await this.tick();
      } catch (error) {
        this.logger.error('worker_tick_error', { error });
        await this.events.emit('warn', 'worker_tick_error', null, String(error).slice(0, 400));
      }
      this.timer = setTimeout(tick, this.options.pollIntervalMs);
    };
    void tick();
    this.logger.info('worker_started', { poll_interval_ms: this.options.pollIntervalMs });
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  async heartbeat(): Promise<void> {
    await this.db.run(
      `INSERT INTO heartbeats (role, ts, pid) VALUES ('worker', ?, ?)
       ON CONFLICT(role) DO UPDATE SET ts = excluded.ts, pid = excluded.pid`,
      nowIso(),
      process.pid,
    );
  }

  private staleDeferredAfterMs(): number {
    return this.options.staleDeferredAfterMs ?? resolveStaleDeferredMs(this.env);
  }

  async tick(): Promise<number> {
    // Check and reserve inflight synchronously before any await to prevent TOCTOU races.
    if (this.inflight) {
      return 0;
    }
    this.inflight = true;
    try {
      await this.registry.rollDailyCountersIfNeeded();
      const recovered = await this.jobs.recoverStaleSending(this.options.staleSendingRecoveryMs);
      if (recovered > 0) {
        this.logger.warn('stale_sending_recovered', { jobs: recovered });
        await this.events.emit('warn', 'stale_sending_recovered', null, `reset ${recovered} stale SENDING job(s)`);
      }
      if (typeof this.jobs.expireStaleDeferred === 'function') {
        const staleDeferred = await this.jobs.expireStaleDeferred(this.staleDeferredAfterMs());
        if (staleDeferred.expired > 0) {
          this.logger.warn('stale_deferred_expired', { jobs: staleDeferred.expired });
          await this.events.emit(
            'warn',
            'stale_deferred_expired',
            null,
            `expired ${staleDeferred.expired} stale/exhausted DEFERRED job(s)`,
          );
        }
      }
      const claimed = await this.jobs.claimNext(new Date());
      if (claimed === null) {
        await this.heartbeat();
        return 0;
      }
      await this.executeJob(claimed);
      await this.heartbeat();
      return 1;
    } finally {
      this.inflight = false;
    }
  }

  /**
   * Bounded drain of due QUEUED/APPROVED/DEFERRED jobs plus stale/exhausted
   * DEFERRED cleanup. Used by POST /api/v1/jobs/drain and serverless cron so
   * deferred jobs (e.g. RATE_LIMITED) either execute once due or expire safely
   * instead of remaining orphaned forever when no daemon loop is running.
   */
  async drainDueJobs(options: DrainJobsOptions = {}): Promise<DrainJobsResult> {
    const now = options.now ?? new Date();
    const boundedLimit = Math.min(Math.max(Math.trunc(options.limit ?? 10), 1), 25);
    const ttlMs = options.staleDeferredMs ?? this.staleDeferredAfterMs();
    if (this.inflight) {
      const counts = await this.remainingQueueCounts();
      return {
        processed: 0,
        expired_deferred: 0,
        expired_job_ids: [],
        stale_sending_recovered: 0,
        remaining_deferred: counts.deferred,
        remaining_pending: counts.pending,
        skipped_inflight: true,
      };
    }
    this.inflight = true;
    try {
      await this.registry.rollDailyCountersIfNeeded(now);
      const staleSendingRecovered = await this.jobs.recoverStaleSending(this.options.staleSendingRecoveryMs);
      if (staleSendingRecovered > 0) {
        this.logger.warn('stale_sending_recovered', { jobs: staleSendingRecovered });
        await this.events.emit('warn', 'stale_sending_recovered', null, `reset ${staleSendingRecovered} stale SENDING job(s)`);
      }
      const staleDeferred =
        typeof this.jobs.expireStaleDeferred === 'function'
          ? await this.jobs.expireStaleDeferred(ttlMs, now)
          : { expired: 0, jobIds: [] };
      if (staleDeferred.expired > 0) {
        this.logger.warn('stale_deferred_expired', { jobs: staleDeferred.expired });
        await this.events.emit(
          'warn',
          'stale_deferred_expired',
          null,
          `expired ${staleDeferred.expired} stale/exhausted DEFERRED job(s)`,
        );
      }
      let processed = 0;
      if (options.expireOnly !== true) {
        while (processed < boundedLimit) {
          if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
            break;
          }
          const claimed = await this.jobs.claimNext(now);
          if (claimed === null) {
            break;
          }
          await this.executeJob(claimed);
          processed += 1;
        }
      }
      await this.heartbeat();
      const counts = await this.remainingQueueCounts();
      return {
        processed,
        expired_deferred: staleDeferred.expired,
        expired_job_ids: staleDeferred.jobIds,
        stale_sending_recovered: staleSendingRecovered,
        remaining_deferred: counts.deferred,
        remaining_pending: counts.pending,
      };
    } finally {
      this.inflight = false;
    }
  }

  private async remainingQueueCounts(): Promise<{ deferred: number; pending: number }> {
    const deferredRow = await this.db.get(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'DEFERRED'`);
    const pendingRow = await this.db.get(
      `SELECT COUNT(*) AS n FROM jobs WHERE status IN ('QUEUED','APPROVED','SENDING','DEFERRED')`,
    );
    return {
      deferred: Number(deferredRow?.n ?? 0),
      pending: Number(pendingRow?.n ?? 0),
    };
  }

  /**
   * Dispatch one specific authorized job immediately if due and claimable.
   * Safe for idempotent calls: already-SENT/FAILED/UNKNOWN/SENDING or
   * unauthorized jobs return false without side effects.
   */
  async dispatchJob(jobId: string): Promise<boolean> {
    if (this.inflight) {
      return false;
    }
    this.inflight = true;
    try {
      await this.registry.rollDailyCountersIfNeeded();
      const claimed = await this.jobs.claimById(jobId, new Date());
      if (claimed === null) {
        return false;
      }
      await this.executeJob(claimed);
      await this.heartbeat();
      return true;
    } finally {
      this.inflight = false;
    }
  }

  private async executeJob(job: ClaimedJob): Promise<void> {
    this.logger.info('job_claimed', { job_id: job.jobId, account_id: job.accountId, attempt: job.attempts });
    let outcome: SendOutcome;
    try {
      outcome = await this.sendWithProvider(job);
    } catch (error) {
      outcome = classifyError(error, job.attempts, this.options);
    }
    switch (outcome.kind) {
      case 'sent': {
        await this.jobs.markSent(job.jobId, outcome.providerMessageId ?? null, nowIso());
        // V0.4.4: mark the draft sent so replay protection (DRAFT_ALREADY_SENT)
        // holds even if the approval ledger row is consumed separately.
        if (job.draftId !== null) {
          try {
            await this.drafts.markSent(job.accountId, job.draftId, {
              providerMessageId: outcome.providerMessageId ?? null,
              accepted: [],
              rejected: [],
              response: '250 OK (engine send)',
              partial: false,
              sentAt: nowIso(),
            });
          } catch (markError) {
            // A draft already marked sent by a concurrent path is fine; anything
            // else is logged but must not fail the completed SMTP send.
            this.logger.warn('draft_mark_sent_failed', { job_id: job.jobId, error: String(markError).slice(0, 200) });
          }
        }
        await this.registry.recordSendSuccess(job.accountId);
        await this.recordOutboundMessage(job, outcome.providerMessageId ?? null);
        this.logger.info('job_sent', {
          job_id: job.jobId,
          account_id: job.accountId,
          provider_message_id: outcome.providerMessageId ?? null,
        });
        await this.events.emit('info', 'job_sent', job.jobId, `sent via ${job.accountId}`);
        break;
      }
      case 'deferred': {
        await this.jobs.markDeferred(job.jobId, outcome.errorCode ?? 'UNKNOWN_ERROR', outcome.message ?? '', outcome.nextAttemptAt ?? nowIso());
        await this.registry.recordSendFailure(job.accountId, outcome.errorCode ?? 'UNKNOWN_ERROR', outcome.message ?? '');
        this.logger.warn('job_deferred', {
          job_id: job.jobId,
          attempt: job.attempts,
          error_code: outcome.errorCode,
          next_attempt_at: outcome.nextAttemptAt,
        });
        await this.events.emit('warn', 'job_deferred', job.jobId, `${outcome.errorCode}: ${(outcome.message ?? '').slice(0, 200)}`);
        break;
      }
      case 'failed': {
        await this.jobs.markFailed(job.jobId, outcome.errorCode ?? 'UNKNOWN_ERROR', outcome.message ?? '');
        await this.registry.recordSendFailure(job.accountId, outcome.errorCode ?? 'UNKNOWN_ERROR', outcome.message ?? '');
        this.logger.error('job_failed', { job_id: job.jobId, error_code: outcome.errorCode });
        await this.events.emit('error', 'job_failed', job.jobId, `${outcome.errorCode}: ${(outcome.message ?? '').slice(0, 300)}`);
        break;
      }
      case 'unknown': {
        await this.jobs.markUnknown(job.jobId, outcome.message ?? '');
        await this.registry.recordSendFailure(job.accountId, 'RESULT_UNKNOWN', outcome.message ?? '');
        this.logger.error('job_unknown', { job_id: job.jobId });
        await this.events.emit('error', 'job_result_unknown', job.jobId, 'SMTP result could not be determined; NO automatic resend. Reconcile in mailbox.');
        break;
      }
    }
  }

  private async sendWithProvider(job: ClaimedJob): Promise<SendOutcome> {
    const expected = projectSenderRequirement(this.env, job.accountId, job.projectId, job.payload.expected_sender);
    const provider = await this.registry.providerFor(job.accountId);
    let senderConfig: ResolvedAccountConfig | undefined;
    if (expected !== undefined) {
      senderConfig = await this.registry.resolvedConfigFor(job.accountId);
      if (expected?.account_id !== job.accountId || expected.project_id !== job.projectId
        || !sameSender(expected, { account_id: senderConfig.id, project_id: senderConfig.projectId, address: senderConfig.email })
        || !sameSender(expected, provider.getSenderIdentity?.())) {
        return { kind: 'failed', errorCode: 'SENDER_IDENTITY_MISMATCH', message: 'Approved sender no longer matches the sending account' };
      }
    }
    if (!provider.capabilities().send) {
      return { kind: 'failed', errorCode: 'CAPABILITY_UNSUPPORTED', message: 'account provider cannot send' };
    }
    const weeklyRemaining = typeof this.registry.remainingWeeklyQuota === 'function'
      ? await this.registry.remainingWeeklyQuota(job.accountId)
      : null;
    if (weeklyRemaining !== null && weeklyRemaining <= 0) {
      return this.defer(job, 'WEEKLY_LIMIT_REACHED', 'account rolling 7-day send limit reached');
    }
    const remaining = await this.registry.remainingQuota(job.accountId);
    if (remaining <= 0) {
      return this.defer(job, 'DAILY_LIMIT_REACHED', 'account daily send limit reached');
    }
    // V0.6 P2: per-account gate — disabled accounts and accounts in provider
    // cooldown refuse to send while sibling accounts keep operating.
    try {
      await this.registry.assertSendable(job.accountId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isEmailMcpError(error) && error.code === 'ACCOUNT_COOLDOWN') {
        // Cooldowns are temporary: re-queue for exactly the cooldown expiry so
        // no attempt is wasted probing a restricted account.
        const match = /until (\S+)/.exec(message);
        const cooldownIso = match?.[1];
        const nextAttemptAt = cooldownIso !== undefined && !Number.isNaN(Date.parse(cooldownIso))
          ? new Date(cooldownIso).toISOString()
          : new Date(Date.now() + 15 * 60_000).toISOString();
        return { kind: 'deferred', errorCode: 'ACCOUNT_COOLDOWN', message, nextAttemptAt };
      }
      return { kind: 'failed', errorCode: isEmailMcpError(error) ? error.code : 'ACCOUNT_NOT_SENDABLE', message };
    }
    // Policy gates still apply (global EMAIL_ENABLE_SEND, recipient allowlist).
    // V0.4.4 P1-02: the temporary authorization expiry is a hard gate on the
    // SMTP boundary too — a lapsed test window can never dispatch a job.
    senderConfig ??= await this.registry.resolvedConfigFor(job.accountId);
    this.policy.assertSendEnabled(senderConfig);
    if (senderConfig.projectId !== undefined && senderConfig.projectId !== job.projectId) {
      return { kind: 'failed', errorCode: 'SENDER_IDENTITY_MISMATCH', message: 'Account no longer belongs to this project' };
    }
    this.budget?.assertWithinAuthorizationWindow();
    // V0.4.4 P1-01: the allowlist check must cover EVERY envelope recipient —
    // cc and bcc included — not just the primary To list.
    this.policy.assertRecipients([
      ...job.payload.to,
      ...(job.payload.cc ?? []),
      ...(job.payload.bcc ?? []),
    ]);

    let outgoing: OutgoingMessage;
    if (job.draftId !== null) {
      const draft = await this.drafts.get(job.accountId, job.draftId);
      if (draft.status === 'sent') {
        return { kind: 'failed', errorCode: 'DRAFT_ALREADY_SENT', message: 'draft already sent' };
      }
      outgoing = {
        to: draft.to,
        cc: draft.cc,
        bcc: draft.bcc,
        subject: draft.subject,
        text: draft.text,
        html: draft.html,
        inReplyTo: draft.inReplyTo,
        references: draft.references,
        ...(draft.attachments === undefined ? {} : { attachments: draft.attachments }),
      };
      // Consume the human approval token bound to this draft. V0.4.4: when
      // the configured approval service is a different backend (daemon file
      // ledger) and the token was registered in the shared DB ledger by
      // jobSubmitDraft (stateless engine HMAC), fall back to the DB ledger.
      if (job.approvalTokenHash !== null) {
        try {
          await this.approvals.consumeByHash({
            accountId: job.accountId,
            draftId: job.draftId,
            contentHash: draft.contentHash,
            tokenHash: job.approvalTokenHash,
          });
        } catch (error) {
          if (isEmailMcpError(error) && error.code === 'APPROVAL_INVALID') {
            await consumeApprovalByHashFromDb(this.db, {
              accountId: job.accountId,
              draftId: job.draftId,
              contentHash: draft.contentHash,
              tokenHash: job.approvalTokenHash,
            });
          } else {
            throw error;
          }
        }
      } else {
        return { kind: 'failed', errorCode: 'APPROVAL_REQUIRED', message: 'draft send requires an approval token' };
      }
    } else {
      outgoing = {
        to: job.payload.to.map((address) => ({ address })),
        cc: (job.payload.cc ?? []).map((address) => ({ address })),
        bcc: (job.payload.bcc ?? []).map((address) => ({ address })),
        subject: job.payload.subject,
        text: job.payload.text ?? null,
        html: job.payload.html ?? null,
        inReplyTo: job.payload.in_reply_to ?? null,
        references: job.payload.references ?? [],
      };
    }
    try {
      assertOutreachUnsubscribe(job.payload.mail_type, outgoing.text, outgoing.html);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { kind: 'failed', errorCode: 'UNSUBSCRIBE_LINE_REQUIRED', message: msg };
    }
    for (const addr of [
      ...outgoing.to.map((address) => address.address),
      ...outgoing.cc.map((address) => address.address),
      ...outgoing.bcc.map((address) => address.address),
    ]) {
      const heldReason = await isRecipientSuppressed(this.db, job.projectId, addr);
      if (heldReason !== null) {
        return {
          kind: 'failed',
          errorCode: 'RECIPIENT_SUPPRESSED',
          message: `Recipient is on suppression hold (${heldReason})`,
        };
      }
    }
    try {
      outgoing = await personalizeOptOut(this.db, job, outgoing, this.env);
    } catch (error) {
      if (isEmailMcpError(error) && (error.code === 'INVALID_ARGUMENT'
        || error.code === 'SIZE_LIMIT_EXCEEDED' || error.code === 'HEADER_INJECTION_BLOCKED')) {
        return { kind: 'failed', errorCode: error.code, message: error.message };
      }
      return { kind: 'failed', errorCode: 'UNSUBSCRIBE_UNAVAILABLE', message: 'Could not bind the list preference link before submission' };
    }
    this.policy.consumeRateLimit(job.accountId);
    // V0.4.4 P1-02: atomically consume the durable submission budget BEFORE
    // talking to SMTP. Retries re-enter sendWithProvider, so every actual
    // submission counts toward the limit and cannot exceed it under
    // concurrency (transactional counter in the database). V0.6: the sending
    // account's email domain also consumes the shared-domain daily bucket so
    // the five jinhong accounts can never jointly exceed the provider cap.
    await this.budget?.consumeSubmission(this.db, {
      jobId: job.jobId,
      accountId: job.accountId,
      attempt: job.attempts,
      subject: outgoing.subject,
      senderDomain: await this.senderDomainFor(job.accountId),
      recipients: [
        ...outgoing.to.map((address) => address.address),
        ...outgoing.cc.map((address) => address.address),
        ...outgoing.bcc.map((address) => address.address),
      ],
    });
    const receipt: SendReceipt = await provider.send(outgoing);
    return {
      kind: 'sent',
      providerMessageId: receipt.providerMessageId,
    };
  }

  /** Domain of the sending account's email (cached) for the V0.6 domain budget. */
  private readonly senderDomains = new Map<string, string>();
  private async senderDomainFor(accountId: string): Promise<string | undefined> {
    const cached = this.senderDomains.get(accountId);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const account = await this.registry.get(accountId);
      const domain = account.email.split('@')[1]?.toLowerCase().trim();
      if (domain !== undefined && domain.length > 0) {
        this.senderDomains.set(accountId, domain);
        return domain;
      }
    } catch {
      // account lookup failure is handled by assertSendable; budget simply skips
    }
    return undefined;
  }

  private defer(job: ClaimedJob, errorCode: string, message: string): SendOutcome {    if (job.attempts >= job.maxAttempts) {
      return { kind: 'failed', errorCode, message };
    }
    const backoff = Math.min(this.options.backoffBaseMs * 2 ** job.attempts, this.options.backoffCapMs);
    return {
      kind: 'deferred',
      errorCode,
      message,
      nextAttemptAt: new Date(Date.now() + backoff).toISOString(),
    };
  }

  private async recordOutboundMessage(job: ClaimedJob, providerMessageId: string | null): Promise<void> {
    const now = nowIso();
    const pk = `out:${job.jobId}`;
    await this.db.run(
      `INSERT INTO messages (message_pk, account_id, project_id, direction, folder,
         subject, from_addr, to_addrs, cc_addrs, date, snippet, body_text, message_id_header,
         dedupe_hash, provider_message_id, created_at)
       VALUES (?, ?, ?, 'outbound', 'SENT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      pk,
      job.accountId,
      job.projectId,
      job.payload.subject,
      job.accountId,
      JSON.stringify(job.payload.to),
      JSON.stringify(job.payload.cc ?? []),
      now,
      (job.payload.text ?? '').slice(0, 200),
      job.payload.text ?? null,
      job.payload.in_reply_to ?? null,
      `outbound:${job.jobId}`,
      providerMessageId,
      now,
    );
  }
}

export function classifyError(error: unknown, attempts: number, options: WorkerOptions): SendOutcome {
  const message = error instanceof Error ? error.message : String(error);
  let code = 'UNKNOWN_ERROR';
  if (isEmailMcpError(error)) {
    code = error.code;
    if (code === 'TIMEOUT' && /after DATA|accepted|250/i.test(message)) {
      return { kind: 'unknown', message };
    }
    if (error.retryable || RETRYABLE_ERROR_CODES.has(code)) {
      if (attempts >= 5) {
        return { kind: 'failed', errorCode: code, message };
      }
      const backoff = Math.min(options.backoffBaseMs * 2 ** attempts, options.backoffCapMs);
      return { kind: 'deferred', errorCode: code, message, nextAttemptAt: new Date(Date.now() + backoff).toISOString() };
    }
    return { kind: 'failed', errorCode: code, message };
  }
  if (typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code: unknown }).code === 'string') {
    code = (error as { code: string }).code;
  }
  const isRetryable = RETRYABLE_ERROR_CODES.has(code) || /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|socket/i.test(message);
  if (!isRetryable) {
    return { kind: 'failed', errorCode: code, message };
  }
  if (attempts >= 5) {
    return { kind: 'failed', errorCode: code, message };
  }
  const backoff = Math.min(options.backoffBaseMs * 2 ** attempts, options.backoffCapMs);
  return {
    kind: 'deferred',
    errorCode: code,
    message,
    nextAttemptAt: new Date(Date.now() + backoff).toISOString(),
  };
}
