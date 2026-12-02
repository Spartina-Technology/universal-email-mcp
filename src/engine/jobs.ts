import { createHash } from 'node:crypto';

import type { EngineDatabase } from './db.js';
import type { GrantService } from './grants.js';
import { generateId, nowIso } from './ids.js';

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
  private readonly db: EngineDatabase;
  private readonly grants: GrantService;

  constructor(db: EngineDatabase, grants: GrantService) {
    this.db = db;
    this.grants = grants;
  }

  create(input: CreateJobInput): JobView {
    if (input.idempotencyKey !== undefined) {
      const existing = this.db.get(
        'SELECT job_id FROM jobs WHERE idempotency_key = ?',
        input.idempotencyKey,
      );
      if (existing !== undefined) {
        return this.get(String(existing.job_id));
      }
    }
    const jobId = generateId('job');
    const now = nowIso();
    this.db.run(
      `INSERT INTO jobs (job_id, project_id, account_id, job_type, status, payload,
         idempotency_key, approval_token_hash, grant_id, max_attempts, next_attempt_at,
         created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      jobId,
      input.projectId,
      input.accountId,
      input.jobType,
      JSON.stringify(input.payload),
      input.idempotencyKey ?? null,
      input.approvalToken === undefined ? null : hashToken(input.approvalToken),
      input.grantId ?? null,
      input.maxAttempts ?? 5,
      now,
      input.createdBy ?? 'api',
      now,
      now,
    );
    return this.get(jobId);
  }

  get(jobId: string): JobView {
    const row = this.db.get('SELECT * FROM jobs WHERE job_id = ?', jobId);
    if (row === undefined) {
      throw new Error(`JOB_NOT_FOUND:${jobId}`);
    }
    return this.toView(row);
  }

  list(options: { projectId?: string; accountId?: string; status?: JobStatus; limit?: number } = {}): JobView[] {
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
    const rows = this.db.all(
      `SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT ?`,
      ...params,
    );
    return rows.map((row) => this.toView(row));
  }

  cancel(jobId: string, reason: string): JobView {
    const row = this.db.get('SELECT status FROM jobs WHERE job_id = ?', jobId);
    if (row === undefined) {
      throw new Error(`JOB_NOT_FOUND:${jobId}`);
    }
    const status = String(row.status);
    if (!['QUEUED', 'APPROVED', 'DEFERRED'].includes(status)) {
      throw new Error(`JOB_NOT_CANCELLABLE:${jobId}:${status}`);
    }
    const now = nowIso();
    this.db.run(
      `UPDATE jobs SET status = 'CANCELLED', last_error = ?, updated_at = ? WHERE job_id = ?`,
      `cancelled: ${reason}`.slice(0, 400),
      now,
      jobId,
    );
    return this.get(jobId);
  }

  /**
   * Claim the next due job: atomically moves it to SENDING and returns it.
   * QUEUED jobs are promoted to APPROVED when a grant authorizes them
   * (approval-token jobs are authorized by the token itself).
   */
  claimNext(now: Date): ClaimedJob | null {
    const nowIsoStr = now.toISOString();
    return this.db.transaction(() => {
      // Fetch due jobs in claimable states (QUEUED may become authorized via grant).
      const row = this.db.get(
        `SELECT * FROM jobs
         WHERE status IN ('APPROVED','QUEUED') AND next_attempt_at <= ?
         ORDER BY created_at ASC LIMIT 1`,
        nowIsoStr,
      );
      if (row === undefined) {
        return null;
      }
      const jobId = String(row.job_id);
      const payload = JSON.parse(String(row.payload)) as JobPayload;
      const recipients = [...payload.to, ...(payload.cc ?? []), ...(payload.bcc ?? [])];

      let grantId: string | null = row.grant_id === null ? null : String(row.grant_id);
      let approved = false;
      if (row.approval_token_hash !== null) {
        // A human approval token binds this job to send authorization.
        approved = true;
      } else {
        const check = this.grants.checkAuthorization({
          accountId: String(row.account_id),
          recipients,
          mailType: payload.mail_type,
          requireAutoSend: true,
        });
        if (check.ok) {
          grantId = check.grantId;
          approved = true;
        }
      }

      if (approved) {
        if (String(row.status) === 'QUEUED') {
          this.db.run(
            `UPDATE jobs SET status = 'APPROVED', grant_id = ?, updated_at = ? WHERE job_id = ?`,
            grantId,
            nowIsoStr,
            jobId,
          );
        }
        // Transition to SENDING
        this.db.run(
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
      // Not authorized: leave QUEUED (it will be re-evaluated later).
      return null;
    });
  }

  markSent(jobId: string, providerMessageId: string | null, sentAt: string): void {
    this.db.run(
      `UPDATE jobs SET status = 'SENT', provider_message_id = ?, sent_at = ?, updated_at = ? WHERE job_id = ?`,
      providerMessageId,
      sentAt,
      nowIso(),
      jobId,
    );
  }

  markDeferred(jobId: string, errorCode: string, message: string, nextAttemptAt: string): void {
    this.db.run(
      `UPDATE jobs SET status = 'DEFERRED', error_code = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE job_id = ?`,
      errorCode,
      message.slice(0, 800),
      nextAttemptAt,
      nowIso(),
      jobId,
    );
  }

  markFailed(jobId: string, errorCode: string, message: string): void {
    this.db.run(
      `UPDATE jobs SET status = 'FAILED', error_code = ?, last_error = ?, next_attempt_at = NULL, updated_at = ? WHERE job_id = ?`,
      errorCode,
      message.slice(0, 800),
      nowIso(),
      jobId,
    );
  }

  markUnknown(jobId: string, message: string): void {
    this.db.run(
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
  recoverStaleSending(staleAfterMs: number): number {
    const cutoff = new Date(Date.now() - staleAfterMs).toISOString();
    const row = this.db.get(
      `SELECT COUNT(*) AS n FROM jobs WHERE status = 'SENDING' AND (heartbeat_at IS NULL OR heartbeat_at < ?)`,
      cutoff,
    );
    const count = row === undefined ? 0 : Number(row.n);
    if (count > 0) {
      this.db.run(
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
