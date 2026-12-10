# Spartina 基础设施隔离规范（永久生效）

> P0-20261210 生产事故后由 Owner 授权建立的永久架构规范。
> 任何业务系统接入米草科技基础设施前，必须遵守本文件。

## 事故回顾（2026-12-10）

Email MCP 被部署到官网 Vercel Project `spartina-tech`，导致
`www.spartina.tech` 显示 Email Engine 登录页，官网宕机约 19 小时
（12-09 12:34 → 12-10 08:58 北京时间，部署 dpl_EWbiT9L7R5tww3KSnmtHVem5s3dv 恢复）。

## 永久架构

每个业务系统 = 独立 GitHub 仓库 + 独立 Vercel Project + 独立业务子域名。

| 项目 | GitHub 仓库 | Vercel Project | 域名 |
|---|---|---|---|
| 企业官网 | Spartina-Technology/SpartinaTech | spartina-tech (prj_GCNesM0ok2XTVSDMdia25YWbtv7q) | spartina.tech / www / spartina-tech.vercel.app |
| Email MCP | Spartina-Technology/universal-email-mcp | universal-email-mcp（独立 Project，禁止与官网共用） | email.spartina.tech / email-preview.spartina.tech |

## 铁律

1. **企业主域名永久保留给官网**。`spartina.tech`、`www.spartina.tech`、
   `spartina-tech.vercel.app` 只能承载官网。任何业务 Agent 禁止绑定、
   禁止向其部署。
2. **禁止项目混用**。一个 Vercel Project 只服务一个仓库、一个业务。
   两个 Project 的 ID 必须不同。
3. **部署前断言**。所有部署工作流必须校验：
   GitHub 仓库来源、目标 Vercel Project 名称与 ID、生产分支、目标域名。
   Email MCP 工作流发现目标为 `spartina-tech` 时必须立即终止。
4. **新增业务** = 新仓库 + 新 Project + 新子域名（如 `xxx.spartina.tech`），
   子域名 CNAME → cname.vercel-dns.com，不触碰主域名 DNS/MX/SPF/DKIM/DMARC。
5. **禁止**：把业务代码合入官网仓库；用临时部署覆盖生产；
   在 Preview 注入生产凭证；用受限 token 尝试绕过权限边界。

## 权限边界（2026-12-10 实测）

受限 VERCEL_TOKEN（vcp_）能力：
- ✅ 既有项目的 deployments 创建、env upsert、域名增删、项目 PATCH。
- ❌ POST /v2/projects（项目创建 403）、/v2/teams（403）、
  deploy hooks（404）、promote/rollback API（404）。

因此：**新建 Vercel Project 必须由 Owner 在 Dashboard 创建一次**，
随后 CI 可完全接管。项目创建后运行
`vercel-deploy-email-engine`（target=universal-email-mcp）即可完成部署。

## 官网恢复方式（教训）

Vercel GitHub App 集成可能断开（push 不触发构建、gitSource 报
"repository can't be found"）。官网恢复以 files API 上传构建为最后兜底：
见 `universal-email-mcp` 仓库 `.github/workflows/vercel-website-restore-v2.yml`。
