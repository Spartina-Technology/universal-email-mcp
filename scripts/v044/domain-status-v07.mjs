/**
 * V0.7 P0 — authoritative domain status check from a GitHub runner.
 * 1. DoH resolution (Aliyun public DNS + Google) for both fixed hosts.
 * 2. Vercel project/team domain inventory: verification, cert, redirect target.
 * Output is the factual basis for the DNS records Owner may need to add.
 * Dispatch: gh workflow run email-mcp-ops.yml -f script=domain-status-v07.mjs
 */
import { record, finish } from './lib.mjs';

const TEAM = process.env.VERCEL_TOKEN ? '' : '';
const VERCEL_TOKEN = process.env.VERCEL_TOKEN;
if (!VERCEL_TOKEN) {
  console.error('VERCEL_TOKEN required');
  process.exit(1);
}
const TEAM_ID = process.env.VERCEL_TEAM_ID || '';
const teamQ = TEAM_ID ? (TEAM_ID.startsWith('team_') ? `teamId=${TEAM_ID}` : `slug=${TEAM_ID}`) : 'slug=spartina-tech';

const api = async (path) => {
  const resp = await fetch(`https://api.vercel.com${path}`, { headers: { Authorization: `Bearer ${VERCEL_TOKEN}` } });
  return { status: resp.status, json: await resp.json().catch(() => ({})) };
};

// 1. DoH resolution
const doh = async (host) => {
  const url = `https://dns.alidns.com/resolve?name=${host}&type=A`;
  const json = await (await fetch(url, { headers: { accept: 'application/dns-json' } })).json();
  return (json.Answer ?? []).map((a) => `${a.type}:${a.data}`).join(', ') || `NO-ANSWER(status=${json.Status})`;
};
for (const host of ['email.spartina.tech', 'email-preview.spartina.tech', 'spartina-tech.vercel.app', 'email-preview-spartina-tech.vercel.app']) {
  try {
    record(`DNS ${host}`, 'PASS', await doh(host));
  } catch (e) {
    record(`DNS ${host}`, 'FAIL', String(e).slice(0, 100));
  }
}

// 2. Project domains (attached to spartina-tech project)
const proj = await api(`/v9/projects/spartina-tech/domains?${teamQ}`);
if (proj.status === 200) {
  for (const d of proj.json.domains ?? []) {
    record(`project domain ${d.name}`, 'PASS', `verified=${d.verified} cert=${d.verified ? (d.certificationStatus ?? d.certStatus ?? 'n/a') : 'unverified'} redirect=${d.redirect ?? '-'} gitBranch=${d.gitBranch ?? '-'}`);
  }
} else {
  record('project domains list', 'FAIL', `HTTP ${proj.status}`);
}

// 3. Team-level domains (spartina.tech apex and any standalone entries)
const team = await api(`/v4/domains?${teamQ}`);
if (team.status === 200) {
  for (const d of (team.json.domains ?? []).filter((x) => x.name.includes('spartina'))) {
    record(`team domain ${d.name}`, 'PASS', `verified=${d.verified} purchased=${JSON.stringify(d.boughtAt ?? null)}`);
  }
} else {
  record('team domains list', 'FAIL', `HTTP ${team.status}（受限 token 可能无法列 team 域名，仅提示）`);
}

// 4. Current alias targets of the two fixed hosts (via deployment aliases is
// not enumerable directly; check production deployment alias list instead).
const deps = await api(`/v6/deployments?${teamQ}&target=production&limit=3&state=READY&project=spartina-tech`);
if (deps.status === 200) {
  for (const d of deps.json.deployments ?? []) {
    record(`latest prod deployment`, 'PASS', `${d.uid} url=${d.url} aliases=${(d.alias ?? []).join(',')} created=${d.createdAt}`);
  }
}

finish();
