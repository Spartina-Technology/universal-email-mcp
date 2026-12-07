// V0.5 diagnostic — pinpoint why POST alias to the latest preview deployment
// returns 404. Tries documented variants and prints every HTTP status/body
// (values never include secrets). Runs on the GitHub runner via
// email-mcp-ops.yml (script=v050-vercel-alias-debug.mjs).
const token = process.env.VERCEL_TOKEN;
if (!token) {
  console.error('VERCEL_TOKEN missing');
  process.exit(1);
}
const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

async function call(method, path, body) {
  const resp = await fetch(`https://api.vercel.com${path}`, {
    method,
    headers: H,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await resp.text();
  console.log(`${method} ${path} -> ${resp.status} ${text.slice(0, 220)}`);
  return { status: resp.status, text };
}

const teams = await call('GET', '/v2/teams');
let teamId = '';
try {
  const t = JSON.parse(teams.text);
  const team = (t.teams ?? []).find((x) => x.slug === 'spartina-tech');
  teamId = team?.id ?? '';
  console.log(`resolved teamId=${teamId ? teamId.slice(0, 6) + '…' : '(none)'} slug=${team?.slug ?? '-'}`);
} catch { /* ignore */ }

// latest preview deployment for the project (READY)
const deps = await call(
  'GET',
  `/v6/deployments?project=spartina-tech&target=preview&state=READY&limit=2${teamId ? `&teamId=${teamId}` : ''}`,
);
let depId = '';
try {
  const d = JSON.parse(deps.text);
  depId = d.deployments?.[0]?.id ?? '';
  console.log(`latest READY preview deployment: ${depId} url=${d.deployments?.[0]?.url ?? '-'}`);
} catch { /* ignore */ }
if (!depId) {
  console.error('no READY preview deployment found');
  process.exit(1);
}

const alias = 'email-preview-spartina-tech.vercel.app'; // wildcard cert — no DNS wait
const bodies = [{ alias }, { alias, redirect: null }, { name: alias }];
for (const [i, body] of bodies.entries()) {
  await call('POST', `/v2/deployments/${depId}/aliases${teamId ? `?teamId=${teamId}` : ''}`, body);
  if (i === 0) await call('POST', `/v2/deployments/${depId}/aliases`, body);
}
await call('GET', `/v13/deployments/${depId}${teamId ? `?teamId=${teamId}` : ''}`);
