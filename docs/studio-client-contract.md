# Spartina Studio Client Integration Contract (`universal-email-mcp`)

This additive contract aligns **Spartina Studio (`studio.spartina.tech` / `www.spartina.tech`, Track 5)** with the live **Universal Email MCP** service (`https://email.spartina.tech`, `Spartina-Technology/universal-email-mcp`). Zero breaking changes are introduced to existing projects (`jinhong`, `ailandao`).

## 1. Reserved Identity & Daily Budget

| Field | Value |
| --- | --- |
| `project_id` | `spartina-studio` |
| `account_id` | `spartina-studio-01` (pending Owner mailbox provisioning) |
| Sender `From` | `studio@spartina.tech` (no fallback on the scoped route) |
| Replies | Verify the mailbox routing separately. The client cannot set a Reply-To header. |
| Initial transactional budget | At most 50/day via account and grant configuration, not a default or a promise of delivery |
| Acquisition and Club | Outside this API. Do not reuse an order grant for outreach. |

> **Isolation Rule**: Never reuse `jinhong-sales-01..05` or `ailandao-sales-01` for Studio traffic. Register `spartina-studio-01` via `POST /api/v1/accounts` only after Owner provisions the mailbox credentials in `.18` / Vercel.

## 2. Order receipt protocol

The storefront uses only the dedicated server-to-server route `/api/v1/studio/receipts`. Never put an engine-wide bearer in the storefront. The existing general jobs API is unchanged.

1. With a dedicated bearer, GET the route. Require HTTP 200, `sender_identity_binding: 1`, `studio_receipts_v1: 1` and the expected `studio_origin`. These checks do not prove the buyer is eligible or the provider is online.
2. POST one JSON object containing only `key`, `to` (one plain address), `subject`, `text`, and `html`. Both parts include the matching first-party order URL. Use the lowercase SHA-256 hex of UTF-8 JSON.stringify(["studio-order-v1", orderId, assetSha256 or empty string]). Do not derive the key from the recipient, timestamp or random request ID. The engine prefixes this key with `studio-order-` and checks exact content before dispatching a reused job. Another address or body under that key is a conflict, not a resend.
3. Serverless targets only that queued job for immediate dispatch. The daemon leaves delivery to the existing worker. HTTP 202 is not evidence of a send. If the response was lost or the job is pending, GET `/api/v1/studio/receipts/{key}` with the same bearer. This lookup also works during cooldown. Never fetch the shared queue or resend via a different transport.
4. Verify key, job ID and `digest` (SHA-256 hex of UTF-8 JSON.stringify([key, to, subject, text, html])). Only SENT with a provider message ID and timestamp means accepted by the transport. Check the recipient mailbox independently. Unconfirmed status must not prevent the customer from using the original purchase link.

## 3. `mail_type` & Compliance Rules

- **`mail_type: "transactional"`**: exempt from `UNSUBSCRIBE_LINE_REQUIRED`. Use strictly for user-initiated receipts, Club member deliveries, and license links.
- **`mail_type: "outreach"`**: enforced by `assertOutreachUnsubscribe()` (`src/engine/safety.ts`, `UNSUBSCRIBE_LINE_RE`). Missing explicit stop-contact wording returns **`HTTP 400 UNSUBSCRIBE_LINE_REQUIRED`**. Supported markers cover English (`unsubscribe`, `opt-out`, `do not contact`), Spanish (`no recibir más correos`, `dejaremos de contactar`), Portuguese (`não receber mais`, `deixaremos de entrar em contato`), and Chinese (`退订`, `停止接收`).

## 4. Delivery limits

A disabled sender, throttling, unavailable quota, suppression, absent grant or provider error is not a reason to switch mailboxes or raise a shared cap. Honor cooldowns. Review the original job in a trusted operator session. Do not put recipients, signed order URLs, or job payloads in public diagnostics.

## 5. Rollout Checklist (Owner-Gated)

1. Register the reserved mailbox under its project. Confirm provider identity, sending status and budget. Add the project entry to `EMAIL_REQUIRED_PROJECT_SENDERS` without replacing other projects. Enable identity binding on the worker and API. Scope the first transactional grant to one authorized test address and a short window.
2. Generate a fresh dedicated secret through the operator secret store. Configure it as `EMAIL_STUDIO_ORDER_TOKEN` on the engine and `STUDIO_ORDER_MAIL_TOKEN` on the storefront. Both are server-only. Neither the admin key nor a provider password belongs in the client. Leave storefront transport unchanged.
3. Verify the capability and authorize one test receipt from an isolated server process. Check the original job, provider ID, corresponding inbox and order link. Only then set `STUDIO_ORDER_MAIL_TRANSPORT=universal-email-mcp` on the production storefront. This does not enable Club or outreach. Revert to the previously verified transport for **new** orders only; reconcile outstanding receipts before changing grants.
