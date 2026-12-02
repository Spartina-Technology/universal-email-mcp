import type { Logger } from '../core/logger.js';
import { EngineDatabase, type EmailStore } from './db.js';
import { PgEngineDatabase } from './pg.js';

/**
 * Engine storage factory. A `postgres://` / `postgresql://` URL selects the
 * Neon PostgreSQL store (serverless-ready); anything else is treated as a
 * local SQLite file path — preserving the historical EMAIL_MCP_ENGINE_DB /
 * EMAIL_MCP_DATA_DIR/engine.db behavior unchanged.
 */
export function isPostgresUrl(url: string): boolean {
  return url.startsWith('postgres://') || url.startsWith('postgresql://');
}

export async function createEngineDatabase(opts: { url: string; logger: Logger }): Promise<EmailStore> {
  if (isPostgresUrl(opts.url)) {
    const store = new PgEngineDatabase(opts.url, opts.logger);
    await store.initialize();
    return store;
  }
  return new EngineDatabase(opts.url, opts.logger);
}
