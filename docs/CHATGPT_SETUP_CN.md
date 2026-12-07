# ChatGPT 接入 Universal Email MCP — Owner 操作指南

更新：2026-12-07 · V0.5（分支 `feat/chatgpt-oauth-v0.5`，PR #7）

## 当前接入目标

| 环境 | MCP Server URL | 说明 |
| --- | --- | --- |
| **Preview（协议验收，建议先用这个）** | `https://spartina-tech-66jknrtbr-spartina-tech.vercel.app/mcp` | 独立测试库 `email_engine_preview`，**无真实网易邮箱凭证、禁发** |
| Production（正式） | `https://spartina-tech.vercel.app/mcp` | V0.4.4 生产引擎（真实邮箱，全局禁发） |

> Preview URL 随分支部署会变化；以 PR #7 最新绿的 preview 部署为准（见 PR 页面 checks）。

## 前置条件（一次性）

1. ChatGPT 账号计划为 **Pro / Plus / Business / Enterprise / Education**（Web 端）。
2. 开启 Developer mode：
   - 打开 **chatgpt.com → Settings → Apps → Advanced settings → Developer mode** 打开。
   - 如果开关不可用：账号属于受管工作区，需要工作区管理员在后台允许 Developer mode。
3. 无需在 OpenAI 侧注册任何 OAuth client —— 服务端支持 Dynamic Client Registration，
   ChatGPT 首次授权时会自动注册。

## 接入步骤（约 3 分钟）

### 第 1 步：创建 Developer Mode 应用

1. 打开 **chatgpt.com/plugins**（或 Settings → Plugins）。
2. 点击 **Advanced settings 旁的 "Create app"**（仅在 Developer mode 开启时显示）。
3. 填写：
   - **Name**：`Universal Email MCP`
   - **Description**：`Read-only access to Spartina's enterprise mailboxes: list accounts, browse and search mail, read threads and attachments, check engine health. Sending stays disabled by default.`
   - **MCP server URL**：先填 Preview URL（上表）
4. 点击 **Create**。
   - 成功标志：页面列出 27 个 `email_*` 工具。
   - 失败：截图报错给 Agent（不要重试超过 2 次）。

### 第 2 步：授权（Owner 确认页）

创建后首次对话调用工具时，ChatGPT 会打开 OAuth 授权页：

1. 浏览器弹出 **「授权确认 · Universal Email MCP」** 页面。
2. 页面默认勾选 **4 项只读权限**（查看账号、读邮件、读附件、查任务/健康）。
   - **建议只保留只读**。写权限（草稿/发送/邮件管理/同步）不勾选也可以用所有只读场景。
   - 勾选了写权限也不等于能发信：发送仍受审批 Token、Allowlist、额度、全局禁发控制。
3. 输入 **控制台密码**（与 Console 登录密码相同），点击 **确认授权**。
4. 跳回 ChatGPT，授权完成。

### 第 3 步：验证（复制粘贴到新对话）

选择 Developer mode 里的 Universal Email MCP 应用后发送：

```
使用 Universal Email MCP 应用，只调用它的 email_accounts_list 工具，列出当前已授权的邮箱账号。
不要使用其他任何工具。
```

预期：返回 `jinhong-sales`（jinhong.sales@spartina.tech，生产）或空列表 + 引擎状态（Preview）。

## 权限模型速览

| Scope | 能做什么 | ChatGPT 默认授权 |
| --- | --- | --- |
| email:accounts:read | 列账号、连接健康 | ✅ 默认 |
| email:mailbox:read | 列/搜/读邮件、线程、草稿列表 | ✅ 默认 |
| email:attachments:read | 下载附件 | ✅ 默认 |
| email:jobs:read | 任务状态、日报、系统健康 | ✅ 默认 |
| email:drafts:write | 创建/修改草稿（不发送） | ❌ 需勾选 |
| email:messages:send | 提交已批准草稿（仍需审批+Allowlist+额度） | ❌ 需勾选，且默认禁发 |
| email:messages:manage | 已读/旗标/移动 | ❌ 需勾选 |
| email:jobs:write | 触发收件箱同步 | ❌ 需勾选 |

- ChatGPT 侧默认权限档（Ask only before important changes）下，写类工具会先弹确认框。
- 发送类操作在任何情况下都不会被 ChatGPT 直接触发真实 SMTP：引擎端强制
  `global_send_enabled=false`（V0.4.4 最终状态）。

## 切换到 Production（验收通过后）

1. 同样入口 "Create app"，MCP server URL 改为 `https://spartina-tech.vercel.app/mcp`。
2. 授权页同样出现；授权后即连接生产引擎（真实邮箱，只读 scope）。
3. 旧的 Preview 应用可在 Settings → Plugins 删除。

## 常见问题

| 现象 | 处理 |
| --- | --- |
| Create app 报连接失败 | 确认 URL 以 `/mcp` 结尾；等 1 分钟后点应用的 Refresh；仍失败截图给 Agent |
| 工具列表缺工具 | 应用详情页 → Refresh（每次服务端更新后需要 Refresh） |
| 授权页密码错误 | 使用 Console 密码（Owner 本人）；Agent 不掌握该密码 |
| 403 insufficient_scope | 需要的 scope 未授权；重新走授权页勾选，或改用只读指令 |
| 想撤销授权 | 让 Agent 撤销（oauth/revoke），或删除应用 |

## 验收纪律（写给记录）

- 不得仅凭 MCP Inspector / API Playground 成功宣布"ChatGPT 已接入"；
  必须有真实 chatgpt.com 对话中的工具调用截图/文本证据（P7）。
- Owner 无法完成工作区授权时：如实标记 BLOCKED-external，其余工作不阻塞。
