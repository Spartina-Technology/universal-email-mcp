# CRM_INTEGRATION.md — 锦宏 CRM 对接统一 Email Engine

## 1. 现状审计结论（2026-12-02）

- CRM（`Yingda-Yu/jinhong-latam-sales-copilot`，本地 `/data/yingda/jinhong/backend`）已有自研邮件链路：`src/lib/server/email/neteaseEmailGateway.ts`（nodemailer SMTP + imapflow IMAP）、`liveSendPolicy`、`atomicSendBudget`、`followUpScheduler`、`imapSync`、`inboundReplyMatcher`、`replyClassifier` 等。
- 真实发信发生在云端部署（Vercel/Railway，出站正常，有 2026-11-27/11-29 真实 Message-ID 证据）；本地 `.env` 为 mock 模式。
- **对接原则：CRM 继续负责客户与业务管理；邮件执行、收件、状态与可靠性统一由 Email Engine 负责。不改 CRM 现有生产链路，不重复发送已发送邮件，保留原有客户与邮件历史。**

## 2. 分阶段对接方案

### 阶段一（本轮完成）：并行共存 + 回写适配层

Email Engine 与 CRM 邮件模块并行运行，CRM 通过 REST 读取引擎的发送结果与收件状态。对接契约：

| CRM 需求 | 引擎接口 | 说明 |
| --- | --- | --- |
| 发送状态回写 | `GET /api/v1/jobs?account_id=&status=` | `provider_message_id`、`sent_at`、`last_error` |
| 幂等防重发 | `POST /api/v1/jobs` 传 `idempotency_key` | 建议 key：`crm:<contact_id>:<sequence>`；同 key 永不重复发送 |
| 客户回复同步 | `GET /api/v1/messages?direction=inbound&classification=...` | 已分类（11 类）+ `thread_id` 会话关联 |
| 待处理事项 | `GET /api/v1/pending` | 引擎生成的销售跟进待办 |
| 退信/退订抑制 | `GET /api/v1/events` + grant/events | 引擎自动把 opt-out 加入抑制名单 |
| 账号健康 | `GET /api/v1/accounts/:id/health` | SMTP/IMAP 状态、每日配额余量 |

示例客户端脚本（幂等入队 + 状态轮询）：

```js
// examples/crm-outbound-adapter-example.mjs（仓库内含可运行示例）
const ENGINE = process.env.EMAIL_ENGINE_URL ?? 'http://127.0.0.1:8787';
const TOKEN = process.env.EMAIL_ENGINE_API_TOKEN;

export async function enqueueSend(contactId, sequence, email) {
  const response = await fetch(`${ENGINE}/api/v1/jobs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      account_id: process.env.CRM_EMAIL_ACCOUNT ?? 'jinhong-sales',
      project_id: 'jinhong',
      mail_type: 'followup',
      idempotency_key: `crm:${contactId}:${sequence}`, // 引擎保证同 key 不重复
      ...email,
    }),
  });
  if (response.status === 202) return (await response.json()).job_id;
  throw new Error(`enqueue rejected: ${response.status} ${await response.text()}`);
}
```

### 阶段二（需 Owner 批准后执行）：CRM 邮件模块切换到引擎

- CRM 的 `neteaseEmailGateway` 直接发送/同步改为调用引擎 REST；`imapSync` 高水位、`atomicSendBudget`、`finalSendBarrier` 的职责由引擎队列 + UNKNOWN 语义接管。
- 迁移前冻结：CRM 数据库 `EmailMessage` 表为唯一历史事实源，引擎不回写历史，只追加新消息；切换窗口内禁止双写。

## 3. 边界与红线

1. 不破坏现有生产 CRM（本轮零改动 CRM 代码与部署）。
2. 不重复发送：幂等键 + 引擎已发送记录双重防护；切换前用 `GET /api/v1/messages?direction=outbound` 核对窗口期已发邮件。
3. 保留原有客户及邮件历史：引擎只做新增，不修改 CRM 数据。
4. 客户数据不出引擎主机；CRM 凭证与引擎凭证分离（各自环境变量）。
