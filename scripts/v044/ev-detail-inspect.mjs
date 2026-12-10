const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const u = 'https://www.europages.co.uk/en/company/haws-deutschland-gmbh-273442';
const r = await fetch(u, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-GB,en;q=0.9' }, signal: AbortSignal.timeout(20000) });
const h = await r.text();
console.log('status', r.status, 'bytes', h.length);
const hrefs = [...h.matchAll(/(?:href|data-href)="([^"]+)"/g)].map((m) => m[1]);
const interesting = hrefs.filter((x) => /website|visit|redirect|out|link|www\.|http/i.test(x));
console.log('interesting:', interesting.length);
for (const x of [...new Set(interesting)].slice(0, 25)) console.log(' L-', x.slice(0, 180));
// look for website JSON fields
for (const m of h.matchAll(/"(website|websiteUrl|externalUrl|url)":"(https?:[^"]+)"/g)) {
  if (!m[2].includes('europages')) console.log(' J-', m[1], m[2].slice(0, 140));
}
