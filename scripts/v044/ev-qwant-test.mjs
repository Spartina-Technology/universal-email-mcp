const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const q = 'stainless steel shower hose importer Germany';
const r = await fetch(`https://www.qwant.com/?q=${encodeURIComponent(q)}&t=web`, {
  headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(20000) });
const h = await r.text();
console.log('status', r.status, 'bytes', h.length);
// Qwant embeds JSON in __NEXT_DATA__
const m = h.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
if (m) {
  try {
    const j = JSON.parse(m[1]);
    const s = JSON.stringify(j);
    console.log('next_data bytes', s.length);
    const urls = [...s.matchAll(/"url":"(https?:\/\/[^"]+)"/g)].map((x) => x[1]).slice(0, 12);
    for (const u of urls) console.log(' -', u.slice(0, 110));
    const titles = [...s.matchAll(/"title":"([^"]{8,120})"/g)].slice(0, 12);
    for (const t of titles) console.log(' T-', t[1].slice(0, 90));
  } catch (e) { console.log('json err', String(e).slice(0, 100)); }
} else {
  // fallback: external links in HTML
  const links = [...h.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((x) => x[1])
    .filter((u) => !/qwant|microsoft|apple|google/.test(u)).slice(0, 12);
  for (const u of links) console.log(' L-', u.slice(0, 110));
}
