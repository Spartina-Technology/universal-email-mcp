# 永久企业域名架构（PERMANENT_DOMAIN_ARCHITECTURE）

日期：2026-12-09 · V0.7 · Owner 架构决策的落地文档

## 1. 决策

Universal Email MCP 永久使用米草科技企业域名，客户端永不追踪随机 Deployment URL：

| 用途 | 地址 | 环境 |
| --- | --- | --- |
| 正式 MCP | `https://email.spartina.tech/mcp` | Production |
| 正式 REST API | `https://email.spartina.tech/api/v1` | Production |
| 正式 Console | `https://email.spartina.tech/console` | Production |
| 正式 OAuth Issuer | `https://email.spartina.tech` | Production |
| 内部 Preview | `https://email-preview.spartina.tech` | Preview（隔离） |
| Preview MCP | `https://email-preview.spartina.tech/mcp` | Preview（隔离） |

兼容别名（已实现，自动维护）：
- `https://spartina-tech.vercel.app`（Vercel 默认生产域，等价于正式地址）
- `https://email-preview-spartina-tech.vercel.app`（V0.5 起 preview 固定别名）

## 2. DNS 事实（2026-12-09 runner 实测）

- `spartina.tech` NS = `dns17/dns18.hichina.com`（**阿里云 DNS，非 Vercel 管理**）
- 两个子域已在 Vercel 项目 `spartina-tech` 上绑定且 `verified=true`（无 redirect、无 gitBranch 绑定 → 域名指向最新 Production 部署）
- `email.spartina.tech` / `email-preview.spartina.tech` 在 DNS 侧 **NXDOMAIN** —— 记录尚未添加，这是 preview 子域 `cert_missing` 的唯一根因

### Owner 需在阿里云 DNS 添加的记录（一次性）

| 主机记录 | 类型 | 记录值 | 说明 |
| --- | --- | --- | --- |
| `email` | CNAME | `cname.vercel-dns.com` | 生产；生效后 Vercel 自动签发 SSL |
| `email-preview` | CNAME | `cname.vercel-dns.com` | 内部预览；生效后自动签发 SSL |

**禁止改动**：apex 的 MX / SPF (TXT) / DKIM / DMARC 记录——网易企业邮箱收发完全依赖它们。`email.*` 是独立子域，与邮件 DNS 零冲突。

## 3. 环境分离（P1）

| 维度 | Production (`email.spartina.tech`) | Preview (`email-preview.spartina.tech`) |
| --- | --- | --- |
| 数据库 | `email_engine`（Neon 生产库） | `email_engine_preview`（隔离库） |
| 邮箱凭证 | 真实网易凭证（仅生产 Secrets 注入） | 永不注入 |
| 发送 | 全局禁发 + HMAC 审批 + Allowlist + 域名日预算 | 默认禁发，凭证不存在 |
| OAuth 授权页 | password 模式（代码强制，单测覆盖） | open 免密码（测试专用） |
| 数据 | 真实客户邮件 | 合成 fixture（demo-a） |
| 部署触发 | workflow_dispatch（Owner 授权） | pull_request 自动 |

## 4. OAuth Issuer 稳定性（P2）

- issuer / authorization_endpoint / token_endpoint / registration_endpoint / revocation_endpoint / resource audience 全部由请求 origin 推导（`src/auth/oauth-routes.ts`）。
- 域名固定后，issuer 恒为 `https://email.spartina.tech`，**部署更新不改变 Issuer**；生产 smoke 步骤 5/6 每次部署强制校验 `resource == request origin`（不一致即部署失败）。
- Preview 与 Production 各自请求各自 origin，元数据天然分离，无随机 URL 混入正式 token。

## 5. 部署门禁（P4）

生产部署流水线（`vercel-deploy-email-engine.yml`）：

1. 构建 → 部署（新 Deployment，不影响现有流量）
2. Deep smoke：boot → health → system/health（库名+禁发策略）→ MCP initialize → tools/list == 27 → **OAuth PRM/AS metadata 校验**
3. 全部通过后才 attach `email.spartina.tech`（验收门禁，未验证的部署永不获得正式域名）
4. 自定义域名健康检查（DNS 未生效时 best-effort 警告，不阻塞）
5. 部署失败：旧生产 Deployment 保持在线；回滚 = `gh workflow run ... --ref <上一生产 commit>`

## 6. 客户端唯一地址（P3/P5）

所有 Agent（ChatGPT / Codex / TRAE-CN / OpenCode / Spartina Grass / dot）统一：
`https://email.spartina.tech/mcp`，认证方式见 STABLE_MCP_ENDPOINT.md。
Owner 只维护一个 ChatGPT App；服务端工具列表更新后用 ChatGPT App 的 Refresh 刷新工具，无需重建。
