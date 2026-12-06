# OWNER_HANDOVER_CN.md — Universal Email MCP Owner 交接手册（V0.4.3）

更新：2026-12-06 ｜ 分支：feat/enterprise-email-engine-v0.2 ｜ PR #3 开放（勿合并）

## 一、当前系统状态

| 组件 | 状态 | 说明 |
|------|------|------|
| Preview 部署 | ✅ 运行中 | 独立库 `email_engine_preview`，`global_send_enabled=false` |
| Production 部署 | ✅ 运行中 | 独立库 `email_engine`，`global_send_enabled=false`（默认禁发） |
| Remote MCP | ✅ | `/mcp`，Bearer `EMAIL_ENGINE_API_TOKEN`，27 个工具 |
| Console | ✅ | `/console/login`，密码 = `engine-runtime-secrets.txt` 的 CONSOLE_PASSWORD |
| 真实邮箱账号 | ✅ 已注册 | `jinhong-sales`（jinhong 项目，netease-enterprise 预设，production 引擎数据库） |
| 网易 IMAP 连接 | ⚠️ 网络通、认证失败 | Vercel→qiye.163.com 的 DNS/TLS 已通；等待客户端授权码 |

最近 URL（每次部署会变，以最新 run 的 Step Summary 为准）：
- Production: https://spartina-tech-gc30m197u-spartina-tech.vercel.app
- Preview（示例）: https://spartina-tech-99zs3a0m4-spartina-tech.vercel.app

## 二、Owner 唯一待办（1 项）

**提供网易 IMAP/SMTP 客户端授权码**（不是网页登录密码！）：

```bash
# 在你自己的普通终端执行（不要通过 Agent）：
nano /data/yingda/engine-secrets/EMAIL_CLIENT_AUTH_PASSWORD
# 粘贴网易企业邮箱后台生成的「客户端授权密码」，保存
chmod 600 /data/yingda/engine-secrets/EMAIL_CLIENT_AUTH_PASSWORD
```

保存后告诉我一声，我会：上传 GitHub Secret（stdin，不打印）→ 重部署 production → 自动跑完整只读验收。

> 授权码获取路径：网易企业邮箱管理后台 → 个人设置 → 安全设置 → 客户端授权密码（若未开启需先开启 IMAP/SMTP 服务）。

## 三、概念区分（防止误操作）

- **网页登录密码**：绝不要给本系统。
- **客户端授权码**：本系统唯一需要的凭证。
- **GitHub Secret** `EMAIL_JINHONG_CLIENT_PASSWORD`：值的托管处（写后不可读）。
- **Vercel 环境变量**（production target）：运行时真正读取的值。

## 四、日常操作

```bash
# 手动触发一次完整部署（production 默认禁发；preview 同步执行）
gh workflow run vercel-deploy-email-engine.yml -R Yingda-Yu/universal-email-mcp

# 显式开启生产真实发送（完成授权流程后再用！默认永远不勾选）
gh workflow run vercel-deploy-email-engine.yml -R Yingda-Yu/universal-email-mcp \
  -f enable_production_send=true

# 重跑邮箱实时验收（脱敏证据）
gh workflow run email-live-acceptance.yml -R Yingda-Yu/universal-email-mcp \
  -f base_url=<最新 production URL>
```

TRAE-CN / Codex / OpenCode 接入：见 docs/V042_CLOUD_DEPLOYMENT_REPORT.md（同一 token + `/mcp` URL）。

## 五、正式商业运营前必须完成的条件

1. ✅ 部署体系（CI/隔离/Smoke/27 工具）——已完成
2. ✅ 真实账号注册与持久化——已完成
3. ⬜ 网易 IMAP 只读验收全绿（等客户端授权码）
4. ⬜ 授权测试邮件发送/回复/转发/附件闭环（等授权码 + 测试收件人）
5. ⬜ 发送额度与网易企业级发信策略核验（当前 daily_limit=5 仅为保守测试值）
6. ⬜ Vercel 套餐升级评估（Function 时长/并发/固定域名）
7. ⬜ email.spartina.tech 域名绑定 + 固定 production URL
8. ⬜ 锦宏 CRM 对接（EmailEngineProvider 切换 + Allowlist 授权机制 + 回滚方案）
9. ⬜ 监控告警（cron 健康检查启用、发送失败告警）

## 六、安全边界（保持不变）

- PR #3 未合并；锦宏 CRM 生产未动。
- Preview 永远无法访问生产库/生产凭证/真实发送。
- production 的 `EMAIL_ENABLE_SEND` 默认删除，仅显式勾选时注入。
- 所有验收证据脱敏（主题截断、地址掩码、正文只出哈希指纹、凭证从不打印）。
