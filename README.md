# universal-email-mcp

This [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server lets agents search mailboxes, read threads and prepare replies. Sending is disabled by default. A local draft needs a single-use approval. The cloud engine also accepts jobs covered by an active, scoped `auto_send` grant. Both modes share a TypeScript core (Node 22.5 or later) and include mock mailboxes for local tests.

[Overview](#1-system-overview) · [Local Quickstart](#2-run-the-offline-worked-trace-local-stdio) · [9 vs 27 Tools](#3-local-stdio-9-tools-vs-cloud-http-27-tools) · [Approval Lifecycle](#4-email-lifecycle-and-fail-closed-safety) · [Cloud & Vercel Isolation](#5-cloud-deployment-oauth-21-and-vercel-isolation) · [Providers & Env](#6-configuration-and-provider-presets) · [中文文档](README.zh-CN.md) · [Architecture Guide](docs/ARCHITECTURE-BLOG.md)

**Related Ecosystem & Case Studies:** [Lead Qualification & Fail-Closed Email Ops Case Study](https://1235357.github.io/projects/wku-overseas-lead-qualification.html) · [Engineering Note](https://1235357.github.io/agent-delivery-handbook/notes/blog-universal-email-mcp.html) · [Agent Continue Docs](https://spartina-technology.github.io/agent-continue/) · [Spartina Technology Preview](https://spartina-technology.github.io/spartina-tech-preview/) · [Advisor Portfolio](https://1235357.github.io/)

---

## 1. System Overview

Most email integrations force a trade-off between a toy local script and a vendor-locked cloud connector with overly broad write permissions. `universal-email-mcp` separates **client transport**, **policy enforcement**, and **mail transport** into one auditable stack that serves two runtime modes from the same repository:

![Universal Email MCP System Overview](docs/figures/01-system-overview.svg)

*Figure 1 — Dual-mode runtime: zero-port local stdio MCP (`9` tools) and isolated Vercel + Neon serverless engine (`27` tools) sharing `src/core/policy.ts` and `src/providers/imap-smtp/` ([editable `.drawio`](docs/figures/01-system-overview.drawio)).*

### What You Can Do Today

- **Local stdio MCP (`dist/index.js`, 9 tools)**: Zero open ports, local `node:sqlite` / `0600` JSON storage, built-in mock mailboxes for offline testing, and out-of-band CLI approval (`dist/cli/approve.js`).
- **Cloud Email Engine (`api/serverless.cjs`, 27 tools)**: Streamable HTTP `/mcp`, REST `/api/v1/*`, password-protected Web Admin Console (`/console/login`), durable outbox queue, triage/classification, background cron sync, and Neon Postgres persistence.
- **Generic IMAP/SMTP**: TLS-only (`993`/`465`) presets for NetEase Enterprise, Alibaba Enterprise, Tencent Exmail, QQ Mail, 163, 126, and custom servers. Gmail API and Microsoft Graph interfaces are reserved stubs returning `PROVIDER_NOT_IMPLEMENTED`.
- **Verified offline**: `323` Vitest unit and integration tests exercise IMAP/SMTP fakes, policy gates, OAuth 2.1 flows, and Vercel bundle invariants with zero live network access.

---

## 2. Run the Offline Worked Trace (Local Stdio)

**Requirements:** Node.js `>= 22.5.0` (built-in `node:sqlite`) and npm `10+`.

Trace a full `Inbound Inquiry -> Sanitized Read -> Local Draft -> Out-of-Band Approval Token -> Audited Mock Send` cycle without touching a real mailbox:

```bash
git clone https://github.com/Spartina-Technology/universal-email-mcp.git
cd universal-email-mcp
npm ci
npm run build

# Step 1 — Discover the 9 local stdio tools against deterministic mock fixtures
export EMAIL_MCP_CONFIG="$PWD/examples/mock-accounts.json"
export EMAIL_MCP_DATA_DIR="$(mktemp -d)"

npx --yes @modelcontextprotocol/inspector --cli   env EMAIL_MCP_CONFIG="$EMAIL_MCP_CONFIG" EMAIL_MCP_DATA_DIR="$EMAIL_MCP_DATA_DIR"   node dist/index.js --method tools/list

# Step 2 — List configured mock accounts (credentials are never returned)
npx --yes @modelcontextprotocol/inspector --cli   env EMAIL_MCP_CONFIG="$EMAIL_MCP_CONFIG" EMAIL_MCP_DATA_DIR="$EMAIL_MCP_DATA_DIR"   node dist/index.js --method tools/call --tool-name email_list_accounts

# Step 3 — Read an inbound message (HTML sanitized, body labeled untrusted-external)
# and create a local draft (drft_... written with mode 0600 + SHA-256 hash) via your MCP client.

# Step 4 — Human operator mints a single-use approval token outside the agent shell
node dist/cli/approve.js   --account mock-work   --draft drft_0123456789abcdef01234567   --approved-by "Operator"

# Step 5 — Verify all 323 offline tests (mock provider + in-memory IMAP/SMTP fakes)
npm test
```

> **Note for MCP Inspector v2:** Inspector does not forward arbitrary parent environment variables to the stdio child process, so pass `EMAIL_MCP_CONFIG` and `EMAIL_MCP_DATA_DIR` explicitly via `env` as shown above.

### Local MCP Client Configuration (Claude Desktop / Codex / Local Hosts)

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

`EMAIL_ENABLE_SEND` is intentionally `false` by default. The server never auto-loads `.env`; export variables in the launching shell or the client `env` block.

---

## 3. Local Stdio (9 Tools) vs. Cloud HTTP (27 Tools)

Choose the surface that fits your deployment boundary—both enforce the same account isolation, sanitization, and fail-closed sending rules:

| Attribute | Local Stdio Server (`9` Tools) | Cloud Email Engine (`27` Tools) |
| :--- | :--- | :--- |
| **Entrypoint & Transport** | `dist/index.js` — JSON-RPC 2.0 over stdio (zero open ports) | `api/serverless.cjs` — Streamable HTTP `POST /mcp`, REST `/api/v1/*`, Web Console `/console/login` |
| **Authentication** | Local OS process isolation + out-of-band `approve.js` CLI | Static `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>` and OAuth 2.1 (`PKCE S256`, RFC 9728/8414/7591/8707) |
| **Persistence** | Local `node:sqlite` + `0600` JSON draft/approval ledger | Neon Postgres (`EMAIL_ENGINE_DB_URL` prod / `EMAIL_PREVIEW_DB_URL` preview) |
| **Tool Categories** | Account list, folders, list/search/get/thread, local draft, reply draft, approved send | All live mailbox reads + attachments, account health, triage/classification, outbox queue, jobs, audit/send-budget, and daily reports |
| **Background Scheduling** | None (on-demand per MCP call) | GitHub Actions 5-min batch cron (`dispatch`, `sync`, `classify`, `reconcile`, `health`, `report`) + daily digest |
| **Best Fit** | Individual developers, air-gapped evaluation, local IDE agents | Multi-account team ops, ChatGPT Developer Mode, Codex/OpenCode remote MCP |

### Local Stdio Tool Reference (`9` Tools)

| Tool | Behavior & Safety Contract |
| :--- | :--- |
| `email_list_accounts` | Lists configured account IDs, capabilities, verification status, and active send policy. Never returns secrets. |
| `email_list_folders` | Lists selectable IMAP folders for one account. |
| `email_list_messages` | Cursor-paginated message listing (newest first); cursors and message refs are opaque strings. |
| `email_search_messages` | Server-side text search with optional `since` / `before` date bounds and pagination. |
| `email_get_message` | Returns parsed headers, text body, attachment metadata, and optional sanitized HTML. Bodies carry `untrusted-external`. |
| `email_get_thread` | Best-effort reconstruction via `Message-ID`, `In-Reply-To`, and `References` with subject fallback (`complete` is always `false`). |
| `email_create_draft` | Saves a `0600` local draft (`drft_...`) with SHA-256 content hash. Never touches provider outbox or sends. |
| `email_reply` | Builds a reply draft with `Re:`, `In-Reply-To`, and `References` headers. **Never sends.** |
| `email_send_draft` | Sends a local draft only after global + per-account send switches, allowlists, rate/budget checks, and a valid single-use approval token pass. |

All tools accept and return structured JSON with a stable error envelope (`error.code`, `error.message`, `error.retryable`, `error.details`).

---

## 4. Email Lifecycle and Fail-Closed Safety

### Which action did the caller authorize?

The [local server](src/tools/register.ts) registers nine tools. The [HTTP server](src/tools/register-all.ts) combines 12 mailbox tools with [15 engine tools](src/tools/engine-tools.ts). Their send operations differ.

| Operation | Authorization | What success establishes |
| --- | --- | --- |
| Local `email_send_draft` | A single-use approval for the saved draft, plus the applicable send policy. | The [provider returned a receipt](src/tools/handlers.ts). Check `accepted`, `rejected` and `partial` for individual recipients. |
| Cloud `email_send` | The engine verifies an approval token bound to the account, saved draft and content. | The engine queued a job for a worker. |
| Cloud `email_job_create` | An active `auto_send` grant must cover the account, mail type and recipients within its daily cap. | The engine queued an inline job. The worker checks grant coverage again when it claims the job. |

In the [mock HTTP test](test/integration/http-api.test.ts), a confirmation inside the grant’s scope returns HTTP 202 and the job reads `QUEUED`. Changing the recipient to an address outside the scope returns HTTP 403. Neither result confirms delivery. See the [submission checks](src/engine/core.ts), [grant rules](src/engine/grants.ts) and [worker claim](src/engine/jobs.ts).

![Email Lifecycle and Approval Gate](docs/figures/02-email-lifecycle-and-approval-gate.svg)

*Figure 2 shows the draft approval path. A grant-based job follows the separate checks described above. [Edit the diagram](docs/figures/02-email-lifecycle-and-approval-gate.drawio).*

### Pass, Fail-Closed, and Boundary Matrix

| Scenario | Preconditions | Expected Outcome | Mechanism Verified |
| :--- | :--- | :--- | :--- |
| **Local draft approved** | The send switches and recipient policy allow the message. A fresh token matches the draft. | The local server consumes the token before attempting SMTP submission. | The same approval cannot be reused. A lost reply can still leave delivery uncertain. |
| **Local draft sending disabled** | `EMAIL_ENABLE_SEND` is unset or false, or the account has sending disabled. | The local server returns `SEND_DISABLED` before contacting SMTP. | Creating a draft does not enable sending. |
| **Draft Tampered or Replayed (Fail-Closed)** | Draft edited after approval, token expired (`>15m` default / `>1h` max), or token reused. | Refused with `APPROVAL_INVALID`; token ledger stores hashes only (`0600`). | SHA-256 binding prevents silent recipient or body modification. |
| **Authorization Window Expired (Fail-Closed)** | `EMAIL_SEND_AUTHORIZATION_EXPIRES_AT` passed or `EMAIL_SEND_SUBMISSION_LIMIT` reached in current `EMAIL_SEND_WINDOW_KEY`. | Both submission API and background worker refuse (`SEND_AUTHORIZATION_EXPIRED` / budget cap). | Durable DB counter stops runaway retries across serverless instances. |
| **Prompt Injection / SSRF / CRLF (Boundary)** | Malicious HTML/script in body, private/loopback IMAP host, or `\r\n` header injection. | HTML sanitized & tagged `untrusted-external`; private host & CRLF rejected pre-connect. | Model cannot self-mint tokens or pivot into internal networks. |

> **Trust Boundary:** If an autonomous agent can execute arbitrary shell commands in the same OS environment as `dist/cli/approve.js`, treat the local approval boundary as compromised—run `approve.js` in a separate operator terminal outside the agent's shell context. See [`SECURITY.md`](SECURITY.md) for the full threat model.

---

## 5. Cloud Deployment, OAuth 2.1, and Vercel Isolation

![Isolated Vercel Deployment and Auth Boundaries](docs/figures/03-vercel-isolation-and-mcp-modes.svg)

*Figure 3 — Repository-to-project isolation, separate Preview/Production Neon databases, and multi-client authentication boundaries ([editable `.drawio`](docs/figures/03-vercel-isolation-and-mcp-modes.drawio)).*

### Production Endpoints & Multi-Client Auth

This repository deploys exclusively to its dedicated isolated Vercel project (`universal-email-mcp`), completely separate from the corporate website project (`spartina.tech`). See [`docs/ARCHITECTURE_ISOLATION.md`](docs/ARCHITECTURE_ISOLATION.md) for the enforced project-ID guards and boundary unit tests.

| Surface | Endpoint | Authentication |
| :--- | :--- | :--- |
| **Remote Streamable HTTP MCP** | `https://email.spartina.tech/mcp` | `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>` **or** OAuth 2.1 (`PKCE S256`) |
| **REST Control Plane API** | `https://email.spartina.tech/api/v1/*` | `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>` |
| **Operator Admin Console** | `https://email.spartina.tech/console/login` | Owner identity login: username `yingda` + console password (separate from Bearer tokens). Rotate via `scripts/console-admin-reset.mjs`; optional `CONSOLE_TRUSTED_IPS` enables intranet auto-login |
| **Health Probe** | `https://email.spartina.tech/api/v1/health` | Unauthenticated liveness probe |

**Codex (`~/.codex/config.toml`):**

```toml
[mcp_servers.universal-email-engine]
url = "https://email.spartina.tech/mcp"
experimental_use_rmcp_client = true

[mcp_servers.universal-email-engine.http_headers]
Authorization = "Bearer <EMAIL_ENGINE_API_TOKEN>"
```

**OpenCode (`opencode.json`):**

```json
{
  "mcp": {
    "universal-email-engine": {
      "type": "remote",
      "url": "https://email.spartina.tech/mcp",
      "headers": { "Authorization": "Bearer <EMAIL_ENGINE_API_TOKEN>" }
    }
  }
}
```

**ChatGPT Developer Mode (OAuth 2.1):** Exposes RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, RFC 7591 Dynamic Client Registration, mandatory PKCE S256, RFC 8707 audience binding, and rotating refresh tokens. Default OAuth grants are **read-only** (4 scopes); write scopes require explicit owner consent. See [`docs/V050_OAUTH_ARCHITECTURE.md`](docs/V050_OAUTH_ARCHITECTURE.md) and [`docs/CHATGPT_SETUP_CN.md`](docs/CHATGPT_SETUP_CN.md).

---

## 6. Configuration and Provider Presets

Accounts load from `EMAIL_MCP_CONFIG` (default `~/.config/universal-email-mcp/accounts.json`, recommended mode `0600`). Start from [`examples/accounts.example.json`](examples/accounts.example.json):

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

### Key Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `EMAIL_MCP_CONFIG` | `~/.config/universal-email-mcp/accounts.json` | Account registry (`id` matches `^[a-z0-9][a-z0-9_-]{0,63}$`) |
| `EMAIL_MCP_DATA_DIR` | `~/.universal-email-mcp` | Local `0600` drafts & hashed approval ledger |
| `EMAIL_ENABLE_SEND` | `false` | Global send switch (requires per-account `send.enabled=true` too) |
| `EMAIL_RECIPIENT_ALLOWLIST` | unset | Comma-separated exact addresses and/or `@domain` allowlist |
| `EMAIL_SEND_SUBMISSION_LIMIT` | unset | Hard SMTP submission cap per window (durable DB counter, retries included) |
| `EMAIL_SEND_WINDOW_KEY` | unset | Active authorization window key; rotating resets the submission counter |
| `EMAIL_SEND_AUTHORIZATION_EXPIRES_AT` | unset | ISO-8601 expiry; after this timestamp all send paths fail with `SEND_AUTHORIZATION_EXPIRED` |
| `EMAIL_SEND_RATE_LIMIT_PER_MINUTE` | `10` | Per-account send attempts per minute |
| `EMAIL_SEND_MAX_RECIPIENTS` | `20` | Combined recipient limit across To/Cc/Bcc |
| `EMAIL_APPROVAL_TTL_SECONDS` | `900` | Single-use approval token TTL in seconds (max `3600`) |
| `EMAIL_ALLOW_PRIVATE_HOSTS` | `false` | Development-only override for loopback/private IMAP/SMTP hosts |
| `EMAIL_ALLOW_INSECURE_TRANSPORT` | `false` | Development-only cleartext override on loopback hosts |
| `EMAIL_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, or `silent` (always logged to `stderr`) |

### Provider Presets

| Preset | IMAP (TLS) | SMTP (TLS) | Notes |
| :--- | :--- | :--- | :--- |
| `netease-enterprise` | `imap.qiye.163.com:993` | `smtp.qiye.163.com:465` | Documented & live-verified in enterprise engine |
| `alibaba-enterprise` | `imap.qiye.aliyun.com:993` | `smtp.qiye.aliyun.com:465` | Documented preset |
| `tencent-enterprise` | `imap.exmail.qq.com:993` | `smtp.exmail.qq.com:465` | Documented preset |
| `qq` | `imap.qq.com:993` | `smtp.qq.com:465` | Documented preset |
| `netease-163` / `netease-126` | `imap.163.com:993` / `imap.126.com:993` | `smtp.163.com:465` / `smtp.126.com:465` | Documented presets |
| `custom` | Explicit `imap` object | Explicit `smtp` object | TLS enforced by default |
| `mock` (provider) | Local deterministic fixtures | Local mock outbox | Zero network access; used by CI & Inspector |

See [`docs/provider-compatibility.md`](docs/provider-compatibility.md) for provider caveats and verification policy.

---

## 7. CI Workflows & Local Development

| File | Role | Trigger |
| :--- | :--- | :--- |
| `.github/workflows/ci.yml` | Node 22 verify (`npm ci`, `typecheck`, `lint`, `323` Vitest tests, `build`) | `push` / `pull_request` / `workflow_dispatch` |
| `.github/workflows/vercel-deploy-email-engine.yml` | Isolated Vercel deploy (`universal-email-mcp`), `api/serverless.cjs` bundle, deep smoke (`tools/list == 27`) | `pull_request` (Preview `email_engine_preview`) & `workflow_dispatch` (Prod) |
| `.github/workflows/email-engine-scheduler.yml` | 5-minute batch cron (`dispatch`, `sync`, `classify`, `reconcile`, `health`, `report`) | `schedule: */5 * * * *` & `workflow_dispatch` |
| `.github/workflows/email-engine-daily-report.yml` | Daily summary generation (`POST /api/v1/cron/report`) | `schedule: 0 12 * * *` & `workflow_dispatch` |
| `.github/workflows/email-live-acceptance.yml` | Read-only live IMAP & 27-tool MCP acceptance (`scripts/live-acceptance.mjs`) | `workflow_dispatch` |
| `.github/workflows/email-mcp-ops.yml` | Controlled operations runner with ephemeral `CONSOLE_SESSION_SECRET` | `workflow_dispatch` |
| `scripts/render_drawio_svg.py` | Deterministic Sunlit Paper Draw.io XML -> SVG compiler + overlap check | `python scripts/render_drawio_svg.py --check` |

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
python scripts/render_drawio_svg.py --check
```

## License

Apache-2.0. See [`LICENSE`](LICENSE).
