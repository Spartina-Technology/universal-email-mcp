# V0.5 — 多 Agent 兼容性矩阵

更新：2026-12-07 · 分支 `feat/chatgpt-oauth-v0.5`

状态定义（严格区分）：
- **REAL CLIENT PASS** — 真实客户端上完成连接并取得调用证据
- **PROTOCOL PASS** — 服务器端协议验收通过（本方 harness 实测），但未在真实客户端操作
- **CONFIG READY** — 配置模板就绪，未实测
- **BLOCKED** — 有外部阻塞
- **NOT TESTED** — 本轮未测

## 接入方式总览

| Agent | 认证 | 传输 | 工具面 | 状态 |
| --- | --- | --- | --- | --- |
| **ChatGPT**（Developer mode） | OAuth（自动 DCR + Owner 授权页，默认只读 scope） | Streamable HTTP `/mcp` | 27 工具通告；只读 11 + 写 16（scope 控制） | **PROTOCOL PASS**（P5 27 步全绿）；REAL CLIENT PASS 待 Owner 完成 P6/P7 → BLOCKED-external |
| **Codex** | 静态 Bearer（EMAIL_ENGINE_API_TOKEN） | Remote MCP `/mcp` | 27 全量 | **REAL CLIENT PASS**（V0.4.x 起持续可用；P5 14a-d 回归实测） |
| **Codex**（本地） | 环境变量 | stdio（classic 工具集） | stdio 经典集 | **REAL CLIENT PASS**（既有能力，未改动） |
| **TRAE-CN** | 静态 Bearer | Remote MCP `/mcp` | 27 全量 | **REAL CLIENT PASS**（既有配置，未改动） |
| **OpenCode** | 静态 Bearer | Remote MCP `/mcp` | 27 全量 | **CONFIG READY**（同一 URL/Token 模式；未单独实测） |
| **OpenCode**（本地） | 环境变量 | 本地 stdio | 同上 | **CONFIG READY** |
| **Spartina Grass**（Ubuntu Agent Runtime） | 静态 Bearer | Remote MCP `/mcp` | 27 全量 | **CONFIG READY**（模板见下；本轮不改 Grass 生产部署） |

## 配置模板

### Codex / TRAE-CN / OpenCode（Remote MCP + Bearer，完全不变）

```json
{
  "mcpServers": {
    "universal-email-mcp": {
      "url": "https://spartina-tech.vercel.app/mcp",
      "headers": { "Authorization": "Bearer <EMAIL_ENGINE_API_TOKEN>" }
    }
  }
}
```

### OpenCode 本地 / Codex 本地（stdio，不变）

```json
{
  "mcpServers": {
    "universal-email-mcp": {
      "command": "node",
      "args": ["dist/index.js", "--stdio"],
      "env": { "EMAIL_MCP_DATA_DIR": "/srv/email-mcp/data" }
    }
  }
}
```

### ChatGPT（Developer mode，OAuth）

- Settings → Apps → Advanced settings → Developer mode 开启
- chatgpt.com/plugins → Create app → MCP Server URL = `https://spartina-tech.vercel.app/mcp`
- 无需静态凭证：DCR 自动注册；授权页由 Owner 输入 Console 密码确认
- 完整步骤：docs/CHATGPT_SETUP_CN.md

### Spartina Grass（Ubuntu Agent Runtime 模板，本轮不部署）

```json
{
  "mcpServers": {
    "universal-email-mcp": {
      "type": "http",
      "url": "https://spartina-tech.vercel.app/mcp",
      "headers": { "Authorization": "Bearer ${EMAIL_ENGINE_API_TOKEN}" }
    }
  }
}
```

要点：Grass runtime 需要支持 Streamable HTTP + 每请求 Authorization 头；
若其 MCP 客户端只支持命令行 stdio，可用轻量代理（`npx mcp-remote`）桥接：
`npx mcp-remote https://spartina-tech.vercel.app/mcp --header "Authorization: Bearer ${EMAIL_ENGINE_API_TOKEN}"`。

## 兼容性说明

1. **OAuth 是并行新增认证面**：所有既有 Bearer/stdio 接入零改动（P5 14a-d 实测回归）。
2. **工具名称与接口不变**：27 个远程工具名、schema、分页、错误码全部保持；不为 ChatGPT 删减。
3. **工具注解诚实**：27/27 标注 readOnlyHint/destructiveHint，ChatGPT 据此决定确认弹窗；
   读工具不会意外改状态（email_mailbox_read 无 \Seen 副作用，实测保持）。
4. ChatGPT 不保证使用全部 27 工具 —— 以 P7 真实调用证据为准。
