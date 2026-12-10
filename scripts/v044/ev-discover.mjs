/**
 * Evergreen 001 — real prospect discovery on GitHub runner (overseas network).
 *
 * Queries DuckDuckGo HTML + Bing RSS for Jinhong-fit B2B buyers, extracts
 * company candidates with provenance, and writes ev-prospects.json.
 * NO fabrication: every record comes from a real search result (title/url).
 *
 * Env: EV_QUERIES (optional, "|" separated), EV_MAX_PER_QUERY (default 8),
 *      EV_OUT (default /tmp/ev-prospects.json).
 */
import { writeFileSync } from 'node:fs';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

const GEOS = ['Germany', 'United Kingdom', 'France', 'Italy', 'Spain', 'Netherlands',
  'Poland', 'United States', 'Canada', 'Australia', 'Brazil', 'Mexico', 'Chile',
  'Colombia', 'Argentina', 'Portugal', 'Belgium', 'Austria', 'Sweden', 'UAE'];
const PRODUCTS = ['shower hose', 'braided hose', 'angle valve', 'brass fitting',
  'bathroom faucet', 'plumbing fittings', 'flexible hose', 'sanitary ware'];
const INTENTS = ['importer distributor', 'wholesale supplier', 'manufacturer'];

const DEFAULT_QUERIES = [];
for (const geo of GEOS) {
  for (const p of PRODUCTS.slice(0, 4)) {
    DEFAULT_QUERIES.push(`${geo} ${p} importer distributor`);
  }
}
for (const p of PRODUCTS) {
  DEFAULT_QUERIES.push(`${p} wholesale supplier`);
  DEFAULT_QUERIES.push(`${p} manufacturer OEM`);
}

const QUERIES = (process.env.EV_QUERIES ? process.env.EV_QUERIES.split('|') : DEFAULT_QUERIES).slice(0, 200);
const MAX = Number(process.env.EV_MAX_PER_QUERY || 8);
const OUT = process.env.EV_OUT || '/tmp/ev-prospects.json';

// portals/dictionaries/marketplaces/media — never prospect companies
const BLOCK = [
  'wikipedia.org', 'dictionary.', 'merriam-webster', 'thefreedictionary', 'cambridge.org',
  'amazon.', 'ebay.', 'alibaba.com', 'made-in-china.com', 'globalsources.com', 'aliexpress.',
  'youtube.com', 'facebook.com', 'linkedin.com', 'instagram.com', 'twitter.com', 'reddit.com',
  'pinterest.', 'tiktok.', 'yelp.com', 'trustpilot.', 'europages.', 'industrystock.',
  'kompass.', 'dnb.com', 'bloomberg.', 'forbes.', 'google.', 'bing.com', 'mojeek.',
  'wordpress.', 'blogspot.', 'medium.com', 'quora.com', 'scribd.', 'slideshare.',
  'researchgate.', 'amazonaws.', 'azure.', 'hubspot.', 'mailchimp.',
  // B2B lead directories / marketplaces / data brokers (not operating buyers)
  'exporthub.com', 'tradewheel.com', 'trademo.com', 'revenuebase.', 'ensun.io',
  'volza.com', 'index.esources.co.uk', 'esources.co.uk', 'thomasnet.com',
  'iqsdirectory.com', 'kompass.com', 'europages.co.uk', 'industrystock.com',
  'go4worldbusiness.com', 'tradeindia.com', 'indiamart.com', 'globalspec.com',
  'directindustry.com', 'archiexpo.com', 'homify.', 'houzz.', 'thespruce.',
  'wikihow.', 'mathsisfun.', 'mathmonks.', 'nationalgeographic.', 'tripadvisor.',
  'worldatlas.', 'worldometers.', 'countryreports.', 'theworldfactbook.',
  'france.fr', 'france24.', 'italia.it', 'spain.info', 'australia.com',
  'canada.ca', 'visitmexico.', 'visit.', 'state.gov', 'dfat.gov.au', 'cfr.org',
  'united.com', 'kayak.com', 'britannica.', 'factsinstitute.', 'geographyclassroom.',
  'humanidades.com', 'angle.wtf', 'angledle.com', 'onlineanglefinder.',
  'thehairstyleedit.', 'fabbon.com', 'acehardware.com', 'homedepot.', 'lowes.',
  'americanstandard-us.com', 'grohe.us', 'angi.com', 'dtanytimelx.com',
];

function domainOf(u) {
  try {
    const h = new URL(u).hostname.toLowerCase().replace(/^www\./, '');
    return h;
  } catch { return ''; }
}

const RELEVANT = /(hose|valve|fitting|faucet|tap\b|plumb|sanitary|bathroom|bath\b|shower|kitchen|sink|brass|stainless|pipe|water|heating|hardware|building material|construction|oem)/i;

function relevant(title, url) {
  return RELEVANT.test(`${title} ${url}`);
}

function cleanName(title) {
  let t = String(title || '')
    .replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/&quot;/g, '"')
    .replace(/<[^>]+>/g, '');
  t = t.split(/\s*[|\-–—::]\s*/)[0].trim();
  t = t.replace(/\b(manufacturer|supplier|exporter|wholesale|home|official site|welcome)\b/gi, '').trim();
  if (t.length < 3 || t.length > 90) return '';
  if (/^(what is|definition|meaning|types of|how to)/i.test(t)) return '';
  return t;
}

async function searchDDG(q) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
  const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' } });
  if (!r.ok) throw new Error(`DDG ${r.status}`);
  const html = await r.text();
  const out = [];
  for (const m of html.matchAll(/result__a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    let href = m[1].replace(/&amp;/g, '&');
    const u = href.match(/uddg=([^&]+)/);
    if (u) { try { href = decodeURIComponent(u[1]); } catch { /* keep */ } }
    out.push({ url: href, title: m[2] });
  }
  return out;
}

async function searchBing(q) {
  const url = `https://www.bing.com/search?format=rss&q=${encodeURIComponent(q)}`;
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`Bing ${r.status}`);
  const xml = await r.text();
  const out = [];
  for (const it of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const title = it[1].match(/<title>([\s\S]*?)<\/title>/)?.[1] || '';
    const link = it[1].match(/<link>([\s\S]*?)<\/link>/)?.[1] || '';
    out.push({ url: link.trim(), title });
  }
  return out;
}

const companies = new Map(); // domain -> record
const stats = { queries: 0, failed: 0, raw_results: 0, rejected_portal: 0, rejected_name: 0 };

for (const q of QUERIES) {
  stats.queries++;
  let results = [];
  try { results = await searchDDG(q); } catch (e) { /* try bing */ }
  if (results.length < 2) {
    try { results = await searchBing(q); } catch (e) { stats.failed++; }
  }
  stats.raw_results += results.length;
  for (const r of results.slice(0, MAX)) {
    const domain = domainOf(r.url);
    if (!domain) continue;
    if (BLOCK.some((b) => domain.includes(b))) { stats.rejected_portal++; continue; }
    if (!relevant(r.title, r.url)) { stats.rejected_name++; continue; }
    const name = cleanName(r.title);
    if (!name) { stats.rejected_name++; continue; }
    if (!companies.has(domain)) {
      companies.set(domain, {
        name, domain, website: r.url.split('?')[0],
        source: 'web_search:ddg+bing', source_url: r.url.split('?')[0],
        query: q, country: (q.match(/^([A-Za-z ]+?)\s+(shower|braided|angle|brass|bathroom|plumbing)/) || [])[1] || null,
        collected_at: new Date().toISOString(),
      });
    }
  }
  await new Promise((res) => setTimeout(res, 800));
}

const payload = {
  schema_version: 'ev.discovery.v1',
  collected_at: new Date().toISOString(),
  stats: { ...stats, unique_companies: companies.size },
  companies: [...companies.values()],
};
writeFileSync(OUT, JSON.stringify(payload, null, 1));
console.log('DISCOVERY_DONE', JSON.stringify(payload.stats));
for (const c of payload.companies.slice(0, 10)) console.log(' -', c.domain, '|', c.name.slice(0, 50), '|', c.country || '?');
