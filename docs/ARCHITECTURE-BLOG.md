# Universal Email MCP Architecture: Multi-Workflow GitHub Control Plane, Isolated Vercel Deployments & Zero-Dependency Live Acceptance

> An honest, code-grounded architectural breakdown of [`Spartina-Technology/universal-email-mcp`](https://github.com/Spartina-Technology/universal-email-mcp) as currently checked into `main` — documenting its **6 GitHub Actions CI/deployment/scheduler/ops workflows** (`.github/workflows/*.yml`), its **zero-dependency MCP JSON-RPC acceptance harness** (`scripts/live-acceptance.mjs`), and the exact remote REST & MCP `tools/list` (`27` tools) contracts enforced against Vercel deployments.

![Universal Email MCP Architecture](figures/universal-email-mcp-architecture.svg)

*Figure: Two-panel Kunling-style architecture diagram ([editable `.drawio` source](figures/universal-email-mcp-architecture.drawio)). Left: three operational swimlanes separating GitHub Actions control workflows + live acceptance runners, the deployed Vercel serverless API/MCP runtime (`spartina-tech` / `email.spartina.tech`), and external Neon Postgres + enterprise IMAP/SMTP mailboxes. Right: zoom-in decision gate tracing preview isolation, production send-policy enforcement, and sanitized `scripts/live-acceptance.mjs` checks.*

---

## 1. Repository State on `main` (Verified Scope)

Unlike repositories that store runtime application modules directly on `main`, `.github/workflows/ci.yml` explicitly documents the current boundary on the default branch:

> *"The default branch currently has no application code (it arrives via PR #3); skip verification until `package.json` exists so that workflow-registration PRs can merge cleanly."*

Today, `main` in `universal-email-mcp` is the **operational control plane and external public-internet verification harness** (needed because restricted campus networks cannot connect directly to `*.vercel.app` or `api.vercel.com`):

- **6 GitHub Actions workflows** in `.github/workflows/`:
  - `ci.yml` — Conditional Node 22 build/test/typecheck/lint gate (`hashFiles('package.json') != ''`)
  - `vercel-deploy-email-engine.yml` — Direct Vercel REST API (`POST /v13/deployments`) preview + production deploy pipeline with deep smoke checks
  - `email-engine-scheduler.yml` — 5-minute cron tick (`*/5 * * * *`) driving `dispatch`, `sync`, `classify`, `reconcile`, `health`, `report`
  - `email-engine-daily-report.yml` — Daily UTC 12:00 (20:00 Beijing) cron calling `POST /api/v1/cron/report`
  - `email-live-acceptance.yml` — Manual public-runner read-only IMAP/MCP acceptance workflow
  - `email-mcp-ops.yml` — Controlled closed-loop `workflow_dispatch` operations runner executing `scripts/v044/<script>`
- **1 zero-dependency verification script**: `scripts/live-acceptance.mjs` (bare `node:crypto` + `fetch`, zero `npm install` needed on `main`).

---

## 2. Read the Diagram First (`① → ② → ③ → ④`) & Subsystem Decomposition

1. **`① REST Deploy + Env Sync`**: `.github/workflows/vercel-deploy-email-engine.yml` skips the Vercel CLI (restricted tokens cannot hit `GET /v2/user`) and uploads `package.json`, `vercel.json`, `api/handler.cjs`, and esbuild-bundled `api/serverless.cjs` directly to `POST /v13/deployments` (`framework=null`, region `iad1`).
2. **`② Preview vs. Production Isolation`**: Automatic `pull_request` previews bind strictly to `email_engine_preview` and omit/delete `EMAIL_ENABLE_SEND` and mailbox credentials, whereas manual `production` runs use `email_engine` and explicitly clear or inject bounded send controls (`EMAIL_ENABLE_SEND`, `EMAIL_RECIPIENT_ALLOWLIST`, `EMAIL_SEND_SUBMISSION_LIMIT`, `EMAIL_SEND_WINDOW_KEY`, `EMAIL_SEND_AUTHORIZATION_EXPIRES_AT`).
3. **`③ Cron & Live MCP Verification`**: `email-engine-scheduler.yml` ticks every 5 minutes against 6 authenticated `/api/v1/cron/*` endpoints, while `scripts/live-acceptance.mjs` probes account persistence across serverless instances and validates all **27 MCP tools** over `POST /mcp`.
4. **`④ Closed-Loop Ops & Policy Fail-Closed`** + **Right Gate**: `email-mcp-ops.yml` builds and runs operator scripts (`scripts/v044/<script>`) with a runner-minted `CONSOLE_SESSION_SECRET`, without ever injecting send switches into workflow definitions—all outbound SMTP enforcement lives inside the production runtime + DB.

### System Functional Decomposition (Diagram Nodes 1–6)

| # | Workflow / Script Component | Exact File on `main` | Enforced Protocol / HTTP Contract | Failure Mode Prevented |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Conditional Node 22 CI** | `.github/workflows/ci.yml` | Runs `npm ci`, `typecheck`, `lint`, `test`, `build` on Node 22 only when `package.json` exists (`node:sqlite` + Vitest 5) | Blocking workflow-registration merges on pre-app `main` |
| **2** | **Dual-Env Vercel Deploy** | `.github/workflows/vercel-deploy-email-engine.yml` | `POST /v10/projects/.../env` + `POST /v13/deployments` + `POST /v9/.../domains` (`email.spartina.tech`); deep smoke `tools/list == 27` | Preview leaks to production DB or accidental SMTP sends from PR builds |
| **3** | **5-Minute Cron Scheduler** | `.github/workflows/email-engine-scheduler.yml` | `*/5 * * * *` `Bearer CRON_SECRET` -> `POST /api/v1/cron/{dispatch,sync,classify,reconcile,health,report}` (`300s` timeout, 2 retries) | Vercel Hobby daily-only cron ceiling stalling background mail queues |
| **4** | **Daily Operations Summary** | `.github/workflows/email-engine-daily-report.yml` | `0 12 * * *` -> `POST /api/v1/cron/report` (optional `?force=1`); graceful secret guard skip until provisioned | Missing daily audit digests or noisy failures on unprovisioned forks |
| **5** | **Live MCP Acceptance Probe** | `scripts/live-acceptance.mjs`, `.github/workflows/email-live-acceptance.yml` | Registers/lists `/api/v1/accounts` twice (cross-instance DB persistence), verifies `tools/list === 27` & calls 8 read/health MCP tools | Undetected cold-start state loss, SSE/JSON-RPC regressions, or raw PII log leaks |
| **6** | **Controlled Ops Runner** | `.github/workflows/email-mcp-ops.yml` | `workflow_dispatch` -> `npm ci && npm run build` -> `node scripts/v044/<script>` with sealed `CONSOLE_SESSION_SECRET` | Unbounded outbound test emails bypassing allowlist, budget count, or expiry |

```js
// Observed acceptance & PII sanitization boundary (scripts/live-acceptance.mjs)
// 1. Cross-instance Postgres check: GET /api/v1/accounts (#1) === GET /api/v1/accounts (#2)
// 2. MCP JSON-RPC + SSE read: expected tools.length === 27 (email_accounts_list, email_account_health,
//    email_folders_list, email_mailbox_list, email_mailbox_search, email_mailbox_read, email_mailbox_thread, email_attachment_get)
// 3. Log safety: maskAddress() hides local part beyond 2 chars; bodyFingerprint() emits sha256[:12] + length only.
```

---

## 3. Recompiling the Architecture SVG

```bash
# Deterministically compile docs/figures/universal-email-mcp-architecture.drawio -> .svg
python scripts/render_drawio_svg.py --check
```
