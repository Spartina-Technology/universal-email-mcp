# Universal Email MCP — Vercel 独立迁移最终验收记录

日期：2026-12-16（Asia/Shanghai）  
正式仓库：`Spartina-Technology/universal-email-mcp`  
正式目录：`/data/yingda/infrastructure/email/universal-email-mcp`  
目标 Team：`spartina-tech` / `team_rIeXjdcLQam7O8oBPCoPM27g`  
独立 Email 项目：`universal-email-mcp` / `prj_CEEs18nyWix8trMipydr4VNDgWmr`  
官网项目：`spartina-tech` / `prj_GCNesM0ok2XTVSDMdia25YWbtv7q`

## 结论先行

**本轮没有完成独立项目迁移。当前真实状态是 `BLOCKED`，不是 PASS。**

- 独立项目的 Git/Ready 部署存在，但 `/api/v1/health` 仍为 HTTP 500 `BOOTSTRAP_FAILED: unable to open database file`。
- `email.spartina.tech` 和 `email-preview.spartina.tech` 仍由旧官网项目 `prj_GCN...` 的既有 Email 部署提供服务，尚未迁移到独立项目。
- Preview 域名仍指向旧生产部署，**没有实现独立 Preview 数据隔离**。
- 旧生产 Email 服务仍正常：Health 200、MCP 27 工具、Neon `email_engine` 可用、真实账号 IMAP 正常。
- 官网首页、apex、Contact 可访问，未发现被 Email Engine 覆盖；本轮未向旧项目部署任何 Email 代码。
- 当前阻塞不是“缺少邮箱授权码”或“Neon 数据丢失”，而是**旧 Vercel Token 对新项目管理/部署 API 返回 404/403，无法修正新项目的运行时环境变量**。旧项目读取和安全变量写入曾成功，但不能据此操作新项目。

## 1. 部署 ID 与项目身份

| 项目/环境 | Deployment ID | 状态与证据 |
|---|---|---|
| 独立 Email Production 基线 | `dpl_4bKKs74iN4Ax1h5JAZaUXc2WWjRw` | Vercel READY，commit `bbdba09...`；应用 Health 500 |
| 独立 Email main 后续 Git 部署 | `AfVmcV7bEgFFHfMXsCGRjsrNJ7Lb`、`8ujWcmDdUiNVoKbgTzorjeEF4BnJ`、`8ujW...` 等 | 用于验证 `/api/v1/boot`；READY 不代表应用可用 |
| 独立 Email 最新已确认 Preview | `svp6vo7hwVtdM3iCrYtq5QUNjczR` / 评论中的 `dpl_...` | Vercel READY；Preview 访问受 Vercel 登录/保护或主机名路由影响，未取得隔离 DB 的应用级 PASS |
| 旧项目当前生产 Email 回滚目标 | `dpl_BRixB7VQeoAdVdScqifnAE3jXvh8` | `email.spartina.tech` 当前健康；完整 Neon 生产数据 |
| 旧项目官网 | `prj_GCN...` | 未修改其代码、未部署 Email、未改 www/apex DNS |

`.vercel/project.json` 已固定为新项目 ID 和 Team ID。部署 workflow 已增加仓库、项目名、项目 ID、Team ID 和官网 ID 拒绝断言；相关 PR 包括 #16–#22。最终本地全量 **29 个测试文件、336 项测试通过**。

## 2. Bootstrap 根因证据

独立 Production 的 `/api/v1/boot` 无需数据库，返回 200，并证明：

- Node：`v26.15.0`（与仓库声明的 Node 22 不一致，但不是本次 SQLite fallback 的直接原因）。
- `VERCEL_ENV=production`。
- `has_production_db=true`、`has_api_token=true`、`has_cron_secret=true`。
- `DATABASE_URL`、`DIRECT_URL`、`POSTGRES_URL`、`POSTGRES_URL_NON_POOLING`、`NEON_DATABASE_URL` 均不存在。
- 随后任何需要 Runtime 的路由都返回 `unable to open database file`。

代码路径已经确认：`createEngineDatabase` 只对 `postgres://` / `postgresql://` 使用 Neon，其余值会作为 SQLite 文件路径。因此独立部署实际得到的 `EMAIL_ENGINE_DB_URL` 未被识别为 Postgres URL。

另一个重要事实：通过旧项目 Vercel API 读取的环境变量值是以 `eyJ2` 开头的加密信封，长度约 1000–1500；`decrypt=true` 对当前 Token 仍返回 `decrypted=false`。因此**不能把 API 中看到的 1456 字符密文当成用户误填的连接串**。更符合证据的解释是：迁移/复制过程中可能把加密值或错误作用域的值带入了新项目，或新项目运行时没有正确解密该变量；由于无法读取新项目环境，尚不能在两者之间最终定案。

已做的最小代码修复：

- 新增 `resolveServerlessDatabaseUrl`，清理外层空白/引号和 SQLAlchemy `+asyncpg` 前缀。
- Vercel Preview 只接受 `EMAIL_PREVIEW_DB_URL`，禁止回退生产。
- Vercel 非 Postgres 值明确报配置错误，不再尝试创建临时 SQLite。
- 保留本地/测试 SQLite 行为和原有部署测试契约。
- `/api/v1/boot` 仅输出 URL scheme、库名、长度和结构分类，不输出连接串或凭证。

这些修复已合入 main，但**不能替代在新项目设置中写入正确的明文 Neon URL**。

## 3. Neon 与生产数据

旧生产 `email.spartina.tech` 的真实 MCP/REST 查询确认连接：

- 数据库：`email_engine@ep-spring-smoke-b709pg2j-pooler.c-13.us-east-1.aws.neon.tech`
- 账号：7（含历史旧 ID）。
- 最新任务：`SENT=22`、`FAILED=11`、`CANCELLED=1`，`QUEUED/APPROVED/SENDING/UNKNOWN=0`。
- 数据未重建、未删除、未迁移到第二套数据库。

本地和 GitHub Secret 来源中的 CRM `DATABASE_URL` 是有效的 Neon Postgres URL，目标库为 `neondb`，可在显式替换路径时仅复用其主机/凭证并切换到 `email_engine` / `email_engine_preview`。**不能直接把 `neondb` 当作 Email 库。**

## 4. 六邮箱健康与重复映射

旧生产最近一次真实状态：

| Account ID | 项目 | IMAP | SMTP AUTH | 备注 |
|---|---|---|---|---|
| `jinhong-sales-01` | jinhong | ok | ok | 主同步身份 |
| `jinhong-sales-02` | jinhong | ok | ok | active |
| `jinhong-sales-03` | jinhong | ok | ok | active |
| `jinhong-sales-04` | jinhong | ok | ok | active |
| `jinhong-sales-05` | jinhong | ok | ok | active |
| `jinhong-sales` | jinhong | 历史 ok | ok | **disabled、send=false**；保留历史，停止重复同步 |
| `ailandao-sales-01` | ailandao | ok | ok | 独立项目，未混入 jinhong scope |

系统额度：正式账号 `daily_limit=100`，本轮查询时 `sent_today=0`；旧 ID 为 5 且停用。该 100 是引擎配置，不是网易承诺的真实剩余额度；服务商限制仍以实际响应为准。

## 5. 收件、53 条异常与发送状态

- 12 月 13 日以来曾补拉 8 封：五个锦宏正式账号各 1、旧 ID 1、艾岚岛 2。
- 旧生产 Cron 曾恢复成功，`/cron/dispatch`、`/cron/reconcile`、`/cron/classify`、`/cron/health` 均返回正常；当前没有待发送或 UNKNOWN 任务。
- 53 条 `send_unknown` 已完成主邮箱 Sent 只读比对：**53/53 未找到对应收件记录，0 条可据此改判已发送**。CRM 原始记录保留，未重发；其他账号和 Message-ID 的完整业务对账仍需锦宏 Agent 继续。
- 本轮没有发送任何新测试邮件。
- **安全注意：** 旧运行实例当前仍显示 `global_send_enabled=true`，这是历史部署快照；今天 01:01–01:02 UTC 的 5 条新增 SENT 来自此前 R6 验收，不是本轮发送。旧项目配置已成功写入 `EMAIL_ENABLE_SEND=false`（production+preview，HTTP 201），但当前运行实例不会热读取新环境变量，所以不能声称当前 policy 已立即变为 false。没有队列任务，且一次性人工审批仍必需。

## 6. 域名、Preview 与官网

### 域名归属

- `email.spartina.tech`：仍属于旧项目 `prj_GCN...`，alias 到既有 Email 部署；Health 200。
- `email-preview.spartina.tech`：仍临时指向同一旧生产部署，**不是隔离 Preview**。
- 没有执行正式域名迁移，因为 P1/P2/P3 的独立项目验收未通过。
- 没有修改 `spartina.tech` / `www` 的 DNS、MX、SPF、DKIM、DMARC。

### 官网实测

- `https://www.spartina.tech/`：200，标题为 `Spartina Technology | AI Services for Data, Vision, and Industry Workflows`，无 `BOOTSTRAP_FAILED`。
- `https://spartina.tech/`：200，同一官网首页。
- `/contact`：200，标题 `Contact | Spartina Technology`。
- `/about`、`/services`、`/products`：404；这些路径不是当前官网有效路由，不能据此断言官网故障。未进行重新设计或代码修改。
- 官网默认 `*.vercel.app` 在本机网络下连接超时，未取得可靠的外网验收证据。

## 7. CI/CD 与 Cron

已完成：

- `.vercel/project.json` 固定独立项目和 Team。
- `vercel-deploy-email-engine.yml` 增加项目/Team/仓库身份断言，检测到官网 ID 会终止。
- `EMAIL_ENGINE_BASE_URL` 已固定为 `https://email.spartina.tech`；手动 scheduler run 曾成功。
- 新增 `test/unit/vercel-isolation-config.test.ts`，防止项目身份回退。
- 未向旧项目部署 Email 代码，未修改官网仓库。

未完成：

- 无法读取/修改新项目的 22 个环境变量，因此无法确认 Production/Preview 的完整作用域。
- 无法创建新的直接 deployment（API 403）。
- Preview 独立 Cron、Console、OAuth 和数据库尚未验收。
- 旧项目中的历史 Email 调度/部署尚未安全停用；需要在独立项目接管后执行，避免收件中断。

## 8. 下游真实调用

- **MCP：** `https://email.spartina.tech/mcp` 真实客户端 initialize → tools/list → 两个只读 tools/call 全部通过，27 工具。
- **REST：** 旧生产 `/api/v1/health`、`/api/v1/system/health`、账号/任务/grants 查询可用。
- **Grass：** 真实 MCP 只读调用通过，最新返回 `sentTotal=22`、`failed=11`、`pendingJobs=0`。本轮未修改 Grass 业务代码。
- **Forge/Evergreen：** 源码默认 URL 已是 `https://email.spartina.tech/mcp`；未进行一次新的完整 Evergreen 收件验收，不能标记 PASS。
- **CRM：** `crm.nb-jhwy.com/api/health` 和 `/api/auth/session` 返回 401（需要认证），不是 402/500；本地 CRM `:3001/api/health` 为 200。未使用业务凭证调用邮件接口，因此 CRM 邮件业务闭环不能标记 PASS。
- 未修改任何其他业务仓库。

## 9. 中断时间

- 旧邮件生产在本轮期间没有因域名切换而中断：固定域名持续由旧部署提供 200。
- 独立 `universal-email-mcp.vercel.app` 从 Owner 提供的基线到本次验收一直不可用，属于**新项目切换前中断**，不是正式域名新增中断。
- 未执行正式切换，因此没有可报告的“切换回滚耗时”。
- 回滚目标始终保留为旧部署 `dpl_BRix...` 和旧项目 alias；未删除旧凭证、历史 Deployment 或数据库。

## 10. 唯一关键解锁项与精确操作

需要 Owner/有权限管理员提供以下任一项：

1. 一个可访问 Team `spartina-tech`、项目 `universal-email-mcp` 的 Vercel Token（更新到 GitHub Secret `VERCEL_TOKEN`）；或
2. 在 Vercel Dashboard 打开 `universal-email-mcp` → Settings → Environment Variables，手动修正：
   - Production：`EMAIL_ENGINE_DB_URL` = 正确的 Neon `email_engine` 连接串。
   - Preview：`EMAIL_PREVIEW_DB_URL` = 正确的 Neon `email_engine_preview` 连接串。
   - 确认这些值是**明文连接串**，不是从 Vercel API 复制的 `eyJ2...` 加密信封，也不是 `${...}` 引用。
   - Production/Preview 分别核对其他 Token、Console、Cron、OAuth 和六组邮箱密码的作用域。

完成后只需重新部署 main，然后按以下顺序执行：

1. `/api/v1/boot` 与 `/api/v1/health` 均为 200，`system/health` 显示 `email_engine` 和 7 个账号。
2. Preview 部署使用 `email_engine_preview`，无生产账号、无邮箱密码、无发送权限。
3. 验收独立 MCP/REST/OAuth/Console/Cron。
4. 先暂停旧项目邮件 Cron，再迁移 `email.spartina.tech` 和 `email-preview.spartina.tech`。
5. 观察一个调度周期，确认唯一 Cron 和收件检查点后，再停用旧调度。

## 11. 最终回答

- **官网是否正常？** 首页、apex、Contact 正常；本轮未覆盖官网。其他路径需按官网真实路由另行验收。
- **Email MCP 是否已经独立部署？** **没有。** 独立项目 READY 但应用仍 500，正式流量仍在旧项目。
- **`email.spartina.tech` 是否正常？** **正常，但仍是旧共享项目的生产部署。**
- **Preview 是否真正隔离？** **没有。** 当前仍指向同一生产部署。
- **邮件是否可以收取？** 旧生产可以；六账号 IMAP 正常，本轮曾补拉新邮件。独立项目尚不能收取。
- **邮件是否允许发送？** 全局策略应以 `false` 为准；旧运行快照仍显示 true，但无队列任务且人工审批必需。不得把当前状态当作可自由外发。
- **锦宏是否可以恢复自动化运营？** **收件/查询可在旧生产上恢复；自动化外发和独立生产迁移尚不具备最终条件。**
