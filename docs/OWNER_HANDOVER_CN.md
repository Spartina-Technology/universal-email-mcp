# OWNER_HANDOVER_CN.md — Universal Email MCP Owner 交接手册（V0.4.4 FINAL）

更新：2026-12-06 ｜ 分支：feat/enterprise-email-engine-v0.2 ｜ PR #3 开放（勿合并）

> V0.4.4 增量摘要：受控真实发送闭环已完成（3 封测试邮件 SENT + Sent 文件夹复核 +
> 附件 SHA256 回读一致 + 发送边界负测试全 PASS）；发送授权窗口已到期并恢复默认禁发
> （runtime 实测 `SEND_DISABLED`）。完整证据见 [V044_FINAL_ACCEPTANCE.md](V044_FINAL_ACCEPTANCE.md)。
> **当前唯一待办**见下方「Owner 待办」。

## 一、当前系统状态

| 组件 | 状态 | 说明 |
|------|------|------|
| Production 部署 | ✅ 运行中 | 独立库 `email_engine`，`global_send_enabled=false`（默认禁发，最终部署 `dpl_FK6oRrx3cPiLzBaHht2Cti4s7K2k`） |
| **固定生产域** | ✅ | **https://spartina-tech.vercel.app**（自动指向最新 production 部署，无需再追随机 URL） |
| Remote MCP | ✅ | `https://spartina-tech.vercel.app/mcp`，Bearer `EMAIL_ENGINE_API_TOKEN`，27 个工具 |
| REST API | ✅ | `https://spartina-tech.vercel.app/api/v1/*`（Bearer） |
| Console | ✅ | https://spartina-tech.vercel.app/console/login（密码 = `engine-runtime-secrets.txt` 的 CONSOLE_PASSWORD） |
| 真实邮箱账号 | ✅ 已注册 | `jinhong-sales`（jinhong 项目，netease-enterprise 预设） |
| **网易 IMAP** | ✅ **认证成功** | runner 直连 LOGIN OK；真实文件夹/收发件/搜索/正文/附件/线程全部可读 |
| **网易 SMTP** | ✅ **认证成功** | TLS 465 + AUTH；V0.4.4 已完成 3 封受控真实发送（250 Accepted + Sent 文件夹复核） |
| **受控发送护栏** | ✅ 已验证 | Allowlist（提交+worker 双重、含 cc/bcc）+ 持久化提交预算 + 60min 自动过期 |
| 最终验收 | ✅ 全绿 | V0.4.3 基线 run 47653546222（62 PASS）；V0.4.4 增量与最终回归 run 47671993322（59 PASS / 0 FAIL / 3 SKIP） |
| Engine 独立运行 | ✅ | scheduler 每 5 分钟 cron + 每日报告；测试后无遗留发送任务（pendingJobs=0） |

Preview 部署同体系运行（独立库 `email_engine_preview`，无真实邮箱凭证）。

## 二、Owner 待办（1 项）

**在 Gmail（yuyingda76@gmail.com）确认 TEST-01 收件并回复**（TEST-02 回复闭环的唯一剩余项）：

1. 打开 Gmail，找到主题 **`[Universal Email MCP V0.4.4 TEST] 01 — SMTP Delivery (v044-01t2)`**（发件人 jinhong.sales@spartina.tech，约 14:58 UTC 到达）。
2. 确认收到后**回复**该邮件，正文写 **`V044 REPLY CONFIRMED`**。
3. （可选）回复时附上邮件中的 `universal-email-mcp-v044-test.txt`，可同时补齐真实 INBOX 附件读取验收。
4. 回复后通知 Agent：按 [V044_FINAL_ACCEPTANCE.md §F](V044_FINAL_ACCEPTANCE.md) 重开受控窗口（剩余额度 2 次 SMTP 提交，60 分钟自动过期，结束自动恢复禁发）并执行 `email-mcp-ops` workflow（script=test02-reply.mjs）。

告知该邮箱后，Agent 将：
1. 以 `EMAIL_RECIPIENT_ALLOWLIST=<该地址>` + `enable_production_send=true` 部署一次；
2. 执行草稿 → approve CLI（engine HMAC 模式）→ 真实发送 → 送达确认 → 回复/转发/附件 → Sent 同步核对；
3. 测试完成后立即恢复默认禁发。

> 上述流程已在 V0.4.4 完成首轮执行（收件人 yuyingda76@gmail.com，3/5 次提交，窗口已自动过期）；
> 剩余 TEST-02 回复闭环按「Owner 待办」重开窗口即可。历史上移入「已删除」的 INBOX 邮件
> 已确认恢复（详见 V044_FINAL_ACCEPTANCE.md §C）。

## 三、概念区分（防止误操作）

- **网页登录密码**：绝不要给本系统。
- **客户端授权码**：本系统唯一需要的凭证（已配置完成）。
- **GitHub Secret** `EMAIL_JINHONG_CLIENT_PASSWORD`：值的托管处（写后不可读）。
- **Vercel 环境变量**（production target）：运行时真正读取的值（已注入）。
- **审批 token**：发送需要人工经 `universal-email-mcp-approve` 铸造的无状态 HMAC，AI 无法伪造。

## 四、日常操作

```bash
# 手动触发一次完整部署（production 默认禁发；preview 同步执行）
gh workflow run vercel-deploy-email-engine.yml -R Yingda-Yu/universal-email-mcp

# 显式开启生产真实发送（完成授权流程后再用！默认永远不勾选）
gh workflow run vercel-deploy-email-engine.yml -R Yingda-Yu/universal-email-mcp \
  -f enable_production_send=true

# 重跑邮箱实时验收（脱敏证据；URL 固定）
gh workflow run email-live-acceptance.yml -R Yingda-Yu/universal-email-mcp \
  -f base_url=https://spartina-tech.vercel.app
```

## 五、Agent 接入（P1）

固定 MCP URL：`https://spartina-tech.vercel.app/mcp`（Streamable HTTP，Bearer `EMAIL_ENGINE_API_TOKEN`）。

**Codex**（`~/.codex/config.toml`）：

```toml
[mcp_servers.universal-email-engine]
url = "https://spartina-tech.vercel.app/mcp"
experimental_use_rmcp_client = true

[mcp_servers.universal-email-engine.http_headers]
Authorization = "Bearer <EMAIL_ENGINE_API_TOKEN>"
```

**TRAE-CN**（MCP → 添加 → Streamable HTTP）：URL 同上，Header `Authorization: Bearer <token>`。
验收：连接后应发现 27 个 `email_*` 工具；`email_accounts_list` 返回 jinhong-sales。

**OpenCode**（`opencode.json`）：

```json
{ "mcp": { "universal-email-engine": { "type": "remote",
  "url": "https://spartina-tech.vercel.app/mcp",
  "headers": { "Authorization": "Bearer <EMAIL_ENGINE_API_TOKEN>" } } } }
```

**本地 stdio 模式**（不经云端）：`command: npx universal-email-mcp` + 本地账号配置文件（`EMAIL_MCP_CONFIG`）。

**ChatGPT 自定义连接器**：BLOCKED — ChatGPT connectors 要求 remote MCP 带 OAuth（资源服务器/动态客户端注册），
当前实现为 Bearer 静态凭证。若需接入：在 engine 前增加 OAuth 2.1 授权层（或经中间代理转换），
工具 Schema 本身已兼容（Streamable HTTP + JSON-RPC 2.0 + 标准 tools/list）。

## 六、正式商业运营前必须完成的条件

1. ✅ 部署体系（CI/隔离/Smoke/27 工具/固定域）——已完成
2. ✅ 真实账号注册、IMAP/SMTP 认证、只读验收全绿——已完成
3. ⬜ 授权测试邮件发送/回复/转发/附件闭环（等测试收件人）
4. ⬜ 发送额度与网易企业级发信策略核验（当前 daily_limit=5 仅为保守测试值）
5. ⬜ email.spartina.tech 自定义域名绑定（当前用项目默认域）
6. ⬜ 锦宏 CRM 对接（EmailEngineProvider 切换 + Allowlist 授权机制 + 回滚方案）
7. ⬜ 监控告警（scheduler 已活跃，可加发送失败/IMAP 断连告警）
8. ⬜ ChatGPT OAuth 层（如需该端接入）

## 七、安全边界（保持不变）

- PR #3 未合并；锦宏 CRM 生产未动。
- Preview 永远无法访问生产库/生产凭证/真实发送。
- production 的 `EMAIL_ENABLE_SEND` 默认删除，仅显式勾选时注入；Allowlist 严格限制收件人。
- 所有验收证据脱敏（主题截断、地址掩码、正文只出哈希指纹、凭证从不打印）。
