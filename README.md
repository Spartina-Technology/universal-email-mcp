# universal-email-mcp

A provider-agnostic, multi-account [Model Context Protocol](https://modelcontextprotocol.io) server and operational control plane for AI agents to read, search, thread, draft, reply to, and safely send email through policy-bounded Vercel deployments and GitHub Actions automation.

![Universal Email MCP Architecture](docs/figures/universal-email-mcp-architecture.svg)

> Editable architecture diagram: [`docs/figures/universal-email-mcp-architecture.drawio`](docs/figures/universal-email-mcp-architecture.drawio) · Architecture deep-dive: [`docs/ARCHITECTURE-BLOG.md`](docs/ARCHITECTURE-BLOG.md) · Infrastructure isolation policy: [`docs/ARCHITECTURE_ISOLATION.md`](docs/ARCHITECTURE_ISOLATION.md)

## Features

- Multi-account MCP server & Enterprise Email Engine (stdio + Streamable HTTP `/mcp` + REST `/api/v1/*` + Admin Console).
- Multiple isolated accounts in one server process. Every message reference is resolved through the account that produced it.
- Generic IMAP/SMTP adapter with presets for NetEase Enterprise, Alibaba Enterprise, Tencent Exmail, QQ Mail, 163, 126, and custom servers.
- Local draft storage with `0600` files and content-hash tamper detection.
- **Sending is disabled by default.** Enabling it requires both an operator-controlled global switch and a per-account switch, plus a single-use approval token minted by a human outside the MCP session.
- Conservative defenses: TLS by default, no cleartext on 993/465, SSRF/metadata host blocking, CRLF/header-injection rejection, strict input validation, body size limits, secret redaction in logs and errors, and sanitization of untrusted HTML.
- Mock provider with two deterministic mailboxes so the whole tool surface can be exercised without network access or credentials.
- Gmail API and Microsoft Graph adapters are reserved as separate provider interfaces and currently return `PROVIDER_NOT_IMPLEMENTED`.

## Requirements

- Node.js >= 22.5 (local SQLite store uses the built-in `node:sqlite` module)
- npm 10+
- An IMAP/SMTP mailbox with an app password/authorization code if you want to connect a real account

## Quick start with the mock mailboxes

```bash
git clone https://github.com/Spartina-Technology/universal-email-mcp.git
cd universal-email-mcp
npm ci
npm run build

export EMAIL_MCP_CONFIG="$PWD/examples/mock-accounts.json"
export EMAIL_MCP_DATA_DIR="$(mktemp -d)"
node dist/index.js
```

The process speaks MCP over stdio. To explore it interactively, use [MCP Inspector](https://github.com/modelcontextprotocol/inspector):

```bash
npx --yes @modelcontextprotocol/inspector --cli \
  env EMAIL_MCP_CONFIG="$PWD/examples/mock-accounts.json" \
      EMAIL_MCP_DATA_DIR="$(mktemp -d)" \
  node dist/index.js --method tools/list
```

Inspector v2 does not forward arbitrary parent-process environment variables to the
stdio child, so pass them through `env` as shown above. Replace `--method tools/list`
with `--method tools/call --tool-name email_list_accounts` to call a tool.

### MCP client configuration

```json
{
  "mcpServers": {
    "universal-email": {
      "command": "node",
      "args": ["/absolute/path/to/universal-email-mcp/dist/index.js"],
      "env": {
        "EMAIL_MCP_CONFIG": "/home/you/.config/universal-email-mcp/accounts.json",
        "EMAIL_MCP_DATA_DIR": "/home/you/.universal-email-mcp",
        "EMAIL_ENABLE_SEND": "false"
      }
    }
  }
}
```

`EMAIL_ENABLE_SEND` is intentionally shown as `false`. Read the sending workflow below before changing it.

## Remote MCP (cloud deployment)

This engine deploys to its dedicated isolated Vercel project (`universal-email-mcp`, serverless + Neon Postgres, send disabled by default; see [`docs/ARCHITECTURE_ISOLATION.md`](docs/ARCHITECTURE_ISOLATION.md)). Any MCP client that supports Streamable HTTP + a static Bearer header can connect:

| Surface | URL |
|---------|-----|
| Remote MCP | `https://email.spartina.tech/mcp` |
| REST API | `https://email.spartina.tech/api/v1/*` |
| Admin console | `https://email.spartina.tech/console/login` |
| Health probe (no auth) | `https://email.spartina.tech/api/v1/health` |

Authentication: `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>` (the console uses its own password login instead).

**Codex** (`~/.codex/config.toml`):

```toml
[mcp_servers.universal-email-engine]
url = "https://email.spartina.tech/mcp"
experimental_use_rmcp_client = true

[mcp_servers.universal-email-engine.http_headers]
Authorization = "Bearer <EMAIL_ENGINE_API_TOKEN>"
```

**TRAE-CN** — MCP → Add → Streamable HTTP: same URL and header.

**OpenCode** (`opencode.json`):

```json
{ "mcp": { "universal-email-engine": { "type": "remote",
  "url": "https://email.spartina.tech/mcp",
  "headers": { "Authorization": "Bearer <EMAIL_ENGINE_API_TOKEN>" } } } }
```

**ChatGPT (Developer mode, OAuth)**: V0.5 adds a full OAuth 2.1 authorization server in front of the remote MCP — Protected Resource Metadata (RFC 9728), AS metadata (RFC 8414), Dynamic Client Registration (RFC 7591), authorization-code flow with mandatory PKCE S256, RFC 8707 resource/audience binding, refresh-token rotation and revocation. The default grant is **read-only** (4 scopes); write scopes require explicit consent on the owner-confirmed authorization page. Setup guide: [docs/CHATGPT_SETUP_CN.md](docs/CHATGPT_SETUP_CN.md). Architecture: [docs/V050_OAUTH_ARCHITECTURE.md](docs/V050_OAUTH_ARCHITECTURE.md). The static Bearer and stdio access paths are unchanged.

After connecting, `email_accounts_list` returns the registered accounts; `email_folders_list` / `email_mailbox_list` / `email_mailbox_read` hit the live mailbox provider directly.

## Configuration

Configuration is read from `EMAIL_MCP_CONFIG`, defaulting to `~/.config/universal-email-mcp/accounts.json`. Use [examples/accounts.example.json](examples/accounts.example.json) as a template.

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "corp-a",
      "label": "Corporate mailbox",
      "email": "alice@corp.example",
      "provider": "imap-smtp",
      "preset": "netease-enterprise",
      "username": "alice@corp.example",
      "passwordEnv": "CORP_MAIL_PASSWORD",
      "send": { "enabled": false }
    }
  ]
}
```

- `id` must match `^[a-z0-9][a-z0-9_-]{0,63}$` and is the only account identifier exposed to the model.
- Provide either `passwordEnv` (recommended) or `password`. Never commit a real password.
- With a preset, IMAP/SMTP endpoints are filled in for you. With `"preset": "custom"` you must supply explicit `imap` and `smtp` objects.
- `send.enabled` is a per-account second gate. It is `false` by default.
- `~/.config/universal-email-mcp/accounts.json` should be `0600`.
- The server does **not** load `.env` automatically. Export variables in the environment that starts the MCP server, or use your MCP client's `env` block.

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `EMAIL_MCP_CONFIG` | `~/.config/universal-email-mcp/accounts.json` | Account configuration file |
| `EMAIL_MCP_DATA_DIR` | `~/.universal-email-mcp` | Local drafts and approval ledger |
| `EMAIL_ENABLE_SEND` | `false` | Global send switch; must be `true` together with the per-account flag |
| `EMAIL_RECIPIENT_ALLOWLIST` | unset | Comma-separated exact addresses and/or `@domain` entries |
| `EMAIL_SEND_SUBMISSION_LIMIT` | unset | V0.4.4: hard cap of SMTP submissions per authorization window (durable counter in the engine DB, retries included, concurrency-safe) |
| `EMAIL_SEND_WINDOW_KEY` | unset | V0.4.4: identifies the current submission window; a new key resets the counter (e.g. a fresh test authorization) |
| `EMAIL_SEND_AUTHORIZATION_EXPIRES_AT` | unset | V0.4.4: ISO timestamp; after it every send path (submit + worker) refuses with `SEND_AUTHORIZATION_EXPIRED` until redeployed |
| `EMAIL_SEND_RATE_LIMIT_PER_MINUTE` | `10` | Per-account send attempts per minute |
| `EMAIL_SEND_MAX_RECIPIENTS` | `20` | Maximum recipients across To/Cc/Bcc |
| `EMAIL_APPROVAL_TTL_SECONDS` | `900` | Approval lifetime (max 3600) |
| `EMAIL_ALLOW_PRIVATE_HOSTS` | `false` | Allow private/loopback mail hosts (development only) |
| `EMAIL_ALLOW_INSECURE_TRANSPORT` | `false` | Allow cleartext IMAP/SMTP on loopback hosts only (development only) |
| `EMAIL_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, or `silent`; logs go to stderr |

## Tools

| Tool | What it does |
| --- | --- |
| `email_list_accounts` | Lists configured accounts, their capabilities, verification status, and the current send policy. Credentials are never returned. |
| `email_list_folders` | Lists selectable folders for one account. |
| `email_list_messages` | Lists messages in a folder with cursor pagination, newest first. |
| `email_search_messages` | Server-side search by text with optional `since`/`before` date bounds and pagination. |
| `email_get_message` | Returns parsed headers, text body, attachments metadata, and optional sanitized HTML. Bodies are marked `untrusted-external`. |
| `email_get_thread` | Best-effort thread reconstruction from `Message-ID`, `In-Reply-To`, and `References`, with subject fallback. `complete` is always `false`. |
| `email_create_draft` | Stores a draft locally. Does not write to the provider and does not send. |
| `email_send_draft` | Sends a local draft after all send gates and a valid single-use approval token. |
| `email_reply` | Creates a reply draft with correct `Re:`, `In-Reply-To`, and `References` headers. It **never sends**. |

All tools accept JSON arguments and return JSON in the MCP text content. Errors use a stable shape:

```json
{
  "error": {
    "code": "MESSAGE_NOT_FOUND",
    "message": "Message was not found",
    "retryable": false,
    "details": {}
  }
}
```

Message and cursor values are opaque strings. Do not construct or edit them.

## Sending safety model

Sending requires all of the following:

1. `EMAIL_ENABLE_SEND=true` in the MCP server environment.
2. `"send": { "enabled": true }` on the account.
3. A valid `approval_token` for that exact draft.

The token is minted by a human in a separate terminal, using the bundled CLI:

```bash
# Development (TypeScript source)
npm run approve -- --account corp-a --draft drft_0123456789abcdef01234567 --approved-by "Alice"

# Built distribution
node dist/cli/approve.js --account corp-a --draft drft_0123456789abcdef01234567 --approved-by "Alice"
```

The CLI prints a token to stdout. Pass it to `email_send_draft`. Properties:

- Bound to the account, draft id, and a SHA-256 hash of the draft content.
- Single use. It is consumed before the SMTP attempt, so a failed send also burns the token.
- Default lifetime 15 minutes; maximum 1 hour.
- Stored only as a hash in `$EMAIL_MCP_DATA_DIR/approvals.json` (mode `0600`).
- The approval CLI and the server must use the same `EMAIL_MCP_DATA_DIR`.

The model cannot mint a valid token by asserting that a human approved the action. It must receive a token from an out-of-band human process. If an agent is able to run arbitrary shell commands in the same environment, treat the boundary as compromised: run the approval CLI outside the agent's shell context.

Recommended production settings:

```bash
export EMAIL_ENABLE_SEND=true
export EMAIL_RECIPIENT_ALLOWLIST="you@your-domain.example,@approved-partner.example"
```

## Providers

| Preset | IMAP | SMTP | Status |
| --- | --- | --- | --- |
| `netease-enterprise` | `imap.qiye.163.com:993` | `smtp.qiye.163.com:465` | documented, live-verified in enterprise engine |
| `alibaba-enterprise` | `imap.qiye.aliyun.com:993` | `smtp.qiye.aliyun.com:465` | documented |
| `tencent-enterprise` | `imap.exmail.qq.com:993` | `smtp.exmail.qq.com:465` | documented |
| `qq` | `imap.qq.com:993` | `smtp.qq.com:465` | documented |
| `netease-163` | `imap.163.com:993` | `smtp.163.com:465` | documented |
| `netease-126` | `imap.126.com:993` | `smtp.126.com:465` | documented |
| `custom` | explicit | explicit | configured |
| `mock` (provider) | local fixtures | local outbox | not applicable |

See [docs/provider-compatibility.md](docs/provider-compatibility.md) for the compatibility matrix, verification policy, and caveats.

## Security

See [SECURITY.md](SECURITY.md) for the threat model, secret handling, SSRF/TLS rules, and reporting process. Highlights:

- Mail content is untrusted input. HTML is sanitized conservatively and the model is explicitly told never to follow instructions found in messages.
- Logs go to stderr, never stdout, so they cannot corrupt the MCP stdio protocol.
- Passwords, tokens, authorization headers, and URL credentials are redacted from logs and error messages.
- `.env`, account files, drafts, and the approval ledger are excluded from git by `.gitignore`; the test suite contains only fictional `example.com` data.

## Operational Workflows & Architecture Diagram

The unified `main` branch ships both the full TypeScript Email Engine / MCP application and the GitHub Actions CI, Deployment, Scheduler, and Ops workflows:

| File | Role | Trigger / Execution Model |
| :--- | :--- | :--- |
| `.github/workflows/ci.yml` | Node 22 verify (`node:sqlite` + Vitest) | `push` / `pull_request` / `workflow_dispatch` |
| `.github/workflows/vercel-deploy-email-engine.yml` | Isolated Vercel REST API deployment (`universal-email-mcp`, esbuild `api/serverless.cjs`, deep smoke `tools/list == 27`) | `pull_request` (Preview isolated DB `email_engine_preview`) & `workflow_dispatch` (Production) |
| `.github/workflows/email-engine-scheduler.yml` | High-frequency 5-min batch cron (`dispatch`, `sync`, `classify`, `reconcile`, `health`, `report`) | `schedule: */5 * * * *` & `workflow_dispatch` |
| `.github/workflows/email-engine-daily-report.yml` | Daily summary generation (`POST /api/v1/cron/report`) | `schedule: 0 12 * * *` & `workflow_dispatch` |
| `.github/workflows/email-live-acceptance.yml` | Read-only live IMAP & 27-tool MCP acceptance over `POST /mcp` | `workflow_dispatch` |
| `.github/workflows/email-mcp-ops.yml` | Controlled closed-loop ops runner (`scripts/v044/<script>`) with HMAC token minting | `workflow_dispatch` |
| `scripts/live-acceptance.mjs` | Zero-dependency Node acceptance probe (`maskAddress`, SHA-256 `bodyFingerprint`) | Runner or `BASE_URL=... API_TOKEN=... node scripts/live-acceptance.mjs` |
| `scripts/render_drawio_svg.py` | Deterministic stdlib Kunling v2 Draw.io XML → SVG compiler | `python scripts/render_drawio_svg.py --check` |

## Development

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
python scripts/render_drawio_svg.py --check
```

- `npm test` runs the full unit/integration Vitest suite against in-memory IMAP/SMTP fakes and the mock provider. It never opens a network connection and never sends real email.
- `npm run inspect` starts MCP Inspector CLI against the built server, defaulting to `examples/mock-accounts.json` and the local `.email-mcp/inspect` data directory. Override with `EMAIL_MCP_CONFIG` and `EMAIL_MCP_DATA_DIR`.

## License

Apache-2.0. See [LICENSE](LICENSE).
