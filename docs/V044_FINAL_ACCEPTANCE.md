# V0.4.4 Final Acceptance — Authorized Live Sending & End-to-End Closure

Date: 2026-12-06 → 2026-12-07 (UTC) — **FINAL CLOSURE COMPLETE**
Branch: `feat/enterprise-email-engine-v0.2` · PR #3 (kept OPEN, not merged)
Final HEAD: see "Release candidate" at the bottom (closure commit).
Previous baseline: V0.4.3 — 61 PASS / 0 FAIL / 1 SKIP

## A. Deployment Information

| Item | Value |
| --- | --- |
| Production Deployment (final closure, send-disabled) | `dpl_HuT9awmrCPCWUAHTNMP6uBBvX3s2` (READY, 2026-12-07T09:21Z) |
| Production URL | https://spartina-tech.vercel.app |
| MCP URL | https://spartina-tech.vercel.app/mcp |
| REST API | https://spartina-tech.vercel.app/api/v1/* |
| Console | https://spartina-tech.vercel.app/console |
| TEST-02 window deployment | `dpl_6ibjJXaTrVhW78zVjboZPn5AQmZD` (2026-12-07T09:00Z, allowlist, limit=2, expires 10:00Z) |

CI / regression runs: P0 baseline `47659612099` · negatives `47661778158` ·
TEST-01 `47663094353` (+evidence `47663749275`) · TEST-03/04 · P3 `47665404128` ·
P4 `47665904577` · final acceptance regression `47671993322` · closure
Gmail-reply inspection `47784233368` · TEST-02 `47787614519` · closure verify
`47788677106` · final disable `47789050241` · disabled-state verify
`47789752456` (workflow: https://github.com/Yingda-Yu/universal-email-mcp/actions).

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

## F. Closure (2026-12-07) — Gmail delivery confirmed, TEST-02 reply loop REAL TEST PASS

The Owner replied `V044 REPLY CONFIRMED` from the authorized Gmail mailbox to
ALL THREE test messages (2026-12-07T08:47Z) — **actual Gmail delivery of
TEST-01/03/04 is thereby confirmed** (run `47784233368`).

### TEST-02 engine reply — run `47787614519` — ALL PASS

| Step | Evidence |
| --- | --- |
| Owner reply located in live INBOX | `Re: [Universal Email MCP V0.4.4 TEST] 01 — SMTP Delivery (v044-01t2)` from `yu…@gmail.com`, 2026-12-07T08:47:42Z |
| Threading headers | owner Message-ID `<CAHZw4eb4qA=…@mail.gmail.com>`; **In-Reply-To = `<a071cd94-a7fc-4773-c871-ded4a09920af@spartina.tech>`** (our TEST-01), References x1 |
| Reply draft | `drft_242a6e25c6b7614f7e4bdcf4` via `email_mailbox_reply` |
| SMTP submission (4/5) | `job_555589375496b9806f5a4161` SENT, attempts=1, provider Message-ID `<8e1880b7-185b-1775-3ba2-62db8d32b6b0@spartina.tech>` |
| Sent folder | live IMAP record `Re: [Universal Email MCP V0.4.4 TEST] 01 — SMTP Delivery` (09:12:53Z) |
| Neon persistence | owner reply + reply thread stored (sync `fetched=80 stored=4`); store search hits=3 (`47785292514`) |
| Budget | window `v044-run-2` used=1/2 → **cumulative 4/5 submissions** |
| Replay safety | re-dispatch `processed=0`; repeated reads consistent (`47788677106`) |

### Inbound attachment (P2) — BLOCKED (external input)

The Owner's replies did NOT attach `universal-email-mcp-v044-test.txt` back
(`attachments=none` on all three replies). Outbound attachment integrity is
already REAL TEST PASS (SHA256 round trip §B); inbound attachment reading
remains covered by V0.4.3's existing tests and is marked NOT VERIFIED with
live inbound data. No customer attachments were used.

### Final state after closure (run `47789752456`, 2026-12-07T09:25Z)

- `global_send_enabled=false` on `dpl_HuT9awmrCPCWUAHTNMP6uBBvX3s2` (runtime).
- All 5 window envs deleted from Vercel production (DELETE HTTP 200 ×5).
- Real send tool refused with `SEND_DISABLED` (D3 negative test PASS).
- `pendingJobs=0 / deferred=0 / unknown=0`, `sentTotal=4` (= cumulative SMTP
  submissions, ≤5 limit respected; 5th submission never used).
- Live IMAP, 27 MCP tools, Console healthy; scheduler/IMAP sync retained.
- CRM untouched; no new paid resources.

## G. Capability matrix (delta vs V0.4.3)

| Capability | Status |
| --- | --- |
| Real SMTP send (draft → approval → job → worker → NetEase 250) | REAL TEST PASS (x4: 01/03/04 + engine reply) |
| Gmail actual delivery | REAL TEST PASS (Owner replied to all three test mails from Gmail) |
| Reply loop (inbound read → threading → engine reply → Sent) | REAL TEST PASS (In-Reply-To verified both directions) |
| Sent folder live IMAP verification | REAL TEST PASS (x4) |
| Attachment send + MIME + SHA256 round trip (outbound) | REAL TEST PASS |
| Attachment reading from live INBOX (inbound, with owner-attached file) | NOT VERIFIED live (owner did not attach back; BLOCKED-external) |
| Allowlist enforcement at submit AND worker (incl. cc/bcc) | REAL TEST PASS |
| Durable submission budget (retry-counting, concurrency-safe, window reset) | REAL TEST PASS + 277 unit/integration tests |
| Authorization auto-expiry (env-driven, all send paths) | REAL TEST PASS (refused after expiry / removal) |
| Single-use approval (ledger binding + DRAFT_ALREADY_SENT) | REAL TEST PASS |
| Mail status management (read/unread, star/unstar, move+restore, UID refresh) | REAL TEST PASS (test messages only) |
| Independent cron sync/dispatch without agent | REAL TEST PASS |
| Neon persistence of full thread (outbound + inbound + engine reply) | REAL TEST PASS |
| Forward | REAL TEST PASS |
| ChatGPT OAuth connector access | NOT VERIFIED (unchanged from V0.4.3; do not treat as PASS) |

## H. Known limitations

1. SMTP `250 Accepted` is provider acceptance; delivery evidence here is the
   Owner's real Gmail replies (stronger than before).
2. The engine-mode HMAC cannot distinguish WHICH bound field changed after
   minting; any post-mint change yields `signature_mismatch` (semantics
   correct; reason string coarse). Documented in tests.
3. GitHub scheduled workflows are heavily delayed; the ops scripts drive
   `/api/v1/cron/sync` + `/api/v1/cron/dispatch` directly. NetEase SEARCH
   returns empty for multi-key queries — scripts locate messages via live
   mailbox listing (the 200-UID client fallback in the provider remains).
4. One unrelated marketing mail sits in 「已删除」 (not our artifact; untouched).
5. Inbound attachment reading with a live owner-provided file remains the only
   unexercised path (outbound attachment integrity fully verified).

## I. Release candidate

- Closure commits pushed to `feat/enterprise-email-engine-v0.2`; CI green;
  PR #3 MERGEABLE and kept OPEN for Owner approval. Final HEAD is the latest
  commit on the branch (see the CI run in section A / the PR checks).
