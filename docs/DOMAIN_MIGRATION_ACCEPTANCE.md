# 域名迁移验收（DOMAIN_MIGRATION_ACCEPTANCE）

日期：2026-12-09 · V0.7 · 执行通道：GitHub Actions runner（校园网无法直连 *.vercel.app）

## 已完成验证

| # | 项 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | spartina.tech DNS 管理权核查 | ✅ 阿里云（dns17/18.hichina.com），非 Vercel | DoH 查询 NS（run 48200427400） |
| 2 | Vercel 项目域名绑定 | ✅ `email.spartina.tech`、`email-preview.spartina.tech`、`spartina.tech`、`www`、`spartina-tech.vercel.app` 均已 attach 且 verified=true，无 redirect、无分支绑定 | /v9/projects/spartina-tech/domains |
| 3 | 现有 DNS 记录 | ❌ 两个子域 **NXDOMAIN**（status=3）——Owner 尚未在阿里云添加 | DoH email/email-preview |
| 4 | cert_missing 根因 | ✅ 定位：DNS 记录缺失（非 Vercel 配置问题）；域名已在项目上，DNS 生效后证书自动签发 | 同上 |
| 5 | 部署门禁改造（P4） | ✅ production attach 移至 Deep smoke 之后；smoke 新增 OAuth PRM/AS issuer==origin 校验；失败不获得正式域名，旧生产保持在线 | workflow 42e75d9 + 58b6f50 |
| 6 | Preview 双别名（P1） | ✅ 每次 preview READY 后同时 alias `email-preview-spartina-tech.vercel.app` + `email-preview.spartina.tech`（后者 DNS 就绪前 best-effort） | run 48202278673 FIXED_ALIAS_ASSIGNED |
| 10 | 门禁真实生效证据 | ✅ run 48201161347 生产 smoke 失败（jq 变量笔误，元数据本身正确）→ 域名未更新、旧生产部署继续服务 → 修复后 run 48202278673 全绿（smoke 1-6 全过 → attach 409 幂等成功） | 两 run 对照 |
| 11 | 连续部署 URL 稳定性（P6） | ✅ 两次连续部署（48201161347 / 48202278673），正式 MCP 地址恒为 `https://email.spartina.tech/mcp`（DNS 生效前 `https://spartina-tech.vercel.app/mcp` 等价），无随机 URL 进入客户端配置 | run 日志 |
| 12 | ChatGPT App 兼容性（P2/P5） | ✅ 生产 OAuth 此前无任何客户端使用（无 token 存量），issuer 切换至固定域名零迁移成本；ChatGPT App 只需创建一次（URL 固定） | V0.5 验收 + 本轮 |
| 7 | OAuth Issuer 固定（P2） | ✅ issuer 由请求 origin 推导（src/auth/oauth-routes.ts），域名固定后永不漂移；生产 smoke 每次部署强制校验 | 代码 + smoke 步骤 5/6 |
| 8 | 生产/预览数据隔离（P1） | ✅ 生产 email_engine 库 + 真实凭证 + 禁发/审批/Allowlist；Preview email_engine_preview + 无凭证 + 合成数据（既有 V0.5/P0-04 guard，单测覆盖） | V0.5 验收 |
| 9 | 现有邮箱/CRM 不受影响 | ✅ 本轮全部为域名/工作流层改动，未触碰发送链路与 CRM | V0.6 运营 21 封正常 |

## 待 DNS 生效后执行的验收（P6 checklist，自动可跑）

前置：Owner 在阿里云 DNS 添加两条 CNAME（见 PERMANENT_DOMAIN_ARCHITECTURE.md §2）。Vercel 检测到 DNS 后自动签发 SSL（通常 <10 分钟）。

- [ ] `email.spartina.tech` DoH 解析 → cname.vercel-dns.com
- [ ] HTTPS 证书有效（curl -vS https://email.spartina.tech/api/v1/health）
- [ ] MCP initialize + tools/list == 27（Bearer）
- [ ] tools/call（email_accounts_list）返回 7 账号
- [ ] OAuth discovery：PRM resource == `https://email.spartina.tech`；AS metadata 全端点 https
- [ ] PKCE + token 签发 + refresh + 撤销（v050-oauth-acceptance.mjs 指向正式域名）
- [ ] Audience 校验 + 项目/账号隔离（email.spartina.tech 不返回 preview 数据）
- [ ] Production 禁发策略（global_send_enabled=false）
- [ ] Bearer 客户端兼容性（现有 API_TOKEN 通道无变化）
- [ ] 连续两次部署后 MCP URL 不变（workflow 两次 dispatch，日志 FIXED_ALIAS/attach 均成功）
- [ ] email-preview.spartina.tech 指向最新 preview 部署且与生产互不覆盖

## Owner 手动操作清单（一次性）

1. 阿里云 DNS 添加 `email`、`email-preview` 两条 CNAME → `cname.vercel-dns.com`（不碰 MX/SPF/DKIM/DMARC）
2. ChatGPT App 更新/创建一次：`https://email.spartina.tech/mcp`（此后永不改地址）

完成后 Owner 维护一个正式 ChatGPT App + 一个固定企业 MCP 地址。
