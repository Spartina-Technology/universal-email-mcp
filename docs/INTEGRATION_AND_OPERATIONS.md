# Universal Email MCP — integration and operations handbook

**Audience:** human collaborators, TRAE-CN, Forge, Codex, OpenCode, ChatGPT clients, Jinhong CRM and Grass. This is the operational source of truth for *how to connect and validate*, not a declaration that the current production migration is finished.

## 1. Service map

| Component | Intended address / identity | Responsibility |
|---|---|---|
| Email production | `https://email.spartina.tech` | Cloud email engine, REST, MCP, OAuth, console |
| Remote MCP | `https://email.spartina.tech/mcp` | Streamable HTTP MCP (27-tool cloud surface when healthy) |
| REST | `https://email.spartina.tech/api/v1` | Authenticated programmatic control plane |
| Console | `https://email.spartina.tech/console` | Operator UI |
| Health | `https://email.spartina.tech/api/v1/health` | Liveness; not sufficient alone for readiness |
| Preview | `https://email-preview.spartina.tech/mcp` | Separate preview deployment and Neon preview database |
| Corporate website | `https://spartina.tech`, `https://www.spartina.tech` | **Separate** website project; never Email Engine |
| GitHub | `Spartina-Technology/universal-email-mcp` | Canonical code repository |
| Vercel | `universal-email-mcp`, `prj_CEEs18nyWix8trMipydr4VNDgWmr` | Only approved email deployment target |
| Website Vercel | `spartina-tech`, `prj_GCNesM0ok2XTVSDMdia25YWbtv7q` | Forbidden email deployment target |

**Critical distinction:** URL health, deployment readiness, and Vercel project isolation are three independent acceptance criteria. The email URL may be responding from a legacy shared project. Check actual ownership before claiming migration complete.

## 2. Getting started — local offline mode

Requires Node.js >=22.5 and npm. From repository root:

```bash
npm ci
npm run build
export EMAIL_MCP_CONFIG="$PWD/examples/mock-accounts.json"
export EMAIL_MCP_DATA_DIR="$(mktemp -d)"
export EMAIL_ENABLE_SEND=false
node dist/index.js
```

Local stdio offers **9** tools; the cloud Streamable HTTP service offers **27** when the current deployment supports them. Use MCP Inspector or your client's tool discovery to verify actual tools. See the full command trace in `README.md`.

Local config is not automatically loaded from `.env`. Do not confuse a local mock pass with cloud mailbox authentication.

## 3. Connect an AI agent

### Remote MCP (Codex)

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.universal-email-engine]
url = "https://email.spartina.tech/mcp"

[mcp_servers.universal-email-engine.http_headers]
Authorization = "Bearer <EMAIL_ENGINE_API_TOKEN>"
```

### Remote MCP (OpenCode)

```json
{
  "mcp": {
    "universal-email-engine": {
      "type": "remote",
      "url": "https://email.spartina.tech/mcp",
      "headers": {"Authorization": "Bearer <EMAIL_ENGINE_API_TOKEN>"}
    }
  }
}
```

### Other MCP hosts (Forge, TRAE, ChatGPT)

- Register a **remote Streamable HTTP** server at `https://email.spartina.tech/mcp`.
- Use a supported OAuth 2.1 flow (including PKCE S256) or the explicitly issued Bearer token as supported by the host. OAuth issuer remains `https://email.spartina.tech`.
- Complete a real `initialize`, `tools/list`, and authorized **read-only** `tools/call`. Record client, timestamp, response status and tool count. Do not label a client `REAL CLIENT PASS` unless it actually called the service.
- Do not assume the Vercel deployment token (`VERCEL_TOKEN`) is an Email MCP API token (`EMAIL_ENGINE_API_TOKEN`); they have different purposes.
- Scope mailbox access to the correct business project and account ID. Never allow Jinhong to operate Ailandao's mailbox by default.

### Local stdio for agents without remote MCP support

```json
{
  "mcpServers": {
    "universal-email": {
      "command": "node",
      "args": ["/absolute/path/to/universal-email-mcp/dist/index.js"],
      "env": {
        "EMAIL_MCP_CONFIG": "/absolute/path/to/accounts.json",
        "EMAIL_MCP_DATA_DIR": "/absolute/path/to/data",
        "EMAIL_ENABLE_SEND": "false"
      }
    }
  }
}
```

Do not configure a second local production dispatcher or sender merely because the remote MCP endpoint is unavailable.

## 4. Operational workflow and trust boundaries

```text
Public lead source -> CRM company/contact -> validated draft
-> owner approval and policy checks -> Email MCP outbox
-> provider SMTP receipt / Sent evidence -> IMAP reply sync
-> classification -> CRM inquiry/follow-up -> Forge report -> Grass report
```

- **Email MCP owns** mailbox connections, account registry, outbox, provider receipts, inbound sync, transport-level idempotency, quota and approval enforcement.
- **CRM owns** lead validation, company/contact association, language and inquiry classification, customer suppression, follow-up.
- **Forge owns** orchestration; exactly one active production schedule per job family.
- **Grass owns** report delivery, not transport or business data truth.
- **No silent send:** drafting, approval, queueing, SMTP acceptance, Sent folder evidence, and recipient delivery are different statuses.
- `send_unknown` must stay uncertain until cross-account Sent/SMTP/Message-ID/time-window reconciliation; never bulk resend on inference alone.
- An account's configured 100/day is **not** a verified provider-side sending allowance. Query current policy, usage, error and authorization before any proposed send.
- Historical mapping `jinhong-sales` vs `jinhong-sales-01` represents a legacy alias/duplicate identity; preserve history and use one active sync identity.

## 5. Deployment and configuration

- Production database: existing Neon Postgres via `EMAIL_ENGINE_DB_URL`. Preview database: distinct Neon via `EMAIL_PREVIEW_DB_URL`.
- A configured value may be an encrypted envelope rather than a directly usable `postgresql://` URL. Validate the **effective runtime value and decrypt/adapter contract**, never assume the variable's presence proves connectivity.
- No SQLite fallback for cloud production. Failure to open a local DB file is a **bootstrap failure**, not a reason to create a new database.
- Build from current reviewed branch, verify `api/serverless.cjs` generated by `npm run build:serverless`; the generated file may be gitignored.
- Keep `EMAIL_ENABLE_SEND` and the engine's effective `global_send_enabled` policy separate; verify the actual runtime policy rather than assuming a newly added env var affected an old deployment.
- Production/Preview must have separate databases, credentials, runtime environments, scheduler targets and domain mappings. Do not point `email-preview.spartina.tech` to a production deployment.
- Vercel project-ID guards and website domain protections are mandatory. See `docs/ARCHITECTURE_ISOLATION.md`.
- Secrets belong in Vercel/GitHub secret stores or restricted infrastructure secret files; do not commit credentials or paste secret values into issue bodies.
- No domain cutover before successful staged deployment and rollback readiness. During cutover, prevent double cron/sync/send execution.

## 6. Release acceptance checklist

For every production migration or release, attach evidence for:

1. Git SHA, PR, CI results and exact deployed commit.
2. New Vercel project ID and Production/Preview deployment IDs.
3. Real `/api/v1/health` and `/api/v1/system/health` responses; correct Neon DB identity.
4. MCP `initialize`, `tools/list` (expected 27 cloud tools) and read-only `tools/call` with real auth.
5. OAuth discovery/issuer, REST authorization and console sign-in (authorized test account).
6. Mailbox registry, distinct active mailbox count, project boundaries, SMTP/IMAP verification, last sync checkpoints.
7. Effective sending policy: global switch, account switch, approval requirement, allowlist, budget, provider limit caveats.
8. Production/Preview DB isolation and preview domain pointing to actual Preview deployment.
9. Domain ownership for apex/www/email/email-preview; actual website content and console UI, not just HTTP 200.
10. One active cron/scheduler, no duplicate email sync/send, and rollback plan.
11. CRM/Forge/Grass real-client call evidence separately from fixture or mock tests.
12. Outstanding reconciliation and Owner decisions. **No `FULLY RESTORED` claim if any mandatory gate fails.**

## 7. Failure triage

| Symptom | First checks | Do not do |
|---|---|---|
| `402` / account blocked | Vercel billing/team status, deployment protection, actual HTTP status | Assume a code bug |
| `403` on Vercel project/env/domain | Token scope, team ID, project ownership, GitHub Actions secret target | Create duplicate projects |
| `BUNDLE_LOAD_FAILED` | `npm run build:serverless`, generated bundle, deployment packaging | Mark READY as healthy |
| `BOOTSTRAP_FAILED: unable to open database file` | Effective Neon URL, envelope handling, DB adapter, cloud SQLite fallback | Create a new SQLite file or reset Neon |
| SMTP `ESOCKET` / IMAP unreachable | DNS, TCP 465/587/993, TLS, runner/network egress | Rotate mailbox credentials without evidence |
| OAuth failures | Issuer, audience, client registration, PKCE, deployment domain | Revoke all existing tokens by default |
| `send_unknown` | Sent across all accounts, SMTP receipts, Message-ID, time windows, CRM IDs | Blindly retry or mark sent |
| New deployment replaces website | Project-ID guard, domain aliases, Git integration, rollback | Continue production promotion |

## 8. Downstream handoff format

Every Email Agent handoff to CRM / Forge / Grass should include: `generated_at` (UTC), `source_environment`, `deployment_id`, `mcp_base_url`, `rest_base_url`, `health_status`, `mailbox_count_real`, `mailbox_count_active`, `smtp_status_by_account`, `imap_status_by_account`, `last_sync_by_account`, `global_send_enabled`, `approval_required`, `send_budget_configured`, `send_budget_provider_verified`, `sent_confirmed`, `send_unknown`, `received`, `business_replies`, `inquiries`, `scheduler_owner`, `evidence_links`, `blockers`.

Always label each metric's source (Neon, CRM, provider, fixture) and timestamp. Do not combine Grass local counts with Neon production counts.
