/**
 * Evergreen 001 — discovery v6: europages company-list harvesting.
 * List pages expose /en/company/<slug> links (real operating companies).
 * We fetch company detail pages for the official website link, then verify
 * the company site. Directory is provenance ONLY, never the prospect record.
 */
import { writeFileSync } from 'node:fs';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const OUT = process.env.EV_OUT || '/tmp/ev-prospects.json';

const LISTS = [];
const GEOS = ['germany', 'united-kingdom', 'france', 'italy', 'spain', 'netherlands', 'poland', 'usa'];
const TERMS = ['shower%20hose', 'stainless%20steel%20hose', 'brass%20fittings', 'angle%20valve', 'plumbing%20supplies'];
for (const g of GEOS) for (const t of TERMS.slice(0, 3)) {
  LISTS.push(`https://www.europages.co.uk/companies/${g}/${t}.html`);
}

async function get(u, t = 25000) {
  const r = await fetch(u, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-GB,en;q=0.9' },
    signal: AbortSignal.timeout(t) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

const stats = { lists: 0, lists_ok: 0, detail_links: 0, details_ok: 0, sites: 0, verified: 0 };
const details = new Map(); // path -> {name, country, list}

for (const list of LISTS) {
  stats.lists++;
  let h;
  try { h = await get(list); stats.lists_ok++; } catch { continue; }
  const country = list.match(/companies\/([^/]+)\//)?.[1] || null;
  for (const m of h.matchAll(/href="(\/en\/company\/[^"/]+)"/g)) {
    const path = m[1];
    if (!details.has(path)) details.set(path, { country, list });
  }
  await new Promise((r) => setTimeout(r, 500));
}
stats.detail_links = details.size;
console.log('DETAIL_LINKS', details.size, JSON.stringify(stats));

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const FREE = /(gmail|yahoo|hotmail|outlook|qq\.com|163\.com|126\.com|gmx|web\.de|free\.fr|orange\.fr)/i;
const companies = new Map();
let n = 0;

for (const [path, meta] of details) {
  if (n++ >= 180) break;
  let h;
  try { h = await get('https://www.europages.co.uk' + path, 18000); stats.details_ok++; } catch { continue; }
  // company name from title or h1
  const title = ((h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/&amp;/g, '&');
  const name = title.split(/\s*[|\-–—]\s*/)[0].replace(/\b(manufacturer|supplier|distributor|wholesale)\b/gi, '').trim().slice(0, 90);
  // official website: europages uses /companies/.../website or external links with rel=nofollow
  const external = [...h.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'))
    .filter((u) => !/europages|google|facebook|linkedin|youtube|twitter|instagram|cloudflare|trustpilot|microsoft|bing\.com|jsdelivr|fonts\.|cloudfront|visable\.com|amazonaws|s3\.|static|cdn/i.test(u));
  let site = null;
  for (const u of external) {
    try {
      const host = new URL(u).hostname;
      if (host.includes('europages')) continue;
      site = u; break;
    } catch { /* skip malformed url */ }
  }
  if (site) {
    let domain = '';
    try { domain = new URL(site).hostname.replace(/^www\./, ''); } catch { /* skip malformed url */ }
    if (domain && !companies.has(domain)) {
      companies.set(domain, { name: name || domain, domain, website: site.split('?')[0],
        country: meta.country, source: 'europages_company_detail+official_site',
        source_url: 'https://www.europages.co.uk' + path, query: `directory:${meta.country}`,
        email: null, email_source: null, collected_at: new Date().toISOString() });
      stats.sites++;
    }
  } else {
    // No official website exposed in static HTML (SPA hides it behind an API):
    // keep the REAL company as a directory-sourced candidate, keyed by its
    // stable directory id. Website/email enrichment is a follow-up stage.
    const slug = path.split('/').pop() || '';
    const idMatch = slug.match(/-(\d+)$/);
    const readable = slug.replace(/-?\d+$/, '').split('-')
      .map((w) => w ? w[0].toUpperCase() + w.slice(1) : '').join(' ').slice(0, 90);
    const key = `europages:${idMatch ? idMatch[1] : slug}`;
    if (!companies.has(key)) {
      companies.set(key, {
        name: name && name !== path ? name : readable,
        domain: '', website: '', directory_ref: key,
        country: meta.country, source: 'europages_company_detail',
        source_url: 'https://www.europages.co.uk' + path, query: `directory:${meta.country}`,
        email: null, email_source: null, collected_at: new Date().toISOString(),
        needs_website_enrichment: true,
      });
      stats.sites++;
    }
  }
  await new Promise((r) => setTimeout(r, 350));
}

// verify official sites + extract public domain email
let v = 0;
for (const c of companies.values()) {
  if (v++ >= 150) break;
  try {
    const h = (await get(`https://${c.domain}`, 12000)).slice(0, 300000);
    const title = ((h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/&amp;/g, '&');
    if (!/(hose|valve|fitting|faucet|plumb|sanitary|bathroom|shower|brass|pipe|hardware|building|heating)/i.test(title + ' ' + h.replace(/<[^>]+>/g, ' ').slice(0, 25000))) continue;
    c.verified_title = title.slice(0, 150);
    c.name = (title.split(/\s*[|\-–—::]\s*/)[0] || c.name).replace(/\b(home|welcome|manufacturer|supplier)\b/gi, '').trim().slice(0, 90) || c.name;
    stats.verified++;
    const emails = [...new Set(h.match(EMAIL_RE) || [])].filter((e) => !FREE.test(e) && e.endsWith(c.domain));
    if (emails.length) { c.email = emails[0]; c.email_source = c.website; }
  } catch { /* unreachable */ }
}

const payload = { schema_version: 'ev.discovery.v1', collected_at: new Date().toISOString(),
  stats: { ...stats, unique_companies: companies.size }, companies: [...companies.values()] };
writeFileSync(OUT, JSON.stringify(payload, null, 1));
console.log('DISCOVERY_V6_DONE', JSON.stringify(payload.stats));
for (const c of payload.companies.slice(0, 15)) console.log(' -', c.domain, '|', c.country, '|', c.email || 'no-email');
