# V0.6 Production OAuth 切换与回滚方案

日期：2026-12-09 · 状态：**待 ChatGPT 真实客户端验收通过后执行**（Preview 侧验收已 28 PASS / 0 FAIL）

## 1. 现状（无需改动即安全）

- Production（`https://spartina-tech.vercel.app`）当前部署自 `feat/six-accounts-v0.6` 分支，**已包含完整 OAuth 2.1 代码**（PRM / AS metadata / DCR / PKCE S256 / refresh 轮换 / 撤销）。
- 生产授权确认页由 `resolveConsentMode` **强制 password 模式**（`VERCEL_ENV=production` 下即使误配 `EMAIL_OAUTH_CONSENT_MODE=open` 也会被代码拒绝，含单测证明）——**Preview 免密码授权不可能带入 Production**。
- 生产双认证并存：静态 Bearer（`EMAIL_ENGINE_API_TOKEN`，Agent/运维使用）+ OAuth token（8 scope × 27 工具映射，默认只读）。
- 生产引擎 `global_send_enabled=false`；即使 ChatGPT 被授予写 scope，发送仍受 HMAC 审批 + Allowlist + 域名级预算 + 到期时间四层限制。

## 2. 切换前置条件（全部满足才提交申请）

1. ChatGPT 真实客户端在 Preview 固定地址（`https://email-preview-spartina-tech.vercel.app/mcp`）完成连接验收：工具发现 + 只读工具调用 + 授权页往返，取得 Owner 截图/文本证据（不将协议测试通过标记为 REAL CLIENT PASS）。
2. Preview 测试数据隔离确认（`email_engine_preview` 库，无真实凭证）。
3. Neon 生产库备份点可用（Neon 控制台历史快照；OAuth 表为新增表，回滚不涉及数据破坏）。

## 3. 切换步骤（Owner 操作约 3 分钟，无需重新部署）

1. chatgpt.com → Developer mode → Create app：
   - Name: `Universal Email MCP (Production)`
   - MCP server URL: `https://spartina-tech.vercel.app/mcp`（固定地址）
2. 首次工具调用时弹出生产授权确认页（**需输入 Console 密码**，Owner 本人持有，Agent 不掌握）。
3. 建议只勾选 4 项只读 scope（accounts/mailbox/attachments/jobs read）。
4. 验证：新对话调用 `email_accounts_list` 应返回 7 个生产账号（jinhong-sales + 六账号 roster）；**不得**返回 preview 合成账号 demo-a（隔离验证）。
5. 全部通过后，在 GitHub 创建 Production OAuth 切换申请（issue），附验收证据。

## 4. 回滚方案（任一失败即执行）

| 层级 | 动作 | 影响 |
|---|---|---|
| L1 应用层 | chatgpt.com 删除应用 → 所有 token 失效（AS 撤销端点联动） | 秒级，无副作用 |
| L2 授权层 | Agent 调用 oauth/revoke 撤销指定 token / 撤销全部 OAuth client | 秒级 |
| L3 部署层 | `gh workflow run vercel-deploy-email-engine.yml --ref <上一生产 commit>`（红部署为同构回滚，schema 向后兼容无需回迁） | ~1 分钟 |
| L4 认证层 | 生产静态 Bearer 独立于 OAuth，任何 OAuth 故障下 REST/MCP Bearer 路径不受影响 | 常青可用 |

- OAuth 相关表（oauth_*）为纯增量表，回滚部署旧 commit 后残留无副作用。
- 禁止回滚到 GET /mcp 挂死版本（SDK stateless GET 405 修复不可回退）。

## 5. 纪律

- 不提前合并 PR #3/#7 Draft。
- 不把 Preview 免密码模式复制到 Production。
- Production 切换完成后仍保持 `global_send_enabled=false` 与 Allowlist 机制；ChatGPT 始终无法触发真实 SMTP。
