/**
 * Evergreen 001 — discovery v3: harvest real company domains from B2B
 * directory LIST pages (europages/industrystock), then verify each domain is
 * a real operating company site (fetch homepage, check title + product words).
 *
 * Directories are used as a SOURCE OF COMPANY NAMES/DOMAINS only — they are
 * not stored as prospects. Every stored record points at the company's own
 * verified website with the directory listing URL as provenance.
 */
import { writeFileSync } from 'node:fs';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const OUT = process.env.EV_OUT || '/tmp/ev-prospects.json';

const LIST_URLS = [
  'https://www.europages.co.uk/companies/germany/shower%20hose.html',
  'https://www.europages.co.uk/companies/germany/stainless%20steel%20hose.html',
  'https://www.europages.co.uk/companies/germany/brass%20fittings.html',
  'https://www.europages.co.uk/companies/united%20kingdom/shower%20hose.html',
  'https://www.europages.co.uk/companies/france/plumbing%20fittings.html',
  'https://www.europages.co.uk/companies/italy/shower%20hose.html',
  'https://www.europages.co.uk/companies/spain/bathroom%20faucets.html',
  'https://www.europages.co.uk/companies/netherlands/plumbing%20supplies.html',
  'https://www.europages.co.uk/companies/poland/brass%20fittings.html',
  'https://www.europages.co.uk/companies/usa/shower%20hose.html',
  'https://www.industrystock.com/en/companies/Industrial-Needs/Hose-Technology/Metal-Hoses/Stainless-Steel-Hoses/',
];

function domainOf(u) {
  try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

async function fetchText(u, t = 20000) {
  const r = await fetch(u, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(t) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

const candidates = new Map(); // domain -> {name, provenance, list}
const stats = { lists_tried: 0, lists_ok: 0, external_links: 0, verified_sites: 0, rejected_sites: 0 };

for (const listUrl of LIST_URLS) {
  stats.lists_tried++;
  let html;
  try { html = await fetchText(listUrl); stats.lists_ok++; } catch (e) {
    console.log('LIST_FAIL', listUrl.slice(0, 80), String(e).slice(0, 60)); continue;
  }
  // outbound company website links commonly appear as /company/... or direct links;
  // collect all external http links and filter directory-owned domains
  const dirDomain = domainOf(listUrl);
  const links = [...html.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
  for (const link of links) {
    const d = domainOf(link);
    if (!d || d.includes('europages') || d.includes('industrystock') || d.includes('google')
      || d.includes('facebook') || d.includes('linkedin') || d.includes('youtube')
      || d.includes('twitter') || d.includes('instagram') || d.includes('cloudflare')
      || d.includes('trustpilot') || d.includes('jsdelivr') || d.includes('fonts.')) continue;
    stats.external_links++;
    if (!candidates.has(d)) {
      candidates.set(d, { domain: d, website: `https://${d}`, provenance: listUrl,
        source: 'directory_listing_verified_site' });
    }
  }
}

console.log('CANDIDATE_DOMAINS', candidates.size, JSON.stringify(stats));

// verify each site: homepage reachable + title/product relevance
const verified = [];
let n = 0;
for (const c of candidates.values()) {
  if (n++ >= 150) break;
  try {
    const html = (await fetchText(c.website, 12000)).slice(0, 300000);
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
    const text = `${title} ${html.replace(/<[^>]+>/g, ' ').slice(0, 20000)}`;
    if (!/(hose|valve|fitting|faucet|plumb|sanitary|bathroom|shower|brass|pipe|hardware|building)/i.test(text)) {
      stats.rejected_sites++; continue;
    }
    const name = title.replace(/&amp;/g, '&').split(/\s*[|\-–—::]\s*/)[0]
      .replace(/\b(manufacturer|supplier|exporter|wholesale|home|welcome)\b/gi, '').trim();
    if (name.length < 3 || name.length > 90) continue;
    verified.push({ ...c, name, verified_title: title.slice(0, 150),
      verified_at: new Date().toISOString(), country: null,
      source_url: c.provenance, query: 'directory listing' });
    stats.verified_sites++;
  } catch { stats.rejected_sites++; }
}

const payload = { schema_version: 'ev.discovery.v1', collected_at: new Date().toISOString(),
  stats: { ...stats, unique_companies: verified.length }, companies: verified };
writeFileSync(OUT, JSON.stringify(payload, null, 1));
console.log('DISCOVERY_V3_DONE', JSON.stringify(payload.stats));
for (const c of verified.slice(0, 15)) console.log(' -', c.domain, '|', c.name.slice(0, 55));
