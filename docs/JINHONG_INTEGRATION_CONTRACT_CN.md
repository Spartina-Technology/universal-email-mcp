# 锦宏业务系统 × Universal Email MCP 接入契约（V0.4 生产）

更新：2026-12-19 · 面向：锦宏业务 Agent · 由 Email Engine Agent 维护

> 本文档是锦宏 CRM 接入 Email MCP 的正式契约。引擎侧已完成生产双向验收
> （5/5 发送、5/5 Gmail 送达、5/5 IMAP 回复同步、5/5 会话关联）。
> **本文档不含任何真实凭证**；API Token 由 Owner 单独交付给锦宏侧。

## 1. 生产账号（五个发件身份）

| account_id | 邮箱地址 | 用途 |
| --- | --- | --- |
| `jinhong-sales-01` | `jinhong.sales@spartina.tech` | 锦宏外贸销售 1 号身份 |
| `jinhong-sales-02` | `jinhong.sales02@spartina.tech` | 锦宏外贸销售 2 号身份 |
| `jinhong-sales-03` | `jinhong.sales03@spartina.tech` | 锦宏外贸销售 3 号身份 |
| `jinhong-sales-04` | `jinhong.sales04@spartina.tech` | 锦宏外贸销售 4 号身份 |
| `jinhong-sales-05` | `jinhong.sales05@spartina.tech` | 锦宏外贸销售 5 号身份 |

- 每账号每日额度：100 封（`GET /api/v1/accounts/{id}/health` 返回实时余量）。
- 发件身份与账号绑定（sender identity binding 已启用）：`account_id` 决定发件人，
  不得混用；`expected_sender` 字段可用于双重校验。

## 2. 服务地址

| 能力 | 地址 |
| --- | --- |
| REST API Base | `https://email.spartina.tech/api/v1` |
| MCP（可选，供 AI 工具调用） | `https://email.spartina.tech/mcp`（Streamable HTTP，Bearer 同 API Token） |
| OpenAPI 规范 | `https://email.spartina.tech/openapi.json` |
| 接入文档 | `https://email.spartina.tech/docs/CHATGPT_SETUP_CN.md` |

## 3. 认证

所有 `/api/v1/*`（除 `GET /api/v1/health`）请求带：

```
Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>
```

Token 即引擎管理员级凭证，**仅存于锦宏服务端环境变量，禁止写入代码、日志或前端**。
泄漏时立即通知 Owner 轮换。

## 4. 接口清单

### 4.1 邮件查询（同步后的引擎库，不直连 IMAP）

```
GET /api/v1/messages?account_id=jinhong-sales-01&direction=inbound&since=2026-12-19T00:00:00Z&limit=50
GET /api/v1/messages/{pk}          # 单封完整正文/头
```

- `direction`: `inbound`（客户回复）| `outbound`（已发送）。
- `classification`: 已分类结果（如 `positive` / `objection` / `unsubscribe` 等，以引擎分类为准）。
- 返回字段含 `message_id`（RFC 5322 Message-ID）、`in_reply_to`、`references`、
  `subject`、`snippet`/正文、`date`。

### 4.2 邮件发送（受控）

```
POST /api/v1/jobs
{
  "account_id": "jinhong-sales-01",
  "mail_type": "followup",              // followup|confirmation|catalog|auto_reply
  "to": ["customer@example.com"],
  "subject": "...",
  "text": "...",                         // 或 "html"
  "idempotency_key": "crm:<contact_id>:<sequence>",
  "expected_sender": "jinhong.sales@spartina.tech",
  "created_by": "jinhong-crm-agent"
}
→ 202 { "job_id": "job_...", "status": "QUEUED", ... }
```

**红线**：
- 必须带 `idempotency_key`（同 key 永不重复发送）。
- 当前引擎处于**全局禁发 + 商业发送策略**状态，业务发送需 Owner 正式批准恢复后
  才会出队；锦宏侧不得请求绕过审批（`approval_token`/auto-send grant 仅 Owner 授予）。
- 客户退订/抑制名单（`RECIPIENT_SUPPRESSED`）不可绕过。

### 4.3 邮件回复（关联原邮件线程）

```
POST /api/v1/jobs
{
  "account_id": "jinhong-sales-01",
  "mail_type": "followup",
  "to": ["yuyingda76@gmail.com"],
  "subject": "Re: <原主题>",
  "text": "...",
  "in_reply_to": "<原邮件 Message-ID>",
  "references": ["<原 Message-ID>", ...],
  "idempotency_key": "crm:<contact_id>:reply-<n>"
}
```

- `in_reply_to` 必须使用引擎返回的 `message_id` 原文（含尖括号），否则 Gmail/Outlook
  会话串联断裂，CRM 关联也会失效。

### 4.4 邮件同步（增量拉取客户回复）

```
POST /api/v1/inbox/sync
{ "account_id": "jinhong-sales-01" }
→ { "results": [{ "accountId": "jinhong-sales-01", "fetched": n, "stored": n,
                 "bounces": n, "customerReplies": n, ... }] }
```

- 建议节奏：锦宏侧 cron 每 15–30 分钟逐账号调用一次（五账号串行或并发均可，
  引擎幂等：同一邮件不会重复入库）。
- 也可用 MCP 工具 `email_inbox_sync`。

### 4.5 额度与账号健康

```
GET /api/v1/accounts                    # 全部账号概览
GET /api/v1/accounts/{id}/health        # SMTP/IMAP 状态、当日已发/额度余量、最近错误
```

### 4.6 任务状态与撤销

```
GET  /api/v1/jobs/{job_id}
POST /api/v1/jobs/{job_id}/cancel   { "reason": "..." }   # 仅 QUEUED/DEFERRED 可取消
```

## 5. 错误处理规范

统一响应体：`{ "error": { "code": "...", "message": "..." } }`

| HTTP | code | 含义 | 锦宏侧动作 |
| --- | --- | --- | --- |
| 400 | `INVALID_ARGUMENT` | 参数缺失/格式错误 | 修正请求，不重试 |
| 400 | `UNSUBSCRIBE_LINE_REQUIRED` | 商业邮件缺退订行 | 按 API 文档补 List-Unsubscribe |
| 401 | — | Bearer 缺失/错误 | 检查凭证；连续失败通知 Owner |
| 403 | `RECIPIENT_SUPPRESSED` | 收件人在退订/抑制名单 | 停止向该联系人发送，CRM 标记退订 |
| 403 | `SENDER_IDENTITY_MISMATCH` | expected_sender 与账号不符 | 修正发件身份映射 |
| 403 | `FORBIDDEN` | 全局禁发/未授权操作 | 等待 Owner 批准，不重试 |
| 404 | `NOT_FOUND` | job/message 不存在 | 校验 ID；不重试 |
| 451 | SMTP 软拒（`DT:SPM` / `MI:STC` / `MI:SFQ` 等） | 收件方反垃圾软拦截 | job 记为 FAILED(451)；≥30 分钟后按引擎建议重试或换内容，禁止分钟级轰炸重试 |
| 429/503 | budget/CONFIG | 额度尽/引擎配置缺失 | 退避重试，通知 Owner |
| 500 | `INTERNAL_ERROR` | 引擎内部错误 | 指数退避 ≤3 次，仍失败上报 |

## 6. CRM 回复关联规范

锦宏 CRM 需建立 `EmailMcpDelivery` 映射表（CRM 侧实现，本轮不改 CRM 代码）：

```
outreach_id (CRM) ──1:1── provider_message_id（= out job 的 RFC Message-ID）
                  ──1:1── engine_job_id（= job_id）
                  ──1:1── idempotency_key（= "crm:<contact_id>:<sequence>"）
```

入站回复关联链（引擎已验证 5/5）：

1. `POST /inbox/sync` 拉取 inbound 邮件。
2. 取 `inbound.in_reply_to` → 在 `EmailMcpDelivery.provider_message_id` 中精确匹配
   → 得到 `outreach_id`，即完成"客户回复 ↔ 哪封触达"关联。
3. 无匹配的 inbound 归入 `unmatched` 队列，由锦宏侧人工/规则兜底。
4. 匹配后可调用 `POST /api/v1/replies/classify` 做意向分类，再驱动 CRM 流程。

## 7. 发送纪律（对锦宏 Agent 的硬约束）

1. 禁止绕过审批、白名单、每日额度、幂等与发件身份绑定机制——引擎层已强制，绕行请求会被拒绝。
2. 引擎当前全局禁发（商业发送策略）：业务邮件在 Owner 明确批准恢复前不会实际投递；锦宏侧不要用生产账号做内容调试，可用 Preview 环境合成账号 `demo-a`。
3. 同一联系人 7 天内重复触达需 CRM 侧去重（引擎幂等只防同 key 重发，不防策略性骚扰）。
4. 所有异常（401/403/451 批量出现、额度异常消耗）立即上报 Owner，禁止自行重置。
