import { describe, expect, it } from 'vitest';

import { resolveServerlessDatabaseUrl } from '../../src/runtime/serverless-db-url.js';

const PROD = 'postgresql://user:pass@example.neon.tech/email_engine?sslmode=require';
const PREVIEW = 'postgresql://user:pass@example.neon.tech/email_engine_preview?sslmode=require';

describe('resolveServerlessDatabaseUrl', () => {
  it('uses the production database only for production', () => {
    expect(resolveServerlessDatabaseUrl({
      VERCEL_ENV: 'production',
      EMAIL_ENGINE_DB_URL: PROD,
      EMAIL_PREVIEW_DB_URL: PREVIEW,
    })).toBe(PROD);
  });

  it('never falls back to production in preview', () => {
    expect(resolveServerlessDatabaseUrl({
      VERCEL_ENV: 'preview',
      EMAIL_ENGINE_DB_URL: PROD,
      EMAIL_PREVIEW_DB_URL: PREVIEW,
    })).toBe(PREVIEW);
    expect(() => resolveServerlessDatabaseUrl({
      VERCEL_ENV: 'preview',
      EMAIL_ENGINE_DB_URL: PROD,
    })).toThrow(/EMAIL_PREVIEW_DB_URL/);
  });

  it('normalizes migrated SQLAlchemy prefixes, whitespace and wrapping quotes', () => {
    expect(resolveServerlessDatabaseUrl({
      VERCEL_ENV: 'production',
      EMAIL_ENGINE_DB_URL: `  "postgresql+asyncpg://user:pass@example.neon.tech/email_engine?sslmode=require"  `,
    })).toBe(PROD);
  });

  it('rejects a SQLite/file value with a safe configuration error', () => {
    expect(() => resolveServerlessDatabaseUrl({
      VERCEL_ENV: 'production',
      EMAIL_ENGINE_DB_URL: '/var/tmp/email.db',
    })).toThrow(/requires a postgres URL/);
  });

  it('does not use a standalone generic DATABASE_URL because it may belong to another system', () => {
    expect(() => resolveServerlessDatabaseUrl({
      VERCEL_ENV: 'production',
      DATABASE_URL: PROD,
    })).toThrow(/EMAIL_ENGINE_DB_URL/);
  });

});
