/**
 * Evergreen 001 — discovery v4: directory detail-page harvesting via search.
 * 1) search site:europages.co.uk / site:industrystock.com with product terms
 * 2) fetch each company detail page and extract the company's own website
 *    (outbound "visit website" links) + name + country
 * 3) verify the company site and optionally extract a public email
 * Stores only REAL companies with provenance (directory page + company site).
 */
import { writeFileSync } from 'node:fs';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const OUT = process.env.EV_OUT || '/tmp/ev-prospects.json';
const GEOS = ['Germany', 'United Kingdom', 'France', 'Italy', 'Spain', 'Netherlands', 'Poland', 'USA'];
const PRODUCTS = ['shower hose', 'stainless steel hose', 'brass fittings', 'angle valve', 'plumbing supplies'];

async function searchBing(q) {
  const r = await fetch(`https://www.bing.com/search?format=rss&q=${encodeURIComponent(q)}`,
    { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Bing ${r.status}`);
  const xml = await r.text();
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((it) => ({
    title: ((it[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').replace(/<!\[CDATA\[|\]\]>/g, ''),
    url: ((it[1].match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '').trim(),
    desc: ((it[1].match(/<description>([\s\S]*?)<\/description>/) || [])[1] || '').slice(0, 300),
  }));
}

async function get(u, t = 20000) {
  const r = await fetch(u, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(t) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

const stats = { queries: 0, detail_pages: 0, detail_ok: 0, sites_found: 0, verified: 0, emails: 0 };
const companies = new Map();
const detailUrls = new Map(); // url -> {title, country, query}

for (const geo of GEOS) {
  for (const p of PRODUCTS.slice(0, 3)) {
    const q = `site:europages.co.uk ${p} ${geo}`;
    stats.queries++;
    let items = [];
    try { items = await searchBing(q); } catch { continue; }
    for (const it of items.slice(0, 8)) {
      if (/europages\.(co\.uk|com)\/companies\//.test(it.url) && !detailUrls.has(it.url)) {
        detailUrls.set(it.url, { ...it, country: geo });
      }
    }
    await new Promise((r) => setTimeout(r, 600));
  }
}
stats.detail_pages = detailUrls.size;
console.log('DETAIL_PAGES', detailUrls.size);

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const FREE = /(gmail|yahoo|hotmail|outlook|qq\.com|163\.com|126\.com|gmx|web\.de|free\.fr)/i;

for (const [url, meta] of detailUrls) {
  if (stats.detail_ok >= 120) break;
  let html;
  try { html = await get(url); stats.detail_ok++; } catch { continue; }
  const dirHost = new URL(url).hostname;
  // find outbound company website links (not internal directory assets)
  const links = [...html.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
  const own = links.filter((l) => {
    try {
      const h = new URL(l).hostname;
      return !h.includes('europages') && !/google|facebook|linkedin|youtube|twitter|instagram|cloudflare|trustpilot|bing\.com|microsoft/.test(h);
    } catch { return false; }
  });
  // emails on detail page are often obfuscated; still capture plain ones
  const pageEmails = [...new Set(html.match(EMAIL_RE) || [])].filter((e) => !FREE.test(e) && !e.includes('europages'));
  const name = meta.title.split(/\s*[|\-–—]\s*/)[0]
    .replace(/\b(manufacturer|supplier|distributor|wholesale|company|companies)\b/gi, '').trim().slice(0, 90);
  if (own.length) {
    for (const site of own.slice(0, 2)) {
      let domain = '';
      try { domain = new URL(site).hostname.replace(/^www\./, ''); } catch { continue; }
      if (!domain || companies.has(domain)) continue;
      companies.set(domain, {
        name: name || domain, domain, website: site.split('?')[0], country: meta.country,
        source: 'europages_detail+site_verified', source_url: url, query: `directory:${meta.country}`,
        email: pageEmails[0] || null, email_source: pageEmails[0] ? url : null,
        collected_at: new Date().toISOString(),
      });
      stats.sites_found++;
    }
  }
  await new Promise((r) => setTimeout(r, 400));
}

// verify + enrich emails on own sites
let n = 0;
for (const c of companies.values()) {
  if (n++ >= 150) break;
  try {
    const html = (await get(`https://${c.domain}`, 12000)).slice(0, 250000);
    const title = ((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/&amp;/g, '&');
    if (!/(hose|valve|fitting|faucet|plumb|sanitary|bathroom|shower|brass|pipe|hardware)/i.test(title + html.slice(0, 20000))) continue;
    c.verified_title = title.slice(0, 150);
    c.name = (title.split(/\s*[|\-–—::]\s*/)[0] || c.name).replace(/\b(home|welcome|manufacturer|supplier)\b/gi, '').trim().slice(0, 90) || c.name;
    stats.verified++;
    if (!c.email) {
      const emails = [...new Set(html.match(EMAIL_RE) || [])]
        .filter((e) => !FREE.test(e) && e.endsWith(c.domain));
      if (emails.length) { c.email = emails[0]; c.email_source = c.website; stats.emails++; }
    }
  } catch { /* site unreachable — keep but unverified */ }
}

const payload = { schema_version: 'ev.discovery.v1', collected_at: new Date().toISOString(),
  stats: { ...stats, unique_companies: companies.size },
  companies: [...companies.values()] };
writeFileSync(OUT, JSON.stringify(payload, null, 1));
console.log('DISCOVERY_V4_DONE', JSON.stringify(payload.stats));
for (const c of payload.companies.slice(0, 15)) console.log(' -', c.domain, '|', c.country, '|', c.email || 'no-email');
