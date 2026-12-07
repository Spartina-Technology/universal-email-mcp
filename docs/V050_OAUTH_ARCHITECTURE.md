# V0.5 — OAuth 架构与实现

日期：2026-12-07 · 分支：`feat/chatgpt-oauth-v0.5` · 基线：V0.4.4 RC（e566150）

## 1. 方案比较与选型

| 维度 | A. 复用现有基础设施的自研紧凑 AS | B. 成熟 OAuth 库自托管授权服务 |
| --- | --- | --- |
| 候选 | 基于现有 Web-Request 路由 + node:crypto + EmailStore | node-oidc-provider（认证 AS 标准库）、@auth/core |
| 运行形态 | 与 serverless bundle（esbuild 自包含）同构，单函数多路由已验证 | node-oidc-provider 基于 Koa + 长驻内存 session/adapter，Vercel serverless 需要重适配器，冷启动与状态外置改造大 |
| 协议面 | MCP 只要求一个小而明确的子集（2 个 metadata 文档 + register/authorize/token/revoke） | 全功能 OIDC Provider，大部分能力用不上 |
| 依赖与维护 | 零新依赖；协议代码集中在 src/auth/*（约 700 行），有完整单元测试 | 新增大依赖 + 版本跟进 |
| ChatGPT 兼容 | 明确实现 ChatGPT 依赖的路径：DCR（无静态凭证时）+ PKCE S256 + resource 绑定 | 兼容但过度 |
| 结论 | **选定 A** | 排除 |

"不手写不必要的 OAuth 协议实现"的落点：只实现规范要求的端点；密码学全部用 node:crypto
原语（HMAC/SHA-256/timingSafeEqual），token 为不透明随机值（无 JWT 解析面）。

## 2. 架构

```
ChatGPT / 任意 MCP 客户端
   │  ① POST /mcp（无 token）
   ▼
401 + WWW-Authenticate: Bearer resource_metadata=…/.well-known/oauth-protected-resource, scope=<read-only 集>
   │  ② GET /.well-known/oauth-protected-resource        (RFC 9728 PRM)
   │  ③ GET /.well-known/oauth-authorization-server      (RFC 8414 AS metadata)
   │  ④ POST /oauth/register                             (RFC 7591 DCR，公开注册，scope 上限=只读)
   │  ⑤ GET  /oauth/authorize                            → 授权确认页（HTML）
   │     └ Owner 输入 CONSOLE_PASSWORD + 勾选 scope（默认只读）
   │  ⑥ POST /oauth/authorize                            → 302 redirect_uri?code&state（code 一次性，10 分钟）
   │  ⑦ POST /oauth/token                                code+PKCE S256+resource → access(1h)+refresh(30d, 强制轮换)
   ▼
⑧ POST /mcp  Authorization: Bearer eamcp_at_…
   └─ 双身份校验：静态 Bearer（EMAIL_ENGINE_API_TOKEN，全量，现有客户端不受影响）
      或 OAuth token（过期/撤销/audience/逐工具 scope 校验，403=insufficient_scope）
```

关键文件：

| 文件 | 职责 |
| --- | --- |
| [src/auth/scopes.ts](../src/auth/scopes.ts) | 8 个 scope 定义 + 27 工具映射 + 授权页文案 |
| [src/auth/oauth-crypto.ts](../src/auth/oauth-crypto.ts) | 不透明 token 生成、SHA-256 哈希、PKCE S256、RFC 8707 resource 归一化与 audience 匹配 |
| [src/auth/oauth-store.ts](../src/auth/oauth-store.ts) | 授权状态持久化（client/code/token/consent），仅存哈希；code 单次消费为事务 |
| [src/auth/oauth-routes.ts](../src/auth/oauth-routes.ts) | 7 个 OAuth 端点 + 授权确认页 HTML + 401/403 challenge 头 |
| [src/auth/mcp-auth.ts](../src/auth/mcp-auth.ts) | /mcp 双身份认证 + tools/call scope 强制 |
| [api/index.ts](../../api/index.ts) | 路由接线；/mcp 先认证再转发 transport |

存储：`oauth_clients` / `oauth_auth_codes` / `oauth_tokens` / `oauth_consents`
（SQLite 与 Neon PostgreSQL 同构，schema v5，均为幂等 IF NOT EXISTS）。

## 3. 安全设计

1. **不透明 token + 哈希存储**：DB 泄漏不泄漏可用凭证。
2. **公开 DCR 但发放不了 token**：注册无需人工，但 code 只能由 Owner 在授权页
   输入 CONSOLE_PASSWORD 后签发 —— 匿名/恶意动态客户端拿不到任何数据。
3. **默认只读**：PRM scopes_supported 与 DCR scope 上限均只有 4 个只读 scope；
   写 scope 必须在授权页显式勾选。
4. **audience 绑定（RFC 8707）**：token 的 resource 与请求 URL 归一化后比对，
   跨 host 一律 401。
5. **一次性 code + 强制 refresh 轮换**：code 二次使用 → invalid_grant；
   已轮换 refresh 被重放 → 撤销该 client 全部 token。
6. **发送保护不动**：scope 只在 MCP 工具入口层；email_send / email_job_create
   仍需 HMAC 审批 + Allowlist + SendBudget + global_send_enabled。
   OAuth 授权 ≠ 发信权限。
7. **不采用 Mixed Authentication**：tools/list 也要求 token，避免暴露工具面。

## 4. 兼容性承诺

| 接入方式 | 影响 |
| --- | --- |
| 静态 Bearer（Codex / TRAE-CN / OpenCode / 运维脚本） | 无变化，仍然全量 27 工具 |
| 本地 stdio | 无变化（不经过 HTTP 认证层） |
| Console / cron / REST API | 无变化 |
| ChatGPT（新增） | OAuth + Streamable HTTP，默认只读 scope |
