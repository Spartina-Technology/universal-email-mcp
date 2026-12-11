/**
 * Evergreen 001 — discovery v5: precise phrase queries on Bing HTML (runner).
 * Bing HTML works from GH runners; long queries get simplified, so we use
 * quoted phrases + mandatory buyer terms and decode /ck/a redirects.
 * Writes raw-ish candidates for local Qwen scoring (ev-prospects.json).
 */
import { writeFileSync } from 'node:fs';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const OUT = process.env.EV_OUT || '/tmp/ev-prospects.json';

const GEOS = ['Germany', 'United Kingdom', 'France', 'Italy', 'Spain', 'Netherlands',
  'Poland', 'United States', 'Canada', 'Australia', 'Brazil', 'Mexico', 'Chile',
  'Colombia', 'Argentina', 'Portugal', 'Belgium', 'Austria', 'Sweden', 'UAE'];
const PHRASES = ['"shower hose"', '"braided hose"', '"angle valve"', '"brass fittings"', '"plumbing supplies"'];
const ROLES = ['importer', 'distributor', 'wholesaler'];
const queries = [];
for (const g of GEOS) for (const p of PHRASES) queries.push(`${p} ${ROLES[0]} ${g}`);
for (const p of PHRASES) for (const r of ROLES.slice(1)) queries.push(`${p} ${r} company contact`);
const QUERIES = (process.env.EV_QUERIES ? process.env.EV_QUERIES.split('|') : queries).slice(0, 120);

function decodeBing(href) {
  try {
    const u = new URL(href.startsWith('//') ? 'https:' + href : href, 'https://www.bing.com');
    const enc = u.searchParams.get('u') || '';
    if (enc.startsWith('a1')) {
      const b64 = enc.slice(2).replace(/-/g, '+').replace(/_/g, '/');
      return Buffer.from(b64, 'base64').toString('utf8');
    }
    return href;
  } catch { return href; }
}

async function search(q) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=15&setlang=en-US&cc=us`;
  const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Bing ${r.status}`);
  const html = await r.text();
  const out = [];
  for (const m of html.matchAll(/<li class="b_algo"[\s\S]*?<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<p[^>]*>([\s\S]*?)<\/p>)?/g)) {
    const href = decodeBing(m[1].replace(/&amp;/g, '&'));
    const title = m[2].replace(/<[^>]+>/g, '');
    const snippet = (m[3] || '').replace(/<[^>]+>/g, '').slice(0, 300);
    out.push({ url: href, title, snippet });
  }
  return out;
}

const rows = [];
let failed = 0;
for (const q of QUERIES) {
  try {
    const items = await search(q);
    for (const it of items) rows.push({ ...it, query: q });
  } catch { failed++; }
  await new Promise((r) => setTimeout(r, 900));
}
const payload = { schema_version: 'ev.serp.v1', collected_at: new Date().toISOString(),
  queries: QUERIES.length, failed, rows };
writeFileSync(OUT, JSON.stringify(payload, null, 1));
console.log('SERP_V5_DONE', JSON.stringify({ queries: QUERIES.length, failed, rows: rows.length }));
const doms = new Set();
for (const r of rows) { try { doms.add(new URL(r.url).hostname.replace(/^www\./, '')); } catch { /* skip malformed url */ } }
console.log('unique_domains', doms.size);
