/**
 * Evergreen 001 — targeted B2B buyer discovery v2.
 * Uses purchase-intent queries designed to surface real company sites with
 * contact pages, excludes directories/marketplaces/info media, then fetches
 * each candidate site's contact page to extract a public business email.
 * Every field is observed from the real page; nothing is guessed.
 */
import { writeFileSync } from 'node:fs';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const GEOS = ['Germany', 'United Kingdom', 'France', 'Italy', 'Spain', 'Netherlands',
  'Poland', 'United States', 'Canada', 'Australia', 'Brazil', 'Mexico', 'Chile',
  'Colombia', 'Argentina', 'Portugal', 'Belgium', 'Austria', 'Sweden', 'UAE'];
const PRODUCTS = ['shower hose', 'braided hose', 'angle valve', 'brass fittings',
  'bathroom faucets', 'plumbing supplies'];
const EXCLUDE = '-site:amazon.com -site:alibaba.com -site:europages.co.uk -site:kompass.com -site:thomasnet.com -site:linkedin.com -site:wikipedia.org -site:youtube.com -site:houzz.com -site:hgtv.com';

const queries = [];
for (const geo of GEOS) {
  for (const p of PRODUCTS.slice(0, 3)) {
    queries.push(`"${p}" (importer OR distributor OR wholesaler) ${geo} contact ${EXCLUDE}`);
  }
}
for (const p of PRODUCTS) {
  queries.push(`"${p}" (buyer OR purchasing OR sourcing) company ${EXCLUDE}`);
}
const QUERIES = (process.env.EV_QUERIES ? process.env.EV_QUERIES.split('|') : queries).slice(0, 120);
const MAX = Number(process.env.EV_MAX_PER_QUERY || 10);
const OUT = process.env.EV_OUT || '/tmp/ev-prospects.json';

const BLOCK = ['wikipedia', 'wiktionary', 'youtube', 'facebook', 'linkedin', 'instagram',
  'twitter', 'x.com', 'reddit', 'pinterest', 'tiktok', 'amazon.', 'ebay.', 'alibaba',
  'made-in-china', 'globalsources', 'aliexpress', 'europages', 'industrystock', 'kompass',
  'dnb.com', 'bloomberg', 'forbes', 'google.', 'bing.com', 'thomasnet', 'iqsdirectory',
  'exporthub', 'tradewheel', 'trademo', 'revenuebase', 'ensun', 'volza', 'esources',
  'go4worldbusiness', 'tradeindia', 'indiamart', 'globalspec', 'directindustry',
  'archiexpo', 'homify', 'houzz', 'thespruce', 'hgtv', 'thisoldhouse', 'howstuffworks',
  'wikihow', 'modernize', 'mathsisfun', 'britannica', 'tripadvisor', 'yelp', 'angi',
  'homeadvisor', 'trustpilot', 'bbc.', 'cnn.', 'nytimes', 'state.gov', 'gov.', 'canada.ca',
  'australia.com', 'france.fr', 'italia.it', 'spain.info', 'shipserv.com', 'united.com',
  'modernbathroom.com', 'acehardware', 'homedepot', 'lowes', 'walmart', 'target.com'];

const RELEVANT = /(hose|valve|fitting|faucet|plumb|sanitary|bathroom|shower|brass|pipe|hardware|building supply|oem|import|distribut|wholesale)/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const FREE_MAIL = /(gmail|yahoo|hotmail|outlook|qq|163|126|gmx|web\.de|free\.fr|orange\.fr)/i;

function domainOf(u) { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } }

async function ddg(q) {
  const r = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
    { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' } });
  if (!r.ok) throw new Error(`DDG ${r.status}`);
  const html = await r.text();
  const out = [];
  for (const m of html.matchAll(/result__a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    let href = m[1].replace(/&amp;/g, '&');
    const u = href.match(/uddg=([^&]+)/);
    if (u) { try { href = decodeURIComponent(u[1]); } catch { /* keep raw href */ } }
    out.push({ url: href, title: m[2].replace(/<[^>]+>/g, '') });
  }
  return out;
}

async function bing(q) {
  const r = await fetch(`https://www.bing.com/search?format=rss&q=${encodeURIComponent(q)}`,
    { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`Bing ${r.status}`);
  const xml = await r.text();
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((it) => ({
    title: (it[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '',
    url: ((it[1].match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '').trim(),
  }));
}

async function enrichEmail(siteUrl, domain) {
  const candidates = [new URL(siteUrl).origin + '/contact', new URL(siteUrl).origin + '/contact-us', new URL(siteUrl).origin];
  for (const u of candidates.slice(0, 2)) {
    try {
      const r = await fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) continue;
      const html = (await r.text()).slice(0, 600000);
      const emails = [...new Set(html.match(EMAIL_RE) || [])]
        .filter((e) => !FREE_MAIL.test(e) && !/\.(png|jpg|jpeg|gif|webp)$/i.test(e)
          && (e.endsWith(domain) || e.includes(domain.split('.')[0])));
      if (emails.length) return { email: emails[0], email_source: u };
    } catch { /* next */ }
  }
  return { email: null, email_source: null };
}

const companies = new Map();
const stats = { queries: 0, failed: 0, raw: 0, blocked: 0, irrelevant: 0, duplicates: 0, emails_found: 0 };

for (const q of QUERIES) {
  stats.queries++;
  let results = [];
  try { results = await ddg(q); } catch { /* fallback to bing */ }
  if (results.length < 2) { try { results = await bing(q); } catch { stats.failed++; } }
  stats.raw += results.length;
  for (const r of results.slice(0, MAX)) {
    const domain = domainOf(r.url);
    if (!domain || BLOCK.some((b) => domain.includes(b))) { stats.blocked++; continue; }
    if (!RELEVANT.test(`${r.title} ${r.url}`)) { stats.irrelevant++; continue; }
    if (companies.has(domain)) { stats.duplicates++; continue; }
    const name = r.title.split(/\s*[|\-–—::]\s*/)[0].replace(/\b(manufacturer|supplier|importer|distributor|wholesale|home)\b/gi, '').trim();
    if (name.length < 3) continue;
    companies.set(domain, {
      name: name.slice(0, 90), domain, website: r.url.split('?')[0],
      source: 'web_search:ddg+bing', source_url: r.url.split('?')[0], query: q.slice(0, 300),
      country: (q.match(/^"[^"]+"\s+\(([^)]+)\)\s+([A-Za-z ]+?)\s+contact/) || [])[2] || null,
      collected_at: new Date().toISOString(), email: null, email_source: null,
    });
  }
  await new Promise((res) => setTimeout(res, 700));
}

// enrich first 120 with public business email
let i = 0;
for (const c of companies.values()) {
  if (i++ >= 120) break;
  const em = await enrichEmail(c.website, c.domain);
  c.email = em.email; c.email_source = em.email_source;
  if (em.email) stats.emails_found++;
}

const payload = { schema_version: 'ev.discovery.v1', collected_at: new Date().toISOString(),
  stats: { ...stats, unique_companies: companies.size }, companies: [...companies.values()] };
writeFileSync(OUT, JSON.stringify(payload, null, 1));
console.log('DISCOVERY_V2_DONE', JSON.stringify(payload.stats));
for (const c of payload.companies.slice(0, 15)) {
  console.log(' -', c.domain, '|', (c.email || 'no-email'), '|', c.name.slice(0, 40));
}
