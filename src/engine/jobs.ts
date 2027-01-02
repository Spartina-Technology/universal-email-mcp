import { createHash } from 'node:crypto';

import type { EmailStore } from './db.js';
import type { GrantService } from './grants.js';
import { generateId, nowIso } from './ids.js';
import { EmailMcpError } from '../core/errors.js';
import { sameSender, type ExpectedSender } from '../core/sender-identity.js';

/**
 * Persistent email job queue.
 *
 * States: QUEUED / APPROVED / SENDING / SENT / FAILED / DEFERRED /
 * CANCELLED / UNKNOWN.
 *
 * - QUEUED: accepted, waiting for authorization (grant check at claim time).
 * - APPROVED: authorized (via grant or approval token), waiting to send.
 * - SENDING: in-flight (crash recovery resets stale SENDING rows to APPROVED).
 * - SENT: provider accepted; provider_message_id persisted.
 * - DEFERRED: retryable failure; exponential backoff via next_attempt_at.
 * - FAILED: permanent failure after max_attempts or non-retryable error.
 * - UNKNOWN: SMTP result could not be determined — the engine NEVER retries
 *   these blindly; a human must reconcile (check the mailbox).
 * - CANCELLED: cancelled before sending.
 */

export type JobStatus =
  | 'QUEUED'
  | 'APPROVED'
  | 'SENDING'
  | 'SENT'
  | 'FAILED'
  | 'DEFERRED'
  | 'CANCELLED'
  | 'UNKNOWN';

export type JobType = 'send' | 'reply';

export interface JobPayload {
  mail_type: string;
  expected_sender?: ExpectedSender;
  subject: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  text?: string;
  html?: string;
  in_reply_to?: string | null;
  references?: string[];
  /** Set when the job was created from an existing local draft. */
  draft_id?: string;
}

export interface CreateJobInput {
  projectId: string;
  accountId: string;
  jobType: JobType;
  payload: JobPayload;
  idempotencyKey?: string;
  /** Raw approval token (from the human approve CLI); stored hashed only. */
  approvalToken?: string;
  grantId?: string;
  createdBy?: string;
  maxAttempts?: number;
}

export interface JobView {
  job_id: string;
  project_id: string;
  account_id: string;
  job_type: string;
  status: JobStatus;
  payload: JobPayload;
  grant_id: string | null;
  draft_id: string | null;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  error_code: string | null;
  provider_message_id: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
}

export interface ClaimedJob {
  jobId: string;
  accountId: string;
  projectId: string;
  jobType: string;
  payload: JobPayload;
  attempts: number;
  maxAttempts: number;
  approvalTokenHash: string | null;
  grantId: string | null;
  draftId: string | null;
}

export const CLAIM_SCAN_LIMIT = 50;
/** Default TTL past next_attempt_at after which an undrained DEFERRED job expires to FAILED. */
export const DEFAULT_STALE_DEFERRED_MS = 2 * 60 * 60_000;
const MIN_STALE_DEFERRED_MS = 60_000;

export function resolveStaleDeferredMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.EMAIL_STALE_DEFERRED_MS;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_STALE_DEFERRED_MS;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_STALE_DEFERRED_MS) {
    return DEFAULT_STALE_DEFERRED_MS;
  }
  return parsed;
}

export interface ExpireDeferredResult {
  expired: number;
  jobIds: string[];
}

export const RETRYABLE_ERROR_CODES = new Set([
  'CONNECTION_FAILED',
  'TIMEOUT',
  'IMAP_UNAVAILABLE',
  'SMTP_TEMPORARY',
]);

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class JobQueue {
  private readonly db: EmailStore;
  private readonly grants: GrantService;

  constructor(db: EmailStore, grants: GrantService) {
    this.db = db;
    this.grants = grants;
  }

  async create(input: CreateJobInput): Promise<JobView> {
    if (input.idempotencyKey !== undefined) {
      const existing = await this.db.get(
        'SELECT job_id FROM jobs WHERE idempotency_key = ?',
        input.idempotencyKey,
      );
      if (existing !== undefined) {
        return await this.reuseIdempotentJob(String(existing.job_id), input);
      }
    }
    const jobId = generateId('job');
    const now = nowIso();
    // draft_id lives BOTH in the payload and the dedicated column: the worker
    // reads the column (ClaimedJob.draftId) to load the draft + consume its
    // approval token. Omitting it here silently broke every draft send.
    const draftId = typeof input.payload.draft_id === 'string' ? input.payload.draft_id : null;
    const inserted = await this.db.run(
      `INSERT INTO jobs (job_id, project_id, account_id, job_type, status, payload,
         draft_id, idempotency_key, approval_token_hash, grant_id, max_attempts, next_attempt_at,
         created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      jobId,
      input.projectId,
      input.accountId,
      input.jobType,
      JSON.stringify(input.payload),
      draftId,
      input.idempotencyKey ?? null,
      input.approvalToken === undefined ? null : hashToken(input.approvalToken),
      input.grantId ?? null,
      input.maxAttempts ?? 5,
      now,
      input.createdBy ?? 'api',
      now,
      now,
    );
    if (input.idempotencyKey !== undefined && inserted.affected === 0) {
      // A concurrent caller inserted this key after our initial lookup.
      const winner = await this.db.get(
        'SELECT job_id FROM jobs WHERE idempotency_key = ?',
        input.idempotencyKey,
      );
      if (winner !== undefined) return await this.reuseIdempotentJob(String(winner.job_id), input);
      throw new Error('JOB_IDEMPOTENCY_CONFLICT');
    }
    return await this.get(jobId);
  }

  private async reuseIdempotentJob(jobId: string, input: CreateJobInput): Promise<JobView> {
    const job = await this.get(jobId);
    const prior = job.payload.expected_sender;
    const incoming = input.payload.expected_sender;
    // Enforce the same scope after the initial lookup and after an insert race.
    // Never downgrade the expectation or expose another account's job.
    if (job.account_id !== input.accountId || job.project_id !== input.projectId
      || ((prior !== undefined || incoming !== undefined) && !sameSender(prior, incoming))) {
      throw new EmailMcpError('SENDER_IDENTITY_MISMATCH', 'Idempotency key is bound to a different sender identity');
    }
    return job;
  }

  async get(jobId: string): Promise<JobView> {
    const row = await this.db.get('SELECT * FROM jobs WHERE job_id = ?', jobId);
    if (row === undefined) {
      throw new Error(`JOB_NOT_FOUND:${jobId}`);
    }
    return this.toView(row);
  }

  async list(options: { projectId?: string; accountId?: string; status?: JobStatus; limit?: number } = {}): Promise<JobView[]> {
    const conditions: string[] = [];
    const params: import('./db.js').SqlParam[] = [];
    if (options.projectId !== undefined) {
      conditions.push('project_id = ?');
      params.push(options.projectId);
    }
    if (options.accountId !== undefined) {
      conditions.push('account_id = ?');
      params.push(options.accountId);
    }
    if (options.status !== undefined) {
      conditions.push('status = ?');
      params.push(options.status);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(options.limit ?? 100, 500);
    params.push(limit);
    const rows = await this.db.all(
      `SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT ?`,
      ...params,
    );
    return rows.map((row) => this.toView(row));
  }

  async cancel(jobId: string, reason: string): Promise<JobView> {
    const row = await this.db.get('SELECT status FROM jobs WHERE job_id = ?', jobId);
    if (row === undefined) {
      throw new Error(`JOB_NOT_FOUND:${jobId}`);
    }
    const status = String(row.status);
    if (!['QUEUED', 'APPROVED', 'DEFERRED'].includes(status)) {
      throw new Error(`JOB_NOT_CANCELLABLE:${jobId}:${status}`);
    }
    const now = nowIso();
    await this.db.run(
      `UPDATE jobs SET status = 'CANCELLED', last_error = ?, updated_at = ? WHERE job_id = ?`,
      `cancelled: ${reason}`.slice(0, 400),
      now,
      jobId,
    );
    return await this.get(jobId);
  }

  /**
   * Claim the next due authorized job: atomically moves it to SENDING and
   * returns it. QUEUED jobs are promoted to APPROVED when a grant authorizes
   * them (approval-token jobs are authorized by the token itself).
   *
   * Scans up to CLAIM_SCAN_LIMIT due rows in created_at ASC order so a single
   * unauthorized or capped job cannot cause Head-of-Line queue freeze behind
   * it. Unauthorized rows are left untouched for later re-evaluation.
   *
   * PostgreSQL stores take a row lock (`FOR UPDATE SKIP LOCKED` after LIMIT)
   * so concurrent serverless instances never claim or stall on the same job;
   * SQLite serializes via the single-writer IMMEDIATE transaction instead.
   */
  claimNext(now: Date): Promise<ClaimedJob | null> {
    const nowIsoStr = now.toISOString();
    const rowLock = this.db.supportsRowLock ? ' FOR UPDATE SKIP LOCKED' : '';
    return this.db.transaction(async () => {
      // Fetch up to CLAIM_SCAN_LIMIT due jobs in claimable states.
      // Include DEFERRED once next_attempt_at arrives and attempts < max_attempts
      // so cooldown/retryable deferrals recover instead of dead-lettering forever.
      const rows = await this.db.all(
        `SELECT * FROM jobs
         WHERE status IN ('APPROVED','QUEUED','DEFERRED') AND attempts < max_attempts AND next_attempt_at <= ?
         ORDER BY created_at ASC LIMIT ${CLAIM_SCAN_LIMIT}${rowLock}`,
        nowIsoStr,
      );
      for (const row of rows) {
        const claimed = await this.tryClaimRow(row, nowIsoStr);
        if (claimed !== null) {
          return claimed;
        }
      }
      return null;
    });
  }

  /**
   * Atomically claim one specific due authorized job by ID (for synchronous
   * single-job dispatch from trusted API callers). Shares the exact same
   * authorization and state transition logic as claimNext().
   */
  claimById(jobId: string, now: Date): Promise<ClaimedJob | null> {
    const nowIsoStr = now.toISOString();
    const rowLock = this.db.supportsRowLock ? ' FOR UPDATE SKIP LOCKED' : '';
    return this.db.transaction(async () => {
      const row = await this.db.get(
        `SELECT * FROM jobs
         WHERE job_id = ? AND status IN ('APPROVED','QUEUED','DEFERRED') AND attempts < max_attempts AND next_attempt_at <= ?${rowLock}`,
        jobId,
        nowIsoStr,
      );
      if (row === undefined) {
        return null;
      }
      return this.tryClaimRow(row, nowIsoStr);
    });
  }

  private async tryClaimRow(row: Record<string, unknown>, nowIsoStr: string): Promise<ClaimedJob | null> {
    const jobId = String(row.job_id);
    const payload = JSON.parse(String(row.payload)) as JobPayload;
    const recipients = [...payload.to, ...(payload.cc ?? []), ...(payload.bcc ?? [])];

    let grantId: string | null = row.grant_id === null ? null : String(row.grant_id);
    let approved = false;
    if (row.approval_token_hash !== null) {
      // A human approval token binds this job to send authorization.
      approved = true;
    } else {
      const check = await this.grants.checkAuthorization({
        accountId: String(row.account_id),
        projectId: String(row.project_id),
        recipients,
        mailType: payload.mail_type,
        requireAutoSend: true,
      });
      if (check.ok) {
        grantId = check.grantId;
        approved = true;
      }
    }

    if (!approved) {
      return null;
    }

    // Retried jobs must charge the grant that actually authorized this claim.
    if (String(row.status) === 'QUEUED' || (row.approval_token_hash === null && row.grant_id !== grantId)) {
      await this.db.run(
        `UPDATE jobs SET status = 'APPROVED', grant_id = ?, updated_at = ? WHERE job_id = ?`,
        grantId,
        nowIsoStr,
        jobId,
      );
    }
    // Transition to SENDING
    await this.db.run(
      `UPDATE jobs SET status = 'SENDING', attempts = attempts + 1, heartbeat_at = ?, updated_at = ? WHERE job_id = ?`,
      nowIsoStr,
      nowIsoStr,
      jobId,
    );
    return {
      jobId,
      accountId: String(row.account_id),
      projectId: String(row.project_id),
      jobType: String(row.job_type),
      payload,
      attempts: Number(row.attempts) + 1,
      maxAttempts: Number(row.max_attempts),
      approvalTokenHash: row.approval_token_hash === null ? null : String(row.approval_token_hash),
      grantId,
      draftId: row.draft_id === null ? null : String(row.draft_id),
    };
  }

  async markSent(jobId: string, providerMessageId: string | null, sentAt: string): Promise<void> {
    await this.db.run(
      `UPDATE jobs SET status = 'SENT', provider_message_id = ?, sent_at = ?, updated_at = ? WHERE job_id = ?`,
      providerMessageId,
      sentAt,
      nowIso(),
      jobId,
    );
  }

  async markDeferred(jobId: string, errorCode: string, message: string, nextAttemptAt: string): Promise<void> {
    await this.db.run(
      `UPDATE jobs SET status = 'DEFERRED', error_code = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE job_id = ?`,
      errorCode,
      message.slice(0, 800),
      nextAttemptAt,
      nowIso(),
      jobId,
    );
  }

  async markFailed(jobId: string, errorCode: string, message: string): Promise<void> {
    await this.db.run(
      `UPDATE jobs SET status = 'FAILED', error_code = ?, last_error = ?, next_attempt_at = NULL, updated_at = ? WHERE job_id = ?`,
      errorCode,
      message.slice(0, 800),
      nowIso(),
      jobId,
    );
  }

  async markUnknown(jobId: string, message: string): Promise<void> {
    await this.db.run(
      `UPDATE jobs SET status = 'UNKNOWN', error_code = 'RESULT_UNKNOWN', last_error = ?, updated_at = ? WHERE job_id = ?`,
      message.slice(0, 800),
      nowIso(),
      jobId,
    );
  }

  /**
   * Crash recovery: jobs stuck in SENDING (process died mid-SMTP) become
   * UNKNOWN — we cannot know whether the provider accepted the message, so
   * the engine NEVER re-sends them automatically. A human reconciles.
   */
  async recoverStaleSending(staleAfterMs: number): Promise<number> {
    const cutoff = new Date(Date.now() - staleAfterMs).toISOString();
    const row = await this.db.get(
      `SELECT COUNT(*) AS n FROM jobs WHERE status = 'SENDING' AND (heartbeat_at IS NULL OR heartbeat_at < ?)`,
      cutoff,
    );
    const count = row === undefined ? 0 : Number(row.n);
    if (count > 0) {
      await this.db.run(
        `UPDATE jobs SET status = 'UNKNOWN', error_code = 'RESULT_UNKNOWN',
           last_error = 'process interrupted mid-send; delivery status unknown — verify in mailbox before any resend',
           next_attempt_at = NULL, updated_at = ?
         WHERE status = 'SENDING' AND (heartbeat_at IS NULL OR heartbeat_at < ?)`,
        nowIso(),
        cutoff,
      );
    }
    return count;
  }

  /**
   * Expire stale or attempt-exhausted DEFERRED jobs safely to FAILED so
   * serverless deployments without a persistent daemon loop never accumulate
   * orphaned DEFERRED counts forever (and never blindly re-send hours-old
   * deferred jobs that upstream callers may already have retried).
   *
   * NEVER touches UNKNOWN jobs or fresh DEFERRED jobs still within retry TTL.
   */
  async expireStaleDeferred(
    staleAfterMs: number = DEFAULT_STALE_DEFERRED_MS,
    now: Date = new Date(),
  ): Promise<ExpireDeferredResult> {
    const safeTtlMs = Math.max(0, staleAfterMs);
    const cutoffIso = new Date(now.getTime() - safeTtlMs).toISOString();
    const nowIsoStr = now.toISOString();
    const rows = await this.db.all(
      `SELECT job_id, error_code, attempts, max_attempts, next_attempt_at
         FROM jobs
        WHERE status = 'DEFERRED'
          AND (attempts >= max_attempts OR next_attempt_at IS NULL OR next_attempt_at < ?)
        ORDER BY created_at ASC`,
      cutoffIso,
    );
    const expiredIds: string[] = [];
    for (const row of rows) {
      const jobId = String(row.job_id);
      const attempts = Number(row.attempts ?? 0);
      const maxAttempts = Number(row.max_attempts ?? 5);
      const priorCode = row.error_code === null || row.error_code === undefined ? 'UNKNOWN' : String(row.error_code);
      const nextAttemptAt = row.next_attempt_at === null || row.next_attempt_at === undefined ? 'null' : String(row.next_attempt_at);
      const reason =
        attempts >= maxAttempts
          ? `expired exhausted DEFERRED job (${attempts}/${maxAttempts}; prior ${priorCode})`
          : `expired stale DEFERRED job (next_attempt_at=${nextAttemptAt} exceeded retry TTL; prior ${priorCode})`;
      const res = await this.db.run(
        `UPDATE jobs
            SET status = 'FAILED',
                error_code = 'DEFERRED_EXPIRED',
                last_error = ?,
                next_attempt_at = NULL,
                updated_at = ?
          WHERE job_id = ? AND status = 'DEFERRED'`,
        reason.slice(0, 800),
        nowIsoStr,
        jobId,
      );
      if (res.affected > 0) {
        expiredIds.push(jobId);
      }
    }
    return { expired: expiredIds.length, jobIds: expiredIds };
  }

  private toView(row: Record<string, unknown>): JobView {
    return {
      job_id: String(row.job_id),
      project_id: String(row.project_id),
      account_id: String(row.account_id),
      job_type: String(row.job_type),
      status: String(row.status) as JobStatus,
      payload: JSON.parse(String(row.payload)) as JobPayload,
      grant_id: row.grant_id === null ? null : String(row.grant_id),
      draft_id: row.draft_id === null ? null : String(row.draft_id),
      attempts: Number(row.attempts),
      max_attempts: Number(row.max_attempts),
      next_attempt_at: row.next_attempt_at === null ? null : String(row.next_attempt_at),
      last_error: row.last_error === null ? null : String(row.last_error),
      error_code: row.error_code === null ? null : String(row.error_code),
      provider_message_id: row.provider_message_id === null ? null : String(row.provider_message_id),
      created_by: String(row.created_by),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      sent_at: row.sent_at === null ? null : String(row.sent_at),
    };
  }
}
