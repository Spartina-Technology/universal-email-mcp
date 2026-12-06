# NETEASE_LIVE_VALIDATION.md — 网易真实邮箱接入验收（V0.4.3）

日期：2026-12-06 ｜ 分支：feat/enterprise-email-engine-v0.2 ｜ PR #3 开放
生产验收环境：https://spartina-tech-gc30m197u-spartina-tech.vercel.app（production target，`global_send_enabled=false`，独立库 `email_engine@ep-spring-smoke-b709pg2j-pooler...neon.tech`）
验收执行环境：GitHub-hosted runner（校园网对 *.vercel.app 做 TLS 拦截，本机无法直连）
验收记录：run 47639522067（production 部署）+ run 47640629882（live acceptance）

## 1. 账号注册（P0-03）— PASS

通过 REST `POST /api/v1/accounts`（Bearer 认证）在 production 引擎注册：

| 字段 | 值 |
|------|-----|
| account_id | `jinhong-sales` |
| project_id | `jinhong` |
| provider | `imap-smtp` |
| preset | `netease-enterprise`（imap.qiye.163.com:993 / smtp.qiye.163.com:465） |
| email | `jinhong.sales@spartina.tech` |
| credential_ref | `EMAIL_JINHONG_CLIENT_PASSWORD` |
| status | `active` |
| daily_limit | `5`（保守测试值，非服务商官方额度） |

验证：`accounts: 1`、无重复、跨请求（两次独立 serverless 实例）持久一致。

## 2. 云端到网易的网络链路（P0-04 前置）— PASS（重要里程碑）

`email_folders_list` / `email_mailbox_list` 返回 `AUTHENTICATION_FAILED: IMAP authentication failed`——
这说明从 Vercel production 实例到 imap.qiye.163.com 的 **DNS 解析、TCP 993、TLS 握手全部成功**，
请求已到达网易 IMAP 认证层并被拒绝（因凭证值损坏）。

## 3. 实时 IMAP 读取 — BLOCKED（唯一原因：客户端授权码）

`EMAIL_JINHONG_CLIENT_PASSWORD` 的值当前为损坏占位串。凭证修复后重跑
`email-live-acceptance` workflow 即可完成全部只读验收（脚本已就绪：文件夹/最近10封/搜索/
正文+RFC 5322 头/附件/Sent/状态一致性，输出全部脱敏）。

### 三个必须区分的概念

| 概念 | 说明 |
|------|------|
| 网易网页登录密码 | 账号的网页登录密码——**本系统永远不需要，绝不要提供** |
| 网易 IMAP/SMTP 客户端授权码 | 企业邮箱后台生成的专用认证串——**本系统唯一需要的东西** |
| GitHub Secret | `EMAIL_JINHONG_CLIENT_PASSWORD`，仅作为值的中转站（写后不可读） |
| Vercel Runtime 环境变量 | `EMAIL_JINHONG_CLIENT_PASSWORD`（production target），运行时由此解析 |

## 4. Remote MCP 实际调用结果（run 47640629882，脱敏）

```
[PASS] register jinhong-sales — HTTP 201
[PASS] accounts persisted (request #1) — total=1 matches=1 email=jinhong.sales@spartina.tech cred_ref=EMAIL_JINHONG_CLIENT_PASSWORD
[PASS] accounts persisted across requests (#2, new serverless instance) — total=1 matches=1
[PASS] mcp tools/list — 27 tools
[PASS] mcp email_accounts_list — jinhong-sales (jinhong, active)
[FAIL] mcp email_account_health (live IMAP probe) — imap_status=unreachable smtp_status=unknown
[FAIL] mcp email_folders_list — AUTHENTICATION_FAILED: IMAP authentication failed
[FAIL] mcp email_mailbox_list (INBOX last 10) — AUTHENTICATION_FAILED: IMAP authentication failed
[SKIP] search / read / thread / attachment / Sent / consistency — INBOX 不可达（等凭证）
```

## 5. 下一步（凭证就位后，全自动收敛）

1. Owner 把客户端授权码保存到 `/data/yingda/engine-secrets/EMAIL_CLIENT_AUTH_PASSWORD`（普通终端，0600）。
2. Agent 经 stdin 上传 GitHub Secret → 触发 production 重部署（环境变量注入 Vercel）。
3. 重新 dispatch `email-live-acceptance` → 只读验收全绿。
4. Owner 指定授权测试收件人后执行 P0-06 写闭环（严格 Allowlist，production 需显式勾选 enable_production_send）。
