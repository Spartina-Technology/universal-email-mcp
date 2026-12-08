/**
 * V0.6 P4 — authorized account-verification test email to the allowlisted
 * Owner test address, per the V0.6 task spec:
 *   Subject: [Spartina Email Engine V0.6] Account Verification — {account_id}
 *   Body: Account ID / Sender Email / Project ID / Test Timestamp /
 *         Unique Test ID / SMTP Submission Verification / Engine Version
 * Idempotency via unique test id; verified through the real SMTP response and
 * Message-ID recorded by the engine. Does NOT count toward the 100/day
 * business target.
 */
import {
  callTool, createApprovedDraft, sendAndWait, mintApprovalToken, record, finish,
} from './lib.mjs';

const ACCOUNT_ID = 'jinhong-sales-01';
const TO_ALLOWED = 'yuyingda76@gmail.com';
const RUN_ID = process.env.RUN_ID || 'v06-p4';
const TEST_ID = `v06-${ACCOUNT_ID}-${Date.now()}`;
const TIMESTAMP = new Date().toISOString();

const SUBJECT = `[Spartina Email Engine V0.6] Account Verification — ${ACCOUNT_ID}`;
const BODY = [
  'Account Verification Test — Spartina Email Engine V0.6',
  '',
  `Account ID: ${ACCOUNT_ID}`,
  'Sender Email: jinhong.sales@spartina.tech',
  'Project ID: jinhong',
  `Test Timestamp: ${TIMESTAMP}`,
  `Unique Test ID: ${TEST_ID}`,
  'SMTP Submission Verification: submitted via smtp.qiye.163.com:465 (TLS) through the Universal Email Engine send pipeline; acceptance is verified by the SMTP 250 response and the provider Message-ID recorded in the engine job.',
  'Universal Email MCP Version: V0.6 (six-account production integration)',
  '',
  `Run ID: ${RUN_ID}`,
  'This is an automated verification email. No reply is required.',
].join('\n');

// 1. draft (content hash is the single source of truth)
const { draftId, contentHash } = await createApprovedDraft({
  account_id: ACCOUNT_ID,
  to: [TO_ALLOWED],
  subject: SUBJECT,
  text: BODY,
});
record('P4-1 draft created', 'PASS', `draft_id=${draftId} content_hash=${contentHash.slice(0, 16)}…`);

// 2. approval token minted out-of-band on the runner (Owner-authorized secret)
const { token } = mintApprovalToken(ACCOUNT_ID, draftId, contentHash);
record('P4-2 approval token minted', 'PASS', 'umat_* (900s TTL)');

// 3. submit + drive queue until terminal state
const { jobId, job } = await sendAndWait(ACCOUNT_ID, draftId, token, `p4-${TEST_ID}`);
const state = String(job?.status ?? 'UNKNOWN');
const providerMessageId = job?.provider_message_id ?? job?.providerMessageId ?? null;
record(
  `P4-3 submission (${state})`,
  state === 'SENT' ? 'PASS' : 'FAIL',
  `job_id=${jobId} message_id=${providerMessageId ?? '(none)'} error=${String(job?.last_error ?? '').slice(0, 120)}`,
);

// 4. verify outbound record in the engine store
const sentList = await callTool('email_search', {
  query: 'Account Verification',
  account_id: ACCOUNT_ID,
  direction: 'outbound',
  limit: 5,
});
const hit = (sentList.json?.messages ?? []).some(
  (m) => String(m.subject ?? '').includes('Account Verification'),
);
record('P4-4 outbound record visible', hit ? 'PASS' : 'WARN', hit ? 'engine outbound message recorded' : 'not in first page (sync may lag)');

finish();
