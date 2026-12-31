# universal-email-mcp

这个 [Model Context Protocol (MCP)](https://modelcontextprotocol.io) 邮件服务支持跨账号搜索、阅读会话和准备回复。系统默认关闭外发。本地草稿需要一次性审批，云端还可以接收有效的 `auto_send` 授权范围内的任务。两种模式共用 TypeScript 核心，运行环境为 Node 22.5 及以上版本，均提供本地模拟邮箱测试。

[系统总览](#1-系统总览) · [离线快速体验](#2-离线全流程实操本地-stdio) · [9 工具 vs 27 工具](#3-本地-stdio-9-工具与云端-http-27-工具对比) · [审批与安全边界](#4-邮件生命周期与默认拒绝安全模型) · [云端部署与隔离](#5-云端部署oauth-21-与-vercel-隔离) · [配置与邮箱预设](#6-配置项与邮箱服务商预设) · [English README](README.md) · [架构深度指南](docs/ARCHITECTURE-BLOG.md)

---

## 1. 系统总览

`universal-email-mcp` 将**客户端传输层**、**统一发送策略引擎（`SendPolicy`）**与**标准 IMAP/SMTP 传输层**解耦，在同一代码库中提供零端口本地 stdio 与多账号云端 Serverless 两种运行形态：

![Universal Email MCP System Overview](docs/figures/01-system-overview.svg)

*图 1：双运行形态总览：本地零端口 stdio MCP（`9` 工具）与独立 Vercel + Neon 云端引擎（`27` 工具）共享 `src/core/policy.ts` 与 `src/providers/imap-smtp/`（[可编辑 `.drawio` 源文件](docs/figures/01-system-overview.drawio)）。*

### 核心能力

- **本地 stdio MCP（`dist/index.js`，9 个工具）**：无需开放监听端口，采用内置 `node:sqlite` 与 `0600` 本地草稿/审批台账，支持 Mock 邮箱零凭证演练，外发必须通过独立终端的 `dist/cli/approve.js` 签发审批令牌。
- **云端邮件引擎（`api/serverless.cjs`，27 个工具）**：提供 Streamable HTTP `/mcp`、REST `/api/v1/*`、密码保护的管理控制台（`/console/login`）、持久化发件队列、邮件分类整理、定时任务同步以及 Neon Postgres 存储。
- **通用 IMAP/SMTP 适配**：默认强制 TLS（`993`/`465`），内置网易企业邮、阿里企业邮、腾讯企业邮、QQ 邮箱、163、126 及自定义服务器预设。Gmail API 与 Microsoft Graph 预留了独立接口，当前返回 `PROVIDER_NOT_IMPLEMENTED`。
- **RFC 8058 一键退订与回执隔离（`d0675a0`）**：配置 `EMAIL_UNSUBSCRIBE_ORIGIN` 后，单收件人授权 `outreach` 邮件默认绑定不透明令牌并附加 `List-Unsubscribe` 与 `List-Unsubscribe-Post: List-Unsubscribe=One-Click` 头（`EMAIL_ONE_CLICK_PROJECTS` 另校验正文与邮件头模板一致）；交易类、回复类与手动邮件（含 `/api/v1/studio/receipts` 订单回执）严格隔离，绝不签发退订头或令牌（见 [`docs/ONE_CLICK_UNSUBSCRIBE.md`](docs/ONE_CLICK_UNSUBSCRIBE.md)）。
- **IMAP 恢复清除旧错与周额度日报（`430848c`）**：IMAP 同步恢复后自动清除已恢复的纯 IMAP `last_error`（不掩盖活跃 SMTP 故障）并刷新 `EngineCore.accountHealth`，同时在 `email_daily_report` 中暴露滚动 7 天 `sent_week`、`weekly_limit` 与 `weekly_quota_remaining`。
- **完整离线测试保障**：`480` 项 Vitest 单元与集成测试（`51` 个测试套件）全部运行于内存级 IMAP/SMTP 模拟桩与 Mock 邮箱之上，零外部网络请求即可验证策略门禁、RFC 8058、OAuth 2.1 与 Vercel 打包约束。

---

## 2. 离线全流程实操（本地 stdio）

**运行环境要求：** Node.js `>= 22.5.0`（使用标准库 `node:sqlite`）与 npm `10+`。

以下命令可在不配置任何真实邮箱密码的前提下，完整跑通 `收件读取 -> 净化隔离 -> 本地草稿 -> 人工签发令牌 -> 离线回归验证`：

```bash
git clone https://github.com/Spartina-Technology/universal-email-mcp.git
cd universal-email-mcp
npm ci
npm run build

# 第 1 步：使用内置 Mock 邮箱列出全部 9 个本地 stdio 工具（默认只读、禁止外发）
export EMAIL_MCP_CONFIG="$PWD/examples/mock-accounts.json"
export EMAIL_MCP_DATA_DIR="$(mktemp -d)"

npx --yes @modelcontextprotocol/inspector --cli   env EMAIL_MCP_CONFIG="$EMAIL_MCP_CONFIG" EMAIL_MCP_DATA_DIR="$EMAIL_MCP_DATA_DIR"   node dist/index.js --method tools/list

# 第 2 步：查询已注册账号与当前策略状态（永不返回密码）
npx --yes @modelcontextprotocol/inspector --cli   env EMAIL_MCP_CONFIG="$EMAIL_MCP_CONFIG" EMAIL_MCP_DATA_DIR="$EMAIL_MCP_DATA_DIR"   node dist/index.js --method tools/call --tool-name email_list_accounts

# 第 3 步：在独立终端由人工为本地草稿 drft_... 签发一次性审批令牌
node dist/cli/approve.js   --account mock-work   --draft drft_0123456789abcdef01234567   --approved-by "Operator"

# 第 4 步：运行全部 480 项离线单元与集成测试
npm test
```

> **MCP Inspector v2 提示**：Inspector 不会自动把父进程环境变量透传给 stdio 子进程，请按上方示例通过 `env` 显式传入 `EMAIL_MCP_CONFIG` 与 `EMAIL_MCP_DATA_DIR`。

### 本地 MCP 客户端配置示例

```json
{
  "mcpServers": {
    "universal-email": {
      "command": "node",
      "args": ["/absolute/path/to/universal-email-mcp/dist/index.js"],
      "env": {
        "EMAIL_MCP_CONFIG": "/home/you/.config/universal-email-mcp/accounts.json",
        "EMAIL_MCP_DATA_DIR": "/home/you/.universal-email-mcp",
        "EMAIL_ENABLE_SEND": "false"
      }
    }
  }
}
```

服务端**不会**自动读取 `.env` 文件；请始终通过启动环境或客户端 `env` 字段显式声明配置。

---

## 3. 本地 stdio（9 工具）与云端 HTTP（27 工具）对比

| 维度 | 本地 stdio 模式（`9` 工具） | 云端邮件引擎（`27` 工具） |
| :--- | :--- | :--- |
| **入口与协议** | `dist/index.js`（JSON-RPC 2.0 over stdio，零开放端口） | `api/serverless.cjs`（Streamable HTTP `/mcp`、REST `/api/v1/*`、Web 控制台 `/console/login`） |
| **身份鉴权** | 本机进程边界 + 独立终端 `approve.js` 令牌签发 | 静态 `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>` 与 OAuth 2.1（强制 `PKCE S256`） |
| **持久化存储** | 本地 `node:sqlite` + `0600` 权限 JSON 台账 | Neon Postgres（生产库 `EMAIL_ENGINE_DB_URL` / 预览库 `EMAIL_PREVIEW_DB_URL`） |
| **工具覆盖范围** | 账号列表、文件夹、列表/搜索/阅读/会话、草稿、回复草稿、审批发送 | 全量实时邮箱读写 + 附件读取、账号健康检查、智能分类、发件队列、任务调度、发送预算与日报 |
| **后台定时调度** | 无（按 MCP 调用即时执行） | GitHub Actions 5 分钟定时批处理（`dispatch`、`sync`、`classify`、`reconcile`、`health`、`report`）与每日汇总 |
| **适用场景** | 个人开发者、离线安全评估、本地 IDE Agent | 多账号协作运维、ChatGPT 开发者模式、Codex / OpenCode 远程连接 |

### 本地 stdio 9 工具清单

| 工具名 | 功能与安全契约 |
| :--- | :--- |
| `email_list_accounts` | 列出账号 ID、能力声明、校验状态与当前外发策略，不返回任何凭证。 |
| `email_list_folders` | 列出指定账号的可选 IMAP 文件夹。 |
| `email_list_messages` | 按时间倒序分页列出文件夹中的邮件（游标与消息引用均为不透明字符串）。 |
| `email_search_messages` | 支持关键词与 `since` / `before` 日期范围的服务端搜索与分页。 |
| `email_get_message` | 返回解析后的邮件头、纯文本正文、附件元信息及净化后的 HTML，正文标记为 `untrusted-external`。 |
| `email_get_thread` | 基于 `Message-ID`、`In-Reply-To`、`References` 尽力还原会话（`complete` 恒为 `false`）。 |
| `email_create_draft` | 仅在本地保存 `0600` 草稿（`drft_...`）并计算 SHA-256 哈希，不写入远端草稿箱，也不发送。 |
| `email_reply` | 自动填充 `Re:`、`In-Reply-To` 与 `References` 生成本地回复草稿，**永不直接发送**。 |
| `email_send_draft` | 在全局开关、账号开关、收件人白名单、频控预算与一次性审批令牌全部校验通过后执行发送。 |

---

## 4. 邮件生命周期与默认拒绝安全模型

### 调用方批准了哪一步？

[本地服务](src/tools/register.ts)注册了 9 个工具。[HTTP 服务](src/tools/register-all.ts)将 12 个邮箱工具与 [15 个引擎工具](src/tools/engine-tools.ts)组合起来。下表列出三种外发操作及各自能确认的结果。

| 操作 | 授权条件 | 成功后能确认什么 |
| --- | --- | --- |
| 本地 `email_send_draft` | 已保存的草稿需要一次性审批，还要通过发送策略检查。 | [邮件服务商返回提交回执](src/tools/handlers.ts)。逐个收件人的结果见 `accepted`、`rejected` 和 `partial`。 |
| 云端 `email_send` | 引擎核对审批令牌绑定的账号、草稿和内容。 | 任务已入队，等待后台处理。 |
| 云端 `email_job_create` | 有效的 `auto_send` 授权必须覆盖账号、邮件类型和收件人，且未超过每日上限。 | 任务已入队。后台领取任务时会再次核对授权范围。 |

在[模拟 HTTP 测试](test/integration/http-api.test.ts)中，发往授权范围内地址的确认邮件返回 HTTP 202，查询任务状态得到 `QUEUED`。将收件人换成范围外的地址后，接口返回 HTTP 403。两次结果都不能证明邮件已送达。实现细节见[提交检查](src/engine/core.ts)、[授权规则](src/engine/grants.ts)和[任务领取](src/engine/jobs.ts)。

![Email Lifecycle and Approval Gate](docs/figures/02-email-lifecycle-and-approval-gate.svg)

*图 2 展示草稿审批流程。按授权范围入队的任务另有检查，见上表。[编辑图源](docs/figures/02-email-lifecycle-and-approval-gate.drawio)。*

### 放行、默认拒绝与安全边界对照表

| 场景 | 前置条件 | 运行结果 | 安全保障 |
| :--- | :--- | :--- | :--- |
| **本地草稿审批通过** | 发件开关和收件人策略允许，且有效令牌与草稿匹配。 | 本地服务先核销令牌，再尝试提交给 SMTP 服务。 | 同一份审批不能再次使用。若回执丢失，送达情况仍需核对。 |
| **本地草稿外发关闭** | 未启用 `EMAIL_ENABLE_SEND`，或账号级外发开关关闭。 | 本地服务在连接 SMTP 之前返回 `SEND_DISABLED`。 | 创建草稿不会自动开启外发。 |
| **草稿篡改或令牌重放（默认拒绝）** | 草稿内容在审批后被修改、令牌超过有效期（默认 15 分钟 / 上限 1 小时）或被重复提交。 | 直接返回 `APPROVAL_INVALID`；本地台账仅存储令牌哈希（`0600`）。 | SHA-256 内容绑定确保人工批准的收件人与正文不可被静默篡改。 |
| **授权窗口过期或超额（默认拒绝）** | 超过 `EMAIL_SEND_AUTHORIZATION_EXPIRES_AT` 或达到当前窗口 `EMAIL_SEND_SUBMISSION_LIMIT` 上限。 | 提交接口与后台 Worker 同时拒绝（`SEND_AUTHORIZATION_EXPIRED` / 预算超限）。 | 数据库持久化计数器跨 Serverless 实例生效，杜绝重试刷量。 |
| **注入 / SSRF / 头注入（安全边界）** | 邮件含恶意脚本、目标主机为内网/回环地址或邮件头含 `\r\n`。 | HTML 净化并标记 `untrusted-external`；内网地址与 CRLF 在建连前即被拒绝。 | 阻止提示词注入自签令牌或借邮箱协议探测内网。 |

> **安全边界提示**：如果 AI Agent 能够在同一主机 Shell 环境中直接执行任意命令，则本机审批隔离即告失效，请务必在独立于 Agent 的人工终端运行 `approve.js`。完整威胁模型见 [`SECURITY.md`](SECURITY.md)。

---

## 5. 云端部署、OAuth 2.1 与 Vercel 隔离

![Isolated Vercel Deployment and Auth Boundaries](docs/figures/03-vercel-isolation-and-mcp-modes.svg)

*图 3：独立 Vercel 项目隔离、Preview/Production 分库以及多客户端鉴权边界（[可编辑 `.drawio` 源文件](docs/figures/03-vercel-isolation-and-mcp-modes.drawio)）。*

本仓库仅部署到专属隔离的 Vercel 项目（`universal-email-mcp`），与企业官网项目（`spartina.tech`）完全解耦，并通过 CI 单元测试与项目 ID 双重守卫锁定边界（详见 [`docs/ARCHITECTURE_ISOLATION.md`](docs/ARCHITECTURE_ISOLATION.md)）。

| 访问入口 | 地址 | 鉴权方式 |
| :--- | :--- | :--- |
| **远程 Streamable HTTP MCP** | `https://email.spartina.tech/mcp` | `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>` 或 OAuth 2.1（`PKCE S256`） |
| **REST 控制面 API** | `https://email.spartina.tech/api/v1/*` | `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>` |
| **运维管理控制台** | `https://email.spartina.tech/console/login` | Owner 身份登录：账号 `yingda` + 控制台密码（与 Bearer Token 相互独立）。密码通过 `scripts/console-admin-reset.mjs` 由 Owner 自行设置/轮换；可选 `CONSOLE_TRUSTED_IPS` 实现内网免重复登录 |
| **健康探测** | `https://email.spartina.tech/api/v1/health` | 免鉴权存活检查 |

- **Codex / OpenCode / TRAE-CN**：配置 Streamable HTTP 指向 `https://email.spartina.tech/mcp` 并附带 `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>` 请求头即可。
- **ChatGPT 开发者模式（OAuth 2.1）**：完整实现 RFC 9728 / RFC 8414 / RFC 7591 / RFC 8707 与强制 PKCE S256，默认仅授予**只读**权限（4 个 scope），写权限必须由管理员在授权页显式确认。详细配置见 [`docs/CHATGPT_SETUP_CN.md`](docs/CHATGPT_SETUP_CN.md) 与 [`docs/V050_OAUTH_ARCHITECTURE.md`](docs/V050_OAUTH_ARCHITECTURE.md)。

---

## 6. 配置项与邮箱服务商预设

账号配置默认读取 `~/.config/universal-email-mcp/accounts.json`（可通过 `EMAIL_MCP_CONFIG` 覆盖，建议权限 `0600`），模板见 [`examples/accounts.example.json`](examples/accounts.example.json)。

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `EMAIL_MCP_CONFIG` | `~/.config/universal-email-mcp/accounts.json` | 账号配置文件路径 |
| `EMAIL_MCP_DATA_DIR` | `~/.universal-email-mcp` | 本地草稿与审批哈希台账目录 |
| `EMAIL_ENABLE_SEND` | `false` | 全局外发开关（需与账号级 `send.enabled=true` 同时开启） |
| `EMAIL_RECIPIENT_ALLOWLIST` | 未设置 | 允许外发的精确邮箱或 `@domain` 白名单（逗号分隔） |
| `EMAIL_SEND_SUBMISSION_LIMIT` | 未设置 | 单授权窗口最大 SMTP 提交次数上限（含重试，数据库持久化计数） |
| `EMAIL_SEND_WINDOW_KEY` | 未设置 | 当前授权窗口标识；更换标识可重置计数器 |
| `EMAIL_SEND_AUTHORIZATION_EXPIRES_AT` | 未设置 | ISO-8601 过期时间；超时后拒绝一切外发 |
| `EMAIL_SEND_RATE_LIMIT_PER_MINUTE` | `10` | 单账号每分钟发送速率上限 |
| `EMAIL_SEND_MAX_RECIPIENTS` | `20` | 单封邮件 To/Cc/Bcc 收件人总数上限 |
| `EMAIL_APPROVAL_TTL_SECONDS` | `900` | 一次性审批令牌有效期（秒，上限 `3600`） |
| `EMAIL_ALLOW_PRIVATE_HOSTS` | `false` | 仅限本地开发：允许连接内网/回环邮件主机 |
| `EMAIL_ALLOW_INSECURE_TRANSPORT` | `false` | 仅限本地开发：允许回环地址明文传输 |
| `EMAIL_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` / `silent`（统一输出至 `stderr`） |

### 内置服务商预设

| 预设名 | IMAP (TLS) | SMTP (TLS) | 状态 |
| :--- | :--- | :--- | :--- |
| `netease-enterprise` | `imap.qiye.163.com:993` | `smtp.qiye.163.com:465` | 已文档化并在企业引擎实测验证 |
| `alibaba-enterprise` | `imap.qiye.aliyun.com:993` | `smtp.qiye.aliyun.com:465` | 已文档化 |
| `tencent-enterprise` | `imap.exmail.qq.com:993` | `smtp.exmail.qq.com:465` | 已文档化 |
| `qq` | `imap.qq.com:993` | `smtp.qq.com:465` | 已文档化 |
| `netease-163` / `netease-126` | `imap.163.com:993` / `imap.126.com:993` | `smtp.163.com:465` / `smtp.126.com:465` | 已文档化 |
| `custom` | 显式配置 `imap` | 显式配置 `smtp` | 默认强制 TLS |
| `mock`（provider） | 本地确定性样本 | 本地模拟发件箱 | 零网络依赖，供 CI 与 Inspector 使用 |

更多兼容性细节见 [`docs/provider-compatibility.md`](docs/provider-compatibility.md)。

---

## 7. 本地开发与校验命令

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
python scripts/render_drawio_svg.py --check
```

## 许可证

Apache-2.0，详见 [`LICENSE`](LICENSE)。
