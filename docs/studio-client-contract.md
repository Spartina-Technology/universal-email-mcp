# Spartina Studio Client Integration Contract (`universal-email-mcp`)

This additive contract aligns **Spartina Studio (`studio.spartina.tech` / `www.spartina.tech`, Track 5)** with the live **Universal Email MCP** service (`https://email.spartina.tech`, `Spartina-Technology/universal-email-mcp`, `main @ 89eb462`). Zero breaking changes are introduced to existing projects (`jinhong`, `ailandao`).

## 1. Reserved Identity & Daily Budget

| Field | Value |
| --- | --- |
| `project_id` | `spartina-studio` |
| `account_id` | `spartina-studio-01` (pending Owner mailbox provisioning) |
| Sender `From` | `studio@spartina.tech` (fallback `hello@spartina.tech`) |
| `Reply-To` | `yingda.yu@spartina.tech` |
| Transactional cap (`mail_type: "transactional"`) | **50/day** initial (order receipts, `$2/mo` & `$12/yr` Club drops/confirmations, 4K download links, copyright certs) |
| Outreach cap (`mail_type: "outreach"`) | **40/day** initial (Forge Acquisition Engine V5.0 creator/curator promo collaborations; `DRAFT_ONLY` until Owner approves live send) |
| Combined cap | **≤ 90/day** (leaves headroom inside the shared `@spartina.tech` domain daily bucket alongside JinHong's `500/day`) |

> **Isolation Rule**: Never reuse `jinhong-sales-01..05` or `ailandao-sales-01` for Studio traffic. Register `spartina-studio-01` via `POST /api/v1/accounts` only after Owner provisions the mailbox credentials in `.18` / Vercel.

## 2. Fast, Idempotent Send Flow

1. **Capability probe**: `GET /api/v1/system/capabilities` — require `sender_identity_binding === 1` before sending.
2. **Enqueue**: `POST /api/v1/jobs` with `Authorization: Bearer <EMAIL_MCP_TOKEN>`:
   ```json
   {
     "account_id": "spartina-studio-01",
     "project_id": "spartina-studio",
     "mail_type": "transactional",
     "subject": "...",
     "to": ["recipient@example.com"],
     "text": "...",
     "html": "...",
     "idempotency_key": "studio-order-<orderId>",
     "expected_sender": {
       "account_id": "spartina-studio-01",
       "project_id": "spartina-studio",
       "address": "studio@spartina.tech"
     },
     "created_by": "spartina-studio"
   }
   ```
   Confirm `job.payload.expected_sender` matches before treating the enqueue as accepted.
3. **Immediate single-job dispatch**: immediately call `POST /api/v1/jobs/{job_id}/dispatch` (`~1.3s` typical settlement to `SENT`, no cron wait).
4. **Read-only reconciliation**: if status is `QUEUED`, `DEFERRED`, or times out, poll `GET /api/v1/jobs/{job_id}` read-only. Never re-POST a duplicate job with a new `idempotency_key`.

## 3. `mail_type` & Compliance Rules

- **`mail_type: "transactional"`**: exempt from `UNSUBSCRIBE_LINE_REQUIRED`. Use strictly for user-initiated receipts, Club member deliveries, and license links.
- **`mail_type: "outreach"`**: enforced by `assertOutreachUnsubscribe()` (`src/engine/safety.ts`, `UNSUBSCRIBE_LINE_RE`). Missing explicit stop-contact wording returns **`HTTP 400 UNSUBSCRIBE_LINE_REQUIRED`**. Supported markers cover English (`unsubscribe`, `opt-out`, `do not contact`), Spanish (`no recibir más correos`, `dejaremos de contactar`), Portuguese (`não receber mais`, `deixaremos de entrar em contato`), and Chinese (`退订`, `停止接收`).

## 4. `qiye.163.com` Deliverability & Cooldown Handling

Operational evidence from `2026-12-24` live sends (`jinhong-sales-01..05`):

1. **Multi-variant copy rotation**: sending 18+ identical bodies inside 15 minutes triggered NetEase `550 5.7.0 DT:SPM` across 4 distinct mailboxes (`pt` `follow_up` `v1.0-seq1`: `18 sent / 4 DT:SPM`, while `en` `19/0` and `es` `61/0` had `0%` rejections). Rotate **≥ 4 distinct subject/body variants** per segment/locale in `Forge Studio Autopilot MCP V5.0`.
2. **Per-account `ACCOUNT_COOLDOWN` (`DEFERRED`)**: on `550 DT:SPM` or repeated failures, the engine puts only that `account_id` into a 60-minute cooldown and returns `status: "DEFERRED"`, `error_code: "ACCOUNT_COOLDOWN"`, with `next_attempt_at`. Callers must isolate the cooling `account_id` rather than retrying in a tight loop or classifying `DEFERRED` as a lost send.
3. **Shared-domain daily bucket**: `worker.ts` tracks both per-account daily limits and the shared `@spartina.tech` domain daily bucket. Keep Studio `≤ 90/day` combined until Owner approves expanding domain capacity.

## 5. Rollout Checklist (Owner-Gated)

1. Provision `studio@spartina.tech` (or `hello@spartina.tech`) IMAP/SMTP credentials and register `spartina-studio-01` via `POST /api/v1/accounts` (keep credentials out of git/logs).
2. Configure `EMAIL_MCP_BASE_URL=https://email.spartina.tech`, `EMAIL_MCP_TOKEN`, `EMAIL_MCP_ACCOUNT_ID=spartina-studio-01`, `EMAIL_MCP_PROJECT_ID=spartina-studio` on Studio while preserving `STUDIO_SMTP_*` fallback during cutover.
3. Run 1 `transactional` smoke send (receipt/Club test to Owner mailbox) and verify `SENT` + `provider_message_id` before enabling live traffic; keep `outreach` in `DRAFT_ONLY` until Owner approves the batch.
