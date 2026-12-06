# V0.4.4 Final Acceptance — Authorized Live Sending & End-to-End Closure

Date: 2026-12-06 (UTC)
Branch: `feat/enterprise-email-engine-v0.2` · PR #3 (kept OPEN, not merged)
Final HEAD: `e2e8b35a6cf7710a58f9254a8e4a52d5d3e74838`（见 CI/部署记录实时核验）
Previous baseline: V0.4.3 — 61 PASS / 0 FAIL / 1 SKIP

## A. Deployment Information

| Item | Value |
| --- | --- |
| Production Deployment (final, send-disabled) | `dpl_FK6oRrx3cPiLzBaHht2Cti4s7K2k` (READY, 2026-12-06T16:10Z) |
| Production URL | https://spartina-tech.vercel.app |
| MCP URL | https://spartina-tech.vercel.app/mcp |
| REST API | https://spartina-tech.vercel.app/api/v1/* |
| Console | https://spartina-tech.vercel.app/console |
| Test window deployment | `dpl_5pbKpDQg9Ueyri3eW58t6gNLjYjF` (14:29Z, send ON) |
| Test authorization | allowlist `yuyingda76@gmail.com`, submission limit 5, window key `v044-run-47660108000`, auto-expiry `2026-12-06T16:10:00Z` |

CI / regression runs: P0 baseline `47659612099` · negatives `47661778158` ·
TEST-01 `47663094353` (+evidence `47663749275`) · TEST-03/04 · P3 `47665404128` ·
P4 `47665904577` · final acceptance run `47671993322` (workflow URL:
https://github.com/Yingda-Yu/universal-email-mcp/actions).

## B. Real Mail Tests (3/5 SMTP submissions used)

| # | Subject | Job | SMTP result | Message-ID (engine) |
| --- | --- | --- | --- | --- |
| TEST-01 plain | `[Universal Email MCP V0.4.4 TEST] 01 — SMTP Delivery (v044-01t2)` | `job_b2b988edb405114a8a353e4d` (SENT, attempts=1) | 250 accepted | `<a071cd94-a7fc-4773-c871-ded4a09920af@spartina.tech>` |
| TEST-03 forward | `[Universal Email MCP V0.4.4 TEST] 03 — Forward (v044-01t2)` | `job_f2bc0d88304271f842228ed4` (SENT) | 250 accepted | `<c98fabf6-0b72-0eec-b8c1-707760f876b2@spartina.tech>` |
| TEST-04 attachment | `[Universal Email MCP V0.4.4 TEST] 04 — Attachment Integrity (v044-01t2)` | `job_a92f3743d8569a92c998ae74` (SENT) | 250 accepted | `<84627c16-e9c9-0f6f-1e36-c6cf86a2424a@spartina.tech>` |

- All three verified in the LIVE `已发送` folder via IMAP with matching
  RFC `Message-ID` headers (`scripts/v044/sent-evidence.mjs`, run `47665117198`).
- Attachment round-trip: `universal-email-mcp-v044-test.txt` downloaded back
  from the live Sent copy via `email_attachment_get`; SHA256
  `f7f50df4a9faab3e…` **matches** the pre-send original (E5 PASS).
- Budget accounting: `used=3/5` exactly, one `send_submissions` audit row per
  SMTP attempt (P4-5 PASS).
- Gmail-side delivery confirmation and the TEST-02 reply loop require the
  authorized recipient (`yuyingda76@gmail.com`) — see section F.

### Send-boundary negative tests (no mail produced, 0 budget consumed)

Run `47661778158` against the send-ON deployment:

| N | Case | Result |
| --- | --- | --- |
| N1 | Non-allowlisted recipient refused at submit (`RECIPIENT_NOT_ALLOWED`) | PASS |
| N2 | Forged token refused (`APPROVAL_TOKEN_REJECTED:signature_mismatch`) | PASS |
| N3 | Post-mint content change invalidates old token (HMAC binds content hash) | PASS |
| N4 | Recipient swap refused at boundary | PASS |
| N5 | All negatives consumed 0 budget units | PASS |

Post-disable negative (final deployment, run `47671774169`):

- `D3` real send tool call refused with `SEND_DISABLED` before SMTP — PASS.

### Fix shipped during this round (found by the first real send)

The very first TEST-01 attempt FAILED at the worker: engine-mode stateless
HMAC approval tokens were never registered in the approval ledger, so
`consumeByHash` could not find them. Fixed in commit `a9ee7bb` — jobSubmitDraft
atomically binds the verified token hash into the shared DB ledger
(`PRIMARY KEY` conflict ⇒ `already_bound_to_a_job`), the worker falls back to
the DB ledger when its approval backend differs, and the worker marks the
draft sent after a successful SMTP send. Covered by the new integration test
`engine-mode HMAC send (V0.4.4 P1-03)` (277 tests green).

## C. Mailbox restoration (P0)

- The message a V0.4.3 move test left in 「已删除」 (subject 系统退信 /
  "The email is returned", from postmaster@qiye.163.com,
  2026-12-03T18:32:03Z) is **back in INBOX** — verified by
  `scripts/v044/restore-email.mjs` (run `47660108000`, R2 PASS) and re-read.
- No other message was touched. 「已删除」 currently holds one unrelated
  marketing mail (`3 tips for creating great…`) that was never a move-test
  target; left untouched by design (no guessing / no bulk restore).

## D. Persistence & independent operation (P4, run `47665904577`)

- Engine store (Neon) holds each outbound test message exactly once (P4-1..3).
- The three jobs are terminal `SENT` with one submission each (P4-4).
- Budget `used=3/5` (P4-5).
- Independent cron sync ran without the agent (76 messages read, P4-7).
- A replay dispatch is a no-op — `processed=0`, no duplicate sends (P4-8).
- `pendingJobs=0 / deferred=0 / unknown=0` after the window (D4).

## E. Final run state (P5, run `47671774169`)

- `global_send_enabled=false` — production runtime verified.
- `EMAIL_ENABLE_SEND`, `EMAIL_RECIPIENT_ALLOWLIST`, `EMAIL_SEND_SUBMISSION_LIMIT`,
  `EMAIL_SEND_WINDOW_KEY`, `EMAIL_SEND_AUTHORIZATION_EXPIRES_AT` all deleted
  from Vercel production (env-ID based DELETE, HTTP 200 x5).
- Real send tool call refused (`SEND_DISABLED`) — negative test executed.
- Read-only IMAP sync, 27 MCP tools, Console all healthy.
- CRM production untouched; no new paid resources.
- PR #3 kept OPEN awaiting Owner merge approval.
- Scheduler env deletion fix shipped: `delete_env` now resolves Vercel env IDs
  (the previous key-based DELETE silently failed and is covered by unit tests
  of the deploy workflow).

## F. Not yet verified / external input needed

| Item | Status | What is needed |
| --- | --- | --- |
| TEST-01 actual arrival in Gmail | BLOCKED (external) | Owner confirms receipt of subject `… 01 — SMTP Delivery (v044-01t2)` |
| TEST-02 reply loop (inbound read → threading → engine reply) | BLOCKED (external) | Owner replies with body `V044 REPLY CONFIRMED`; then run `email-mcp-ops` with `script=test02-reply.mjs` in a NEW controlled send window (budget remaining: 2 submissions; the previous window auto-expired at 16:10Z and is now refused) |
| Inbound attachment verification (owner attaches the file back) | OPTIONAL (external) | Owner attaches `universal-email-mcp-v044-test.txt` to the reply |

Re-opening the window (Owner-authorized pattern, max 5 total submissions per
window, 60-minute auto-expiry):

```
gh workflow run vercel-deploy-email-engine.yml \
  -R Yingda-Yu/universal-email-mcp --ref feat/enterprise-email-engine-v0.2 \
  -f attach_domain=false -f deploy_preview=false -f enable_production_send=true \
  -f recipient_allowlist=yuyingda76@gmail.com -f send_submission_limit=5 \
  -f send_window_key=v044-run-2 -f send_expires_at=<ISO +60min>
# then: gh workflow run email-mcp-ops.yml -f script=test02-reply.mjs -f run_id=v044-02
# afterwards: re-run the disable deploy (enable_production_send=false)
```

## G. Capability matrix (delta vs V0.4.3)

| Capability | Status |
| --- | --- |
| Real SMTP send (draft → approval → job → worker → NetEase 250) | REAL TEST PASS (x3) |
| Sent folder live IMAP verification | REAL TEST PASS (x3) |
| Attachment send + MIME + SHA256 round trip (outbound) | REAL TEST PASS |
| Reply/forward draft preparation + subject override + approval | REAL TEST PASS (forward); reply draft path prepared, awaiting owner reply |
| Allowlist enforcement at submit AND worker (incl. cc/bcc) | REAL TEST PASS |
| Durable submission budget (retry-counting, concurrency-safe, window reset) | REAL TEST PASS + 277 unit/integration tests |
| Authorization auto-expiry (env-driven, all send paths) | REAL TEST PASS (refused after expiry / removal) |
| Single-use approval (ledger binding + DRAFT_ALREADY_SENT) | REAL TEST PASS |
| Mail status management (read/unread, star/unstar, move+restore, UID refresh) | REAL TEST PASS (test messages only) |
| Independent cron sync/dispatch without agent | REAL TEST PASS |
| Gmail actual delivery + reply threading | BLOCKED (external input) |
| ChatGPT OAuth connector access | NOT VERIFIED (unchanged from V0.4.3; do not treat as PASS) |

## H. Known limitations

1. SMTP `250 Accepted` is provider acceptance, not Gmail inbox delivery —
   delivery evidence requires the Owner's confirmation (section F).
2. The engine-mode HMAC cannot distinguish WHICH bound field changed after
   minting; any post-mint change yields `signature_mismatch` (semantics are
   correct; the reason string is coarse). Documented in tests.
3. GitHub scheduled workflows are heavily delayed; the ops scripts drive
   `/api/v1/cron/dispatch` directly. Scheduler env `EMAIL_ENGINE_BASE_URL`
   still points at the fixed domain.
4. One unrelated marketing mail sits in 「已删除」 (not our artifact; untouched).
