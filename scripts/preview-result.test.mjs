import test from 'node:test';
import assert from 'node:assert/strict';
import { previewResult } from './preview-result.mjs';

const health = 'email_system_health';
const accounts = 'email_accounts_list';
const valid = { database: 'email_engine_preview@local', policy: { global_send_enabled: false } };
const result = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

test('accept isolated preview and empty account list', () => {
  assert.match(previewResult(result(valid), health), /disabled/);
  assert.equal(previewResult(result({ accounts: [] }), accounts), 'accounts: 0');
});
test('reject other databases and missing or ambiguous send settings', () => {
  for (const database of ['email_engine', 'email_engine_preview_copy', null]) {
    assert.throws(() => previewResult(result({ ...valid, database }), health));
  }
  for (const flag of [true, 'false', undefined, 0]) {
    assert.throws(() => previewResult(result({ ...valid, policy: { global_send_enabled: flag } }), health));
  }
});
test('reject tool errors and invalid payloads without logging contents', () => {
  assert.throws(() => previewResult({ ...result(valid), isError: true }, health));
  assert.throws(() => previewResult(result({ accounts: null }), accounts));
  assert.throws(() => previewResult({ content: [{ type: 'text', text: 'private' }] }, accounts),
    { message: 'email_accounts_list returned invalid JSON' });
});
