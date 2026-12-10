const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const u = 'https://www.europages.co.uk/companies/germany/shower%20hose.html';
const r = await fetch(u, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-GB,en;q=0.9' }, signal: AbortSignal.timeout(25000) });
const h = await r.text();
console.log('status', r.status, 'bytes', h.length);
// sample hrefs containing company paths
const hrefs = [...h.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
const comp = hrefs.filter((x) => /\/company\//.test(x) || /\/companies\/[^/]+\/[^/]+\.html/.test(x));
console.log('company-like hrefs:', comp.length);
for (const x of [...new Set(comp)].slice(0, 15)) console.log(' C-', x.slice(0, 140));
// any JSON-LD organizations?
const ld = [...h.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
console.log('ld+json blocks:', ld.length);
for (const b of ld.slice(0, 2)) console.log(' LD-', b[1].slice(0, 300).replace(/\s+/g, ' '));
