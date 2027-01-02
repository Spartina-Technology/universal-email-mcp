import type { EngineCore } from '../engine/core.js';
import type { GrantListStatus } from '../engine/grants.js';
import type { DrainJobsOptions, DrainJobsResult } from '../engine/worker.js';
import { classifyReply } from '../engine/classifier.js';
import { nowIso } from '../engine/ids.js';
import { isEmailMcpError } from '../core/errors.js';
import { senderIdentityBindingEnabled } from '../core/sender-identity.js';
import { isValidUnsubscribeOrigin } from '../engine/one-click.js';
import { addSuppression, addSuppressionHashes, listSuppressions } from '../engine/safety.js';

/**
 * Transport-agnostic API router.
 *
 * The node:http server (src/http/server.ts) and the Vercel serverless
 * entry (api/index.ts) share this single routing implementation so
 * the REST surface cannot drift between local and cloud runtimes.
 */

export interface RouteResult {
  status: number;
  json: unknown;
}

export interface MappedHttpError {
  status: number;
  payload: { error: { code: string; message: string } };
}

/** Map thrown errors to the same HTTP responses the local server emits. */
export function mapHttpError(error: unknown): MappedHttpError {
  if (isEmailMcpError(error)) {
    if (error.code === 'RECIPIENT_SUPPRESSED' || error.code === 'SENDER_IDENTITY_MISMATCH' || error.code === 'CAPABILITY_UNSUPPORTED') {
      return { status: 403, payload: { error: { code: error.code, message: error.message } } };
    }
    if (error.code === 'UNSUBSCRIBE_LINE_REQUIRED' || error.code === 'INVALID_ARGUMENT') {
      return { status: 400, payload: { error: { code: error.code, message: error.message } } };
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith('NOT_FOUND:')) {
    return { status: 404, payload: { error: { code: 'NOT_FOUND', message: message.slice(9) } } };
  }
  if (message.includes('_NOT_FOUND:')) {
    return { status: 404, payload: { error: { code: 'NOT_FOUND', message } } };
  }
  if (message.startsWith('UNSUBSCRIBE_LINE_REQUIRED')) {
    return { status: 400, payload: { error: { code: 'UNSUBSCRIBE_LINE_REQUIRED', message } } };
  }
  if (message.startsWith('INVALID_') || message.includes('must ') || message.includes('required')) {
    return { status: 400, payload: { error: { code: 'INVALID_ARGUMENT', message } } };
  }
  if (message.startsWith('RECIPIENT_SUPPRESSED')) {
    return { status: 403, payload: { error: { code: 'RECIPIENT_SUPPRESSED', message } } };
  }
  if (message.startsWith('JOB_NOT_AUTHORIZED') || message.startsWith('ACCOUNT_DISABLED') || message.startsWith('GRANT_')) {
    return { status: 403, payload: { error: { code: 'FORBIDDEN', message } } };
  }
  return { status: 500, payload: { error: { code: 'INTERNAL_ERROR', message: 'internal error; see engine logs' } } };
}

type Query = URLSearchParams;

export interface ApiRouteOptions {
  dispatchJob?: (jobId: string) => Promise<boolean>;
  drainJobs?: (options?: DrainJobsOptions) => Promise<DrainJobsResult>;
}

export async function handleApiRoute(
  core: EngineCore,
  path: string,
  method: string,
  query: Query,
  body: Record<string, unknown>,
  options?: ApiRouteOptions,
): Promise<RouteResult> {
  // ---- system
  if (path === '/api/v1/system/health' && method === 'GET') {
    return { status: 200, json: await core.systemHealth() };
  }

  if (path === '/api/v1/system/capabilities' && method === 'GET') {
    return {
      status: 200,
      json: {
        sender_identity_binding: senderIdentityBindingEnabled() ? 1 : null,
        rfc8058_one_click: 1,
        unsubscribe_origin_configured: isValidUnsubscribeOrigin(process.env.EMAIL_UNSUBSCRIBE_ORIGIN) ? 1 : 0,
      },
    };
  }

  // ---- accounts
  if (path === '/api/v1/accounts' && method === 'GET') {
    const projectId = query.get('project_id') ?? undefined;
    return { status: 200, json: { accounts: await core.accountsList(projectId) } };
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
      weekly_limit: body.weekly_limit === undefined ? undefined : body.weekly_limit === null ? null : Number(body.weekly_limit),
      status: body.status === undefined ? undefined : (String(body.status) as 'active' | 'disabled'),
      display_name: body.display_name === undefined ? undefined : String(body.display_name),
      sending_enabled: body.sending_enabled === undefined ? undefined : body.sending_enabled === true || body.sending_enabled === 'true',
    });
    return { status: 201, json: view };
  }
  const accountHealthMatch = /^\/api\/v1\/accounts\/([^/]+)\/health$/.exec(path);
  if (accountHealthMatch !== null && method === 'GET') {
    return { status: 200, json: await core.accountHealth(decodeURIComponent(accountHealthMatch[1] ?? '')) };
  }
  const accountStatusMatch = /^\/api\/v1\/accounts\/([^/]+)\/status$/.exec(path);
  if (accountStatusMatch !== null && method === 'POST') {
    const status = String(body.status);
    if (status !== 'active' && status !== 'disabled') {
      throw new Error('INVALID_ARGUMENT: status must be active or disabled');
    }
    return { status: 200, json: await core.accountSetStatus(decodeURIComponent(accountStatusMatch[1] ?? ''), status) };
  }

  // ---- jobs
  if (path === '/api/v1/jobs' && method === 'GET') {
    const status = query.get('status');
    return {
      status: 200,
      json: {
        jobs: await core.jobs.list({
          projectId: query.get('project_id') ?? undefined,
          accountId: query.get('account_id') ?? undefined,
          ...(status === null || status === '' ? {} : { status: status as never }),
          limit: query.get('limit') === null ? undefined : Number(query.get('limit')),
        }),
      },
    };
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
      expected_sender: body.expected_sender,
      created_by: body.created_by === undefined ? undefined : String(body.created_by),
    });
    return { status: 202, json: view };
  }
  if (path === '/api/v1/jobs/drain' && method === 'POST') {
    if (options?.drainJobs === undefined) {
      return {
        status: 501,
        json: { error: { code: 'NOT_IMPLEMENTED', message: 'Queue drain unavailable in this runtime' } },
      };
    }
    let limit: number | undefined;
    if (body.limit !== undefined) {
      const parsed = Number(body.limit);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 25) {
        throw new Error('INVALID_ARGUMENT: limit must be an integer between 1 and 25');
      }
      limit = parsed;
    }
    let staleDeferredMs: number | undefined;
    if (body.expire_stale_deferred_ms !== undefined) {
      const parsed = Number(body.expire_stale_deferred_ms);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error('INVALID_ARGUMENT: expire_stale_deferred_ms must be a non-negative integer');
      }
      staleDeferredMs = parsed;
    }
    let expireOnly: boolean | undefined;
    if (body.expire_only !== undefined) {
      if (typeof body.expire_only !== 'boolean') {
        throw new Error('INVALID_ARGUMENT: expire_only must be a boolean');
      }
      expireOnly = body.expire_only;
    }
    const result = await options.drainJobs({
      ...(limit === undefined ? {} : { limit }),
      ...(staleDeferredMs === undefined ? {} : { staleDeferredMs }),
      ...(expireOnly === undefined ? {} : { expireOnly }),
    });
    return { status: 200, json: result };
  }
  const jobMatch = /^\/api\/v1\/jobs\/([^/]+)$/.exec(path);
  if (jobMatch !== null && method === 'GET') {
    return { status: 200, json: await core.jobStatus(decodeURIComponent(jobMatch[1] ?? '')) };
  }
  const jobDispatchMatch = /^\/api\/v1\/jobs\/([^/]+)\/dispatch$/.exec(path);
  if (jobDispatchMatch !== null && method === 'POST') {
    let jobId: string;
    try {
      jobId = decodeURIComponent(jobDispatchMatch[1] ?? '');
    } catch {
      return { status: 400, json: { error: { code: 'INVALID_ARGUMENT', message: 'malformed job id encoding' } } };
    }
    if (options?.dispatchJob === undefined) {
      return {
        status: 501,
        json: { error: { code: 'NOT_IMPLEMENTED', message: 'Immediate dispatch unavailable in this runtime' } },
      };
    }
    await core.jobStatus(jobId); // 404 before mutating anything
    const dispatched = await options.dispatchJob(jobId);
    const view = await core.jobStatus(jobId);
    return { status: 200, json: { ...view, dispatched } };
  }
  const jobCancelMatch = /^\/api\/v1\/jobs\/([^/]+)\/cancel$/.exec(path);
  if (jobCancelMatch !== null && method === 'POST') {
    return {
      status: 200,
      json: await core.jobCancel(decodeURIComponent(jobCancelMatch[1] ?? ''), String(body.reason ?? 'cancelled via API')),
    };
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
    return { status: 202, json: view };
  }

  // ---- messages & inbox
  if (path === '/api/v1/messages' && method === 'GET') {
    return {
      status: 200,
      json: {
        messages: await core.messagesList({
          account_id: query.get('account_id') ?? undefined,
          project_id: query.get('project_id') ?? undefined,
          direction: query.get('direction') === null ? undefined : (query.get('direction') as 'inbound' | 'outbound'),
          classification: query.get('classification') ?? undefined,
          since: query.get('since') ?? undefined,
          limit: query.get('limit') === null ? undefined : Number(query.get('limit')),
        }),
      },
    };
  }
  const messageMatch = /^\/api\/v1\/messages\/([^/]+)$/.exec(path);
  if (messageMatch !== null && method === 'GET') {
    const message = await core.messageGet(decodeURIComponent(messageMatch[1] ?? ''));
    if (message === null) {
      throw new Error('NOT_FOUND:message');
    }
    return { status: 200, json: { message } };
  }
  if (path === '/api/v1/inbox/sync' && method === 'POST') {
    return {
      status: 200,
      json: {
        results: await core.inboxSync(
          body.project_id === undefined ? undefined : String(body.project_id),
          body.account_id === undefined ? undefined : { accountId: String(body.account_id) },
        ),
      },
    };
  }
  if (path === '/api/v1/pending' && method === 'GET') {
    return {
      status: 200,
      json: { items: await core.pendingItems((query.get('status') as 'open' | 'resolved' | 'all' | null) ?? 'open') },
    };
  }
  if (path === '/api/v1/replies/classify' && method === 'POST') {
    if (typeof body.text !== 'string') {
      throw new Error('INVALID_ARGUMENT: text is required');
    }
    return {
      status: 200,
      json: classifyReply({
        subject: typeof body.subject === 'string' ? body.subject : '',
        text: body.text,
        fromPostmaster: body.from_postmaster === true,
      }),
    };
  }

  // ---- grants
  if (path === '/api/v1/grants' && method === 'GET') {
    const rawStatus = query.get('status');
    const status = rawStatus === null || rawStatus === '' ? undefined : rawStatus;
    if (status !== undefined && !['active', 'paused', 'revoked', 'expired'].includes(status)) {
      throw new Error('INVALID_ARGUMENT: status must be active, paused, revoked, or expired');
    }
    return {
      status: 200,
      json: {
        grants: await core.grants.list(
          query.get('project_id') ?? undefined,
          query.get('account_id') ?? undefined,
          status as GrantListStatus | undefined,
        ),
      },
    };
  }
  if (path === '/api/v1/grants' && method === 'POST') {
    const view = await core.grants.create({
      projectId: String(body.project_id ?? 'default'),
      accountId: String(body.account_id),
      name: String(body.name ?? 'grant'),
      mailTypes: Array.isArray(body.mail_types) ? (body.mail_types as unknown[]).map(String) : [],
      recipientExact: Array.isArray(body.recipient_exact) ? (body.recipient_exact as unknown[]).map(String) : [],
      recipientDomains: Array.isArray(body.recipient_domains) ? (body.recipient_domains as unknown[]).map(String) : [],
      recipientScope:
        body.recipient_scope === 'campaign_outreach' ? 'campaign_outreach' : 'scoped',
      dailyCap: Number(body.daily_cap ?? 10),
      autoSend: body.auto_send === true,
      validFrom: String(body.valid_from ?? nowIso()),
      validUntil: String(body.valid_until ?? new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString()),
    });
    return { status: 201, json: view };
  }
  const grantStatusMatch = /^\/api\/v1\/grants\/([^/]+)\/status$/.exec(path);
  if (grantStatusMatch !== null && method === 'POST') {
    const status = String(body.status);
    if (!['active', 'paused', 'revoked'].includes(status)) {
      throw new Error('INVALID_ARGUMENT: status must be active, paused or revoked');
    }
    return {
      status: 200,
      json: await core.grants.setStatus(
        decodeURIComponent(grantStatusMatch[1] ?? ''),
        status as 'active' | 'paused' | 'revoked',
        String(body.reason ?? ''),
      ),
    };
  }

  // ---- suppressions (opt-outs, bounces, sha256 holds)
  if (path === '/api/v1/suppressions' && method === 'GET') {
    return {
      status: 200,
      json: await listSuppressions(core.db, query.get('project_id') ?? undefined),
    };
  }
  if (path === '/api/v1/suppressions' && method === 'POST') {
    const projectId = String(body.project_id ?? 'jinhong');
    const reason = String(body.reason ?? 'operator_hold');
    const accountId = body.account_id === undefined || body.account_id === null ? null : String(body.account_id);
    const addresses = Array.isArray(body.addresses) ? (body.addresses as unknown[]).map(String) : [];
    const hashes = Array.isArray(body.sha256_24) ? (body.sha256_24 as unknown[]).map(String) : [];
    for (const addr of addresses) {
      await addSuppression(core.db, projectId, addr, reason, accountId);
    }
    const hashesAdded = await addSuppressionHashes(core.db, hashes, reason);
    return { status: 201, json: { ok: true, addresses_processed: addresses.length, hashes_added: hashesAdded } };
  }

  // ---- events & reports
  if (path === '/api/v1/events' && method === 'GET') {
    return {
      status: 200,
      json: { events: await core.events.recent(query.get('limit') === null ? undefined : Number(query.get('limit'))) },
    };
  }
  if (path === '/api/v1/reports/progress' && method === 'POST') {
    if (core.reports === null) {
      throw new Error('NOT_FOUND:report service requires the daemon');
    }
    const filename = await core.reports.generateProgressReport();
    return { status: 200, json: { report: filename } };
  }

  throw new Error(`NOT_FOUND:${path}`);
}
