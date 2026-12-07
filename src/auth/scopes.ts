/**
 * V0.5 — OAuth scope model for the Universal Email MCP engine.
 *
 * Scopes gate which MCP tools an OAuth client may call. The DEFAULT set
 * advertised through Protected Resource Metadata is READ-ONLY: ChatGPT (and
 * any MCP client following the MCP 2025-11-25 scope-selection strategy)
 * requests exactly these scopes on first authorization. Write scopes exist
 * in the model but are NEVER auto-granted — they require an explicit consent
 * selection on the authorization page, and the sending paths themselves
 * remain gated by the existing approval/allowlist/budget/send-disabled stack.
 */

export const SCOPE_ACCOUNTS_READ = 'email:accounts:read';
export const SCOPE_MAILBOX_READ = 'email:mailbox:read';
export const SCOPE_ATTACHMENTS_READ = 'email:attachments:read';
export const SCOPE_JOBS_READ = 'email:jobs:read';
export const SCOPE_DRAFTS_WRITE = 'email:drafts:write';
export const SCOPE_MESSAGES_SEND = 'email:messages:send';
export const SCOPE_MESSAGES_MANAGE = 'email:messages:manage';
export const SCOPE_JOBS_WRITE = 'email:jobs:write';

/** Read-only scopes — the default (and, for ChatGPT, initial) grant set. */
export const READ_SCOPES: readonly string[] = [
  SCOPE_ACCOUNTS_READ,
  SCOPE_MAILBOX_READ,
  SCOPE_ATTACHMENTS_READ,
  SCOPE_JOBS_READ,
];

/** All scopes the authorization server knows about. */
export const ALL_SCOPES: readonly string[] = [
  SCOPE_ACCOUNTS_READ,
  SCOPE_MAILBOX_READ,
  SCOPE_ATTACHMENTS_READ,
  SCOPE_JOBS_READ,
  SCOPE_DRAFTS_WRITE,
  SCOPE_MESSAGES_SEND,
  SCOPE_MESSAGES_MANAGE,
  SCOPE_JOBS_WRITE,
];

/** Scopes advertised in PRM scopes_supported / WWW-Authenticate challenges. */
export const ADVERTISED_SCOPES: readonly string[] = READ_SCOPES;

/** Human-readable descriptions shown on the consent page. */
export const SCOPE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  [SCOPE_ACCOUNTS_READ]: '查看已注册的邮箱账号与连接状态',
  [SCOPE_MAILBOX_READ]: '读取邮箱文件夹、邮件列表与正文（搜索）',
  [SCOPE_ATTACHMENTS_READ]: '下载邮件附件',
  [SCOPE_JOBS_READ]: '查看发送任务状态与引擎健康报告',
  [SCOPE_DRAFTS_WRITE]: '创建/修改邮件草稿（不发送）',
  [SCOPE_MESSAGES_SEND]: '提交已批准草稿进入发送队列（仍需审批、Allowlist、额度与禁发控制）',
  [SCOPE_MESSAGES_MANAGE]: '管理邮件状态（已读/未读、旗标、移动）',
  [SCOPE_JOBS_WRITE]: '触发收件箱增量同步',
};

/** Parse a scope string; returns known scopes in canonical order (dedup). */
export function parseScopeString(scope: string | null | undefined): string[] {
  if (scope === null || scope === undefined) {
    return [];
  }
  const requested = scope.split(/\s+/).filter((s) => s.length > 0);
  return ALL_SCOPES.filter((s) => requested.includes(s));
}

/** Filter a requested scope list down to what the server is willing to grant. */
export function grantableScopes(requested: string[]): string[] {
  return ALL_SCOPES.filter((s) => requested.includes(s));
}

/**
 * Tool → required scope mapping for all 27 remote MCP tools
 * (12 in register-all.ts + 15 in engine-tools.ts).
 *
 * The static EMAIL_ENGINE_API_TOKEN bearer identity and the local stdio
 * server are NOT scope-limited — this map is only enforced for OAuth tokens.
 */
export const TOOL_REQUIRED_SCOPE: Readonly<Record<string, string>> = {
  // email:accounts:read
  email_accounts_list: SCOPE_ACCOUNTS_READ,
  email_account_health: SCOPE_ACCOUNTS_READ,

  // email:mailbox:read
  email_folders_list: SCOPE_MAILBOX_READ,
  email_mailbox_list: SCOPE_MAILBOX_READ,
  email_mailbox_search: SCOPE_MAILBOX_READ,
  email_mailbox_read: SCOPE_MAILBOX_READ,
  email_mailbox_thread: SCOPE_MAILBOX_READ,
  email_search: SCOPE_MAILBOX_READ,
  email_read: SCOPE_MAILBOX_READ,
  email_thread_get: SCOPE_MAILBOX_READ,
  email_drafts_list: SCOPE_MAILBOX_READ,
  email_reply_classify: SCOPE_MAILBOX_READ,

  // email:attachments:read
  email_attachment_get: SCOPE_ATTACHMENTS_READ,

  // email:drafts:write
  email_draft_create: SCOPE_DRAFTS_WRITE,
  email_draft_update: SCOPE_DRAFTS_WRITE,
  email_reply: SCOPE_DRAFTS_WRITE,
  email_mailbox_reply: SCOPE_DRAFTS_WRITE,
  email_mailbox_forward: SCOPE_DRAFTS_WRITE,

  // email:messages:send
  email_send: SCOPE_MESSAGES_SEND,
  email_job_create: SCOPE_MESSAGES_SEND,

  // email:messages:manage
  email_flag_set: SCOPE_MESSAGES_MANAGE,
  email_message_move: SCOPE_MESSAGES_MANAGE,
  email_job_cancel: SCOPE_MESSAGES_MANAGE,

  // email:jobs:read
  email_job_status: SCOPE_JOBS_READ,
  email_daily_report: SCOPE_JOBS_READ,
  email_system_health: SCOPE_JOBS_READ,

  // email:jobs:write
  email_inbox_sync: SCOPE_JOBS_WRITE,
};

/** Required scope for a tool call; null when the tool has no scope mapping. */
export function requiredScopeForTool(toolName: string): string | null {
  return TOOL_REQUIRED_SCOPE[toolName] ?? null;
}

/** Does a token scope set satisfy the required scope? */
export function hasScope(tokenScopes: string[], required: string): boolean {
  return tokenScopes.includes(required);
}
