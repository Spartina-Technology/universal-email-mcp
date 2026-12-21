# Development and release requirements

Applies to human contributors and all coding agents.

## Product requirements

1. Provider-agnostic IMAP/SMTP architecture; avoid provider-specific hardcoding. Supported presets include NetEase Enterprise, Alibaba Enterprise, Tencent Exmail, QQ, 163, 126, and custom TLS servers. Gmail API / Microsoft Graph are placeholders until implemented and tested.
2. Maintain **local stdio MCP (9 tools)** and **remote cloud MCP (27 tools)** as distinct supported surfaces. Changes must not silently remove, rename, or broaden tool permissions.
3. Preserve multi-account, multi-business ownership boundaries. Mailbox IDs, historical aliases, messages, jobs, approvals and audit records must survive upgrades.
4. Maintain REST `/api/v1`, remote MCP `/mcp`, console `/console`, OAuth discovery, Neon persistence and scheduler semantics.
5. Treat inbound email content as untrusted. Preserve sanitization, schema validation, approval checks, idempotency and auditability.
6. Default outbound sending to **off**. Require explicit current authorization, account policy, approvals, allowlist, submission budgets and rate limits. Never use another mailbox to bypass a failed policy gate.
7. Provide accurate operational metrics: drafts != queued != SMTP accepted != Sent evidence != delivered; distinguish actual sends, replies, business replies and inquiries.

## Engineering workflow

1. Inspect the current repository state, active incidents and existing PRs. Do not redo merged work or overwrite uncommitted changes.
2. Create a topic branch and focused PR. Keep code changes, tests and docs together; do not force-push `main`.
3. Before coding, state root cause, expected behavior, affected clients, migration risk and rollback.
4. Add regression tests for bugs. Maintain API/schema backwards compatibility or document versioned migration.
5. Run:
   ```bash
   npm ci
   npm run typecheck
   npm run lint
   npm test
   npm run build
   npm run build:serverless
   ```
6. CI test totals vary by commit; report **actual** test counts, never hardcode an old 323/327/336 result as a fresh pass.
7. Validate a real Preview deployment with isolated Neon before production. Include HTTP responses and real MCP client calls.
8. For production releases, verify project-ID and repo guards, domain ownership, scheduler uniqueness and effective send policy; prepare rollback.
9. Provide commit SHA, PR, changed files, test results, deployment IDs, endpoint evidence, limitations and follow-up issues.

## Non-negotiable deployment isolation

- Email repo -> Vercel project `universal-email-mcp` (`prj_CEEs18nyWix8trMipydr4VNDgWmr`) only.
- Corporate website repo -> `spartina-tech` (`prj_GCNesM0ok2XTVSDMdia25YWbtv7q`) only.
- Email domain `email.spartina.tech`; Preview `email-preview.spartina.tech` (isolated).
- Corporate website domains `spartina.tech`, `www.spartina.tech`, `spartina-tech.vercel.app` are forbidden email deployment targets.
- No production SQLite fallback; Production and Preview must use distinct Neon DBs.
- Never create a second production scheduler or silently turn on outbound sending.

## Definition of done

**Code done:** CI and tests pass, reviewed PR, migration/backwards compatibility documented.

**Deployment done:** correct project/commit, real runtime health, Neon connectivity, MCP/OAuth/REST/console validation, domain mapping and rollback verified.

**Business ready:** real account auth/sync, approved send policy, reconciliation, CRM/Forge/Grass handoff and measured provider limits validated. These are separate gates; do not collapse them into one `PASS`.

## Required reporting template

```text
Scope / Owner / Timestamp:
Repo / branch / commit / PR:
Production project ID / deployment ID:
Preview project ID / deployment ID:
Production and Preview DB identity:
HTTP health / MCP initialize / tools/list / read-only tools/call:
Mailbox health / last IMAP sync:
Global/account send switches / approval / provider quota:
Scheduler owner / last successful run:
Domain ownership and corporate website check:
CRM / Forge / Grass integration evidence:
Tests (actual counts) / changed files:
Unresolved blockers / rollback:
```
