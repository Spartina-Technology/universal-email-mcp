import type { EmailStore } from '../engine/db.js';
import { createEngineDatabase } from '../engine/store-factory.js';
import { AccountRegistry } from '../engine/registry.js';
import { GrantService } from '../engine/grants.js';
import { JobQueue, resolveStaleDeferredMs } from '../engine/jobs.js';
import { EventService } from '../engine/events.js';
import { InboxSyncService } from '../engine/sync.js';
import { EngineWorker } from '../engine/worker.js';
import { EngineCore } from '../engine/core.js';
import { computeSnapshot } from '../engine/reports.js';
import { classifyReply } from '../engine/classifier.js';
import { SendPolicy } from '../core/policy.js';
import { SendBudget } from '../engine/send-budget.js';
import { createDbApprovalService, createDbDraftStore } from '../engine/store-factory.js';
import { createLogger, type Logger } from '../core/logger.js';
import { nowIso } from '../engine/ids.js';
import { resolveServerlessDatabaseUrl } from './serverless-db-url.js';

/**
 * Serverless runtime (Vercel Functions) — P0-03.
 *
 * The production daemon (src/engine/main.ts) keeps the resident worker/sync/
 * report loops; on Vercel, GitHub Actions calls the /api/v1/cron/* endpoints
 * every few minutes and each endpoint runs ONE finite batch and returns.
 * Rules:
 *  - no infinite loops, no setInterval, no background sleep;
 *  - every task respects a hard wall-clock deadline (Vercel Hobby: 60s max,
 *    we stop at 55s);
 *  - all state lives in PostgreSQL (Neon `email_engine` database), including
 *    drafts and approval tokens (P0-03): no /tmp dependency remains, so
 *    drafts/approvals survive across warm instances and concurrent cron
 *    invocations and are visible to every worker immediately;
 *  - business logic is shared with the daemon (same services, same SQL).
 */

const BATCH_DEADLINE_MS = 55_000;
const DEFAULT_MAX_DISPATCH_JOBS = 10;
const MIN_MAX_DISPATCH_JOBS = 1;
const MAX_MAX_DISPATCH_JOBS = 25;
const MAX_HEALTH_ACCOUNTS = 20;
const PROGRESS_REPORT_MIN_INTERVAL_MS = 30 * 60 * 1000;

export function resolveMaxDispatchJobs(env: NodeJS.ProcessEnv, logger: Logger): number {
  const raw = env.EMAIL_CRON_MAX_DISPATCH_JOBS;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_MAX_DISPATCH_JOBS;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    logger.warn('invalid_max_dispatch_jobs', { value: trimmed, fallback: DEFAULT_MAX_DISPATCH_JOBS });
    return DEFAULT_MAX_DISPATCH_JOBS;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    logger.warn('invalid_max_dispatch_jobs', { value: trimmed, fallback: DEFAULT_MAX_DISPATCH_JOBS });
    return DEFAULT_MAX_DISPATCH_JOBS;
  }
  return Math.min(Math.max(parsed, MIN_MAX_DISPATCH_JOBS), MAX_MAX_DISPATCH_JOBS);
}

export interface CronTaskResult {
  task: string;
  ok: boolean;
  stats: Record<string, unknown>;
  durationMs: number;
}

export interface ServerlessRuntime {
  core: EngineCore;
  worker: EngineWorker;
  sync: InboxSyncService;
  events: EventService;
  db: EmailStore;
  cronTask(task: string, force?: boolean): Promise<CronTaskResult>;
  close(): Promise<void>;
}

export class ServerlessConfigError extends Error {}

async function buildRuntime(env: NodeJS.ProcessEnv, logger: Logger): Promise<ServerlessRuntime> {
  // P0-01: production deployments receive EMAIL_ENGINE_DB_URL (Neon
  // `email_engine`); Vercel preview deployments only receive preview-target
  // env vars, so they provide EMAIL_PREVIEW_DB_URL (Neon
  // `email_engine_preview`). The fallback keeps preview isolated from the
  // production database — a preview runtime can never see production data.
  let dbUrl: string;
  try {
    // Preserve the original preview fallback for local/serverless test env;
    // resolveServerlessDatabaseUrl forbids production fallback in Vercel preview.
    if (env.VERCEL_ENV !== 'preview') {
      env = { ...env, EMAIL_ENGINE_DB_URL: env.EMAIL_ENGINE_DB_URL ?? env.EMAIL_PREVIEW_DB_URL };
    }
    dbUrl = resolveServerlessDatabaseUrl(env);
  } catch (error) {
    throw new ServerlessConfigError(error instanceof Error ? error.message : String(error));
  }
  const db = await createEngineDatabase({ url: dbUrl, logger });

  const registry = new AccountRegistry(db, logger, env);
  const grants = new GrantService(db);
  const jobs = new JobQueue(db, grants);
  const events = new EventService(db);
  const policy = SendPolicy.fromEnv(env);
  const staleDeferredMs = resolveStaleDeferredMs(env);
  // V0.4.4 P1-02: durable SMTP submission budget + authorization expiry
  // (env-configured; unset in normal production operation => unlimited/no expiry).
  const budget = SendBudget.fromEnv(env);

  // P0-03: drafts and approval tokens persist in the engine database, not
  // /tmp. Multiple warm instances / concurrent cron invocations observe the
  // same durable state (single-use approval consumption is atomic in SQL).
  const drafts = createDbDraftStore(db);
  const approvals = createDbApprovalService(db, logger);

  const sync = new InboxSyncService({
    db,
    registry,
    grants,
    events,
    env,
    logger,
    options: { maxMessagesPerPass: 50, maxBodyChars: 20_000, maxPagesPerPass: 2 },
    catalogUrl: env.EMAIL_CATALOG_URL ?? null,
  });

  const worker = new EngineWorker({
    db,
    jobs,
    registry,
    drafts,
    approvals,
    policy,
    budget,
    env,
    events,
    logger,
    options: {
      pollIntervalMs: 0,
      backoffBaseMs: 30_000,
      backoffCapMs: 3_600_000,
      staleSendingRecoveryMs: 300_000, // 5 min — serverless claim windows are short
      staleDeferredAfterMs: staleDeferredMs,
    },
  });

  const core = new EngineCore({
    db,
    registry,
    grants,
    jobs,
    events,
    sync,
    reports: null, // ReportService is daemon-only (files); serverless reports go to the reports table
    drafts,
    approvals,
    policy,
    budget,
    env,
    logger,
  });

  const deadline = (): number => Date.now() + BATCH_DEADLINE_MS;

  const heartbeat = async (role: string): Promise<void> => {
    await db.run(
      `INSERT INTO heartbeats (role, ts, pid) VALUES (?, ?, ?)
       ON CONFLICT(role) DO UPDATE SET ts = excluded.ts, pid = excluded.pid`,
      role,
      nowIso(),
      process.pid,
    );
  };

  const maxDispatchJobs = resolveMaxDispatchJobs(env, logger);

  const cronDispatch = async (): Promise<CronTaskResult> => {
    const end = deadline();
    const drained = await worker.drainDueJobs({
      limit: maxDispatchJobs,
      staleDeferredMs,
      deadlineMs: end,
    });
    await heartbeat('cron-dispatch');
    return {
      task: 'dispatch',
      ok: true,
      stats: {
        processed: drained.processed,
        expiredDeferred: drained.expired_deferred,
        remainingDeferred: drained.remaining_deferred,
        staleSendingRecovered: drained.stale_sending_recovered,
      },
      durationMs: 0,
    };
  };

  const cronSync = async (): Promise<CronTaskResult> => {
    const end = deadline();
    await registry.rollDailyCountersIfNeeded();
    const accounts = (await registry.list()).filter((account) => account.account_status === 'active');
    const remainingMs = Math.max(1_000, end - Date.now() - 5_000);
    const results = await Promise.all(
      accounts.map(async (account): Promise<Record<string, unknown>> => {
        let timeoutHandle: NodeJS.Timeout | undefined;
        let capturedProvider: Awaited<ReturnType<typeof registry.providerFor>> | undefined;
        const boundedClose = async (prov: typeof capturedProvider): Promise<void> => {
          if (prov === undefined) return;
          let closeTimer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              registry.closeProviderIfSame(account.account_id, prov).catch(() => undefined),
              new Promise<void>((r) => { closeTimer = setTimeout(r, 3_500); }),
            ]);
          } finally {
            if (closeTimer !== undefined) clearTimeout(closeTimer);
          }
        };
        try {
          return await Promise.race([
            (async () => {
              capturedProvider = await registry.providerFor(account.account_id);
              const res = await sync.syncAccount(account);
              return { account_id: account.account_id, ...res };
            })().finally(() => boundedClose(capturedProvider)),
            new Promise<Record<string, unknown>>((resolve) => {
              timeoutHandle = setTimeout(() => {
                void boundedClose(capturedProvider);
                resolve({ account_id: account.account_id, skipped: 'deadline', errors: ['deadline'] });
              }, remainingMs);
            }),
          ]);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { account_id: account.account_id, errors: [message.slice(0, 200)] };
        } finally {
          if (timeoutHandle !== undefined) {
            clearTimeout(timeoutHandle);
          }
          await boundedClose(capturedProvider);
        }
      }),
    );
    await heartbeat('cron-sync');
    const ok = results.every((result) => ((result.errors as string[] | undefined)?.length ?? 0) === 0);
    return {
      task: 'sync',
      ok,
      stats: { accounts: accounts.length, results },
      durationMs: 0,
    };
  };

  const cronClassify = async (): Promise<CronTaskResult> => {
    const rows = await db.all(
      `SELECT message_pk, subject, from_addr, body_text FROM messages
       WHERE classification IS NULL AND direction = 'inbound' LIMIT 100`,
    );
    let classified = 0;
    for (const row of rows) {
      const result = classifyReply({
        subject: String(row.subject ?? ''),
        text: String(row.body_text ?? ''),
        fromPostmaster: /^postmaster@|mailer-daemon@/i.test(String(row.from_addr ?? '')),
      });
      await db.run(
        `UPDATE messages SET classification = ?, classification_confidence = ?, is_bounce = ? WHERE message_pk = ?`,
        result.category,
        result.confidence,
        result.category === 'bounce' ? 1 : 0,
        String(row.message_pk),
      );
      classified += 1;
    }
    await heartbeat('cron-classify');
    return { task: 'classify', ok: true, stats: { classified }, durationMs: 0 };
  };

  const cronReconcile = async (): Promise<CronTaskResult> => {
    // UNKNOWN jobs are NEVER retried automatically — reconciliation rolls daily
    // counters, resets stale SENDING leases, expires stale/exhausted DEFERRED
    // jobs so orphaned counts never linger forever, and reports queue counts.
    await registry.rollDailyCountersIfNeeded();
    const stale = await jobs.recoverStaleSending(300_000);
    const staleDeferred = await jobs.expireStaleDeferred(staleDeferredMs);
    const unknown = await db.get(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'UNKNOWN'`);
    const sending = await db.get(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'SENDING'`);
    const deferred = await db.get(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'DEFERRED'`);
    if (stale > 0) {
      await events.emit('warn', 'lease_recovered', null, `reset ${stale} expired SENDING lease(s)`);
    }
    if (staleDeferred.expired > 0) {
      await events.emit(
        'warn',
        'stale_deferred_expired',
        null,
        `expired ${staleDeferred.expired} stale/exhausted DEFERRED job(s)`,
      );
    }
    await heartbeat('cron-reconcile');
    return {
      task: 'reconcile',
      ok: true,
      stats: {
        staleLeasesRecovered: stale,
        expiredDeferred: staleDeferred.expired,
        deferredJobs: Number(deferred?.n ?? 0),
        unknownJobs: Number(unknown?.n ?? 0),
        inFlight: Number(sending?.n ?? 0),
      },
      durationMs: 0,
    };
  };

  const cronHealth = async (): Promise<CronTaskResult> => {
    const end = deadline();
    await registry.rollDailyCountersIfNeeded();
    const accounts = (await registry.list()).slice(0, MAX_HEALTH_ACCOUNTS);
    const checked: Array<{ account_id: string; imap_status: string; folders?: number; error?: string }> = [];
    for (const account of accounts) {
      if (Date.now() >= end) {
        checked.push({ account_id: account.account_id, imap_status: 'skipped-deadline' });
        continue;
      }
      if (account.provider !== 'imap-smtp' || account.account_status !== 'active') {
        continue;
      }
      let healthProvider: Awaited<ReturnType<typeof registry.providerFor>> | undefined;
      try {
        healthProvider = await registry.providerFor(account.account_id);
        const folders = await healthProvider.listFolders();
        await registry.recordImapSuccess(account.account_id);
        checked.push({ account_id: account.account_id, imap_status: 'ok', folders: folders.length });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await registry.setStatus(account.account_id, { imapStatus: 'unreachable', lastError: message.slice(0, 300) });
        checked.push({ account_id: account.account_id, imap_status: 'unreachable', error: message.slice(0, 200) });
      } finally {
        if (healthProvider !== undefined) {
          let closeTimer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              registry.closeProviderIfSame(account.account_id, healthProvider).catch(() => undefined),
              new Promise<void>((r) => { closeTimer = setTimeout(r, 3_500); }),
            ]);
          } finally {
            if (closeTimer !== undefined) clearTimeout(closeTimer);
          }
        }
      }
    }
    await heartbeat('cron-health');
    return { task: 'health', ok: checked.every((entry) => entry.imap_status === 'ok' || entry.imap_status.startsWith('skipped')), stats: { checked }, durationMs: 0 };
  };

  const cronReport = async (force: boolean): Promise<CronTaskResult> => {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    // Progress report: throttled to one per 30 minutes (per UNIQUE(kind,day) row).
    const lastProgress = await db.get(
      `SELECT created_at FROM reports WHERE kind = 'progress' AND day = ?`,
      day,
    );
    const lastAge = lastProgress === undefined ? Number.POSITIVE_INFINITY : Date.now() - Date.parse(String(lastProgress.created_at));
    let progressWritten = false;
    if (force || lastAge >= PROGRESS_REPORT_MIN_INTERVAL_MS) {
      const stats = await computeSnapshot({ db, registry, events, startedAt: Date.now() });
      const content = [
        `# 邮件引擎进度报告 ${now.toISOString()}`,
        '',
        `- 今日已发送：${stats.sentToday} 封（累计 ${stats.sentTotal}）`,
        `- 失败：${stats.failed}｜重试中：${stats.deferred}｜结果未知(需人工)：${stats.unknown}`,
        `- 未完成任务：${stats.pendingJobs}`,
        `- 24h 新收件：${stats.newInbound24h}｜待人工处理：${stats.openPendingItems}`,
        '',
        ...stats.accounts.map((account) =>
          `- ${account.account_id}（${account.project_id}）：${account.sent_today}/${account.daily_limit}，SMTP=${account.smtp_status}，IMAP=${account.imap_status}${account.last_error !== null ? `，最近错误=${account.last_error}` : ''}`),
        '',
        ...stats.recentAlerts.slice(0, 10).map((alert) =>
          `- [${alert.ts}] ${alert.level.toUpperCase()} ${alert.event_type}: ${alert.message.slice(0, 200)}`),
      ].join('\n');
      await db.run(
        `INSERT INTO reports (kind, day, content, created_at) VALUES ('progress', ?, ?, ?)
         ON CONFLICT(kind, day) DO UPDATE SET content = excluded.content, created_at = excluded.created_at`,
        day,
        content,
        now.toISOString(),
      );
      progressWritten = true;
    }
    // Daily digest: one per UTC day, forced by the daily GH Actions workflow
    // (Beijing 20:00) or when the UTC hour matches EMAIL_ENGINE_DAILY_REPORT_HOUR.
    let dailyWritten = false;
    const dailyHour = Number(env.EMAIL_ENGINE_DAILY_REPORT_HOUR ?? '20');
    const utcHour = Number.isFinite(dailyHour) ? ((dailyHour - 8 + 24) % 24) : 12; // Beijing hour → UTC
    const dailyExists = await db.get(`SELECT report_id FROM reports WHERE kind = 'daily' AND day = ?`, day);
    if (dailyExists === undefined && (force === true || now.getUTCHours() === utcHour)) {
      const stats = await computeSnapshot({ db, registry, events, startedAt: Date.now() });
      const content = [
        `# 每日邮件汇总 ${day}`,
        '',
        `- 今日发送：${stats.sentToday} 封｜失败：${stats.failed}｜重试中：${stats.deferred}｜结果未知：${stats.unknown}`,
        `- 未完成任务：${stats.pendingJobs}｜24h 新收件：${stats.newInbound24h}｜待人工处理：${stats.openPendingItems}`,
        '',
        ...stats.accounts.map((account) =>
          `- ${account.account_id}：${account.sent_today}/${account.daily_limit}，SMTP=${account.smtp_status}，IMAP=${account.imap_status}${account.last_error !== null ? `，最近错误=${account.last_error}` : ''}`),
        '',
        stats.pendingJobs > 0 ? `- 存在 ${stats.pendingJobs} 个未完成任务：检查账号凭证/网络/授权范围` : '- 无明显未达标项',
      ].join('\n');
      await db.run(
        `INSERT INTO reports (kind, day, content, created_at) VALUES ('daily', ?, ?, ?)
         ON CONFLICT(kind, day) DO NOTHING`,
        day,
        content,
        now.toISOString(),
      );
      await events.emit('info', 'daily_report', null, day);
      dailyWritten = true;
    }
    await heartbeat('cron-report');
    return { task: 'report', ok: true, stats: { progressWritten, dailyWritten }, durationMs: 0 };
  };

  const cronTask = async (task: string, force = false): Promise<CronTaskResult> => {
    const startedAt = Date.now();
    let result: CronTaskResult;
    try {
      switch (task) {
        case 'dispatch': result = await cronDispatch(); break;
        case 'sync': result = await cronSync(); break;
        case 'classify': result = await cronClassify(); break;
        case 'reconcile': result = await cronReconcile(); break;
        case 'health': result = await cronHealth(); break;
        case 'report': result = await cronReport(force); break;
        default:
          throw new ServerlessConfigError(`NOT_FOUND:cron task "${task}"`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('cron_task_error', { task, error: message.slice(0, 300) });
      await events.emit('error', 'cron_task_error', task, message.slice(0, 300)).catch(() => undefined);
      result = { task, ok: false, stats: { error: message.slice(0, 400) }, durationMs: 0 };
    }
    return { ...result, durationMs: Date.now() - startedAt };
  };

  return {
    core,
    worker,
    sync,
    events,
    db,
    cronTask,
    close: async () => {
      await registry.closeAll();
      db.close();
    },
  };
}

// Warm-instance cache: Vercel keeps the function process alive between
// invocations; rebuilding the Neon connection every tick would be wasteful.
let cached: Promise<ServerlessRuntime> | null = null;

export function createServerlessRuntime(env: NodeJS.ProcessEnv = process.env, logger?: Logger): Promise<ServerlessRuntime> {
  if (cached === null) {
    const resolvedLogger = logger ?? createLogger({ level: (env.EMAIL_LOG_LEVEL as 'info') ?? 'info' });
    cached = buildRuntime(env, resolvedLogger).catch((error) => {
      cached = null; // allow retry on next invocation after a cold-start failure
      throw error;
    });
  }
  return cached;
}

/** Test helper: drop the warm cache. */
export function resetServerlessRuntimeCache(): void {
  cached = null;
}
