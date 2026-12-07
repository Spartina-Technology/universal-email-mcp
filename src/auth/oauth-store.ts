import type { EmailStore } from '../engine/db.js';
import { ACCESS_TOKEN_TTL_SECONDS, REFRESH_TOKEN_TTL_SECONDS, tokenHash } from './oauth-crypto.js';

/**
 * V0.5 — OAuth authorization state, persisted in the engine database
 * (SQLite for the daemon, Neon PostgreSQL for serverless — same EmailStore
 * contract, same tables on both dialects).
 *
 * Secrets are NEVER stored in plaintext: authorization codes, access tokens
 * and refresh tokens are stored as SHA-256 hashes and compared by hash.
 */

export interface OAuthClientRecord {
  client_id: string;
  client_name: string;
  redirect_uris: string; // JSON array of strings
  grant_types: string; // JSON array
  response_types: string; // JSON array
  token_endpoint_auth_method: string;
  scope: string; // space-separated granted-scope ceiling
  created_at: string;
  registration_type: 'dynamic' | 'static';
}

export interface OAuthCodeRecord {
  code_hash: string;
  client_id: string;
  redirect_uri: string;
  scope: string;
  resource: string;
  code_challenge: string;
  code_challenge_method: string;
  expires_at: string;
  created_at: string;
  used_at: string | null;
}

export interface OAuthTokenRecord {
  token_hash: string;
  token_type: 'access' | 'refresh';
  client_id: string;
  scope: string;
  resource: string;
  expires_at: string;
  created_at: string;
  revoked_at: string | null;
  rotated_at: string | null;
}

const ISO = (ms: number): string => new Date(ms).toISOString();

export class OAuthStore {
  constructor(private readonly db: EmailStore) {}

  // ---------------------------------------------------------------- clients

  async createClient(client: {
    client_id: string;
    client_name: string;
    redirect_uris: string[];
    grant_types: string[];
    response_types: string[];
    token_endpoint_auth_method: string;
    scope: string;
    registration_type: 'dynamic' | 'static';
  }): Promise<OAuthClientRecord> {
    const now = ISO(Date.now());
    await this.db.run(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, scope, registration_type, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      client.client_id,
      client.client_name,
      JSON.stringify(client.redirect_uris),
      JSON.stringify(client.grant_types),
      JSON.stringify(client.response_types),
      client.token_endpoint_auth_method,
      client.scope,
      client.registration_type,
      now,
    );
    return {
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uris: JSON.stringify(client.redirect_uris),
      grant_types: JSON.stringify(client.grant_types),
      response_types: JSON.stringify(client.response_types),
      token_endpoint_auth_method: client.token_endpoint_auth_method,
      scope: client.scope,
      created_at: now,
      registration_type: client.registration_type,
    };
  }

  async getClient(clientId: string): Promise<OAuthClientRecord | undefined> {
    const row = await this.db.get(`SELECT * FROM oauth_clients WHERE client_id = ?`, clientId);
    return row === undefined ? undefined : (row as unknown as OAuthClientRecord);
  }

  redirectUris(client: OAuthClientRecord): string[] {
    try {
      const parsed: unknown = JSON.parse(client.redirect_uris);
      return Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === 'string') : [];
    } catch {
      return [];
    }
  }

  // ---------------------------------------------------------- auth codes

  async createCode(record: {
    code: string;
    client_id: string;
    redirect_uri: string;
    scope: string;
    resource: string;
    code_challenge: string;
    code_challenge_method: string;
    ttlSeconds: number;
  }): Promise<void> {
    const now = Date.now();
    await this.db.run(
      `INSERT INTO oauth_auth_codes (code_hash, client_id, redirect_uri, scope, resource, code_challenge, code_challenge_method, expires_at, created_at, used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      tokenHash(record.code),
      record.client_id,
      record.redirect_uri,
      record.scope,
      record.resource,
      record.code_challenge,
      record.code_challenge_method,
      ISO(now + record.ttlSeconds * 1000),
      ISO(now),
    );
  }

  async getCode(code: string): Promise<OAuthCodeRecord | undefined> {
    const row = await this.db.get(`SELECT * FROM oauth_auth_codes WHERE code_hash = ?`, tokenHash(code));
    return row === undefined ? undefined : (row as unknown as OAuthCodeRecord);
  }

  /**
   * Atomically consume an authorization code (single use). Returns true when
   * this call is the one that consumed it; false when already used/unknown.
   */
  async consumeCode(code: string): Promise<boolean> {
    return await this.db.transaction(async () => {
      const hash = tokenHash(code);
      const row = await this.db.get(
        `SELECT used_at FROM oauth_auth_codes WHERE code_hash = ?`,
        hash,
      );
      if (row === undefined || row.used_at !== null) {
        return false;
      }
      await this.db.run(
        `UPDATE oauth_auth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL`,
        ISO(Date.now()),
        hash,
      );
      return true;
    });
  }

  // ------------------------------------------------------------- tokens

  async createTokens(record: {
    accessToken: string;
    refreshToken: string;
    client_id: string;
    scope: string;
    resource: string;
  }): Promise<void> {
    const now = Date.now();
    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO oauth_tokens (token_hash, token_type, client_id, scope, resource, expires_at, created_at, revoked_at, rotated_at)
         VALUES (?, 'access', ?, ?, ?, ?, ?, NULL, NULL)`,
        tokenHash(record.accessToken),
        record.client_id,
        record.scope,
        record.resource,
        ISO(now + ACCESS_TOKEN_TTL_SECONDS * 1000),
        ISO(now),
      );
      await this.db.run(
        `INSERT INTO oauth_tokens (token_hash, token_type, client_id, scope, resource, expires_at, created_at, revoked_at, rotated_at)
         VALUES (?, 'refresh', ?, ?, ?, ?, ?, NULL, NULL)`,
        tokenHash(record.refreshToken),
        record.client_id,
        record.scope,
        record.resource,
        ISO(now + REFRESH_TOKEN_TTL_SECONDS * 1000),
        ISO(now),
      );
    });
  }

  async getAccessToken(accessToken: string): Promise<OAuthTokenRecord | undefined> {
    const row = await this.db.get(
      `SELECT * FROM oauth_tokens WHERE token_hash = ? AND token_type = 'access'`,
      tokenHash(accessToken),
    );
    return row === undefined ? undefined : (row as unknown as OAuthTokenRecord);
  }

  async getRefreshToken(refreshToken: string): Promise<OAuthTokenRecord | undefined> {
    const row = await this.db.get(
      `SELECT * FROM oauth_tokens WHERE token_hash = ? AND token_type = 'refresh'`,
      tokenHash(refreshToken),
    );
    return row === undefined ? undefined : (row as unknown as OAuthTokenRecord);
  }

  /**
   * Rotate a refresh token (public clients MUST rotate — OAuth 2.1 §4.3.1):
   * the presented refresh token is marked rotated and cannot be reused; a
   * fresh refresh token (same client/scope/resource) must be created by the
   * caller in the same transaction window.
   */
  async markRefreshRotated(refreshToken: string): Promise<void> {
    await this.db.run(
      `UPDATE oauth_tokens SET rotated_at = ? WHERE token_hash = ? AND token_type = 'refresh' AND rotated_at IS NULL AND revoked_at IS NULL`,
      ISO(Date.now()),
      tokenHash(refreshToken),
    );
  }

  async revokeToken(token: string): Promise<void> {
    await this.db.run(
      `UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL`,
      ISO(Date.now()),
      tokenHash(token),
    );
  }

  /** Revoke every token of a client (used when a consent is withdrawn). */
  async revokeAllClientTokens(clientId: string): Promise<void> {
    await this.db.run(
      `UPDATE oauth_tokens SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL`,
      ISO(Date.now()),
      clientId,
    );
  }

  // ------------------------------------------------------------ consents

  async recordConsent(clientId: string, scope: string): Promise<void> {
    await this.db.run(
      `INSERT INTO oauth_consents (client_id, scope, approved_at) VALUES (?, ?, ?)`,
      clientId,
      scope,
      ISO(Date.now()),
    );
  }

  async listConsents(): Promise<Array<Record<string, unknown>>> {
    return await this.db.all(`SELECT * FROM oauth_consents ORDER BY approved_at DESC LIMIT 100`);
  }

  // ------------------------------------------------------------- cleanup

  /** Best-effort GC of expired codes/tokens (called opportunistically). */
  async gc(): Promise<void> {
    const now = ISO(Date.now());
    await this.db.run(`DELETE FROM oauth_auth_codes WHERE expires_at < ?`, now);
    await this.db.run(`DELETE FROM oauth_tokens WHERE expires_at < ? AND revoked_at IS NOT NULL`, now);
  }
}
