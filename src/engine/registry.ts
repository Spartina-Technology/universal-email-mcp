import type { EmailStore } from './db.js';
import { nowIso } from './ids.js';
import {
  currentLocalDateInTimeZone,
  resolveAccountResetTimeZone,
  resolveDailyQuotaWindow,
} from './quotaWindow.js';
import type { Logger } from '../core/logger.js';
import { EmailMcpError } from '../core/errors.js';
import { getPreset } from '../config/presets.js';
import { createProvider, type ProviderFactoryOptions } from '../providers/index.js';
import type { EmailProvider, ProviderKind, ResolvedAccountConfig } from '../core/types.js';

/**
 * Account Registry — multi-account, multi-project runtime registry.
 *
 * The accounts.json config file (EMAIL_MCP_CONFIG) remains the seed source;
 * this registry is the authoritative runtime state (health, quotas, errors).
 * New accounts can also be added at runtime through the REST API; credential
 * values are never stored here — only a reference to an environment variable
 * (credential_ref) holding the client authorization password.
 */

export interface RegistryAccountInput {
  accountId: string;
  projectId?: string;
  provider: ProviderKind;
  preset?: string | null;
  email: string;
  username?: string | null;
  credentialRef?: string | null;
  imap?: { host: string; port: number; secure: boolean } | null;
  smtp?: { host: string; port: number; secure: boolean } | null;
  mockFixture?: string | null;
  dailyLimit?: number;
  /** Rolling 7-day send ceiling (null/omitted = unset for backward compatibility). */
  weeklyLimit?: number | null;
  /** V0.6: human-readable display name (P2 registry field). */
  displayName?: string | null;
  /**
   * V0.6: per-account send switch (P2 #5). Undefined on update = keep the
   * stored value so credential refreshes never accidentally flip the switch.
   */
  sendingEnabled?: boolean;
}

export interface RegistryAccountView {
  account_id: string;
  project_id: string;
  provider: string;
  preset: string | null;
  email: string;
  display_name: string | null;
  account_status: string;
  sending_enabled: boolean;
  smtp_status: string;
  imap_status: string;
  daily_limit: number;
  sent_today: number;
  daily_reset_timezone: string;
  next_daily_reset_at: string;
  weekly_limit: number | null;
  sent_week: number;
  sent_week_start: string | null;
  weekly_quota_remaining: number | null;
  last_success_at: string | null;
  last_imap_success_at: string | null;
  last_smtp_success_at: string | null;
  consecutive_failures: number;
  cooldown_until: string | null;
  last_error: string | null;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
}

interface EndpointJson {
  host: string;
  port: number;
  secure: boolean;
  requireTls: boolean;
}

const VALID_PROVIDERS = new Set<ProviderKind>(['imap-smtp', 'mock', 'gmail', 'graph']);
const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * V0.6 — cooldown applied when an account hits a provider risk-control
 * rejection (DT:SPM / MI:STC) or repeats failures. Overridable for tests via
 * EMAIL_ACCOUNT_COOLDOWN_MINUTES. During cooldown every send path for that
 * account refuses (single-account fault isolation without blocking others).
 */
const PROVIDER_RESTRICTED_RE = /DT:SPM|MI:STC|MI:SFQ/i;
const PROVIDER_WEEKLY_CAP_RE = /weekly|7.?day|week(?:ly)?\s*(?:send\s*)?limit|exceed.*limit.*week|周.*限|本周/i;
const PROVIDER_DAILY_CAP_RE = /MI:STC/i;
const NON_DAILY_CAP_RECOVERY_RE = /WEEKLY_LIMIT_REACHED|BOUNCE_RATE_EXCEEDED/i;
const PROVIDER_RATE_LIMIT_RE = /MI:SFQ/i;
const PROVIDER_CONTENT_FILTER_RE = /DT:SPM/i;
const IMAP_ERROR_RE = /\bimap\b/i;
const SMTP_ERROR_RE = /\bsmtp\b|BOUNCE_RATE_EXCEEDED|MI:STC|MI:SFQ|DT:SPM|WEEKLY_LIMIT_REACHED|DAILY_LIMIT_REACHED|RECIPIENT_REJECTED|RESULT_UNKNOWN/i;
const WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60_000;
const WEEKLY_CAP_COOLDOWN_MINUTES = 24 * 60;

function isImapOnlyErrorText(lastError: string): boolean {
  return IMAP_ERROR_RE.test(lastError) && !SMTP_ERROR_RE.test(lastError);
}

function classifyImapSuccessErrorClear(
  row: Record<string, unknown>,
  nowMs = Date.now(),
): 'none' | 'imap_error' | 'healthy_both' {
  if (row.last_error === null || row.last_error === undefined) {
    return 'none';
  }
  const lastError = String(row.last_error);
  if (lastError.trim().length === 0) {
    return 'imap_error';
  }
  if (isImapOnlyErrorText(lastError)) {
    return 'imap_error';
  }
  const smtpStatus = String(row.smtp_status ?? 'unknown');
  const consecutiveFailures = Number(row.consecutive_failures ?? 0);
  const cooldownUntil =
    row.cooldown_until === null || row.cooldown_until === undefined
      ? null
      : String(row.cooldown_until);
  const inActiveCooldown = cooldownUntil !== null && Date.parse(cooldownUntil) > nowMs;
  if (smtpStatus === 'ok' && consecutiveFailures === 0 && !inActiveCooldown) {
    return 'healthy_both';
  }
  return 'none';
}

function activeSentTodayCount(row: Record<string, unknown>, localToday: string): number {
  const rawDate = row.sent_today_date;
  if (rawDate === null || rawDate === undefined) {
    return 0;
  }
  const storedDate = String(rawDate).slice(0, 10);
  if (storedDate.length < 10 || storedDate < localToday) {
    return 0;
  }
  return Math.max(0, Number(row.sent_today ?? 0));
}

function isRecoverablePriorDayDailyCap(
  row: Record<string, unknown>,
  nowMs: number,
  windowStartMs: number,
  rolled: boolean,
): boolean {
  if (String(row.smtp_status ?? '') !== 'error') {
    return false;
  }
  const lastError = row.last_error === null || row.last_error === undefined ? '' : String(row.last_error);
  if (
    !PROVIDER_DAILY_CAP_RE.test(lastError)
    || PROVIDER_WEEKLY_CAP_RE.test(lastError)
    || NON_DAILY_CAP_RECOVERY_RE.test(lastError)
  ) {
    return false;
  }
  const cooldownRaw = row.cooldown_until === null || row.cooldown_until === undefined ? null : String(row.cooldown_until);
  const cooldownMs = cooldownRaw === null ? Number.NaN : Date.parse(cooldownRaw);
  const cooldownExpired = cooldownRaw === null || !Number.isFinite(cooldownMs) || cooldownMs <= nowMs;
  if (!cooldownExpired) {
    return false;
  }
  if (rolled) {
    return true;
  }
  // If a late-night MI:STC cooldown (e.g. 23:30 CST -> 00:30 CST) expired
  // after midnight rolled sent_today to 0, recover once the cooldown lapses
  // while never clearing a same-day MI:STC that occurred after windowStartMs.
  if (Number(row.sent_today ?? 0) === 0 && Number.isFinite(cooldownMs)) {
    const inferredFailureMs = cooldownMs - cooldownMinutes() * 60_000;
    return inferredFailureMs < windowStartMs;
  }
  return false;
}

function activeSentWeekCount(row: Record<string, unknown>, nowMs = Date.now()): number {
  const rawStart = row.sent_week_start;
  if (rawStart === null || rawStart === undefined || String(rawStart).trim() === '') {
    return 0;
  }
  const startMs = Date.parse(`${String(rawStart).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(startMs) || nowMs - startMs >= WEEKLY_WINDOW_MS) {
    return 0;
  }
  return Math.max(0, Number(row.sent_week ?? 0));
}

function envCooldownMinutes(): number | null {
  const raw = Number(process.env.EMAIL_ACCOUNT_COOLDOWN_MINUTES);
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

function cooldownMinutes(): number {
  return envCooldownMinutes() ?? 60;
}

function bounceMinSentSample(): number {
  const raw = Number(process.env.EMAIL_BOUNCE_MIN_SAMPLE);
  return Number.isSafeInteger(raw) && raw >= 1 ? raw : 20;
}

export class AccountRegistry {
  private readonly db: EmailStore;
  private readonly logger: Logger;
  private readonly env: NodeJS.ProcessEnv;
  private readonly providers = new Map<string, EmailProvider>();
  private providerOptions: ProviderFactoryOptions = {};

  constructor(db: EmailStore, logger: Logger, env: NodeJS.ProcessEnv = process.env) {
    this.db = db;
    this.logger = logger;
    this.env = env;
  }

  setProviderOptions(options: ProviderFactoryOptions): void {
    this.providerOptions = options;
  }

  /** Seed registry rows from the accounts.json config (keep runtime state). */
  async seedFromResolved(configs: ResolvedAccountConfig[]): Promise<void> {
    for (const config of configs) {
      const existing = await this.db.get(
        'SELECT account_id FROM accounts WHERE account_id = ?',
        config.id,
      );
      if (existing !== undefined) {
        continue;
      }
      await this.upsert({
        accountId: config.id,
        ...(config.projectId === undefined ? {} : { projectId: config.projectId }),
        provider: config.provider,
        preset: config.preset,
        email: config.email,
        username: config.username,
        imap: config.imap === null ? null : { host: config.imap.host, port: config.imap.port, secure: config.imap.secure },
        smtp: config.smtp === null ? null : { host: config.smtp.host, port: config.smtp.port, secure: config.smtp.secure },
        mockFixture: config.mockFixture,
      });
    }
  }

  private endpointToJson(endpoint: { host: string; port: number; secure: boolean } | null | undefined): string | null {
    if (endpoint === null || endpoint === undefined) {
      return null;
    }
    const json: EndpointJson = {
      host: endpoint.host,
      port: endpoint.port,
      secure: endpoint.secure,
      requireTls: !endpoint.secure,
    };
    return JSON.stringify(json);
  }

  private jsonToEndpoint(raw: string | null): EndpointJson | null {
    if (raw === null) {
      return null;
    }
    try {
      return JSON.parse(raw) as EndpointJson;
    } catch {
      return null;
    }
  }

  async upsert(input: RegistryAccountInput): Promise<RegistryAccountView> {
    if (!ACCOUNT_ID_RE.test(input.accountId)) {
      throw new Error(`Invalid account id "${input.accountId}"`);
    }
    if (!VALID_PROVIDERS.has(input.provider)) {
      throw new Error(`Unsupported provider "${input.provider}"`);
    }
    if (input.email.trim().length === 0) {
      throw new Error('email is required');
    }
    if (input.weeklyLimit !== undefined && input.weeklyLimit !== null && (!Number.isSafeInteger(input.weeklyLimit) || input.weeklyLimit < 1)) {
      throw new Error('INVALID_ARGUMENT: weekly_limit must be a positive integer or null');
    }
    const now = nowIso();
    const existing = await this.db.get(
      'SELECT account_id, sent_today, sent_today_date, display_name, sending_enabled, weekly_limit FROM accounts WHERE account_id = ?',
      input.accountId,
    );
    if (existing !== undefined) {
      const nextWeeklyLimit =
        input.weeklyLimit !== undefined
          ? input.weeklyLimit
          : existing.weekly_limit === null || existing.weekly_limit === undefined
            ? null
            : Number(existing.weekly_limit);
      await this.db.run(
        `UPDATE accounts SET project_id = COALESCE(?, project_id), provider = ?, preset = ?, email = ?, username = ?,
           credential_ref = ?, imap_endpoint = ?, smtp_endpoint = ?, mock_fixture = ?,
           daily_limit = ?, weekly_limit = ?, display_name = ?, sending_enabled = ?, updated_at = ?
         WHERE account_id = ?`,
        input.projectId ?? null,
        input.provider,
        input.preset ?? null,
        input.email,
        input.username ?? null,
        input.credentialRef ?? null,
        this.endpointToJson(input.imap),
        this.endpointToJson(input.smtp),
        input.mockFixture ?? null,
        input.dailyLimit ?? 10,
        nextWeeklyLimit,
        // Preserve stored values when the caller does not manage these fields.
        input.displayName !== undefined ? input.displayName : (existing.display_name === null ? null : String(existing.display_name)),
        input.sendingEnabled !== undefined
          ? input.sendingEnabled ? 1 : 0
          : Number(existing.sending_enabled ?? 1),
        now,
        input.accountId,
      );
    } else {
      const initialSendingEnabled = input.sendingEnabled === false ? 0 : 1;
      const initialLocalDate = currentLocalDateInTimeZone(
        resolveAccountResetTimeZone({ preset: input.preset ?? null, smtp: input.smtp ?? null }, this.env),
        new Date(Date.parse(now)),
      );
      await this.db.run(
        `INSERT INTO accounts (account_id, project_id, provider, preset, email, username,
           credential_ref, imap_endpoint, smtp_endpoint, mock_fixture, account_status,
           smtp_status, imap_status, daily_limit, sent_today, sent_today_date,
           weekly_limit, sent_week, sent_week_start,
           display_name, sending_enabled, consecutive_failures,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'unknown', 'unknown', ?, 0, ?, ?, 0, NULL, ?, ?, 0, ?, ?)`,
        input.accountId,
        input.projectId ?? 'default',
        input.provider,
        input.preset ?? null,
        input.email,
        input.username ?? null,
        input.credentialRef ?? null,
        this.endpointToJson(input.imap),
        this.endpointToJson(input.smtp),
        input.mockFixture ?? null,
        input.dailyLimit ?? 10,
        initialLocalDate,
        input.weeklyLimit ?? null,
        input.displayName ?? null,
        initialSendingEnabled,
        now,
        now,
      );
    }
    this.providers.delete(input.accountId);
    return await this.get(input.accountId);
  }

  async get(accountId: string): Promise<RegistryAccountView> {
    const row = await this.db.get('SELECT * FROM accounts WHERE account_id = ?', accountId);
    if (row === undefined) {
      throw new Error(`ACCOUNT_NOT_FOUND:${accountId}`);
    }
    return this.toView(row);
  }

  async list(projectId?: string): Promise<RegistryAccountView[]> {
    const rows =
      projectId === undefined
        ? await this.db.all('SELECT * FROM accounts ORDER BY account_id')
        : await this.db.all('SELECT * FROM accounts WHERE project_id = ? ORDER BY account_id', projectId);
    return rows.map((row) => this.toView(row));
  }

  async listByProject(projectId: string): Promise<RegistryAccountView[]> {
    return await this.list(projectId);
  }

  private toView(row: Record<string, unknown>, now: Date = new Date()): RegistryAccountView {
    const quotaWindow = resolveDailyQuotaWindow(
      {
        preset: row.preset === null || row.preset === undefined ? null : String(row.preset),
        smtp_endpoint: row.smtp_endpoint === null || row.smtp_endpoint === undefined ? null : String(row.smtp_endpoint),
      },
      now,
      this.env,
    );
    const nowMs = now.getTime();
    return {
      account_id: String(row.account_id),
      project_id: String(row.project_id),
      provider: String(row.provider),
      preset: row.preset === null ? null : String(row.preset),
      email: String(row.email),
      display_name: row.display_name === null || row.display_name === undefined ? null : String(row.display_name),
      account_status: String(row.account_status),
      sending_enabled: Number(row.sending_enabled ?? 1) === 1,
      smtp_status: String(row.smtp_status),
      imap_status: String(row.imap_status),
      daily_limit: Number(row.daily_limit),
      sent_today: activeSentTodayCount(row, quotaWindow.localDate),
      daily_reset_timezone: quotaWindow.timeZone,
      next_daily_reset_at: quotaWindow.nextResetUtcIso,
      weekly_limit: row.weekly_limit === null || row.weekly_limit === undefined ? null : Number(row.weekly_limit),
      sent_week: activeSentWeekCount(row, nowMs),
      sent_week_start: row.sent_week_start === null || row.sent_week_start === undefined ? null : String(row.sent_week_start),
      weekly_quota_remaining:
        row.weekly_limit === null || row.weekly_limit === undefined || Number(row.weekly_limit) <= 0
          ? null
          : Math.max(0, Number(row.weekly_limit) - activeSentWeekCount(row, nowMs)),
      last_success_at: row.last_success_at === null ? null : String(row.last_success_at),
      last_imap_success_at: row.last_imap_success_at === null || row.last_imap_success_at === undefined ? null : String(row.last_imap_success_at),
      last_smtp_success_at: row.last_smtp_success_at === null || row.last_smtp_success_at === undefined ? null : String(row.last_smtp_success_at),
      consecutive_failures: Number(row.consecutive_failures ?? 0),
      cooldown_until: row.cooldown_until === null || row.cooldown_until === undefined ? null : String(row.cooldown_until),
      last_error: row.last_error === null ? null : String(row.last_error),
      last_checked_at: row.last_checked_at === null ? null : String(row.last_checked_at),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  async setStatus(accountId: string, patch: { status?: string; smtpStatus?: string; imapStatus?: string; lastError?: string | null }): Promise<void> {
    const now = nowIso();
    if (patch.status !== undefined) {
      await this.db.run('UPDATE accounts SET account_status = ?, updated_at = ? WHERE account_id = ?', patch.status, now, accountId);
    }
    if (patch.smtpStatus !== undefined) {
      await this.db.run('UPDATE accounts SET smtp_status = ?, updated_at = ? WHERE account_id = ?', patch.smtpStatus, now, accountId);
    }
    if (patch.imapStatus !== undefined) {
      await this.db.run('UPDATE accounts SET imap_status = ?, updated_at = ? WHERE account_id = ?', patch.imapStatus, now, accountId);
    }
    if (patch.lastError !== undefined) {
      await this.db.run('UPDATE accounts SET last_error = ?, updated_at = ? WHERE account_id = ?', patch.lastError, now, accountId);
    }
  }

  async recordSendSuccess(accountId: string): Promise<void> {
    const now = nowIso();
    const nowMs = Date.parse(now);
    const nowDate = new Date(nowMs);
    const utcToday = now.slice(0, 10);
    const row = await this.db.get(
      'SELECT preset, smtp_endpoint, sent_today, sent_today_date, sent_week, sent_week_start FROM accounts WHERE account_id = ?',
      accountId,
    );
    const quotaTz = resolveAccountResetTimeZone(
      {
        preset: row?.preset === null || row?.preset === undefined ? null : String(row.preset),
        smtp_endpoint: row?.smtp_endpoint === null || row?.smtp_endpoint === undefined ? null : String(row.smtp_endpoint),
      },
      this.env,
    );
    const localToday = currentLocalDateInTimeZone(quotaTz, nowDate);
    const nextSentToday = activeSentTodayCount(row ?? {}, localToday) + 1;
    const prevStartRaw = row?.sent_week_start;
    const prevStartMs =
      prevStartRaw === null || prevStartRaw === undefined || String(prevStartRaw).trim() === ''
        ? Number.NaN
        : Date.parse(`${String(prevStartRaw).slice(0, 10)}T00:00:00Z`);
    const rollWindow = !Number.isFinite(prevStartMs) || nowMs - prevStartMs >= WEEKLY_WINDOW_MS;
    const nextSentWeek = rollWindow ? 1 : Math.max(0, Number(row?.sent_week ?? 0)) + 1;
    const nextWeekStart = rollWindow ? utcToday : String(prevStartRaw).slice(0, 10);
    await this.db.run(
      `UPDATE accounts SET sent_today = ?, sent_today_date = ?,
         sent_week = ?, sent_week_start = ?,
         last_success_at = ?, last_smtp_success_at = ?,
         smtp_status = 'ok', last_error = NULL, consecutive_failures = 0,
         cooldown_until = NULL, updated_at = ?
       WHERE account_id = ?`,
      nextSentToday,
      localToday,
      nextSentWeek,
      nextWeekStart,
      now,
      now,
      now,
      accountId,
    );
  }

  async recordSendFailure(accountId: string, errorCode: string, message: string): Promise<void> {
    const now = nowIso();
    const smtpStatus = errorCode === 'AUTH_FAILED' ? 'auth_failed' : errorCode === 'CONNECTION_FAILED' || errorCode === 'TIMEOUT' ? 'unreachable' : 'error';
    // V0.6 / V18.0: tiered per-account cooldown isolation.
    //   - 554 MI:STC (account daily cap / risk control) or repeated consecutive
    //     provider rejections (>=2nd failure): full 60m cooldown (or env override).
    //   - Isolated first 451 MI:SFQ (per-minute rate limit): 20m breather.
    //   - Isolated first 550 DT:SPM (per-message content reject): 15m breather.
    const combined = `${errorCode} ${message}`;
    const weeklyCapped = PROVIDER_WEEKLY_CAP_RE.test(combined);
    const restricted = PROVIDER_RESTRICTED_RE.test(combined) || weeklyCapped;
    let cooldownUntil: string | null = null;
    if (restricted) {
      const override = envCooldownMinutes();
      let mins = override ?? (weeklyCapped ? WEEKLY_CAP_COOLDOWN_MINUTES : 60);
      if (override === null && !weeklyCapped && !PROVIDER_DAILY_CAP_RE.test(combined)) {
        const prev = await this.db.get(
          'SELECT consecutive_failures FROM accounts WHERE account_id = ?',
          accountId,
        );
        const priorConsecutive = Number(prev?.consecutive_failures ?? 0);
        if (priorConsecutive === 0) {
          if (PROVIDER_CONTENT_FILTER_RE.test(combined)) {
            mins = 15;
          } else if (PROVIDER_RATE_LIMIT_RE.test(combined)) {
            mins = 20;
          }
        }
      }
      cooldownUntil = new Date(Date.now() + mins * 60_000).toISOString();
    }
    await this.db.run(
      `UPDATE accounts SET smtp_status = ?, last_error = ?,
         consecutive_failures = consecutive_failures + 1,
         cooldown_until = ${cooldownUntil === null ? 'cooldown_until' : '?'}, updated_at = ?
       WHERE account_id = ?`,
      ...(cooldownUntil === null
        ? [smtpStatus, `${errorCode}: ${message.slice(0, 300)}`, now, accountId]
        : [smtpStatus, `${errorCode}: ${message.slice(0, 300)}`, cooldownUntil, now, accountId]),
    );
  }

  /**
   * Auto-cooldown one account when rolling-hour bounce rate exceeds threshold
   * (default >5% over >=20 sends, or >=3 bounces absolute emergency trip).
   */
  async recordBounceRateCooldown(
    accountId: string,
    bounces1h: number,
    sent1h: number,
    rateThreshold = 0.05,
    minSentSample = bounceMinSentSample(),
  ): Promise<boolean> {
    if (bounces1h <= 0) {
      return false;
    }
    const emergencyTrip = bounces1h >= 3;
    const rateTrip = sent1h >= minSentSample && bounces1h / sent1h > rateThreshold;
    if (!emergencyTrip && !rateTrip) {
      return false;
    }
    const now = nowIso();
    const cooldownUntil = new Date(Date.now() + cooldownMinutes() * 60_000).toISOString();
    const pct = sent1h > 0 ? ((bounces1h / sent1h) * 100).toFixed(1) : '100.0';
    await this.db.run(
      `UPDATE accounts SET smtp_status = 'error', last_error = ?, cooldown_until = ?, updated_at = ?
       WHERE account_id = ?`,
      `BOUNCE_RATE_EXCEEDED: ${bounces1h}/${sent1h} (${pct}%) in rolling 1h`,
      cooldownUntil,
      now,
      accountId,
    );
    return true;
  }

  /**
   * V0.6 / V18.1: stamp the last successful IMAP touch (health surfaces, P10)
   * and clear stale resolved IMAP errors without masking active SMTP faults.
   */
  async recordImapSuccess(accountId: string): Promise<void> {
    const now = nowIso();
    const row = await this.db.get(
      'SELECT smtp_status, consecutive_failures, cooldown_until, last_error FROM accounts WHERE account_id = ?',
      accountId,
    );
    const clearMode = row === undefined ? 'none' : classifyImapSuccessErrorClear(row, Date.parse(now));
    if (clearMode === 'imap_error') {
      const prevError = String(row!.last_error);
      await this.db.run(
        `UPDATE accounts
           SET imap_status = 'ok',
               last_imap_success_at = ?,
               last_error = CASE WHEN last_error = ? THEN NULL ELSE last_error END,
               updated_at = ?
         WHERE account_id = ?`,
        now,
        prevError,
        now,
        accountId,
      );
      return;
    }
    if (clearMode === 'healthy_both') {
      const prevError = String(row!.last_error);
      await this.db.run(
        `UPDATE accounts
           SET imap_status = 'ok',
               last_imap_success_at = ?,
               last_error = CASE WHEN last_error = ? AND smtp_status = 'ok' AND consecutive_failures = 0 THEN NULL ELSE last_error END,
               updated_at = ?
         WHERE account_id = ?`,
        now,
        prevError,
        now,
        accountId,
      );
      return;
    }
    await this.db.run(
      `UPDATE accounts SET imap_status = 'ok', last_imap_success_at = ?, updated_at = ? WHERE account_id = ?`,
      now,
      now,
      accountId,
    );
  }

  /**
   * V0.6: hard gate for every send path of one account. Throws when the
   * account is disabled, explicitly switched off, or cooling down. Check is
   * per-account — a blocked account never blocks its siblings (P2 #8).
   */
  async assertSendable(accountId: string): Promise<void> {
    const row = await this.db.get(
      'SELECT account_status, sending_enabled, cooldown_until, weekly_limit, sent_week, sent_week_start, account_id FROM accounts WHERE account_id = ?',
      accountId,
    );
    if (row === undefined) {
      throw new Error(`ACCOUNT_NOT_FOUND:${accountId}`);
    }
    if (String(row.account_status) !== 'active') {
      throw new EmailMcpError('ACCOUNT_NOT_ACTIVE', `account ${accountId} is ${row.account_status}`);
    }
    if (Number(row.sending_enabled ?? 1) !== 1) {
      throw new EmailMcpError('ACCOUNT_SEND_DISABLED', `sending is disabled for account ${accountId}`);
    }
    const cooldown = row.cooldown_until === null || row.cooldown_until === undefined ? null : String(row.cooldown_until);
    if (cooldown !== null && Date.parse(cooldown) > Date.now()) {
      throw new EmailMcpError(
        'ACCOUNT_COOLDOWN',
        `account ${accountId} is in cooldown until ${cooldown} (provider restriction or repeated failures)`,
      );
    }
    const weeklyLimit = row.weekly_limit === null || row.weekly_limit === undefined ? null : Number(row.weekly_limit);
    if (weeklyLimit !== null && weeklyLimit > 0) {
      const sentWeek = activeSentWeekCount(row);
      if (sentWeek >= weeklyLimit) {
        throw new EmailMcpError(
          'WEEKLY_LIMIT_REACHED',
          `account ${accountId} reached rolling 7-day send limit (${sentWeek}/${weeklyLimit})`,
        );
      }
    }
  }

  /**
   * Roll each account's sent_today counter in its provider reset timezone
   * (Asia/Shanghai for NetEase accounts -> 00:00 CST = 16:00 UTC; UTC for
   * mock/generic accounts). On day rollover, automatically recover a prior-day
   * MI:STC daily-cap error whose cooldown has expired without ever clearing
   * auth_failed, unreachable, bounce-rate, or weekly-cap states.
   */
  async rollDailyCountersIfNeeded(now: Date = new Date()): Promise<void> {
    const nowMs = now.getTime();
    const nowStr = now.toISOString();
    const rows = await this.db.all(
      `SELECT account_id, preset, smtp_endpoint, sent_today, sent_today_date,
              smtp_status, consecutive_failures, cooldown_until, last_error
         FROM accounts`,
    );
    for (const row of rows) {
      const accountId = String(row.account_id);
      const quotaWindow = resolveDailyQuotaWindow(
        {
          preset: row.preset === null || row.preset === undefined ? null : String(row.preset),
          smtp_endpoint: row.smtp_endpoint === null || row.smtp_endpoint === undefined ? null : String(row.smtp_endpoint),
        },
        now,
        this.env,
      );
      const prevDate =
        row.sent_today_date === null || row.sent_today_date === undefined
          ? null
          : String(row.sent_today_date).slice(0, 10);
      const rolled = prevDate === null || prevDate < quotaWindow.localDate;
      const recoverCap = isRecoverablePriorDayDailyCap(
        row,
        nowMs,
        Date.parse(quotaWindow.windowStartUtcIso),
        rolled,
      );
      if (rolled && recoverCap) {
        const prevError = String(row.last_error);
        await this.db.run(
          `UPDATE accounts
              SET sent_today = 0,
                  sent_today_date = ?,
                  smtp_status = CASE WHEN smtp_status = 'error' AND last_error = ? THEN 'ok' ELSE smtp_status END,
                  consecutive_failures = CASE WHEN smtp_status = 'error' AND last_error = ? THEN 0 ELSE consecutive_failures END,
                  cooldown_until = CASE WHEN smtp_status = 'error' AND last_error = ? THEN NULL ELSE cooldown_until END,
                  last_error = CASE WHEN smtp_status = 'error' AND last_error = ? THEN NULL ELSE last_error END,
                  updated_at = ?
            WHERE account_id = ?`,
          quotaWindow.localDate,
          prevError,
          prevError,
          prevError,
          prevError,
          nowStr,
          accountId,
        );
      } else if (rolled) {
        await this.db.run(
          `UPDATE accounts SET sent_today = 0, sent_today_date = ?, updated_at = ? WHERE account_id = ?`,
          quotaWindow.localDate,
          nowStr,
          accountId,
        );
      } else if (recoverCap) {
        const prevError = String(row.last_error);
        await this.db.run(
          `UPDATE accounts
              SET smtp_status = 'ok',
                  consecutive_failures = 0,
                  cooldown_until = NULL,
                  last_error = NULL,
                  updated_at = ?
            WHERE account_id = ? AND smtp_status = 'error' AND last_error = ? AND sent_today = 0`,
          nowStr,
          accountId,
          prevError,
        );
      }
    }
  }

  async remainingWeeklyQuota(accountId: string): Promise<number | null> {
    const row = await this.db.get(
      'SELECT weekly_limit, sent_week, sent_week_start FROM accounts WHERE account_id = ?',
      accountId,
    );
    if (row === undefined || row.weekly_limit === null || row.weekly_limit === undefined) {
      return null;
    }
    const weeklyLimit = Number(row.weekly_limit);
    if (!Number.isFinite(weeklyLimit) || weeklyLimit <= 0) {
      return null;
    }
    return Math.max(0, weeklyLimit - activeSentWeekCount(row));
  }

  async remainingQuota(accountId: string, now: Date = new Date()): Promise<number> {
    const row = await this.db.get(
      'SELECT preset, smtp_endpoint, daily_limit, sent_today, sent_today_date, weekly_limit, sent_week, sent_week_start FROM accounts WHERE account_id = ?',
      accountId,
    );
    if (row === undefined) {
      return 0;
    }
    const quotaTz = resolveAccountResetTimeZone(
      {
        preset: row.preset === null || row.preset === undefined ? null : String(row.preset),
        smtp_endpoint: row.smtp_endpoint === null || row.smtp_endpoint === undefined ? null : String(row.smtp_endpoint),
      },
      this.env,
    );
    const localToday = currentLocalDateInTimeZone(quotaTz, now);
    const dailyRemaining = Math.max(0, Number(row.daily_limit) - activeSentTodayCount(row, localToday));
    if (row.weekly_limit === null || row.weekly_limit === undefined || Number(row.weekly_limit) <= 0) {
      return dailyRemaining;
    }
    const weeklyRemaining = Math.max(0, Number(row.weekly_limit) - activeSentWeekCount(row, now.getTime()));
    return Math.min(dailyRemaining, weeklyRemaining);
  }

  /** Build (and cache) a live provider for a registry account. */
  async providerFor(accountId: string): Promise<EmailProvider> {
    const cached = this.providers.get(accountId);
    if (cached !== undefined) {
      return cached;
    }
    const config = await this.resolvedConfigFor(accountId);
    const provider = createProvider(config, this.providerOptions);
    this.providers.set(accountId, provider);
    return provider;
  }

  /** Resolved config for a registry account (password stays in memory only). */
  async resolvedConfigFor(accountId: string): Promise<ResolvedAccountConfig> {
    const row = await this.db.get('SELECT * FROM accounts WHERE account_id = ?', accountId);
    if (row === undefined) {
      throw new Error(`ACCOUNT_NOT_FOUND:${accountId}`);
    }
    const password = this.resolvePassword(String(row.credential_ref ?? ''));
    // Endpoint fallback: DB value first, then the account's preset endpoints.
    // Keeps REST upserts (which may omit imap/smtp) functional for preset accounts.
    const presetDef = row.preset === null ? undefined : getPreset(String(row.preset));
    const imap = this.jsonToEndpoint(row.imap_endpoint === null ? null : String(row.imap_endpoint))
      ?? presetDef?.imap
      ?? null;
    const smtp = this.jsonToEndpoint(row.smtp_endpoint === null ? null : String(row.smtp_endpoint))
      ?? presetDef?.smtp
      ?? null;
    const config: ResolvedAccountConfig = {
      id: String(row.account_id),
      projectId: String(row.project_id),
      label: String(row.email),
      email: String(row.email),
      provider: String(row.provider) as ProviderKind,
      preset: row.preset === null ? null : String(row.preset),
      username: row.username === null ? String(row.email) : String(row.username),
      password,
      imap:
        imap === null
          ? null
          : { host: imap.host, port: imap.port, secure: imap.secure, requireTls: imap.requireTls },
      smtp:
        smtp === null
          ? null
          : { host: smtp.host, port: smtp.port, secure: smtp.secure, requireTls: smtp.requireTls },
      enabled: String(row.account_status) === 'active',
      sendEnabled: Number(row.sending_enabled ?? 1) === 1,
      mockFixture: row.mock_fixture === null ? null : String(row.mock_fixture),
      verificationStatus: 'configured',
    };
    return config;
  }

  /** credential_ref names an env var; the value never touches disk or logs. */
  private resolvePassword(credentialRef: string): string | null {
    if (credentialRef.length === 0) {
      return null;
    }
    const value = process.env[credentialRef];
    if (value === undefined || value.length === 0) {
      this.logger.warn('credential_env_missing', { credential_ref: credentialRef });
      return null;
    }
    return value;
  }

  private readonly closingProviders = new WeakMap<EmailProvider, Promise<void>>();
  private readonly inflightCloses = new Set<Promise<void>>();

  private startClose(provider: EmailProvider): Promise<void> {
    let closePromise = this.closingProviders.get(provider);
    if (closePromise === undefined) {
      closePromise = Promise.resolve()
        .then(() => provider.close())
        .then(() => undefined, () => undefined);
      this.closingProviders.set(provider, closePromise);
      this.inflightCloses.add(closePromise);
      const tracked = closePromise;
      void tracked.finally(() => this.inflightCloses.delete(tracked));
    }
    return closePromise;
  }

  /** Close only if the cached provider is still the exact instance obtained by caller. */
  async closeProviderIfSame(accountId: string, expected?: EmailProvider): Promise<void> {
    const current = this.providers.get(accountId);
    if (current === undefined) {
      if (expected !== undefined) {
        const prev = this.closingProviders.get(expected);
        if (prev !== undefined) await prev;
      }
      return;
    }
    if (expected !== undefined && current !== expected) {
      return;
    }
    this.providers.delete(accountId);
    await this.startClose(current);
  }

  async closeProvider(accountId: string): Promise<void> {
    await this.closeProviderIfSame(accountId);
  }

  async closeAll(): Promise<void> {
    const active = [...this.providers.values()];
    this.providers.clear();
    await Promise.allSettled([...active.map((provider) => this.startClose(provider)), ...this.inflightCloses]);
  }
}
