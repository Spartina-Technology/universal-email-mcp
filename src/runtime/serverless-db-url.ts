/**
 * Resolve the Email engine database for a Vercel function.
 *
 * Only Email-specific variables are accepted: generic DATABASE_URL may point
 * at the CRM or another business system. Preview must never inherit the
 * production URL. Values copied between dashboards sometimes retain quotes
 * or a SQLAlchemy dialect prefix; normalize those without logging the value.
 */
export function resolveServerlessDatabaseUrl(env: NodeJS.ProcessEnv): string {
  const vercelEnv = env.VERCEL_ENV;
  const isPreview = vercelEnv === 'preview';
  const vercelRuntime = vercelEnv !== undefined || env.VERCEL_TARGET_ENV !== undefined;
  const raw = isPreview
    ? env.EMAIL_PREVIEW_DB_URL
    : env.EMAIL_ENGINE_DB_URL ?? (vercelRuntime ? undefined : env.EMAIL_PREVIEW_DB_URL);
  const name = isPreview
    ? 'EMAIL_PREVIEW_DB_URL'
    : env.EMAIL_ENGINE_DB_URL !== undefined || vercelRuntime
      ? 'EMAIL_ENGINE_DB_URL'
      : 'EMAIL_ENGINE_DB_URL or EMAIL_PREVIEW_DB_URL';
  if (raw === undefined || raw.trim().length === 0) {
    throw new Error(
      isPreview
        ? 'EMAIL_PREVIEW_DB_URL is not configured; preview must not fall back to production'
        : 'EMAIL_ENGINE_DB_URL is not configured',
    );
  }
  let value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  value = value.replace(/^postgres(?:ql)?\+asyncpg:\/\//i, 'postgresql://');
  if (vercelRuntime && !value.startsWith('postgres://') && !value.startsWith('postgresql://')) {
    throw new Error(`${name} requires a postgres URL in Vercel; SQLite fallback is disabled`);
  }
  return value;
}
