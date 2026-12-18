#!/usr/bin/env node
/**
 * Console password reset — Owner-run entry point.
 *
 * Purpose: the Owner (yingda) sets the admin console password themselves.
 * The Agent never generates or learns this password. The value is stored as
 * the encrypted GitHub Secret CONSOLE_PASSWORD (which the production deploy
 * workflow syncs to Vercel), so future deploys keep it consistent.
 *
 * Usage (from a trusted terminal, password never lands in shell history):
 *
 *   read -rs CONSOLE_NEW_PASSWORD && export CONSOLE_NEW_PASSWORD \
 *     && node scripts/console-admin-reset.mjs
 *
 * Optional flags:
 *   --no-deploy   only update the secret; skip triggering the deploy
 *   --skip-verify only update + deploy; skip the post-deploy login check
 *
 * The script prints a SHA-256 fingerprint of the password (first 12 hex
 * chars) — never the password itself.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const REPO = 'Spartina-Technology/universal-email-mcp';
const PROJECT_ID = 'prj_CEEs18nyWix8trMipydr4VNDgWmr';
const TEAM_ID = 'team_rIeXjdcLQam7O8oBPCoPM27g';
const BASE_URL = process.env.EMAIL_MCP_URL ?? 'https://email.spartina.tech';
const USERNAME = process.env.CONSOLE_USERNAME ?? 'yingda';

function fail(message, code = 1) {
  console.error(`ERROR: ${message}`);
  process.exit(code);
}

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: opts.pipe ? ['ignore', 'pipe', 'pipe'] : 'inherit', ...opts }).trim();
}

// ---------------------------------------------------------------- password
const skipDeploy = process.argv.includes('--no-deploy');
const skipVerify = process.argv.includes('--skip-verify');
const password = process.env.CONSOLE_NEW_PASSWORD ?? '';
if (password.length === 0) {
  fail('CONSOLE_NEW_PASSWORD is empty. Run: read -rs CONSOLE_NEW_PASSWORD && export CONSOLE_NEW_PASSWORD && node scripts/console-admin-reset.mjs');
}
const problems = [];
if (password.length < 12) problems.push('length must be at least 12 characters');
if (!/[A-Za-z]/.test(password)) problems.push('must contain a letter');
if (!/\d/.test(password)) problems.push('must contain a digit');
if (password.toLowerCase() === USERNAME.toLowerCase()) problems.push('must not equal the username');
if (/^(?:password|passw0rd|123456|qwerty|admin|yingda|spartina|jinhong)/i.test(password)) problems.push('must not start with a trivial word');
if (problems.length > 0) fail(`password rejected: ${problems.join('; ')}`);
const fingerprint = createHash('sha256').update(password).digest('hex').slice(0, 12);
console.log(`password accepted (sha256:${fingerprint}…, printed fingerprint only)`);

// ---------------------------------------------------------------- gh secret
try {
  sh('gh', ['secret', 'set', 'CONSOLE_PASSWORD', '--repo', REPO, '--body', password]);
  console.log(`GitHub Secret CONSOLE_PASSWORD updated (${REPO})`);
} catch (error) {
  fail(`gh secret set failed: ${error.message.slice(0, 300)}`);
}
try {
  sh('gh', ['secret', 'set', 'CONSOLE_USERNAME', '--repo', REPO, '--body', USERNAME]);
  console.log(`GitHub Secret CONSOLE_USERNAME set to "${USERNAME}"`);
} catch (error) {
  console.warn(`WARN: could not set CONSOLE_USERNAME secret (${error.message.slice(0, 200)}); code default "${USERNAME}" still applies`);
}

// ---------------------------------------------------------------- vercel env (username, idempotent)
let vercelToken = process.env.VERCEL_TOKEN ?? '';
if (vercelToken.length === 0) {
  for (const path of ['/data/yingda/infrastructure/secrets/vercel/universal-email-mcp.env']) {
    if (existsSync(path)) {
      const line = readFileSync(path, 'utf8').split(/\r?\n/).find((l) => l.startsWith('VERCEL_TOKEN='));
      if (line !== undefined) vercelToken = line.slice('VERCEL_TOKEN='.length).trim();
    }
  }
}
async function vercelApi(path, method = 'GET', body = undefined) {
  const response = await fetch(`https://api.vercel.com${path}`, {
    method,
    headers: { authorization: `Bearer ${vercelToken}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { status: response.status, json };
}
if (vercelToken.length > 0) {
  const list = await vercelApi(`/v9/projects/${PROJECT_ID}/env?teamId=${TEAM_ID}&decrypt=false`);
  if (list.status === 200) {
    const existing = (list.json?.envs ?? []).find((e) => e.key === 'CONSOLE_USERNAME' && (e.target ?? []).includes('production'));
    if (existing === undefined) {
      const created = await vercelApi(`/v9/projects/${PROJECT_ID}/env?teamId=${TEAM_ID}`, 'POST', {
        key: 'CONSOLE_USERNAME', value: USERNAME, type: 'encrypted', target: ['production'],
      });
      console.log(`Vercel CONSOLE_USERNAME create HTTP ${created.status}`);
    } else {
      const patched = await vercelApi(`/v9/projects/${PROJECT_ID}/env/${existing.id}?teamId=${TEAM_ID}`, 'PATCH', {
        value: USERNAME, type: 'encrypted', target: ['production'],
      });
      console.log(`Vercel CONSOLE_USERNAME patch HTTP ${patched.status}`);
    }
  } else {
    console.warn(`WARN: Vercel env lookup HTTP ${list.status}; code default "${USERNAME}" still applies`);
  }
} else {
  console.warn('WARN: VERCEL_TOKEN not found; skipping direct Vercel env sync (deploy workflow handles CONSOLE_PASSWORD; username uses code default)');
}

// ---------------------------------------------------------------- deploy
if (skipDeploy) {
  console.log('--no-deploy: secret updated; run the vercel-deploy-email-engine workflow (deploy_production=true) to apply.');
  process.exit(0);
}
sh('gh', ['workflow', 'run', 'vercel-deploy-email-engine.yml', '--repo', REPO, '--ref', 'main',
  '-f', 'deploy_production=true', '-f', 'attach_domain=true', '-f', 'deploy_preview=false', '-f', 'enable_production_send=false']);
await sleep(6000);
const runJson = sh('gh', ['run', 'list', '--repo', REPO, '--workflow', 'vercel-deploy-email-engine.yml', '--branch', 'main', '--limit', '1', '--json', 'databaseId,status,url'], { pipe: true });
const run = JSON.parse(runJson)[0];
console.log(`production deploy started: ${run.url}`);
let ok = false;
for (let i = 0; i < 60; i += 1) {
  await sleep(15000);
  const state = JSON.parse(sh('gh', ['run', 'view', String(run.databaseId), '--repo', REPO, '--json', 'status,conclusion'], { pipe: true }));
  if (state.status === 'completed') { ok = state.conclusion === 'success'; break; }
}
if (!ok) fail('deploy workflow did not succeed; the new password is NOT live yet', 2);

// ---------------------------------------------------------------- verify login
if (skipVerify) {
  console.log('--skip-verify: deploy complete; login not auto-checked.');
  process.exit(0);
}
for (let i = 0; i < 12; i += 1) {
  const health = await fetch(`${BASE_URL}/api/v1/health`).catch(() => null);
  if (health !== null && health.ok) break;
  await sleep(10000);
}
const loginForm = await fetch(`${BASE_URL}/console/login`);
const formHtml = await loginForm.text();
if (loginForm.status !== 200 || !formHtml.includes('name="username"')) {
  fail(`login page check failed (HTTP ${loginForm.status}, username field ${formHtml.includes('name="username"')})`, 3);
}
const wrong = await fetch(`${BASE_URL}/console/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ username: USERNAME, password: `${password}-wrong` }).toString(),
  redirect: 'manual',
});
if (wrong.status !== 401) fail(`wrong-password probe expected 401, got ${wrong.status}`, 3);
const missingUser = await fetch(`${BASE_URL}/console/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ password }).toString(),
  redirect: 'manual',
});
if (missingUser.status !== 401) fail(`missing-username probe expected 401, got ${missingUser.status}`, 3);
const login = await fetch(`${BASE_URL}/console/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ username: USERNAME, password }).toString(),
  redirect: 'manual',
});
const setCookie = login.headers.get('set-cookie') ?? '';
if (login.status !== 302 || !setCookie.includes('ee_session=')) {
  fail(`owner login failed (HTTP ${login.status}, cookie ${setCookie ? 'present' : 'missing'})`, 3);
}
const cookie = setCookie.split(';')[0];
const overview = await fetch(`${BASE_URL}/console/overview`, { headers: { cookie }, redirect: 'manual' });
const overviewHtml = overview.status === 200 ? await overview.text() : '';
if (overview.status !== 200 || !overviewHtml.includes('Email Engine')) {
  fail(`session page check failed (HTTP ${overview.status})`, 3);
}
console.log('PASS: owner login verified in production (302 + session cookie; overview 200).');
console.log(`Console URL: ${BASE_URL}/console/login — username: ${USERNAME}`);
console.log('Keep this password safe; re-run this script any time to rotate it.');
