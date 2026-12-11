/**
 * V0.7 P0b — deep HTTPS/TLS/cert/MCP/OAuth probe for the two fixed enterprise
 * domains, run from a GitHub runner (campus network cannot reach them).
 *
 * Dispatch: gh workflow run email-mcp-ops.yml --ref feat/six-accounts-v0.6
 *   -f script=domain-probe-v07.mjs -f run_id=v07-p0b
 */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const API_TOKEN = process.env.API_TOKEN ?? '';
const VERCEL_TOKEN = process.env.VERCEL_TOKEN ?? '';
const HOSTS = ['email.spartina.tech', 'email-preview.spartina.tech'];

const sh = (cmd) => {
  try { return { ok: true, out: execSync(cmd, { timeout: 30000, encoding: 'utf8' }) }; }
  catch (e) { return { ok: false, out: String(e.stdout ?? '') + String(e.stderr ?? e.message ?? '') }; }
};

// 1. TLS certificate inspection (openssl s_client)
for (const host of HOSTS) {
  const r = sh(`echo | openssl s_client -connect ${host}:443 -servername ${host} 2>/dev/null | openssl x509 -noout -subject -issuer -dates -ext subjectAltName 2>/dev/null`);
  if (r.ok && r.out.length > 0) {
    console.log(`CERT ${host}:`);
    for (const line of r.out.trim().split('\n')) console.log(`  ${line.trim()}`);
  } else {
    console.log(`CERT ${host}: UNAVAILABLE — ${r.out.slice(0, 200).replace(/\n/g, ' | ')}`);
  }
}

// 2. HTTP probes with curl verbose error capture
for (const host of HOSTS) {
  const health = sh(`curl -s -o /tmp/hp.json -w '%{http_code} tls=%{ssl_verify_result}' --max-time 20 https://${host}/api/v1/health`);
  const code = health.out.trim() || '000';
  const detail = health.ok ? '' : ` [curl fail: ${health.out.slice(0, 160).replace(/\n/g, ' | ')}]`;
  let body = '';
  try { body = readFileSync('/tmp/hp.json', 'utf8').slice(0, 120); } catch { /* ignore missing temp file */ }
  console.log(`HEALTH ${host}: HTTP ${code}${detail} ${body}`);
  if (code.startsWith('2')) {
    // MCP initialize via static bearer
    const mcp = sh(`curl -s --max-time 30 -X POST https://${host}/mcp -H "Authorization: Bearer ${API_TOKEN}" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"v07-probe","version":"0.0.0"}}}'`);
    const name = (mcp.out.match(/"serverInfo":\s*\{[^}]*"name":"([^"]+)"/) ?? [])[1] ?? 'MISSING';
    console.log(`MCP ${host}: initialize serverInfo.name=${name}`);
    // OAuth metadata with pinned issuer
    const prm = sh(`curl -s --max-time 20 https://${host}/.well-known/oauth-protected-resource`);
    const resource = (prm.out.match(/"resource":\s*"([^"]+)"/) ?? [])[1] ?? 'MISSING';
    const asm = sh(`curl -s --max-time 20 https://${host}/.well-known/oauth-authorization-server`);
    const issuer = (asm.out.match(/"issuer":\s*"([^"]+)"/) ?? [])[1] ?? 'MISSING';
    console.log(`OAUTH ${host}: PRM.resource=${resource} AS.issuer=${issuer}`);
    const GET = sh(`curl -s -o /dev/null -w '%{http_code}' --max-time 15 https://${host}/mcp -X GET`);
    console.log(`MCP GET ${host}: HTTP ${GET.out.trim()} (expect 405)`);
  }
}

// 3. Vercel-side cert status for both domains
if (VERCEL_TOKEN) {
  const r = sh(`curl -s --max-time 30 "https://api.vercel.com/v9/projects/spartina-tech/domains?slug=spartina-tech" -H "Authorization: Bearer ${VERCEL_TOKEN}"`);
  try {
    const domains = JSON.parse(r.out).domains ?? [];
    for (const d of domains.filter((x) => x.name.startsWith('email'))) {
      console.log(`VERCEL ${d.name}: verified=${d.verified} certStatus=${JSON.stringify({
        requestedAt: d.certificationRequestedAt ?? null,
        status: d.certificationStatus ?? null,
        issuedAt: d.certificationIssuedAt ?? null,
        renewalLastFailure: d.certificationRenewalLastFailureReason ?? null,
      })} gitBranch=${d.gitBranch ?? '-'} redirect=${d.redirect ?? '-'}`);
    }
  } catch { console.log(`VERCEL domains: parse fail ${r.out.slice(0, 150)}`); }
}
