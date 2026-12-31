# universal-email-mcp

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server for searching mailboxes, reconstructing threads, and staging replies across a shared TypeScript core (Node.js `>= 22.5.0`). Sending is disabled by default: local stdio drafts require an out-of-band single-use SHA-256 approval token, while the isolated cloud engine enforces `sending_enabled` account gates, scoped `auto_send` grants, rolling 7-day weekly caps, RFC 8058 one-click unsubscribe headers on outreach mail, and tiered provider cooldowns.

[Overview](#1-system-overview) · [Local Quickstart](#2-run-the-offline-worked-trace-local-stdio) · [9 vs 27 Tools](#3-local-stdio-9-tools-vs-cloud-http-27-tools) · [Approval & RFC 8058 Safety](#4-email-lifecycle-rfc-8058-and-fail-closed-safety) · [Cloud & Vercel Isolation](#5-cloud-deployment-oauth-21-and-vercel-isolation) · [Providers & Env](#6-configuration-and-provider-presets) · [中文文档](README.zh-CN.md) · [Architecture Guide](docs/ARCHITECTURE-BLOG.md) · [One-Click Unsubscribe](docs/ONE_CLICK_UNSUBSCRIBE.md)

**Related:** [Sales Lead Review | University–Industry Prototype Case](https://1235357.github.io/projects/wku-overseas-lead-qualification.html) · [Engineering Note](https://1235357.github.io/agent-delivery-handbook/notes/blog-universal-email-mcp.html) · [Agent Continue Docs](https://spartina-technology.github.io/agent-continue/) · [Spartina Preview](https://spartina-technology.github.io/spartina-tech-preview/) · [Portfolio](https://1235357.github.io/)

## 1. System Overview

`universal-email-mcp` separates client transport, policy enforcement (`src/core/policy.ts`), and TLS IMAP/SMTP adapters (`src/providers/imap-smtp/`) across two runtime modes from one repository:

![Universal Email MCP System Overview](docs/figures/01-system-overview.svg)

*Figure 1: Zero-port local stdio MCP (`9` tools) and isolated Vercel + Neon cloud engine (`27` tools) sharing one policy and IMAP/SMTP core ([editable `.drawio`](docs/figures/01-system-overview.drawio)).*

- **Local stdio MCP (`dist/index.js`, `9` tools):** Zero open ports, local `node:sqlite` + `0600` JSON draft ledger, deterministic mock mailboxes, and out-of-band CLI approval (`dist/cli/approve.js`).
- **Cloud Email Engine (`api/serverless.cjs`, `27` tools):** Streamable HTTP `POST /mcp`, REST `/api/v1/*`, operator Web Console (`/console/login`), Neon Postgres persistence, durable outbox queue, and 5-minute GitHub Actions batch workers.
- **RFC 8058 outreach unsubscribe & receipt isolation (`d0675a0`):** Single-recipient inline-grant `outreach` mail automatically binds an opaque token and emits `List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers when `EMAIL_UNSUBSCRIBE_ORIGIN` is set (plus strict body+header template validation for `EMAIL_ONE_CLICK_PROJECTS`). Transactional, reply, and manual mail (including `/api/v1/studio/receipts`) never mint one-click tokens or headers ([`docs/ONE_CLICK_UNSUBSCRIBE.md`](docs/ONE_CLICK_UNSUBSCRIBE.md)).
- **IMAP recovery & weekly quota telemetry (`430848c`):** Successful IMAP sync clears resolved IMAP-only `last_error` without masking active SMTP faults, refreshes `EngineCore.accountHealth`, and exposes `sent_week`, `weekly_limit`, and `weekly_quota_remaining` in `email_daily_report`.
- **Outbound reputation guards (`src/engine/`):** Fail-closed `sending_enabled` account gate on insert, rolling 7-day weekly cap cooldown (`WEEKLY_SEND_CAP_REACHED`), tiered `DT:SPM` / `SFQ` provider breather cooldowns, minimum-sample bounce guard, and quoted-footer auto-reply filtering.
- **Offline test suite:** `480` Vitest unit and integration tests across `51` test suites run completely offline against IMAP/SMTP fakes and policy fixtures.

## 2. Run the Offline Worked Trace (Local Stdio)

Requires Node.js `>= 22.5.0` (built-in `node:sqlite`) and npm `10+`:

```bash
git clone https://github.com/Spartina-Technology/universal-email-mcp.git
cd universal-email-mcp
npm ci && npm run build

export EMAIL_MCP_CONFIG="$PWD/examples/mock-accounts.json"
export EMAIL_MCP_DATA_DIR="$(mktemp -d)"

# 1. Inspect the 9 local stdio tools and list mock accounts (secrets never returned)
npx --yes @modelcontextprotocol/inspector --cli \
  env EMAIL_MCP_CONFIG="$EMAIL_MCP_CONFIG" EMAIL_MCP_DATA_DIR="$EMAIL_MCP_DATA_DIR" \
  node dist/index.js --method tools/list

npx --yes @modelcontextprotocol/inspector --cli \
  env EMAIL_MCP_CONFIG="$EMAIL_MCP_CONFIG" EMAIL_MCP_DATA_DIR="$EMAIL_MCP_DATA_DIR" \
  node dist/index.js --method tools/call --tool-name email_list_accounts

# 2. Mint a single-use approval token in a separate operator terminal for a 0600 draft
node dist/cli/approve.js --account mock-work --draft drft_0123456789abcdef01234567 --approved-by "Operator"

# 3. Run the full offline test suite and SVG geometry check
npm test
python scripts/render_drawio_svg.py --check
```

### Local MCP Client Configuration (Claude Desktop / Codex / Local Hosts)

```json
{
  "mcpServers": {
    "universal-email": {
      "command": "node",
      "args": ["/absolute/path/to/universal-email-mcp/dist/index.js"],
      "env": {
        "EMAIL_MCP_CONFIG": "./examples/mock-accounts.json",
        "EMAIL_MCP_DATA_DIR": "./.universal-email-mcp-data",
        "EMAIL_ENABLE_SEND": "false"
      }
    }
  }
}
```

## 3. Local Stdio (`9` Tools) vs. Cloud HTTP (`27` Tools)

| Attribute | Local Stdio Server (`9` Tools) | Cloud Email Engine (`27` Tools) |
| :--- | :--- | :--- |
| **Entrypoint** | `dist/index.js` (JSON-RPC 2.0 over stdio, `0` open ports) | `api/serverless.cjs` (`POST /mcp`, REST `/api/v1/*`, `/console/login`) |
| **Authentication** | OS process boundary + out-of-band `approve.js` token | Bearer `EMAIL_ENGINE_API_TOKEN` or OAuth 2.1 (`PKCE S256`) |
| **Persistence** | Local `node:sqlite` + `0600` hashed approval ledger | Neon Postgres (`EMAIL_ENGINE_DB_URL` prod / `EMAIL_PREVIEW_DB_URL` preview) |
| **Tools** | `email_list_accounts`, `email_list_folders`, `email_list_messages`, `email_search_messages`, `email_get_message`, `email_get_thread`, `email_create_draft`, `email_reply`, `email_send_draft` | `12` mailbox tools (incl. attachments & health) + `15` engine tools (triage, outbox jobs, scoped grants, send-budget/weekly caps, daily reports) |

## 4. Email Lifecycle, RFC 8058, and Fail-Closed Safety

| Send Path | Required Authorization | What HTTP / Tool Success Establishes |
| :--- | :--- | :--- |
| Local `email_send_draft` | Single-use SHA-256 token matching account + draft bytes + active send switches | Provider returned an SMTP submission receipt (`accepted` / `rejected` / `partial`) |
| Cloud `email_send` | Engine-verified approval token bound to account + saved draft SHA-256 | Job queued (`HTTP 202`) for background worker claim |
| Cloud `email_job_create` | Active `auto_send` grant covering account, mail type, recipients, daily cap, and rolling 7d cap | Inline job queued; worker re-verifies grant, `sending_enabled`, opt-out holds, and cooldowns on claim |

![Email Lifecycle and Approval Gate](docs/figures/02-email-lifecycle-and-approval-gate.svg)

*Figure 2: Draft approval and token-burn path ([editable `.drawio`](docs/figures/02-email-lifecycle-and-approval-gate.drawio)).*

- **Tamper or replay (`APPROVAL_INVALID`):** Editing a draft after approval changes its SHA-256 hash; tokens expire (`15m` default, `1h` max) and burn before SMTP dials.
- **RFC 8058 one-click opt-out & receipt isolation:** Header-only outreach binding runs by default when `EMAIL_UNSUBSCRIBE_ORIGIN` is configured (disable via `EMAIL_RFC8058_OUTREACH_HEADERS=false`). GET/HEAD on `/unsubscribe/<token>` never mutates preferences; POST `List-Unsubscribe=One-Click` records a project-scoped hold checked before queueing and dispatch without touching sibling projects or transactional order receipts.
- **IMAP recovery & quota protection:** Account inserts with `sending_enabled=false` stay locked; resolved IMAP sync errors clear cleanly on recovery while preserving active SMTP errors; rolling 7-day counts report `sent_week` / `weekly_limit` / `weekly_quota_remaining` alongside `DT:SPM` / `SFQ` breather backoffs and minimum-sample bounce halts.
- **Untrusted mail & SSRF/CRLF defense:** Inbound HTML is stripped and tagged `untrusted-external` (including quoted-footer auto-reply detection); private/loopback IMAP hosts and `\r\n` header injections fail closed pre-socket. Run `approve.js` in a separate operator terminal outside any autonomous agent shell (`SECURITY.md`).

## 5. Cloud Deployment, OAuth 2.1, and Vercel Isolation

![Isolated Vercel Deployment and Auth Boundaries](docs/figures/03-vercel-isolation-and-mcp-modes.svg)

*Figure 3: Dedicated `universal-email-mcp` Vercel boundary, Preview vs. Production Neon isolation, and OAuth 2.1 / Bearer auth ([editable `.drawio`](docs/figures/03-vercel-isolation-and-mcp-modes.drawio)).*

| Surface | Endpoint | Authentication |
| :--- | :--- | :--- |
| **Streamable HTTP MCP** | `https://email.spartina.tech/mcp` | `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>` or OAuth 2.1 (`PKCE S256`) |
| **REST Control Plane** | `https://email.spartina.tech/api/v1/*` | `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>` |
| **Operator Console** | `https://email.spartina.tech/console/login` | Configured operator credentials (rotatable via `scripts/console-admin-reset.mjs`, separate from API tokens) |

## 6. Configuration and Provider Presets

TLS-only (`993` IMAP / `465` SMTP) presets ship for `netease-enterprise`, `alibaba-enterprise`, `tencent-enterprise`, `qq`, `netease-163`, `netease-126`, `custom`, and offline `mock` (`docs/provider-compatibility.md`). Gmail API and Microsoft Graph interfaces remain explicit `PROVIDER_NOT_IMPLEMENTED` stubs.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `EMAIL_MCP_CONFIG` / `EMAIL_MCP_DATA_DIR` | `~/.config/...` / `~/.universal-email-mcp` | Account JSON registry (`passwordEnv` references env var names) & `0600` local ledger |
| `EMAIL_ENABLE_SEND` | `false` | Global send switch (must pair with per-account `send.enabled: true`) |
| `EMAIL_RECIPIENT_ALLOWLIST` | unset | Comma-separated exact recipient addresses or `@domain` allowlist |
| `EMAIL_UNSUBSCRIBE_ORIGIN` / `EMAIL_RFC8058_OUTREACH_HEADERS` | unset / `true` | Canonical HTTPS origin for RFC 8058 outreach headers (`EMAIL_ONE_CLICK_PROJECTS` adds strict body+header template validation) |
| `EMAIL_SEND_SUBMISSION_LIMIT` / `EMAIL_SEND_WINDOW_KEY` | unset | Durable submission cap and rotating authorization window key |
| `EMAIL_SEND_AUTHORIZATION_EXPIRES_AT` | unset | Hard ISO-8601 cutoff (`SEND_AUTHORIZATION_EXPIRED` once passed) |
| `EMAIL_SEND_RATE_LIMIT_PER_MINUTE` / `EMAIL_APPROVAL_TTL_SECONDS` | `10` / `900` | Per-account minute throttle and single-use approval TTL (`<= 3600s`) |

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

Licensed under [Apache-2.0](LICENSE).
