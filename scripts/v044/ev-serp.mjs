/**
 * Evergreen 001 — raw SERP collector: broad B2B queries, minimal filtering.
 * Writes ALL results (title/url/snippet/query) so Forge can apply LLM
 * relevance scoring + deterministic dedup locally. No fabrication.
 */
import { writeFileSync } from 'node:fs';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const OUT = process.env.EV_OUT || '/tmp/ev-serp.json';

const GEOS = ['Germany', 'United Kingdom', 'France', 'Italy', 'Spain', 'Netherlands',
  'Poland', 'United States', 'Canada', 'Australia', 'Brazil', 'Mexico'];
const PRODUCTS = ['shower hose', 'braided hose', 'angle valve', 'brass fittings', 'plumbing supplies'];
const queries = [];
for (const g of GEOS) for (const p of PRODUCTS) queries.push(`${g} ${p} importer distributor wholesaler`);
const QUERIES = (process.env.EV_QUERIES ? process.env.EV_QUERIES.split('|') : queries).slice(0, 120);

async function ddg(q) {
  const r = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
    { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`DDG ${r.status}`);
  const html = await r.text();
  const out = [];
  for (const m of html.matchAll(/result__a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    let href = m[1].replace(/&amp;/g, '&');
    const u = href.match(/uddg=([^&]+)/); if (u) { try { href = decodeURIComponent(u[1]); } catch { /* keep raw href */ } }
    out.push({ url: href, title: m[2].replace(/<[^>]+>/g, '') });
  }
  return out;
}
async function bing(q) {
  const r = await fetch(`https://www.bing.com/search?format=rss&q=${encodeURIComponent(q)}`,
    { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Bing ${r.status}`);
  const xml = await r.text();
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((it) => ({
    title: ((it[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').replace(/<!\[CDATA\[|\]\]>/g, ''),
    url: ((it[1].match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '').trim(),
    snippet: ((it[1].match(/<description>([\s\S]*?)<\/description>/) || [])[1] || '').replace(/<[^>]+>/g, '').slice(0, 300),
  }));
}

const rows = [];
let failed = 0;
for (const q of QUERIES) {
  let items = [];
  try { items = await ddg(q); } catch { /* fallback to bing */ }
  if (items.length < 3) { try { items = await bing(q); } catch { failed++; } }
  for (const it of items.slice(0, 10)) rows.push({ ...it, query: q });
  await new Promise((r) => setTimeout(r, 650));
}
const payload = { schema_version: 'ev.serp.v1', collected_at: new Date().toISOString(),
  queries: QUERIES.length, failed, rows };
writeFileSync(OUT, JSON.stringify(payload, null, 1));
console.log('SERP_DONE', JSON.stringify({ queries: QUERIES.length, failed, rows: rows.length }));
