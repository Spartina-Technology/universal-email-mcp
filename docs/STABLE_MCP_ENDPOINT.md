# 稳定 MCP 接入端点（STABLE_MCP_ENDPOINT）

更新：2026-12-09 · V0.7

## 唯一正式地址

```
https://email.spartina.tech/mcp
```

所有客户端永久使用该地址。后端代码更新、部署、回滚均不改变此 URL。

## 各客户端接入配置

| 客户端 | 认证方式 | 配置要点 |
| --- | --- | --- |
| **ChatGPT**（Developer mode App） | OAuth | 创建一次：URL 填 `https://email.spartina.tech/mcp`；授权页输入 Console 密码（Owner 本人）；建议只勾 4 项只读 scope。工具列表更新 → App 详情页 Refresh，不重建 App |
| **Codex / OpenCode** | Bearer（静态） | Header `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>`；无需 OAuth 客户端注册 |
| **TRAE-CN / MCP 插件** | Bearer（静态） | 同上；传输协议 Streamable HTTP（POST /mcp） |
| **Spartina Grass / dot**（内部服务） | Bearer（静态） | 同上；生产敏感操作走引擎审批流（umat_*），不依赖 OAuth |

> Bearer token 与 OAuth 二选一即可完成全部 MCP 调用；两者在生产并存（双认证，见 docs/V050_OAUTH_ARCHITECTURE.md）。

## 协议兼容性（已在固定域名链路验证）

- **POST /mcp**：标准 Streamable HTTP（JSON 请求/响应或 SSE 流式响应）
- **GET /mcp**：按 MCP 规范立即 405（`Allow: POST`）——SDK stateless GET 挂死问题已修复（V0.5，勿回退）
- **initialize / tools/list**：27 个 `email_*` 工具；tools/list 响应即 ChatGPT 工具发现来源
- **OAuth**：
  - `GET /.well-known/oauth-protected-resource` → resource 固定为 `https://email.spartina.tech`
  - `GET /.well-known/oauth-authorization-server` → DCR + PKCE S256 + refresh 轮换 + 撤销
  - 生产授权页需 Console 密码（Preview 免密码模式不可能带入生产，代码强制 + 单测）

## Preview 测试地址（仅协议调试用）

```
https://email-preview.spartina.tech/mcp        （DNS 生效后）
https://email-preview-spartina-tech.vercel.app/mcp （现即可用，自动跟随最新 preview 部署）
```

Preview 永远不含真实邮箱凭证，发送禁用，数据为合成 fixture（demo-a）。**任何客户端都不应以 Preview 地址作为长期连接配置。**

## 验证命令（Agent/运维）

```bash
# Bearer 通道
curl -s https://email.spartina.tech/mcp -X POST \
  -H "Authorization: Bearer $EMAIL_ENGINE_API_TOKEN" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq '.result.tools | length'
# 预期：27
```
