import { escapeHtml } from './html.js';
import type { EngineCore } from '../engine/core.js';
import { REPLY_CATEGORY_LABELS_ZH, type ReplyCategory } from '../engine/classifier.js';

/**
 * Server-rendered admin console — every number comes from the engine
 * database (real records only, no mock data).
 *
 * Pages: /console/overview /console/accounts /console/inbox /console/sent
 *        /console/drafts /console/jobs /console/replies /console/reports
 *        /console/health
 */

const NAV = [
  ['/console/overview', 'Overview'],
  ['/console/accounts', 'Accounts'],
  ['/console/inbox', 'Unified Inbox'],
  ['/console/sent', 'Sent Mail'],
  ['/console/drafts', 'Drafts'],
  ['/console/jobs', 'Jobs'],
  ['/console/replies', 'Reply Intelligence'],
  ['/console/reports', 'Reports'],
  ['/console/health', 'System Health'],
];

function layout(title: string, active: string, content: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Email Engine</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0; display: flex; min-height: 100vh; }
  nav { width: 180px; background: #10233f; color: #dbe6f5; padding: 18px 0; }
  nav .brand { font-weight: 700; padding: 0 16px 12px; color: #fff; letter-spacing: .3px; }
  nav a { display: block; padding: 8px 16px; color: #c8d6ea; text-decoration: none; }
  nav a:hover, nav a.active { background: #1d3c66; color: #fff; }
  main { flex: 1; padding: 22px 28px; max-width: 1100px; }
  h1 { font-size: 20px; margin: 0 0 16px; }
  table { border-collapse: collapse; width: 100%; margin: 10px 0 22px; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #d8dee8; vertical-align: top; }
  th { font-size: 12px; text-transform: uppercase; color: #55627a; }
  .pill { display: inline-block; padding: 1px 9px; border-radius: 10px; font-size: 12px; background: #e3eaf4; color: #243b5c; }
  .pill.ok { background: #dcf3e3; color: #136a34; }
  .pill.warn { background: #fdf1d2; color: #7a5b00; }
  .pill.err { background: #fbe0de; color: #8f1d16; }
  .cards { display: flex; gap: 14px; flex-wrap: wrap; margin-bottom: 20px; }
  .card { border: 1px solid #d8dee8; border-radius: 8px; padding: 12px 18px; min-width: 150px; }
  .card .n { font-size: 26px; font-weight: 700; }
  .card .t { color: #55627a; font-size: 12px; }
  pre { background: #f4f6fa; padding: 10px; border-radius: 6px; overflow-x: auto; white-space: pre-wrap; }
  .muted { color: #667; font-size: 12px; }
</style></head><body>
<nav><div class="brand">Email Engine v0.2</div>
${NAV.map(([href, label]) => `<a href="${href}" class="${active === href ? 'active' : ''}">${label}</a>`).join('\n')}
</nav>
<main><h1>${escapeHtml(title)}</h1>
${content}
</main></body></html>`;
}

function pill(status: string): string {
  const cls = /ok|active|SENT/.test(status) ? 'ok' : /unreach|auth|fail|error|UNKNOWN/.test(status) ? 'err' : /warn|degrad|DEFERRED|QUEUED/.test(status) ? 'warn' : '';
  return `<span class="pill ${cls}">${escapeHtml(status)}</span>`;
}

export async function renderConsolePage(path: string, core: EngineCore, query?: URLSearchParams): Promise<string> {
  const page = path === '/' || path === '/console' ? '/console/overview' : path;
  switch (page) {
    case '/console/overview': return await overviewPage(core);
    case '/console/accounts': return await accountsPage(core, query);
    case '/console/inbox': return await inboxPage(core);
    case '/console/sent': return await sentPage(core);
    case '/console/drafts': return await draftsPage(core);
    case '/console/jobs': return await jobsPage(core);
    case '/console/replies': return await repliesPage(core);
    case '/console/reports': return await reportsPage(core);
    case '/console/health': return await healthPage(core);
    default: return layout('Not found', '', '<p>Unknown page.</p>');
  }
}

/**
 * Console POST actions (P0-07): account create/update, status toggle and a
 * real IMAP connection check. Every action requires a valid session cookie
 * (enforced by the caller before reaching here). Returns the redirect target,
 * or null if the path is not a console action.
 */
export async function handleConsoleAction(
  core: EngineCore,
  path: string,
  form: URLSearchParams,
): Promise<{ redirect: string } | null> {
  const field = (name: string): string => (form.get(name) ?? '').trim();

  const createMatch = path === '/console/accounts/create';
  const rowMatch = /^\/console\/accounts\/([^/]+)\/(status|verify)$/.exec(path);
  if (!createMatch && rowMatch === null) {
    return null;
  }

  try {
    if (createMatch) {
      const preset = field('preset');
      const custom = preset === 'custom';
      const endpoint = (hostField: string, portField: string, fallbackPort: number): { host: string; port: number; secure: boolean } | null => {
        const host = field(hostField);
        if (host.length === 0) {
          return null;
        }
        return { host, port: Number.parseInt(field(portField), 10) || fallbackPort, secure: true };
      };
      const dailyLimit = Number.parseInt(field('daily_limit'), 10);
      await core.accountUpsert({
        account_id: field('account_id'),
        project_id: field('project_id') || undefined,
        provider: 'imap-smtp',
        preset,
        email: field('email'),
        username: field('username') || null,
        credential_ref: field('credential_ref'),
        imap: custom ? endpoint('imap_host', 'imap_port', 993) : null,
        smtp: custom ? endpoint('smtp_host', 'smtp_port', 465) : null,
        daily_limit: Number.isFinite(dailyLimit) && dailyLimit > 0 ? dailyLimit : undefined,
        status: 'active',
      });
      return { redirect: `/console/accounts?msg=${encodeURIComponent(`账号 ${field('account_id')} 已保存，请点击“验证”检查 IMAP 连接`)}` };
    }

    const accountId = decodeURIComponent(rowMatch?.[1] ?? '');
    if (rowMatch?.[2] === 'status') {
      const status = field('status');
      if (status !== 'active' && status !== 'disabled') {
        throw new Error('status must be active or disabled');
      }
      await core.accountSetStatus(accountId, status);
      return { redirect: `/console/accounts?msg=${encodeURIComponent(`账号 ${accountId} 已${status === 'active' ? '启用' : '停用'}`)}` };
    }

    // verify — real IMAP listFolders against the account's provider config
    const health = await core.accountHealth(accountId);
    if (health.imap_status === 'ok') {
      return { redirect: `/console/accounts?msg=${encodeURIComponent(`账号 ${accountId} IMAP 连接正常，可见文件夹 ${health.folders_seen ?? 0} 个`)}` };
    }
    const reason = String(health.imap_error ?? health.imap_status ?? 'unknown');
    throw new Error(`IMAP 验证失败：${reason}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { redirect: `/console/accounts?err=${encodeURIComponent(message.slice(0, 300))}` };
  }
}

function fmt(value: unknown): string {
  return value === null || value === undefined ? '-' : escapeHtml(String(value));
}

async function overviewPage(core: EngineCore): Promise<string> {
  const stats = await core.systemHealth();
  const recentEvents = await core.events.recent(15);
  return layout('总览 Overview', '/console/overview', `
  <div class="cards">
    <div class="card"><div class="n">${stats.sentToday}</div><div class="t">今日发送</div></div>
    <div class="card"><div class="n">${stats.pendingJobs}</div><div class="t">未完成任务</div></div>
    <div class="card"><div class="n">${stats.failed}</div><div class="t">失败任务</div></div>
    <div class="card"><div class="n">${stats.openPendingItems}</div><div class="t">待人工处理</div></div>
    <div class="card"><div class="n">${stats.newInbound24h}</div><div class="t">24h 新收件</div></div>
    <div class="card"><div class="n">${stats.workerAlive ? '✓' : '✗'}</div><div class="t">Worker 存活</div></div>
  </div>
  <table><tr><th>账号</th><th>项目</th><th>状态</th><th>SMTP</th><th>IMAP</th><th>今日/限额</th><th>最近错误</th></tr>
  ${stats.accounts.map((account) => `<tr><td>${fmt(account.account_id)}</td><td>${fmt(account.project_id)}</td><td>${pill(account.status)}</td><td>${pill(account.smtp_status)}</td><td>${pill(account.imap_status)}</td><td>${account.sent_today}/${account.daily_limit}</td><td>${fmt(account.last_error)}</td></tr>`).join('\n')}
  </table>
  <h1>最近事件</h1>
  <table><tr><th>时间</th><th>级别</th><th>类型</th><th>内容</th></tr>
  ${recentEvents.map((event) => `<tr><td class="muted">${fmt(event.ts)}</td><td>${pill(event.level)}</td><td>${fmt(event.event_type)}</td><td>${fmt(event.message)}</td></tr>`).join('\n') || '<tr><td colspan="4" class="muted">暂无事件</td></tr>'}
  </table>`);
}

const ACCOUNT_PRESETS = ['netease-enterprise', 'netease-163', 'netease-126', 'custom'];

function flash(query: URLSearchParams | undefined): string {
  if (query === undefined) {
    return '';
  }
  const msg = query.get('msg');
  const err = query.get('err');
  if (msg === null && err === null) {
    return '';
  }
  const div = err === null
    ? `<div class="flash ok">${escapeHtml(msg ?? '')}</div>`
    : `<div class="flash err">${escapeHtml(err)}</div>`;
  return `<style>
  .flash { padding: 8px 12px; border-radius: 6px; margin-bottom: 14px; font-size: 13px; max-width: 720px; }
  .flash.ok { background: #dcf3e3; color: #136a34; }
  .flash.err { background: #fbe0de; color: #8f1d16; white-space: pre-wrap; }
  form.inline { display: inline; }
  .btn { padding: 3px 10px; border: 1px solid #b9c4d6; border-radius: 5px; background: #fff; cursor: pointer; font-size: 12px; }
  .btn.primary { background: #10233f; color: #fff; border-color: #10233f; }
  fieldset { border: 1px solid #d8dee8; border-radius: 8px; margin: 14px 0 22px; padding: 14px 18px; max-width: 720px; }
  fieldset label { display: block; font-size: 12px; color: #55627a; margin-top: 10px; }
  fieldset input, fieldset select { padding: 5px 8px; border: 1px solid #c8d2e0; border-radius: 5px; width: 100%; box-sizing: border-box; }
  legend { font-weight: 600; padding: 0 6px; }
</style>${div}`;
}

async function accountsPage(core: EngineCore, query?: URLSearchParams): Promise<string> {
  const accounts = await core.registry.list();
  return layout('Accounts 账号', '/console/accounts', `
  ${flash(query)}
  <fieldset><legend>新增 / 更新账号（凭证仅保存环境变量名，不输入授权码本身）</legend>
  <form method="post" action="/console/accounts/create">
    <label>账号 ID（唯一，如 jinhong-sales；小写字母/数字/中划线/下划线）<input name="account_id" required pattern="[a-z0-9][a-z0-9_-]{0,63}"></label>
    <label>项目 ID<input name="project_id" value="jinhong" required></label>
    <label>邮箱地址<input name="email" type="email" required></label>
    <label>服务商预设<select name="preset">${ACCOUNT_PRESETS.map((p) => `<option value="${p}">${p}</option>`).join('')}</select></label>
    <label>登录用户名（可选，默认同邮箱地址）<input name="username"></label>
    <label>凭证引用（credential_ref，即保存授权码的环境变量名，如 EMAIL_JINHONG_CLIENT_PASSWORD）<input name="credential_ref" required></label>
    <label>每日发送上限<input name="daily_limit" type="number" min="1" max="2000" value="50" required></label>
    <label>IMAP 主机（预设为 custom 时填写）<input name="imap_host" placeholder="imap.qiye.163.com"></label>
    <label>IMAP 端口<input name="imap_port" type="number" placeholder="993"></label>
    <label>SMTP 主机（预设为 custom 时填写）<input name="smtp_host" placeholder="smtp.qiye.163.com"></label>
    <label>SMTP 端口<input name="smtp_port" type="number" placeholder="465"></label>
    <p><button type="submit" class="btn primary">保存账号</button></p>
  </form>
  </fieldset>
  <table><tr><th>账号</th><th>项目</th><th>邮箱</th><th>Provider</th><th>状态</th><th>SMTP</th><th>IMAP</th><th>今日/限额</th><th>最近成功</th><th>操作</th></tr>
  ${accounts.map((account) => `<tr><td>${fmt(account.account_id)}</td><td>${fmt(account.project_id)}</td><td>${fmt(account.email)}</td><td>${fmt(account.provider)}</td><td>${pill(account.account_status)}</td><td>${pill(account.smtp_status)}</td><td>${pill(account.imap_status)}</td><td>${account.sent_today}/${account.daily_limit}</td><td class="muted">${fmt(account.last_success_at)}</td>
  <td>
    <form class="inline" method="post" action="/console/accounts/${encodeURIComponent(account.account_id)}/verify"><button class="btn" type="submit" title="IMAP 连接验证">验证</button></form>
    ${account.account_status === 'active'
      ? `<form class="inline" method="post" action="/console/accounts/${encodeURIComponent(account.account_id)}/status"><input type="hidden" name="status" value="disabled"><button class="btn" type="submit">停用</button></form>`
      : `<form class="inline" method="post" action="/console/accounts/${encodeURIComponent(account.account_id)}/status"><input type="hidden" name="status" value="active"><button class="btn" type="submit">启用</button></form>`}
  </td></tr>`).join('\n') || '<tr><td colspan="10" class="muted">暂无账号，请使用上方表单创建</td></tr>'}
  </table>
  <p class="muted">凭证永不入库不入日志；credential_ref 指向保存授权码的环境变量。“验证”会真实发起 IMAP 连接并回写连接状态。停用账号后新任务将被拒绝，进行中的任务自然完成。</p>`);
}

async function inboxPage(core: EngineCore): Promise<string> {
  const rows = await core.messagesList({ direction: 'inbound', limit: 80 });
  return layout('Unified Inbox 统一收件箱', '/console/inbox', `
  <table><tr><th>时间</th><th>账号</th><th>发件人</th><th>主题</th><th>分类</th><th>摘要</th></tr>
  ${rows.map((row) => `<tr><td class="muted">${fmt(row.date ?? row.created_at)}</td><td>${fmt(row.account_id)}</td><td>${fmt(row.from_addr)}</td><td>${fmt(row.subject)}</td><td>${classificationLabel(row.classification)}</td><td class="muted">${fmt(row.snippet)}</td></tr>`).join('\n') || '<tr><td colspan="6" class="muted">暂无收件（执行 inbox sync 后出现）</td></tr>'}
  </table>`);
}

function classificationLabel(value: unknown): string {
  if (value === null || value === undefined) {
    return '<span class="muted">未分类</span>';
  }
  const label = REPLY_CATEGORY_LABELS_ZH[String(value) as ReplyCategory];
  return escapeHtml(label ?? String(value));
}

async function sentPage(core: EngineCore): Promise<string> {
  const rows = await core.messagesList({ direction: 'outbound', limit: 80 });
  return layout('Sent Mail 已发送', '/console/sent', `
  <table><tr><th>时间</th><th>账号</th><th>收件人</th><th>主题</th><th>Message-ID</th><th>任务</th></tr>
  ${rows.map((row) => `<tr><td class="muted">${fmt(row.created_at)}</td><td>${fmt(row.account_id)}</td><td>${fmt(row.to_addrs)}</td><td>${fmt(row.subject)}</td><td class="muted">${fmt(row.provider_message_id ?? row.message_id_header)}</td><td class="muted">${fmt(row.message_pk)}</td></tr>`).join('\n') || '<tr><td colspan="6" class="muted">暂无发送记录</td></tr>'}
  </table>`);
}

async function draftsPage(core: EngineCore): Promise<string> {
  void core;
  // Drafts live in the filesystem DraftStore (EMAIL_MCP_DATA_DIR/drafts),
  // not in the engine store — the files themselves are the authoritative records.
  return layout('Drafts 草稿', '/console/drafts', `<p class="muted">草稿保存在本地 DraftStore（EMAIL_MCP_DATA_DIR/drafts，0600 权限），草稿文件即真实记录，内容哈希防篡改。发送需人工 approve CLI 生成一次性令牌。</p>`);
}

async function jobsPage(core: EngineCore): Promise<string> {
  const rows = await core.jobs.list({ limit: 120 });
  return layout('Jobs 任务队列', '/console/jobs', `
  <table><tr><th>任务</th><th>账号</th><th>类型</th><th>状态</th><th>尝试</th><th>主题</th><th>Message-ID</th><th>错误</th><th>下次尝试</th></tr>
  ${rows.map((job) => `<tr><td class="muted">${fmt(job.job_id)}</td><td>${fmt(job.account_id)}</td><td>${fmt(job.job_type)}/${fmt(job.payload.mail_type)}</td><td>${pill(job.status)}</td><td>${job.attempts}/${job.max_attempts}</td><td>${fmt(job.payload.subject)}</td><td class="muted">${fmt(job.provider_message_id)}</td><td class="muted">${fmt(job.last_error)}</td><td class="muted">${fmt(job.next_attempt_at)}</td></tr>`).join('\n') || '<tr><td colspan="9" class="muted">队列为空</td></tr>'}
  </table>`);
}

async function repliesPage(core: EngineCore): Promise<string> {
  const items = await core.pendingItems('open', 80);
  const classified = await core.messagesList({ direction: 'inbound', limit: 60 });
  return layout('Reply Intelligence 回复智能', '/console/replies', `
  <h1>待人工处理事项</h1>
  <table><tr><th>时间</th><th>账号</th><th>事项</th></tr>
  ${items.map((item) => `<tr><td class="muted">${fmt(item.created_at)}</td><td>${fmt(item.account_id)}</td><td>${fmt(item.summary)}</td></tr>`).join('\n') || '<tr><td colspan="3" class="muted">暂无待办</td></tr>'}
  </table>
  <h1>客户回复分类（最近）</h1>
  <table><tr><th>时间</th><th>发件人</th><th>主题</th><th>分类</th><th>置信度</th></tr>
  ${classified.filter((row) => row.classification !== null && row.classification !== undefined).map((row) => `<tr><td class="muted">${fmt(row.created_at)}</td><td>${fmt(row.from_addr)}</td><td>${fmt(row.subject)}</td><td>${classificationLabel(row.classification)}</td><td class="muted">${fmt(row.classification_confidence)}</td></tr>`).join('\n') || '<tr><td colspan="5" class="muted">暂无分类结果</td></tr>'}
  </table>`);
}

async function reportsPage(core: EngineCore): Promise<string> {
  const stats = await core.systemHealth();
  return layout('Reports 报告', '/console/reports', `
  <div class="cards">
    <div class="card"><div class="n">${Math.floor(stats.uptimeSeconds / 3600)}h${Math.floor((stats.uptimeSeconds % 3600) / 60)}m</div><div class="t">本次运行时长</div></div>
    <div class="card"><div class="n">${stats.sentTotal}</div><div class="t">累计发送</div></div>
    <div class="card"><div class="n">${stats.deferred}</div><div class="t">重试中</div></div>
    <div class="card"><div class="n">${stats.unknown}</div><div class="t">结果未知（需人工）</div></div>
  </div>
  <p class="muted">进度报告每 30 分钟自动写入 EMAIL_MCP_DATA_DIR/reports/；每日汇总在 EMAIL_ENGINE_DAILY_REPORT_HOUR 点生成；告警写入 reports/alerts/。RUNTIME_24H_REPORT.md 持续刷新，满 24h 即稳定性证据。也可 POST /api/v1/reports/progress 立即生成。</p>
  <h1>告警（最近）</h1>
  <table><tr><th>时间</th><th>类型</th><th>内容</th></tr>
  ${stats.recentAlerts.slice(0, 15).map((alert) => `<tr><td class="muted">${fmt(alert.ts)}</td><td>${pill(alert.event_type)}</td><td>${fmt(alert.message)}</td></tr>`).join('\n') || '<tr><td colspan="3" class="muted">暂无告警</td></tr>'}
  </table>`);
}

async function healthPage(core: EngineCore): Promise<string> {
  const stats = await core.systemHealth();
  return layout('System Health 系统健康', '/console/health', `
  <table>
  <tr><th>指标</th><th>值</th></tr>
  <tr><td>Worker 存活</td><td>${pill(stats.workerAlive ? 'ok' : 'DOWN')}</td></tr>
  <tr><td>Sync 心跳</td><td>${stats.syncHeartbeatAgeSeconds === null ? '<span class="pill warn">无记录</span>' : `${stats.syncHeartbeatAgeSeconds}s 前`}</td></tr>
  <tr><td>进程 PID</td><td>${process.pid}</td></tr>
  <tr><td>全局发送开关 EMAIL_ENABLE_SEND</td><td>${pill(stats.policy.global_send_enabled ? 'enabled' : 'disabled')}</td></tr>
  <tr><td>收件人白名单</td><td>${stats.policy.recipient_allowlist_configured ? '已配置' : '未配置'}</td></tr>
  <tr><td>速率限制</td><td>${stats.policy.rate_limit_per_minute}/分钟/账号</td></tr>
  <tr><td>未完成任务</td><td>${stats.pendingJobs}</td></tr>
  <tr><td>结果未知任务（禁止自动重发）</td><td>${stats.unknown}</td></tr>
  </table>`);
}
