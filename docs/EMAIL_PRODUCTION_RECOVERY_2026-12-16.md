# Universal Email MCP 生产恢复报告

日期：2026-12-16（Asia/Shanghai；证据时间以 UTC 标注处为准）  
执行目录：`/data/yingda/infrastructure/email/universal-email-mcp`  
恢复分支：`recovery/email-production-20261216`  
当前生产运行版本：既有 Vercel Email Engine 部署 `dpl_BRixB7VQeoAdVdScqifnAE3jXvh8`  
当前恢复代码分支基线：`d077be7` + 已测试的同步/账号修复（提交 `d1405a7`、`9e4d229`）

> 本报告区分“云端生产已恢复”“本地开发引擎可用”“真实发送已开放”三个不同状态。当前**云端生产读取、账号健康、收件同步与调度已恢复；真实发送仍全局关闭，未进行新的外发验收**。

## 1. 最终九问

1. **Email MCP 是否恢复生产？**  
   **PARTIAL / 控制面与收件已恢复，发送未开放。** `https://email.spartina.tech/api/v1/health` 为 200；真实 MCP 客户端完成 initialize、tools/list 和工具调用，返回 27 个工具；REST、OAuth Discovery、Neon 生产库和 Cron 均可用。生产仍使用既有部署，新同步优化尚未发布。

2. **五个锦宏邮箱是否可以真实收发？**  
   **收：可以，已恢复。** 五个正式账号均通过 IMAP 认证、文件夹读取、INBOX/Sent 读取和实际同步。  
   **发：认证与 SMTP 通道正常，但当前禁止发送。** 六个账号在 GitHub Runner 上 IMAP+SMTP 认证全部通过（6/6），但生产 `global_send_enabled=false`，且仍需账号开关、项目授权、审批令牌、额度/冷却等门控。不能把“SMTP AUTH 成功”表述为“现在可以批量发送”。

3. **其他项目邮箱是否受到影响？**  
   艾岚岛 `ailandao-sales-01` 未受迁移破坏；IMAP/SMTP 认证通过，IMAP 已恢复并新增同步 2 封。其 `project_id=ailandao`，不会出现在锦宏项目的账号范围中。

4. **53 条待对账记录的处理结果？**  
   已对主邮箱 `jinhong.sales@spartina.tech` 的 Sent 执行只读 SEARCH/FETCH 比对：**53/53 均未找到对应收件记录，0 条可据此改判为已发送**。其中历史清单为 46 条 `MI:SFQ` 临时限频拒绝、7 条中断/结果不确定。CRM 原始状态、Message-ID、失败原因和历史记录均未修改，**没有重发任何一条**。这不等于证明“全部未被服务商接受”，只表示主邮箱 Sent 没有支持改判的证据；最终状态仍需锦宏 Agent 结合 CRM 时间、主题、其他账号及服务商记录逐条对账。

5. **历史收件同步是否恢复？**  
   **已恢复并完成本轮补拉。** 2026-12-13 以来的新增入库共 **8 封**：锦宏五个正式账号各 1 封、旧 `jinhong-sales` 兼容 ID 1 封、艾岚岛 2 封。最后成功 IMAP 时间为 2026-12-15T23:03:37Z–23:05:01Z（各账号略有差异）。当前生产没有持久化的每 UID 高水位检查点，`sync_cursors` 未使用；恢复依赖 UID 去重和有限页回扫，不能宣称“所有历史文件夹、所有历史邮件已完整补齐”。

6. **Vercel 402 是否解除？**  
   **是。** `email.spartina.tech`、`email-preview.spartina.tech` 和 `crm.nb-jhwy.com` 均不再返回 402。Email 固定域名曾短暂返回官网 Next.js 页面，已通过把两个 email 子域 alias 到经过验证的 Email Engine 部署修正。

7. **当前真实可用额度及审批状态？**  
   - 系统配置：五个锦宏正式账号与艾岚岛均为 `daily_limit=100`，今日 `sent_today=0`；旧 ID 为 5 且已停用。  
   - 这只是**引擎配置上限**，不是网易承诺的实际剩余额度。标准 IMAP/SMTP 不提供服务商真实剩余额度；历史上还出现过 `MI:SFQ`、`MI:STC`、`DT:SPM` 等限频/风控，实际可发量以服务商当时响应为准。  
   - 全局发送：`false`；审批：`approval_required=true`；临时 allowlist、提交预算、发送窗口和过期授权变量均不存在。所有账号无冷却记录。旧 ID 已显式 `sending_enabled=false`；其余账号保留原账号级标记，但被全局开关拦截。

8. **锦宏是否具备恢复正常邮件运营的基础条件？**  
   **具备“收件、查询、对账和准备发送”的基础条件；尚不具备无人值守批量外发条件。** 需要先完成：53 条未知记录的业务侧对账、明确本轮发送授权与测试窗口、确认模板/收件人资格与服务商风控状态，并发布避免单轮同步饿死后续账号的修复。CRM 自己的 Outbox Dispatcher 仍由 `crm.nb-jhwy.com` 和 CRM 发送策略控制，不等于 Email Engine 已开放发送。

9. **剩余 Owner 必须处理的事项？**  
   见第 8 节。核心是：决定 Vercel 项目/官网域名隔离方案；如需真实发信测试，明确本轮授权测试收件人、账号和窗口；不要要求重新提供六组邮箱授权码。若要将生产迁到独立 `universal-email-mcp` 项目，需要具备项目创建权限的 Token 或 Owner 在 Dashboard 创建项目；当前受限 Token 创建返回 403。

## 2. 云端恢复与验证

### 2.1 固定入口

| 用途 | 当前地址 | 状态 |
|---|---|---|
| Production MCP | `https://email.spartina.tech/mcp` | PASS，27 tools |
| REST/OpenAPI | `https://email.spartina.tech/api/v1/*`、`/openapi.json` | PASS |
| Health | `https://email.spartina.tech/api/v1/health` | HTTP 200 |
| OAuth PRM | `/.well-known/oauth-protected-resource` | PASS，resource/issuer 为固定生产域 |
| Preview | `https://email-preview.spartina.tech` | 临时可达，但当前 alias 到同一生产部署，**不具备正确的 Preview 数据隔离** |

Production 与 Preview 的 Bearer Token 不同；云端使用 GitHub Secret / `engine-runtime-secrets.txt` 对应的运行时 Token，本地 `~/.universal-email-mcp/engine.env` 的 Token 只用于本地引擎，不能混用。

### 2.2 Vercel 实际情况

- Pro 生效后 402 已消失。
- 当前 Token 可见项目为 `spartina-tech`，ID `prj_GCNesM0ok2XTVSDMdia25YWbtv7q`，其 Git 连接是官网仓库 `Yingda-Yu/SpartinaTech` 的 `main`。
- 历史工作流中的独立 Email 项目 ID `prj_CEEs18nyWix8trMipydr4VNDgWmr` 在当前 Token 的三个 scope 探测中均为 404；`universal-email-mcp` 项目名也为 404。
- `POST /v13/deployments` 尝试引导创建独立项目返回 403，未创建新项目或第二套数据库。
- 因官网和 Email 共用项目，且 Vercel 会把未绑定分支的项目域名自动应用到新的 production 部署，**未直接部署新的 production bundle**，避免 `www.spartina.tech` / apex 再次被 Email 抢占。
- 固定 email 域名已通过 `POST /v2/deployments/dpl_BRix.../aliases` 指向既有 Email 部署；未修改 www/apex 指向。

### 2.3 Neon 生产数据

连接正常时读取到独立数据库 `email_engine`：

- 真实账号 7 个（含旧 ID）。
- Email Engine 任务 28 条：`SENT=17`、`FAILED=11`，`QUEUED/PENDING/UNKNOWN/SENDING=0`。
- 入站消息此前为 251 条，本轮补拉后 `newInbound24h=8`。
- Preview 数据库 `email_engine_preview` 与生产独立，原有 `demo-a`，无生产账号/任务；但当前 Preview 域名临时指向生产部署，所以域名层面的隔离尚未恢复。
- Neon 本机 HTTPS 连接有间歇性超时；成功查询和云端运行均证明数据库本身可用。未创建新库。

## 3. 账号健康与额度矩阵

下表为 2026-12-15T23:03–23:05Z 云端实际同步后的状态；认证探测另由 GitHub Actions run `49668153348` 完成，6/6 IMAP+SMTP PASS。

| Account ID | 邮箱 | 项目 | IMAP | SMTP AUTH | 系统日额度/已用 | 最近成功 SMTP（引擎记录） | 状态 |
|---|---|---|---|---|---|---|---|
| `jinhong-sales-01` | `jinhong.sales@spartina.tech` | jinhong | ok | ok | 100 / 0 | 2026-12-09T08:48:01Z | active；主同步身份 |
| `jinhong-sales-02` | `jinhong.sales02@spartina.tech` | jinhong | ok | ok | 100 / 0 | 2026-12-09T08:48:14Z | active |
| `jinhong-sales-03` | `jinhong.sales03@spartina.tech` | jinhong | ok | ok | 100 / 0 | 2026-12-09T08:48:26Z | active |
| `jinhong-sales-04` | `jinhong.sales04@spartina.tech` | jinhong | ok | ok | 100 / 0 | 2026-12-09T08:48:40Z | active |
| `jinhong-sales-05` | `jinhong.sales05@spartina.tech` | jinhong | ok | ok | 100 / 0 | 2026-12-09T08:48:52Z | active |
| `jinhong-sales` | `jinhong.sales@spartina.tech` | jinhong | ok（停用前最后探测） | ok | 5 / 0 | 无引擎 SMTP 成功记录 | **disabled，send=false**；历史兼容 ID |
| `ailandao-sales-01` | `ailandao.sales@spartina.tech` | ailandao | ok | ok | 100 / 0 | 2026-12-09T09:09:07Z | active；与 jinhong 隔离 |

补充：

- `jinhong-sales` 与 `jinhong-sales-01` 是同一邮箱。旧 ID 没有未完成任务，本地/云端历史消息仍可查询；已停用新任务与自动同步，避免重复拉取。没有删除或合并任何历史 `account_id`。
- 主邮箱 Sent 中还存在 12 月 11–13 日的 CRM 业务发送，这些不属于 Email Engine 的 17 条 SENT。对账时必须区分 CRM 与 Email Engine 两套账本。
- 真实服务商剩余额度无法由标准协议读取；需要网易管理后台或实际受控提交才能进一步核实，且不得以轮换账号绕过限制。

## 4. 53 条 send_unknown 对账证据

执行：GitHub Actions run `49670165301`，只读 IMAP SEARCH/FETCH。

- Sent 文件夹：`已发送`（mUTF-7 `&XfJT0ZAB-`）。
- `SEARCH SINCE 25-Nov-2026` 返回 475 个 UID；脚本提取 To/Message-ID/Date。
- 固定清单 53 个地址：`in-sent=0`、`not-sent=53`。
- 未执行 SMTP 提交、未修改 CRM、未重发。

建议锦宏 Agent 后续按以下规则完成业务闭环：

1. 46 条明确 `451 MI:SFQ` 的记录优先核对是否从未被接受；不得批量自动重发，仍受原审批、资格和频控约束。
2. 7 条中断记录继续保持 `send_unknown`，直到找到 CRM Message-ID、SMTP 回执、Sent 原文或服务商后台证据。
3. 若更新 CRM 状态，应保存“证据来源、核对时间、核对人/Agent、原状态、新状态、Message-ID”，不要只写“邮箱未找到”。
4. 其他四个销售账号的 Sent 也应按实际发送账号补查，不能用主邮箱结果推断全部 53 条。

## 5. 本轮代码与效率修复

已通过测试并提交到 `recovery/email-production-20261216`，**尚未部署到生产**：

- `/api/v1/inbox/sync` 现在支持 `account_id`，并校验项目归属；此前该参数被忽略，一次请求会同步整个项目。
- 同步遇到首个“整页均已知”的页面即停止，不再为已存在邮件逐封获取正文；下一轮仍回扫第一页，避免永久跳过断档。
- Serverless Cron 增加账号轮询游标、每轮最多账号数及可配置批次预算，避免每次从同一账号开始并让后续账号因 deadline 被跳过。
- 调度 workflow 去掉 curl 自动重试，避免慢同步被重复触发。
- 配置种子保留 `projectId`、`credentialEnv`、显示名和账号发送开关；新账号 INSERT 正确使用 `sendingEnabled`。

验证：**27 个测试文件、327 项测试全部通过**，TypeScript 类型检查、构建和 Serverless bundle 构建通过；Grass 注册表相关测试 11 项通过。

未上线原因：当前 Vercel 官网/Email 同项目，自动域名别名使新 production 部署存在抢占 www/apex 的风险。应先创建独立 Email 项目，或由 Owner 在 Vercel 明确把 www/apex 绑定官网 `main` 部署后再发布。

## 6. 调度与下游状态

### Cron

- `EMAIL_ENGINE_BASE_URL` 已通过 stdin 更新为 `https://email.spartina.tech`。
- 手动 scheduler run `49673098468`：**success**。
- `/api/v1/cron/dispatch`：200，`processed=0`。
- `/api/v1/cron/reconcile`：200，无 stale lease、UNKNOWN 或 in-flight。
- `/api/v1/cron/classify`：200，本轮无待分类。
- `/api/v1/cron/health`：200，所有活跃账号 IMAP ok。
- Serverless 的 `workerAlive=false` 不代表队列停止；该架构由 Cron 有限批次驱动，无常驻 worker。

### Grass

- Grass 服务 active，HTTP 200，runtime ready。
- 本地 `EMAIL_MCP_URL=http://127.0.0.1:8787/mcp` 的真实只读调用通过。
- 但本地 SQLite 统计为 `sentTotal=2`、`failed=0`、`pendingJobs=0`，**不是云端 Neon 的 17/11**。下游若需要生产口径，应改用 `https://email.spartina.tech/mcp` 和云端 Token，不能把两个数据库混用。
- 本轮未修改 Grass 业务代码或其数据库。

### Evergreen / 锦宏 Agent

- 固定生产 Base URL：`https://email.spartina.tech`。
- MCP：`/mcp`；REST：`/api/v1/*`；OpenAPI：`/openapi.json`。
- 云端账号、消息、任务和同步接口可用于恢复对账。
- 本地 Evergreen 仍因 Ubuntu 无法直连网易邮件端口而出现 `inbox_scope`/live pull 失败；其 scope 重复注册问题已通过旧 ID 停用消除，但本机网络限制仍在。未修改 Evergreen 业务代码。
- CRM Outbox Dispatcher 是独立发送系统，当前仍调用 `https://crm.nb-jhwy.com`；该域名已从 402 恢复为需认证的 401 响应。Email Engine 的禁发开关不会改变 CRM 自己的发送策略。

## 7. 受控真实发信验收状态

**本轮未发送新邮件，P5 未完成。**

原因：生产全局禁发，且没有本轮新的审批令牌和明确测试窗口。历史测试曾使用授权内部地址并完成每账号一次的 SMTP 验证，但不能自动视为本轮无限期授权。

如 Owner 授权，建议最小验收顺序：

1. 明确唯一测试收件地址、每账号最多一次、授权到期时间和提交上限。
2. 临时设置 allowlist、持久化提交预算、窗口 key 和过期时间。
3. 逐账号验证 SMTP 接受、Message-ID、Sent 回读、IMAP 同步、任务状态、幂等和额度扣减。
4. 完成后立即删除临时发送变量并恢复全局禁发；不得向真实潜在客户发送测试邮件。

## 8. 剩余风险与 Owner 操作

### 必须由 Owner/有权限管理员决定

1. 在 Vercel Dashboard 创建独立 `universal-email-mcp` 项目并授予当前 Token 访问权限，或提供具备项目创建权限的 Token；不要新建第二套 Neon 数据库。
2. 或者，在现有 `spartina-tech` 项目中明确将 `www.spartina.tech`、`spartina.tech` 固定到官网 `main`/指定部署，避免 Email production 部署抢占官网域名。
3. 明确 Preview 的独立部署与域名绑定；当前 `email-preview` 临时指向生产部署，不能用于验收隔离。
4. 如需真实发信测试，给出本轮明确授权；否则维持禁发。

### 可由技术 Agent 继续完成

1. 独立项目/域名安全前提满足后，发布 `recovery/email-production-20261216` 中的同步与调度修复。
2. 按实际发送账号补查 53 条异常的 Sent/Message-ID，并与锦宏 Agent 对账；不自动重发。
3. 将 Grass 的生产报表数据源切换到云端（需明确授权和发布窗口），或保留本地口径并在报表中标注“local engine”。
4. 为 IMAP 增加真正的每账号/文件夹 UID 高水位与周期性全量对账，减少重复扫描，同时保留防漏信回扫。
