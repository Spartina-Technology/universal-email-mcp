# V0.5 — ChatGPT 接入要求调研（官方文档）

调研日期：**2026-12-07**（Asia/Shanghai）
调研人：Universal Email MCP V0.5 开发分支（feat/chatgpt-oauth-v0.5）
基线：V0.4.4 Release Candidate，HEAD `e566150`

## 1. 信息来源（官方文档，非教程）

| # | 来源 | URL | 查阅日期 |
| --- | --- | --- | --- |
| S1 | ChatGPT Developer Mode 官方指南 | https://platform.openai.com/docs/guides/developer-mode | 2026-12-07 |
| S2 | Apps SDK — Connect from ChatGPT | https://developers.openai.com/apps-sdk/deploy/connect-chatgpt | 2026-12-07 |
| S3 | Apps SDK — Deploy your app | https://developers.openai.com/apps-sdk/deploy | 2026-12-07 |
| S4 | Apps SDK — Build your MCP server | https://developers.openai.com/apps-sdk/build/mcp-server | 2026-12-07 |
| S5 | MCP 规范 2025-11-25（当前版本）Authorization | https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization | 2026-12-07 |
| S6 | MCP 规范 2025-06-18 Authorization（对照） | https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization | 2026-12-07 |

## 2. ChatGPT 侧的接入方式（S1/S2）

### 2.1 Developer Mode（当前唯一通用路径）

- Developer Mode 是 beta 功能，提供**完整 MCP 客户端支持（读写工具均可）**。
- 适用账号：Pro / Plus / Business / Enterprise / Education（Web 端）。
- 开启路径：**Settings → Apps → Advanced settings → Developer mode**。
- 创建 Developer Mode 应用：在 ChatGPT Apps 设置页，点 **Advanced settings 旁的 "Create app"**，
  填写 **Name / Description / MCP server URL**（公网 HTTPS `/mcp` 端点）三项即可创建。
- 创建成功后 ChatGPT 会立即抓取并展示 server 通告的工具列表（作为连接成功的证据）。
- 应用创建后出现在 App 设置的 **Drafts** 列表；每个应用详情页可逐工具开关、可 **Refresh** 重新拉取工具元数据。
- 2025-11-13 起，Apps 支持 Business/Enterprise/Education 全计划。
- 工作区限制：如果 Developer mode 开关不可用，需要工作区管理员允许（Owner 侧操作）。

### 2.2 Transport

- ChatGPT 当前支持：**SSE 与 streaming HTTP**（即 Streamable HTTP MCP）。
- `/mcp` 端点必须支持流式响应、HTTPS、合理 HTTP 状态码（S3）。
- 我们现有 `/mcp` 端点已按 Streamable HTTP 实现（Accept: application/json, text/event-stream + SSE 行解析）——与要求一致。

### 2.3 认证方式（S1 原文要点）

> Authentication supported: **OAuth, No Authentication, and Mixed Authentication**.
> For OAuth, **if static credentials are provided, then they will be used. Otherwise, dynamic client registration will be used** to create the credentials.
> Mixed authentication: initialize and tools/list 无鉴权；tools/call 按 tool metadata 的 security scheme 走 OAuth 或 NoAuth。

结论：ChatGPT 的 OAuth 流程为自动发现 —— 401 + `WWW-Authenticate` → PRM → AS metadata →
**优先使用用户填写的静态凭证，否则走 RFC 7591 Dynamic Client Registration**。

### 2.4 工具调用确认机制（S1）

- **readOnlyHint 被尊重**：没有该注解的工具一律按写操作处理。
- 写操作默认需要用户确认；用户可设置三级权限：
  Always ask / Ask before making changes / Ask only before important changes（默认）。
  默认档下「发送、删除、发布、购买」类操作一定触发确认。
- 用户可对单个工具选择 "Always allow"（个人账号；Business/Enterprise 由管理员控制）。
- 因此：我们的工具注解必须与真实行为一致——**读工具必须带 readOnlyHint:true，写工具不得伪造只读**。

### 2.5 测试辅助

- **API Playground**（platform.openai.com/chat → Tools → Add → MCP Server）可看到原始请求/响应，用于调试（S2）。
- MCP Inspector 仍用于本地/Preview 协议验证，但 **不得仅凭 Inspector 成功宣布 ChatGPT 已接入**（任务书 P6 要求真实 ChatGPT 客户端证据）。

## 3. MCP 授权协议要求（S5，2025-11-25 当前版本）

### 3.1 必须实现（MCP Server = Resource Server 角色）

| 要求 | 级别 | 说明 |
| --- | --- | --- |
| Protected Resource Metadata（RFC 9728） | MUST | `/.well-known/oauth-protected-resource`（根路径或 `/mcp` 路径变体），含 `authorization_servers` 字段 |
| 401 + WWW-Authenticate | MUST | `Bearer resource_metadata="…", scope="…"`；scope 提示是 SHOULD 但强烈建议 |
| Resource Parameter（RFC 8707）校验 | MUST | 客户端在 authorize/token 请求带 `resource` 参数；服务器签发的 token 必须 audience 绑定到该 canonical URI；**服务器必须验证 audience**，拒绝为其他资源签发的 token |
| Audience Binding | MUST | token `aud` 必须 = MCP server canonical URI（如 `https://spartina-tech.vercel.app` 或 `/mcp`） |
| Token 传递方式 | MUST | `Authorization: Bearer <token>` 头，每次请求都带；禁止 query string |
| 错误码语义 | MUST | 401 未授权/token 无效；403 scope 不足；400 请求格式错误 |
| HTTPS | MUST | 所有授权端点 HTTPS；redirect URI 必须是 localhost 或 HTTPS |

### 3.2 Authorization Server 角色要求

| 要求 | 级别 | 说明 |
| --- | --- | --- |
| OAuth 2.1 | MUST | 授权码流程 + **PKCE S256（2025-11-25 起强制 S256）** |
| AS Metadata（RFC 8414）或 OIDC Discovery | MUST（二选一） | `/.well-known/oauth-authorization-server` |
| Client 注册 | SHOULD/MAY | 2025-11-25 优先级：预注册 > Client ID Metadata Documents > **Dynamic Client Registration（RFC 7591，向后兼容）**。**ChatGPT 明确使用 DCR（无静态凭证时）→ 我们必须实现 DCR** |
| Refresh Token | 公共客户端 MUST rotate | OAuth 2.1 §4.3.1；access token 应短时效 |
| Step-Up 授权 | SHOULD | 403 + `WWW-Authenticate … scope=` 触发增量授权 |
| 一次性授权码 + state + redirect URI 精确匹配 | MUST | 防 code interception / open redirect |

### 3.3 Scope 选择策略（客户端侧行为，影响我们的默认授权）

- 客户端优先用 401 challenge 里的 `scope`；否则请求 PRM `scopes_supported` 全集。
- 意味着：**PRM 中的 scopes_supported 就是 ChatGPT 首次授权默认会申请的范围**。
  → 只读优先策略：PRM `scopes_supported` 保持最小集（只读 scope），写 scope 走 step-up 或拒绝。

## 4. 与我们现状的差距（Gap 分析）

| # | 差距 | 现状（V0.4.4） | V0.5 需要做的 |
| --- | --- | --- | --- |
| G1 | 无 OAuth：HTTP 端点仅支持静态 Bearer（EMAIL_ENGINE_API_TOKEN） | Bearer 静态 token | 实现 AS+RS：PRM、AS metadata、/authorize、/token、DCR、PKCE S256、Neon 持久化 |
| G2 | 401 无 WWW-Authenticate resource_metadata | 401 纯文本 | 401 响应带 RFC 9728 头 |
| G3 | 无 scope 模型 | 全有或全无 | 8 个 scope + 27 工具映射（P3），默认只读 |
| G4 | 无 audience 概念 | token 即全局凭据 | OAuth token aud=canonical URI；静态 Bearer 保留不受影响 |
| G5 | 工具注解部分缺失/不精确 | 部分工具未标 readOnlyHint/destructiveHint | P4 全面修正（ChatGPT 用它决定确认弹窗） |
| G6 | 无用户授权确认页 | 无 | /authorize 需要人机确认页（Owner 登录 Console 凭证后授权） |
| G7 | 无 token 撤销/生命周期管理 | 无 | /revoke + 过期 + Neon 存储 |
| G8 | ChatGPT 不一定支持全部 27 工具 | — | 不做假设；验收以实际调用为准；保留全部工具不动其他客户端 |

## 5. 风险与边界

1. **Developer Mode 是 beta**：UI 路径可能变化；P6 指南需 Owner 实际操作验证后回填截图证据。
2. **工作区限制**：若 Owner 的 ChatGPT 账号属于受管工作区，需要管理员允许 Developer mode —— 这是外部阻塞点，提前在 P6 指南中说明。
3. **首次授权即只读**：PRM scopes_supported 只放只读 scope，ChatGPT 默认请求即只读；
   发信权限不因授权成功而放开（发送审批/Allowlist/预算/禁发机制全部保留）。
4. **Mixed Authentication 风险**：ChatGPT 支持 initialize/tools/list 无鉴权 —— 我们**不采用** mixed 模式，
   tools/list 也要求 token（避免向匿名者暴露工具面）。401+WWW-Authenticate 会引导客户端正常走 OAuth。
5. 不使用过时教程；以上全部结论以 2026-12-07 查阅的官方文档为准。

## 6. 对 P2 架构选型的输入

- AS 与 RS 同一部署（同一 Vercel 项目路由）即可满足规范（"may be hosted with the resource server"）。
- 必须实现 DCR（ChatGPT 明确依赖）+ PKCE S256 + resource/audience 校验 + Neon 持久化。
- 保留静态 Bearer 与 stdio 接入不受影响（OAuth 是新增并行认证面）。
