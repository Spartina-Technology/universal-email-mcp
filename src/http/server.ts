import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { EngineCore } from '../engine/core.js';
import { classifyReply } from '../engine/classifier.js';
import { nowIso } from '../engine/ids.js';
import type { Logger } from '../core/logger.js';
import { renderConsolePage } from './console.js';
import { openApiDocument } from './openapi.js';
import { createStreamableMcpEndpoint } from './mcp-http.js';

/**
 * REST API + admin console + remote MCP endpoint for the email engine.
 *
 * Auth model:
 *  - Bind address defaults to 127.0.0.1. Binding to a non-loopback address
 *    REQUIRES EMAIL_ENGINE_API_TOKEN; otherwise the server refuses to start.
 *  - With a token configured: all non-loopback requests need
 *    `Authorization: Bearer <token>`; loopback GETs stay readable (ops dashboards),
 *    loopback mutations also need the token.
 *  - Without a token: loopback-only; every mutation requires the token too.
 */

export interface HttpServerHandle {
  server: Server;
  port: number;
  host: string;
}

export interface HttpServerOptions {
  core: EngineCore;
  host: string;
  port: number;
  apiToken: string | null;
  logger: Logger;
}

function isLoopback(address: string | undefined): boolean {
  if (address === undefined) {
    return false;
  }
  return address === '127.0.0.1' || address === '::1' || address === 'localhost' || address === '::ffff:127.0.0.1';
}

function readBody(request: IncomingMessage, maxBytes = 2_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('BODY_TOO_LARGE'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(body);
}

function sendHtml(response: ServerResponse, status: number, html: string): void {
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  response.end(html);
}

export function createHttpServer(options: HttpServerOptions): HttpServerHandle {
  const { core, logger } = options;
  const host = options.host;
  const apiToken = options.apiToken;
  const isLoopbackBind = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (!isLoopbackBind && apiToken === null) {
    throw new Error('EMAIL_ENGINE_API_TOKEN is required when binding to a non-loopback address');
  }

  const mcpEndpoint = createStreamableMcpEndpoint(core, logger);

  // Trust X-Forwarded-For only when the direct peer is a loopback reverse
  // proxy (e.g. Caddy). Direct non-loopback peers cannot spoof it.
  const clientAddressOf = (request: IncomingMessage): string => {
    const peer = request.socket.remoteAddress ?? '';
    if (!isLoopback(peer)) return peer;
    const xff = request.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim().length > 0) {
      return xff.split(',')[0]?.trim() ?? peer;
    }
    return peer;
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    const path = url.pathname;
    const method = (request.method ?? 'GET').toUpperCase();
    const remoteLoopback = isLoopback(clientAddressOf(request));
    // Accept the API token via Authorization header or ?token= query param
    // (browsers cannot attach Authorization headers to plain GET navigation).
    const providedToken = (): string => {
      const auth = request.headers.authorization ?? '';
      if (auth.startsWith('Bearer ')) return auth.slice('Bearer '.length);
      return url.searchParams.get('token') ?? '';
    };

    try {
      // MCP streamable endpoint (remote agents; token required when set)
      if (path === '/mcp') {
        if (!remoteLoopback && apiToken !== null && providedToken() !== apiToken) {
          sendJson(response, 401, { error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' } });
          return;
        }
        await mcpEndpoint(request, response);
        return;
      }

      // OpenAPI document (read-only metadata)
      if (path === '/openapi.json' && method === 'GET') {
        sendJson(response, 200, openApiDocument);
        return;
      }

      // Admin console (server-rendered, real data)
      if (method === 'GET' && (path === '/' || path.startsWith('/console'))) {
        if (!remoteLoopback && apiToken !== null && providedToken() !== apiToken) {
          sendJson(response, 401, { error: { code: 'UNAUTHORIZED', message: 'console requires a token (?token= or Authorization: Bearer) from non-loopback clients' } });
          return;
        }
        sendHtml(response, 200, await renderConsolePage(path, core));
        return;
      }

      // Health probe without auth (loopback only) for process supervisors
      if (path === '/api/v1/health' && method === 'GET') {
        sendJson(response, 200, { status: 'ok', ts: nowIso(), pid: process.pid });
        return;
      }

      // Auth for everything else
      const needsToken = method !== 'GET' || !remoteLoopback;
      if (needsToken && apiToken !== null && providedToken() !== apiToken) {
        sendJson(response, 401, { error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' } });
        return;
      }

      const bodyText = method === 'POST' || method === 'PATCH' ? await readBody(request) : '';
      const body: Record<string, unknown> = bodyText.length > 0 ? (JSON.parse(bodyText) as Record<string, unknown>) : {};

      await route(core, path, method, url.searchParams, body, response);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith('NOT_FOUND:')) {
        sendJson(response, 404, { error: { code: 'NOT_FOUND', message: message.slice(9) } });
        return;
      }
      if (message.includes('_NOT_FOUND:')) {
        sendJson(response, 404, { error: { code: 'NOT_FOUND', message } });
        return;
      }
      if (message.startsWith('INVALID_') || message.includes('must ') || message.includes('required')) {
        sendJson(response, 400, { error: { code: 'INVALID_ARGUMENT', message } });
        return;
      }
      if (message.startsWith('JOB_NOT_AUTHORIZED') || message.startsWith('ACCOUNT_DISABLED') || message.startsWith('GRANT_')) {
        sendJson(response, 403, { error: { code: 'FORBIDDEN', message } });
        return;
      }
      logger.error('http_error', { path, method, error: message.slice(0, 300) });
      sendJson(response, 500, { error: { code: 'INTERNAL_ERROR', message: 'internal error; see engine logs' } });
    }
  });

  server.listen(options.port, host, () => {
    logger.info('http_server_listening', { host, port: options.port });
  });

  return { server, port: options.port, host };
}

type Query = URLSearchParams;

async function route(
  core: EngineCore,
  path: string,
  method: string,
  query: Query,
  body: Record<string, unknown>,
  response: ServerResponse,
): Promise<void> {
  // ---- system
  if (path === '/api/v1/system/health' && method === 'GET') {
    sendJson(response, 200, await core.systemHealth());
    return;
  }

  // ---- accounts
  if (path === '/api/v1/accounts' && method === 'GET') {
    const projectId = query.get('project_id') ?? undefined;
    sendJson(response, 200, { accounts: await core.accountsList(projectId) });
    return;
  }
  if (path === '/api/v1/accounts' && method === 'POST') {
    const view = await core.accountUpsert({
      account_id: String(body.account_id),
      project_id: body.project_id === undefined ? undefined : String(body.project_id),
      provider: String(body.provider) as 'imap-smtp' | 'mock',
      preset: body.preset === undefined || body.preset === null ? null : String(body.preset),
      email: String(body.email),
      username: body.username === undefined ? null : String(body.username),
      credential_ref: body.credential_ref === undefined ? null : String(body.credential_ref),
      imap: (body.imap as { host: string; port: number; secure: boolean } | undefined) ?? null,
      smtp: (body.smtp as { host: string; port: number; secure: boolean } | undefined) ?? null,
      mock_fixture: body.mock_fixture === undefined ? null : String(body.mock_fixture),
      daily_limit: body.daily_limit === undefined ? undefined : Number(body.daily_limit),
      status: body.status === undefined ? undefined : (String(body.status) as 'active' | 'disabled'),
    });
    sendJson(response, 201, view);
    return;
  }
  const accountHealthMatch = /^\/api\/v1\/accounts\/([^/]+)\/health$/.exec(path);
  if (accountHealthMatch !== null && method === 'GET') {
    sendJson(response, 200, await core.accountHealth(decodeURIComponent(accountHealthMatch[1] ?? '')));
    return;
  }
  const accountStatusMatch = /^\/api\/v1\/accounts\/([^/]+)\/status$/.exec(path);
  if (accountStatusMatch !== null && method === 'POST') {
    const status = String(body.status);
    if (status !== 'active' && status !== 'disabled') {
      throw new Error('INVALID_ARGUMENT: status must be active or disabled');
    }
    sendJson(response, 200, await core.accountSetStatus(decodeURIComponent(accountStatusMatch[1] ?? ''), status));
    return;
  }

  // ---- jobs
  if (path === '/api/v1/jobs' && method === 'GET') {
    const status = query.get('status');
    sendJson(response, 200, {
      jobs: await core.jobs.list({
        projectId: query.get('project_id') ?? undefined,
        accountId: query.get('account_id') ?? undefined,
        ...(status === null || status === '' ? {} : { status: status as never }),
        limit: query.get('limit') === null ? undefined : Number(query.get('limit')),
      }),
    });
    return;
  }
  if (path === '/api/v1/jobs' && method === 'POST') {
    if (typeof body.to !== 'object' || !Array.isArray(body.to)) {
      throw new Error('INVALID_ARGUMENT: to must be an array of recipient addresses');
    }
    if (typeof body.subject !== 'string' || body.subject.trim().length === 0) {
      throw new Error('INVALID_ARGUMENT: subject is required');
    }
    if (typeof body.mail_type !== 'string' || body.mail_type.trim().length === 0) {
      throw new Error('INVALID_ARGUMENT: mail_type is required (e.g. followup, confirmation, catalog, auto_reply)');
    }
    const view = await core.jobCreate({
      account_id: String(body.account_id),
      project_id: body.project_id === undefined ? undefined : String(body.project_id),
      mail_type: String(body.mail_type),
      subject: String(body.subject),
      to: (body.to as unknown[]).map(String),
      cc: Array.isArray(body.cc) ? (body.cc as unknown[]).map(String) : undefined,
      bcc: Array.isArray(body.bcc) ? (body.bcc as unknown[]).map(String) : undefined,
      text: body.text === undefined ? undefined : String(body.text),
      html: body.html === undefined ? undefined : String(body.html),
      in_reply_to: body.in_reply_to === undefined ? undefined : String(body.in_reply_to),
      references: Array.isArray(body.references) ? (body.references as unknown[]).map(String) : undefined,
      draft_id: body.draft_id === undefined ? undefined : String(body.draft_id),
      approval_token: body.approval_token === undefined ? undefined : String(body.approval_token),
      idempotency_key: body.idempotency_key === undefined ? undefined : String(body.idempotency_key),
      created_by: body.created_by === undefined ? undefined : String(body.created_by),
    });
    sendJson(response, 202, view);
    return;
  }
  const jobMatch = /^\/api\/v1\/jobs\/([^/]+)$/.exec(path);
  if (jobMatch !== null && method === 'GET') {
    sendJson(response, 200, await core.jobStatus(decodeURIComponent(jobMatch[1] ?? '')));
    return;
  }
  const jobCancelMatch = /^\/api\/v1\/jobs\/([^/]+)\/cancel$/.exec(path);
  if (jobCancelMatch !== null && method === 'POST') {
    sendJson(response, 200, await core.jobCancel(decodeURIComponent(jobCancelMatch[1] ?? ''), String(body.reason ?? 'cancelled via API')));
    return;
  }

  // ---- draft submit (human approval-token path)
  const draftSubmitMatch = /^\/api\/v1\/drafts\/([^/]+)\/submit$/.exec(path);
  if (draftSubmitMatch !== null && method === 'POST') {
    if (typeof body.approval_token !== 'string' || body.approval_token.length === 0) {
      throw new Error('INVALID_ARGUMENT: approval_token is required');
    }
    const view = await core.jobSubmitDraft({
      account_id: String(body.account_id),
      draft_id: decodeURIComponent(draftSubmitMatch[1] ?? ''),
      approval_token: String(body.approval_token),
      mail_type: body.mail_type === undefined ? undefined : String(body.mail_type),
      idempotency_key: body.idempotency_key === undefined ? undefined : String(body.idempotency_key),
      project_id: body.project_id === undefined ? undefined : String(body.project_id),
    });
    sendJson(response, 202, view);
    return;
  }

  // ---- messages & inbox
  if (path === '/api/v1/messages' && method === 'GET') {
    sendJson(response, 200, {
      messages: await core.messagesList({
        account_id: query.get('account_id') ?? undefined,
        project_id: query.get('project_id') ?? undefined,
        direction: query.get('direction') === null ? undefined : (query.get('direction') as 'inbound' | 'outbound'),
        classification: query.get('classification') ?? undefined,
        since: query.get('since') ?? undefined,
        limit: query.get('limit') === null ? undefined : Number(query.get('limit')),
      }),
    });
    return;
  }
  const messageMatch = /^\/api\/v1\/messages\/([^/]+)$/.exec(path);
  if (messageMatch !== null && method === 'GET') {
    const message = await core.messageGet(decodeURIComponent(messageMatch[1] ?? ''));
    if (message === null) {
      throw new Error('NOT_FOUND:message');
    }
    sendJson(response, 200, { message });
    return;
  }
  if (path === '/api/v1/inbox/sync' && method === 'POST') {
    sendJson(response, 200, { results: await core.inboxSync(body.project_id === undefined ? undefined : String(body.project_id)) });
    return;
  }
  if (path === '/api/v1/pending' && method === 'GET') {
    sendJson(response, 200, { items: await core.pendingItems((query.get('status') as 'open' | 'resolved' | 'all' | null) ?? 'open') });
    return;
  }
  if (path === '/api/v1/replies/classify' && method === 'POST') {
    if (typeof body.text !== 'string') {
      throw new Error('INVALID_ARGUMENT: text is required');
    }
    sendJson(response, 200, classifyReply({
      subject: typeof body.subject === 'string' ? body.subject : '',
      text: body.text,
      fromPostmaster: body.from_postmaster === true,
    }));
    return;
  }

  // ---- grants
  if (path === '/api/v1/grants' && method === 'GET') {
    sendJson(response, 200, { grants: await core.grants.list(query.get('project_id') ?? undefined, query.get('account_id') ?? undefined) });
    return;
  }
  if (path === '/api/v1/grants' && method === 'POST') {
    const view = await core.grants.create({
      projectId: String(body.project_id ?? 'default'),
      accountId: String(body.account_id),
      name: String(body.name ?? 'grant'),
      mailTypes: Array.isArray(body.mail_types) ? (body.mail_types as unknown[]).map(String) : [],
      recipientExact: Array.isArray(body.recipient_exact) ? (body.recipient_exact as unknown[]).map(String) : [],
      recipientDomains: Array.isArray(body.recipient_domains) ? (body.recipient_domains as unknown[]).map(String) : [],
      dailyCap: Number(body.daily_cap ?? 10),
      autoSend: body.auto_send === true,
      validFrom: String(body.valid_from ?? nowIso()),
      validUntil: String(body.valid_until ?? new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString()),
    });
    sendJson(response, 201, view);
    return;
  }
  const grantStatusMatch = /^\/api\/v1\/grants\/([^/]+)\/status$/.exec(path);
  if (grantStatusMatch !== null && method === 'POST') {
    const status = String(body.status);
    if (!['active', 'paused', 'revoked'].includes(status)) {
      throw new Error('INVALID_ARGUMENT: status must be active, paused or revoked');
    }
    sendJson(response, 200, await core.grants.setStatus(decodeURIComponent(grantStatusMatch[1] ?? ''), status as 'active' | 'paused' | 'revoked', String(body.reason ?? '')));
    return;
  }

  // ---- events & reports
  if (path === '/api/v1/events' && method === 'GET') {
    sendJson(response, 200, { events: await core.events.recent(query.get('limit') === null ? undefined : Number(query.get('limit'))) });
    return;
  }
  if (path === '/api/v1/reports/progress' && method === 'POST') {
    if (core.reports === null) {
      throw new Error('NOT_FOUND:report service requires the daemon');
    }
    const filename = await core.reports.generateProgressReport();
    sendJson(response, 200, { report: filename });
    return;
  }

  throw new Error(`NOT_FOUND:${path}`);
}
