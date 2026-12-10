import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * V0.5 — OAuth protocol crypto helpers.
 *
 * Tokens are opaque, high-entropy random values. Only their SHA-256 hashes
 * are persisted, so a database leak does not leak usable credentials.
 * PKCE is S256-only (MCP 2025-11-25 mandates S256).
 */

export type TokenKind = 'access' | 'refresh' | 'code';

const TOKEN_PREFIX: Record<TokenKind, string> = {
  access: 'eamcp_at_',
  refresh: 'eamcp_rt_',
  code: 'eamcp_ac_',
};

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour (short-lived per MCP security guidance)
export const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
export const AUTH_CODE_TTL_SECONDS = 10 * 60; // 10 minutes

/** Generate an opaque token. Raw value is returned to the client exactly once. */
export function generateToken(kind: TokenKind): string {
  return TOKEN_PREFIX[kind] + randomBytes(32).toString('base64url');
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Hash a token/code for storage (tokens themselves are never persisted). */
export function tokenHash(token: string): string {
  return sha256Hex(token);
}

/** Constant-time comparison of two digests/hashes. */
export function hashesEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/** Verify a PKCE S256 challenge: BASE64URL(SHA256(verifier)) == challenge. */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (verifier.length < 43 || verifier.length > 128) {
    return false; // RFC 7636: 43..128 unreserved characters
  }
  const computed = sha256Hex(verifier);
  const expected = Buffer.from(computed, 'hex').toString('base64url');
  return hashesEqual(expected, challenge);
}

export function randomId(prefix: string, bytes = 12): string {
  return `${prefix}${randomBytes(bytes).toString('hex')}`;
}

/**
 * Normalize an RFC 8707 `resource` parameter / MCP server canonical URI:
 * lowercase scheme+host, drop the trailing slash. Path (/mcp) is preserved
 * so both `https://host` and `https://host/mcp` are distinct valid values.
 */
export function normalizeResourceUri(resource: string | null | undefined): string | null {
  if (resource === null || resource === undefined || resource.length === 0) {
    return null;
  }
  try {
    const url = new URL(resource);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return null;
    }
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host.toLowerCase()}${path}`;
  } catch {
    return null;
  }
}

function hostOnlyOf(uri: string): string {
  const idx = uri.indexOf('/', uri.indexOf('//') + 2);
  return idx === -1 ? uri : uri.slice(0, idx);
}

/**
 * The token audience check: a token is valid for a request when its stored
 * `resource` value equals the normalized resource of the current request.
 * Clients legitimately mint tokens for either `https://host` or
 * `https://host/mcp`, so an exact path mismatch is tolerated when both
 * sides refer to the SAME host (token passthrough to a different host is
 * always rejected — that is the RFC 8707 audience-binding guarantee).
 */
export function audienceMatches(tokenResource: string, requestResource: string | null): boolean {
  const req = normalizeResourceUri(requestResource);
  if (req === null || tokenResource.length === 0) {
    return false;
  }
  if (tokenResource === req) {
    return true;
  }
  return hostOnlyOf(tokenResource) === hostOnlyOf(req);
}
