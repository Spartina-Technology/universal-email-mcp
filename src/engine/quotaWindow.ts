/**
 * Provider daily quota reset window domain model (V18.3).
 *
 * Different mail providers reset their daily send caps at midnight in their
 * own local timezone (for example NetEase Enterprise / qiye.163.com resets at
 * 00:00 Asia/Shanghai = 16:00 UTC, whereas mock and generic providers default
 * to UTC midnight). Keeping timezone resolution and DST-safe midnight math in
 * one pure zero-dependency module guarantees AccountRegistry, reports, and
 * workers agree on every boundary.
 */

export const NETEASE_RESET_TIMEZONE = 'Asia/Shanghai';
export const DEFAULT_RESET_TIMEZONE = 'UTC';

const NETEASE_SMTP_HOST_RE = /(?:^|\.)(?:qiye\.163\.com|163\.com|126\.com)$/i;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface QuotaWindowAccountShape {
  preset?: string | null;
  smtp_endpoint?: string | null;
  smtp?: { host?: string | null } | null;
}

export interface DailyQuotaWindow {
  timeZone: string;
  localDate: string;
  windowStartUtcIso: string;
  nextResetUtcIso: string;
}

interface LocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();
const dateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getDateFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = dateFormatterCache.get(timeZone);
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dateFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = dateTimeFormatterCache.get(timeZone);
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    dateTimeFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export function isValidTimeZone(timeZone: string): boolean {
  const trimmed = timeZone.trim();
  if (trimmed.length === 0) {
    return false;
  }
  try {
    getDateFormatter(trimmed);
    return true;
  } catch {
    return false;
  }
}

function extractSmtpHost(account: QuotaWindowAccountShape): string | null {
  if (typeof account.smtp?.host === 'string' && account.smtp.host.trim().length > 0) {
    return account.smtp.host.trim().toLowerCase();
  }
  if (typeof account.smtp_endpoint === 'string' && account.smtp_endpoint.trim().length > 0) {
    try {
      const parsed = JSON.parse(account.smtp_endpoint) as { host?: unknown };
      if (typeof parsed.host === 'string' && parsed.host.trim().length > 0) {
        return parsed.host.trim().toLowerCase();
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Resolve the IANA timezone governing an account's daily send quota reset.
 *
 * Precedence:
 *   1. Explicit valid `env.EMAIL_DAILY_RESET_TIMEZONE` override.
 *   2. `'Asia/Shanghai'` when preset is `'netease-enterprise'` / `'netease*'`
 *      (or when the configured SMTP host belongs to NetEase mail).
 *   3. `'UTC'` for mock and all other presets (100% backward compatible).
 */
export function resolveAccountResetTimeZone(
  account: QuotaWindowAccountShape,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env.EMAIL_DAILY_RESET_TIMEZONE?.trim();
  if (explicit !== undefined && explicit.length > 0 && isValidTimeZone(explicit)) {
    return explicit;
  }
  const preset = account.preset?.trim().toLowerCase() ?? '';
  if (preset === 'netease-enterprise' || preset.startsWith('netease')) {
    return NETEASE_RESET_TIMEZONE;
  }
  const smtpHost = extractSmtpHost(account);
  if (smtpHost !== null && NETEASE_SMTP_HOST_RE.test(smtpHost)) {
    return NETEASE_RESET_TIMEZONE;
  }
  return DEFAULT_RESET_TIMEZONE;
}

function readLocalDateTimeParts(timeZone: string, instant: Date): LocalDateTimeParts {
  const parts = getDateTimeFormatter(timeZone).formatToParts(instant);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number.parseInt(part.value, 10);
    else if (part.type === 'month') month = Number.parseInt(part.value, 10);
    else if (part.type === 'day') day = Number.parseInt(part.value, 10);
    else if (part.type === 'hour') hour = Number.parseInt(part.value, 10);
    else if (part.type === 'minute') minute = Number.parseInt(part.value, 10);
    else if (part.type === 'second') second = Number.parseInt(part.value, 10);
  }
  if (hour === 24) {
    hour = 0;
  }
  return { year, month, day, hour, minute, second };
}

function timeZoneOffsetMs(utcMs: number, timeZone: string): number {
  const wholeSecondMs = Math.floor(utcMs / 1000) * 1000;
  const local = readLocalDateTimeParts(timeZone, new Date(wholeSecondMs));
  const localAsUtcMs = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour,
    local.minute,
    local.second,
    0,
  );
  return localAsUtcMs - wholeSecondMs;
}

function parseYmd(localDateYmd: string): { year: number; month: number; day: number } {
  const match = YMD_RE.exec(localDateYmd);
  if (match === null) {
    throw new Error(`Invalid local date "${localDateYmd}"`);
  }
  return {
    year: Number.parseInt(match[1]!, 10),
    month: Number.parseInt(match[2]!, 10),
    day: Number.parseInt(match[3]!, 10),
  };
}

function addCalendarDays(localDateYmd: string, days: number): string {
  const { year, month, day } = parseYmd(localDateYmd);
  const next = new Date(Date.UTC(year, month - 1, day + days));
  const y = String(next.getUTCFullYear()).padStart(4, '0');
  const m = String(next.getUTCMonth() + 1).padStart(2, '0');
  const d = String(next.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Return the YYYY-MM-DD calendar date of `now` in `timeZone` using Intl.DateTimeFormat. */
export function currentLocalDateInTimeZone(timeZone: string, now: Date = new Date()): string {
  const parts = getDateFormatter(timeZone).formatToParts(now);
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/**
 * Resolve the exact UTC Date corresponding to 00:00:00 of `localDateYmd` in
 * `timeZone`, safely handling DST transitions via fixed-point offset refinement.
 */
export function localMidnightToUtc(localDateYmd: string, timeZone: string): Date {
  const { year, month, day } = parseYmd(localDateYmd);
  const wallMidnightAsUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') {
    return new Date(wallMidnightAsUtcMs);
  }
  let candidateMs = wallMidnightAsUtcMs - timeZoneOffsetMs(wallMidnightAsUtcMs, timeZone);
  for (let pass = 0; pass < 3; pass += 1) {
    const offsetAtCandidate = timeZoneOffsetMs(candidateMs, timeZone);
    const refinedMs = wallMidnightAsUtcMs - offsetAtCandidate;
    if (refinedMs === candidateMs) {
      break;
    }
    candidateMs = refinedMs;
  }
  // Guard rare midnight-DST-skip zones where 00:00 does not exist locally.
  if (currentLocalDateInTimeZone(timeZone, new Date(candidateMs)) < localDateYmd) {
    candidateMs += 60 * 60_000;
  }
  return new Date(candidateMs);
}

/** Return the UTC ISO timestamp of the start of `now`'s local day in `timeZone`. */
export function windowStartUtcIso(timeZone: string, now: Date = new Date()): string {
  const localToday = currentLocalDateInTimeZone(timeZone, now);
  return localMidnightToUtc(localToday, timeZone).toISOString();
}

/** Return the UTC ISO timestamp of the next local midnight reset after `now` in `timeZone`. */
export function nextResetUtcIso(timeZone: string, now: Date = new Date()): string {
  const localToday = currentLocalDateInTimeZone(timeZone, now);
  const localTomorrow = addCalendarDays(localToday, 1);
  return localMidnightToUtc(localTomorrow, timeZone).toISOString();
}

/** Compute the full daily quota window for an account at instant `now`. */
export function resolveDailyQuotaWindow(
  account: QuotaWindowAccountShape,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): DailyQuotaWindow {
  const timeZone = resolveAccountResetTimeZone(account, env);
  const localDate = currentLocalDateInTimeZone(timeZone, now);
  return {
    timeZone,
    localDate,
    windowStartUtcIso: localMidnightToUtc(localDate, timeZone).toISOString(),
    nextResetUtcIso: localMidnightToUtc(addCalendarDays(localDate, 1), timeZone).toISOString(),
  };
}
