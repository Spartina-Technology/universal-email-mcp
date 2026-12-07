import type { OAuthStore } from './oauth-store.js';
import { audienceMatches } from './oauth-crypto.js';
import { hasScope, requiredScopeForTool } from './scopes.js';

/**
 * V0.5 — authentication for the remote MCP endpoint (/mcp).
 *
 * Two accepted identities, in order:
 *  1. Static bearer  = EMAIL_ENGINE_API_TOKEN  → FULL access (existing
 *     Codex/TRAE-CN/OpenCode clients and ops scripts keep working unchanged).
 *  2. OAuth access token (eamcp_at_…) → per-request verification of expiry,
 *     revocation, RFC 8707 audience binding, and per-tool scope enforcement.
 *
 * Anonymous access is never accepted. The local stdio server is NOT affected.
 */

export type McpIdentity =
  | { kind: 'static-bearer' }
  | { kind: 'oauth'; client_id: string; scopes: string[]; resource: string };

export interface McpAuthContext {
  allow: boolean;
  denied: false;
  identity: McpIdentity;
}

export interface McpAuthDenied {
  allow: false;
  denied: true;
  status: 401 | 403;
  wwwAuthenticate: string | null;
  errorCode: string;
  message: string;
}

export function bearerTokenOf(request: Request): string {
  const auth = request.headers.get('authorization') ?? '';
  return auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : '';
}

/**
 * Authenticate an /mcp request. `requestResource` should be the absolute URL
 * of the request (normalized internally) for audience binding.
 */
export async function authenticateMcpRequest(
  request: Request,
  options: {
    staticApiToken: string;
    oauth: OAuthStore | null;
    challengeHeader: string;
    requestUrl: string;
  },
): Promise<McpAuthContext | McpAuthDenied> {
  const token = bearerTokenOf(request);
  if (token.length === 0) {
    return {
      allow: false,
      denied: true,
      status: 401,
      wwwAuthenticate: options.challengeHeader,
      errorCode: 'UNAUTHORIZED',
      message: 'missing bearer token',
    };
  }

  // Identity 1: static API token — unchanged behavior for existing clients.
  if (options.staticApiToken.length > 0 && token === options.staticApiToken) {
    return { allow: true, denied: false as const, identity: { kind: 'static-bearer' as const } };
  }

  // Identity 2: OAuth access token.
  if (token.startsWith('eamcp_at_') && options.oauth !== null) {
    const record = await options.oauth.getAccessToken(token);
    if (record === undefined) {
      return denied401(options.challengeHeader, 'invalid access token');
    }
    if (record.revoked_at !== null) {
      return denied401(options.challengeHeader, 'token revoked');
    }
    if (record.expires_at < new Date().toISOString()) {
      return denied401(options.challengeHeader, 'token expired');
    }
    if (!audienceMatches(record.resource, options.requestUrl)) {
      return denied401(options.challengeHeader, 'token audience does not match this MCP server');
    }
    return {
      allow: true,
      denied: false as const,
      identity: {
        kind: 'oauth' as const,
        client_id: record.client_id,
        scopes: record.scope.split(/\s+/).filter((s) => s.length > 0),
        resource: record.resource,
      },
    };
  }

  return denied401(options.challengeHeader, 'invalid bearer token');
}

function denied401(challengeHeader: string, message: string): McpAuthDenied {
  return {
    allow: false,
    denied: true,
    status: 401,
    wwwAuthenticate: challengeHeader,
    errorCode: 'UNAUTHORIZED',
    message,
  };
}

/**
 * Enforce the tool→scope mapping for an OAuth identity against a JSON-RPC
 * payload. Static bearer identities always pass. Returns null when allowed,
 * or the name of the missing scope when denied.
 */
export function checkToolCallScope(
  identity: McpIdentity,
  rpcPayload: { method?: unknown; params?: { name?: unknown } } | null,
): string | null {
  if (identity.kind === 'static-bearer') {
    return null;
  }
  if (rpcPayload === null || rpcPayload.method !== 'tools/call') {
    return null;
  }
  const toolName = rpcPayload.params?.name;
  if (typeof toolName !== 'string') {
    return null;
  }
  const required = requiredScopeForTool(toolName);
  if (required === null) {
    return null; // unknown tool — the transport itself will reject it
  }
  return hasScope(identity.scopes, required) ? null : required;
}
