# Agent operating contract — Universal Email MCP

This file is the mandatory entry point for TRAE-CN, Forge, Codex, OpenCode, and other coding/operations agents working in this repository. Read it **before** running commands or changing infrastructure.

## Canonical identity

- Repository: `Spartina-Technology/universal-email-mcp` (historical personal-owner path is not the deployment target).
- Production Vercel project: `universal-email-mcp`, ID `prj_CEEs18nyWix8trMipydr4VNDgWmr`.
- Vercel team: `spartina-tech`, ID `team_rIeXjdcLQam7O8oBPCoPM27g`.
- Corporate website: **different** repository `Spartina-Technology/SpartinaTech`, project `spartina-tech`, ID `prj_GCNesM0ok2XTVSDMdia25YWbtv7q`.
- Email public endpoint: `https://email.spartina.tech/mcp`; REST `https://email.spartina.tech/api/v1`; console `https://email.spartina.tech/console`.
- Preview: `https://email-preview.spartina.tech/mcp` — MUST be a genuinely isolated preview deployment and database, not an alias of production.
- Never bind `spartina.tech`, `www.spartina.tech`, or `spartina-tech.vercel.app` to this project.

## Before every task

1. Read `README.md`, `README.zh-CN.md`, `docs/INTEGRATION_AND_OPERATIONS.md`, `docs/DEVELOPMENT_REQUIREMENTS.md`, and `docs/ARCHITECTURE_ISOLATION.md`.
2. Check current `main`, open PRs, deployment target, and actual service health. Do not treat historical reports or READY status as proof of production health.
3. Verify repository, Vercel team, project ID, branch, and environment before any deployment or domain mutation.
4. Preserve existing mailbox identities, Neon data, OAuth records, message history, idempotency keys, and send approval state.
5. Work on a topic branch and PR. Never overwrite another agent's uncommitted work or force-push `main`.
6. Run `npm ci && npm run typecheck && npm run lint && npm test && npm run build && npm run build:serverless` before requesting merge; document exceptions.
7. For runtime changes, validate real HTTP responses and actual MCP initialize/tools/list/read-only calls; do not call a mock run a production pass.
8. Never enable outbound sending, expand allowlists, increase limits, or replay ambiguous sends without explicit current authorization.

## Production incident / migration rules

- A prior incident placed Email Engine on the corporate website Vercel project. **Do not repeat.**
- A prior new-project deployment failed `BOOTSTRAP_FAILED: unable to open database file`. Diagnose the effective database URL/adapter and encrypted-envelope handling; production must use Neon, not writable SQLite fallback.
- The old public email endpoint may be healthy while still bound to the wrong project. Confirm **both** response content and Vercel domain ownership.
- Production and Preview must not share Neon database, credential set, cron execution, or live sending.
- Before switching domains, capture old/new deployment IDs, DNS/domain ownership, runtime health, OAuth issuer, scheduler owner, and rollback path.
- Keep `global_send_enabled=false` unless the Owner explicitly authorizes a scoped sending window.
- The 53 historical `send_unknown` CRM records are **uncertain**, not permission to resend. Correlate Sent/SMTP receipts, Message-ID, account and time windows first.

## Ownership boundaries

- **Email Agent:** transport, mailbox registry, authentication, Neon, MCP/REST/console, outbox, sync, cron, quota/approval, deployment.
- **Jinhong Agent:** CRM entities, outreach drafts, inquiry classification, business attribution, CRM-side reconciliation.
- **Forge:** orchestration and Evergreen scheduling; cannot create a second production dispatcher.
- **Grass:** consumes structured reports; no direct mailbox sending authority by default.
- **Owner:** authorizes sending policy changes, production-risk changes outside delegated scope, and paid upgrades.

For detailed integration examples, error triage, handoff checklist, and acceptance evidence see `docs/INTEGRATION_AND_OPERATIONS.md`. For coding and release gates see `docs/DEVELOPMENT_REQUIREMENTS.md`.
