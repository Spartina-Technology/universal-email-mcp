# Designing a Fail-Closed Email MCP Engine: Dual Runtimes, Out-of-Band Approvals, and Isolated Serverless Ops

This engineering guide walks through the concrete architecture of [`Spartina-Technology/universal-email-mcp`](https://github.com/Spartina-Technology/universal-email-mcp) on `main`, showing how a single TypeScript codebase (`Node >= 22.5`, `323` offline Vitest tests) serves both a **9-tool zero-port local stdio MCP server** and a **27-tool multi-account cloud email engine** on Vercel + Neon Postgres. You will trace an actual email from untrusted inbound HTML to an audited, budget-bounded SMTP submission, and inspect the CI guards that isolate preview environments and keep the corporate website untouchable.

[1. Dual-Runtime Architecture](#1-dual-runtime-architecture) · [2. Worked Lifecycle Trace](#2-worked-trace-inbound-inquiry-to-audited-send) · [3. Vercel & DB Isolation](#3-isolated-vercel-deployments-and-oauth-21) · [4. CI & Cron Control Plane](#4-github-actions-control-plane-and-live-acceptance) · [5. Recompiling Diagrams](#5-recompiling-the-architecture-diagrams)

---

## 1. Dual-Runtime Architecture

AI agents operate in very different trust topologies: a developer inspecting mail from a local IDE wants zero open ports and local files, whereas an operations assistant connected via ChatGPT Developer Mode or Codex needs a reachable HTTPS `/mcp` endpoint, durable multi-account state, and background inbox sync. Rather than maintaining two divergent codebases, `universal-email-mcp` factors security policy and mail transport into shared core modules:

![Universal Email MCP System Overview](figures/01-system-overview.svg)

*Figure 1 — Dual-runtime decomposition ([editable `.drawio`](figures/01-system-overview.drawio)). Both the 9-tool local stdio server (`dist/index.js`) and the 27-tool cloud serverless bundle (`api/serverless.cjs`) funnel outbound actions through `src/core/policy.ts` and `src/providers/imap-smtp/`.*

| Layer | Local Stdio (`9` Tools) | Cloud Engine (`27` Tools) | Shared Invariant |
| :--- | :--- | :--- | :--- |
| **Transport** | `dist/index.js` (JSON-RPC 2.0 over stdio; logs strictly to `stderr`) | `api/serverless.cjs` (Streamable HTTP `POST /mcp`, REST `/api/v1/*`, Web Console) | Strict Zod schemas and opaque cursor/message IDs |
| **State Store** | Built-in `node:sqlite` + `0600` JSON draft/approval ledger | Neon Postgres (`email_engine` prod / `email_engine_preview` PR preview) | Every message reference resolves strictly through its owning `account.id` |
| **Policy Gate** | `EMAIL_ENABLE_SEND` + `account.send.enabled` + allowlist + CLI token | Same dual switches + durable DB submission limit, window key, and expiry timestamp | Sending defaults to `false`; secrets never enter tool output |
| **Mail Provider** | Generic TLS IMAP/SMTP (`imapflow` / `nodemailer`) or deterministic `mock` | Same IMAP/SMTP core + attachment fetch, triage, outbox worker, and health probes | No cleartext on 993/465; SSRF and CRLF blocked pre-socket |

---

## 2. Worked Trace: Inbound Inquiry to Audited Send

Email is one of the highest-risk tool surfaces for an autonomous model because every inbound message is attacker-controlled text sitting directly next to outbound send capabilities. The diagram below traces how `universal-email-mcp` breaks the prompt-injection-to-exfiltration chain into six explicit, inspectable stages:

![Email Lifecycle and Approval Gate](figures/02-email-lifecycle-and-approval-gate.svg)

*Figure 2 — Six-stage lifecycle from sanitized read to burned single-use approval token and TLS 465 delivery ([editable `.drawio`](figures/02-email-lifecycle-and-approval-gate.drawio)).*

### Stage-by-Stage State Walkthrough

1. **Sanitized Inbound Read (`email_get_message` / `email_mailbox_read`)**: The IMAP provider fetches the message over TLS 993, parses MIME parts via `mailparser`, strips executable HTML/scripts, and wraps body content with an explicit `untrusted-external` marker. Message IDs are returned as opaque strings bound to `account.id`.
2. **Thread Reconstruction & Triage (`email_get_thread` / cloud classification)**: `Message-ID`, `In-Reply-To`, and `References` reconstruct thread context honestly (`complete: false` is always surfaced so downstream agents never assume full-archive completeness). In cloud mode, background workers classify priority and intent without triggering outbound actions.
3. **Tamper-Evident Local Draft (`email_create_draft` / `email_reply`)**: The model drafts a reply (`drft_...`). In local mode the draft is written with mode `0600` and hashed with SHA-256 across account, recipients, subject, and body. Neither tool writes to the provider's Sent/Drafts folder or opens an SMTP socket.
4. **Out-of-Band Human Approval (`node dist/cli/approve.js`)**: A human inspects the draft in a separate terminal and mints a single-use approval token (`EMAIL_APPROVAL_TTL_SECONDS`, default `900s`, max `3600s`). Only the token's hash is persisted in `$EMAIL_MCP_DATA_DIR/approvals.json` (`0600`). Because the token is cryptographically bound to the draft SHA-256, editing a single recipient or character invalidates it (`APPROVAL_INVALID`).
5. **SendPolicy Gate Evaluation (`src/core/policy.ts`)**: Before dialing SMTP, `SendPolicy` checks:
   - Global `EMAIL_ENABLE_SEND=true` **and** per-account `send.enabled=true`
   - Recipient membership against `EMAIL_RECIPIENT_ALLOWLIST` and `EMAIL_SEND_MAX_RECIPIENTS`
   - Per-account rate cap (`EMAIL_SEND_RATE_LIMIT_PER_MINUTE`)
   - Cloud durable budget controls: `EMAIL_SEND_SUBMISSION_LIMIT` under `EMAIL_SEND_WINDOW_KEY` and `EMAIL_SEND_AUTHORIZATION_EXPIRES_AT`
6. **Pre-Dial Token Burn & Audited Delivery**: The single-use token is consumed *before* the SMTP socket attempts TLS 465 delivery. If the mail server times out mid-flight, the agent cannot silently replay the same token; an operator must review and re-approve. Logs redact passwords, tokens, and authorization headers before writing to `stderr` or the audit table.

### Contrastive Failure Modes Locked by Tests

| Failure Mode | Trigger | Enforced Rejection |
| :--- | :--- | :--- |
| **Unapproved send attempt** | Missing or reused approval token | `APPROVAL_INVALID` (0 SMTP connections) |
| **Post-approval draft mutation** | Recipient or body changed after `approve.js` | SHA-256 mismatch -> `APPROVAL_INVALID` |
| **Expired authorization window** | Current UTC time > `EMAIL_SEND_AUTHORIZATION_EXPIRES_AT` | `SEND_AUTHORIZATION_EXPIRED` in both API and worker |
| **SSRF / header injection** | Private IP host or `
` in subject/address | Rejected before socket creation unless dev override explicitly set |

---

## 3. Isolated Vercel Deployments and OAuth 2.1

Serverless email infrastructure introduces a second risk class: accidental cross-project deploys (overwriting a corporate marketing site) or PR preview builds inheriting production mailbox credentials and live send switches. `universal-email-mcp` enforces hard structural isolation across build, database, and authentication boundaries:

![Isolated Vercel Deployment and Auth Boundaries](figures/03-vercel-isolation-and-mcp-modes.svg)

*Figure 3 — Isolated Vercel project pipeline, separate Preview/Production Neon databases, and OAuth 2.1 vs. Bearer authentication boundaries ([editable `.drawio`](figures/03-vercel-isolation-and-mcp-modes.drawio)).*

### Three Isolation Guarantees

1. **Repository-to-Project Dual Guard**: `.github/workflows/vercel-deploy-email-engine.yml` verifies both `GITHUB_REPOSITORY` and the dedicated `universal-email-mcp` Vercel project ID/name before uploading the esbuild bundle (`api/serverless.cjs` + `vercel.json` `includeFiles`). Unit tests (`test/unit/deploy-workflow.test.ts` and `test/unit/vercel-serverless-bundle.test.ts`) lock this boundary in CI so the corporate website project (`spartina.tech`) can never be targeted by Email Engine deployments.
2. **Zero-Credential Preview Isolation**: Every `pull_request` deploys automatically to an isolated Preview environment wired strictly to `EMAIL_PREVIEW_DB_URL` (`email_engine_preview`), with `EMAIL_ENABLE_SEND` and live mailbox secrets explicitly omitted/removed. Production (`main` / `workflow_dispatch`) binds to `EMAIL_ENGINE_DB_URL` (`email_engine`) and `email.spartina.tech`, while keeping `EMAIL_ENABLE_SEND=false` unless an operator explicitly dispatches a bounded send window.
3. **Least-Privilege Multi-Client Auth**:
   - **Static Bearer (`Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>`)** serves Codex, OpenCode, TRAE-CN, and internal automation scripts.
   - **OAuth 2.1 (`docs/V050_OAUTH_ARCHITECTURE.md`)** serves ChatGPT Developer Mode with RFC 9728 Protected Resource Metadata, RFC 8414 AS Metadata, RFC 7591 Dynamic Client Registration, mandatory PKCE S256, RFC 8707 audience binding, and refresh-token rotation. Default grants are strictly **read-only** (4 scopes); write scopes require explicit owner consent on the authorization page.

---

## 4. GitHub Actions Control Plane and Live Acceptance

Because Vercel Hobby cron schedules run at most once daily and restricted networks cannot always reach `*.vercel.app` directly, the repository pairs the serverless engine with six GitHub Actions workflows:

| Workflow / Script | Role & Contract | Failure Mode Prevented |
| :--- | :--- | :--- |
| `.github/workflows/ci.yml` | Runs `npm ci`, `typecheck`, `lint`, `323` Vitest tests (`node:sqlite`), and `build` on Node 22. | Merging broken TypeScript, policy regressions, or bundle drift. |
| `.github/workflows/vercel-deploy-email-engine.yml` | Builds `api/serverless.cjs`, deploys directly via Vercel REST API, and runs deep smoke (`boot -> health -> system -> MCP initialize + 27 tools`). | Silent cold-start crashes or missing MCP tool registrations. |
| `.github/workflows/email-engine-scheduler.yml` | 5-minute cron (`*/5 * * * *`) invoking `/api/v1/cron/{dispatch,sync,classify,reconcile,health,report}` with `CRON_SECRET`. | Stalled inbox sync or outbox reconciliation under serverless cron limits. |
| `.github/workflows/email-engine-daily-report.yml` | Daily UTC 12:00 digest via `POST /api/v1/cron/report`. | Missing operational summaries without failing unprovisioned forks. |
| `.github/workflows/email-live-acceptance.yml` + `scripts/live-acceptance.mjs` | Zero-dependency Node probe verifying cross-instance Postgres persistence (`/api/v1/accounts` twice) and `tools/list === 27` over `POST /mcp`. | Cold-start state loss or PII leakage (`maskAddress()` + SHA-256 `bodyFingerprint()`). |
| `.github/workflows/email-mcp-ops.yml` | Manual `workflow_dispatch` ops runner with ephemeral `CONSOLE_SESSION_SECRET`. | Hardcoded admin secrets or unbounded outbound test runs. |

---

## 5. Recompiling the Architecture Diagrams

All three Sunlit Paper figures in `docs/figures/` are compiled deterministically from editable `.drawio` XML sources using zero third-party Python packages:

```bash
# Recompile .drawio -> .svg and verify zero node overlaps, text overflows, or stale SVGs
python scripts/render_drawio_svg.py --check
```

Edit any `.drawio` file in `docs/figures/` with [draw.io](https://app.diagrams.net/) or XML tooling, re-run `python scripts/render_drawio_svg.py --check`, and commit both the `.drawio` source and compiled `.svg` together.
