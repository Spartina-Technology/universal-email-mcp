# One-click list preferences

This is an opt-in extension to inline, grant-authorized `outreach` jobs. A project is one list. Do not enable it on a shared project that must keep sending order receipts to unsubscribed addresses. Use separate transactional and campaign projects. An opt-out is a project-wide hold, checked both before queueing and before submission. It does not cancel a submission already in progress.

## Modes of operation

- **Header-only outreach mode (default when `EMAIL_UNSUBSCRIBE_ORIGIN` is set):** Single-recipient, inline-grant `outreach` jobs that do not carry `{{unsubscribe_url}}` body markers (for example Dual-MIME or plain-text B2B outreach with reply opt-out copy) automatically bind an opaque 43-character token in `engine_meta` (`list_link:<sha256>`) and emit both RFC 8058 headers (`List-Unsubscribe: <https://.../unsubscribe/<token>>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`) without mutating body bytes. Set `EMAIL_RFC8058_OUTREACH_HEADERS=false` to disable header-only outreach binding while keeping strict marker projects active.
- **Strict body-and-header template mode (`EMAIL_ONE_CLICK_PROJECTS`):** Projects listed in `EMAIL_ONE_CLICK_PROJECTS` additionally require one standalone `{{unsubscribe_url}}` in `text` and one `<a href="{{unsubscribe_url}}">...</a>` anchor in `html` so the body link and RFC 8058 header share the exact per-message opaque token.
- **Transactional isolation:** `transactional`, `reply`, and `manual` messages (including `/api/v1/studio/receipts` order receipts) never mint one-click tokens and never emit `List-Unsubscribe` or `List-Unsubscribe-Post` headers.

## Operator setup

1. Deploy the HTTP/serverless route and worker from the same revision, using the same persistent database. Serve HTTPS directly; no redirect, cookie, login, or tracking hop on `/unsubscribe/<token>`. Redact the entire path after `/unsubscribe/` from proxy and platform logs. Do not paste a live link into tickets or logs.
2. Set `EMAIL_UNSUBSCRIBE_ORIGIN` to the canonical HTTPS origin, e.g. `https://letters.example.org`, with no path, port, credentials, or trailing slash. Add only an isolated test list to `EMAIL_ONE_CLICK_PROJECTS` (comma-separated project IDs, no wildcard). These variables never enable sending, provision a mailbox, issue a grant or raise limits.
3. Keep sender checks, the approved recipient list, suppression rules and a bounded grant in place. Use a single controlled address for an end-to-end test. Pass one standalone `{{unsubscribe_url}}` in text, and one anchor such as `<a href="{{unsubscribe_url}}">Unsubscribe</a>` in HTML. Use a visible opt-out label in both. Do not supply custom headers. CC, BCC, signed drafts, multi-recipient and incomplete templates are refused. The queued template is unchanged.
4. Inspect the *received* original at that controlled mailbox. Both MIME alternatives and the HTTPS List-Unsubscribe value must match. Confirm List-Unsubscribe-Post is `List-Unsubscribe=One-Click` and a passing DKIM signature covers **both** fields. Rendering a message does not prove delivery or DKIM. See [RFC 8058, section 3.1](https://www.rfc-editor.org/rfc/rfc8058.html#section-3.1).
5. GET and HEAD must not alter preferences. Submit one URL-encoded or multipart POST with only `List-Unsubscribe=One-Click`. Repeat it, verify one persisted hold and prove a later job for that list cannot send. Confirm another project is unaffected. Verify opt-out replies, bounced and unknown deliveries separately. Only then consider adding a reviewed production list. A business operator's send permission is not evidence of permission to contact each recipient.

## Sender and queue checks

Deploy suppression-aware workers before granting any list. All active workers and the API must use the same project and origin settings, including during a rollback. The REST and MCP job-create paths support an optional `expected_sender` assertion with `account_id`, `project_id` and `address`. A caller requiring this protection must check support on the actual server and send all three fields. Do not drop the assertion on an error. The option is gated by `EMAIL_SENDER_IDENTITY_BINDING_ENABLED`; it does not select a From address, bypass a hold or grant permission to send.

An unbound project, mismatched account, absent grant or invalid one-click template must be corrected before enqueue. The worker repeats the checks for queued jobs. Permanent template failures (for example `INVALID_ARGUMENT`) and an unavailable link store (`UNSUBSCRIBE_UNAVAILABLE`) are different: neither is an SMTP submission. Inspect the job before any retry. A static contact URL and two header names alone do not implement one-click.

To require a sender even if the caller omits the assertion, set `EMAIL_REQUIRED_PROJECT_SENDERS` to a JSON object such as `{"studio":"partners@example.org","spartina_b2b":"b2b@example.org"}` on the API and **every worker**. Replace the example addresses with verified sender mailboxes. Leave the variable unset for legacy behavior. Invalid JSON or invalid entries hold all engine sends. Unlisted projects keep their existing checks. The caller assertion switch and this operator rule are independent.

Roll out to workers first, with the affected queues paused. Check existing pending jobs and the current registry, provider and grant before resuming. The engine binds new jobs (including approved drafts) and checks the current rule again at dispatch, including for older unbound jobs. A changed rule never rewrites a job's approved identity. This does not provision a mailbox or authorize a campaign.

## Data and rollback

The opaque token has 32 random bytes. The existing engine metadata table stores only a token digest mapped to a project/recipient digest, and a hold keyed by the latter with its first timestamp. Digests are pseudonymous, not anonymous. The same database and stable route must outlive messages and job pruning. Deleting these rows or rotating the host would break old links. No URL is created on an unsupported job. Individual retries may generate more than one valid link to the same hold.

To pause a list, pause its grants or queue first. Removing the project from the allowlist rejects templates with markers, but reverting to an older worker would ignore new holds. Keep the public handler and hold checks online, even with sending paused. Do not blindly replay uncertain SMTP outcomes, remove suppressions, or activate other senders.
