# V0.5 — OAuth / MCP 协议验收结果

日期：2026-12-07 · 环境：**Preview**（独立测试库 `email_engine_preview`，无真实邮箱凭证、禁发）

## 环境

| 项 | 值 |
| --- | --- |
| Preview URL（验收时） | `https://spartina-tech-2g0uk19p1-spartina-tech.vercel.app` |
| MCP Endpoint | 同上 `/mcp` |
| HEAD | `60eeda2`（分支 feat/chatgpt-oauth-v0.5） |
| 验收 workflow | email-mcp-ops run `47862363318`（harness `scripts/v050/oauth-acceptance.mjs`） |
| 单元/集成测试 | 304 passed（含 27 个 OAuth 协议单测，vitest） |
| CI | PR #7 checks（vitest/lint/typecheck/build） |

## 协议验收 — 27 PASS / 0 FAIL

| # | 验收项 | 结果 | 证据 |
| --- | --- | --- | --- |
| 01a | PRM（RFC 9728）根路径 | PASS | HTTP 200，scopes_supported=4 个只读 scope |
| 01b | PRM `/mcp` 路径变体 | PASS | HTTP 200 |
| 01c | AS metadata（RFC 8414） | PASS | DCR endpoint + PKCE S256 only |
| 02 | 匿名 /mcp 拒绝 + WWW-Authenticate challenge | PASS | 401 + resource_metadata 头 |
| 03a | Dynamic Client Registration（RFC 7591） | PASS | 201 + client_id `eamcp-cli-…`，auth method none |
| 03b | DCR 非法 redirect_uri 拒绝 | PASS | 400 |
| 04a | 授权确认页渲染 | PASS | 200，含 Owner 密码确认与 scope 勾选 |
| 04b | 外来 redirect_uri 拒绝且不跳转（防 open redirect） | PASS | 400 无 location |
| 04c | plain PKCE 拒绝（S256 强制） | PASS | 400 |
| 04d | 外来 resource（RFC 8707）拒绝 | PASS | 400 |
| 05a | 错误密码拒绝 | PASS | 401 |
| 05b | 正确密码签发 code + state 回传 | PASS | 302 `code=eamcp_ac_…&state=…` |
| 06a | 未知 code / 错误 verifier 拒绝 | PASS | 400 invalid_grant |
| 06b | token 签发（只读 scope，1h TTL） | PASS | 200，scope=4 只读，expires_in=3600 |
| 07 | 授权码一次性使用 | PASS | 二次兑换 400 |
| 08a | audience 绑定：自有 host 通过 | PASS | initialize 200 |
| 09 | OAuth token tools/list == 27 | PASS | count=27 |
| 10a | 只读工具经 OAuth 允许 | PASS | email_system_health 200 |
| 10b | 写工具经 OAuth 拒绝（insufficient_scope） | PASS | 403 + RFC 6750 challenge |
| 11a | refresh token 轮换（OAuth 2.1 §4.3.1） | PASS | 新 access+refresh |
| 11b | 已轮换 refresh 重放拒绝 | PASS | 400 |
| 12 | token 撤销后 /mcp 拒绝 | PASS | revoke 200 → 后续 401 |
| 13 | 未知账号访问拒绝（跨 Account 负测试） | PASS | isError=true |
| 14a-d | 静态 Bearer 回归：initialize / tools/list==27 / 读工具 / 写工具仍达引擎策略层 | PASS ×4 | 无变化 |
| — | token 过期路径 | UNIT-COVERED | `test/unit/oauth.test.ts`（1h TTL 不等待实时） |
| — | stdio 接入回归 | UNIT-COVERED | 本地 stdio 不经 HTTP 认证层；304 测试含引擎集成 |

## P5 纪律遵守

- Preview 不注入真实网易邮箱凭证（部署边界保证）。
- 无真实客户邮件参与；负测试全部未产生真实邮件、未消耗 SMTP 额度。
- `global_send_enabled=false` 在 Preview 与 Production 均保持。

## 遗留

- Token 过期、stdio 回归为单元/集成覆盖（无需长等待或本地环境）。
- ChatGPT 真实客户端调用证据（P7）待 Owner 按 docs/CHATGPT_SETUP_CN.md 执行 —— 在此之前
  ChatGPT 接入状态 = **PROTOCOL PASS**（不是 REAL CLIENT PASS）。
