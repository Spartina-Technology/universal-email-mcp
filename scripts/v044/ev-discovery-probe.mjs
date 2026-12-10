/**
 * Evergreen 001 — read-only discovery source probe (temporary ops script).
 * Runs on GitHub runner (overseas network). Prints real search results.
 */
const q = process.env.PROBE_Q || 'stainless steel shower hose importer germany';
const ua = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

async function ddg() {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
  const r = await fetch(url, { headers: { 'User-Agent': ua, 'Accept-Language': 'en-US,en;q=0.9' } });
  const html = await r.text();
  const items = [...html.matchAll(/result__a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
    .slice(0, 8)
    .map((m) => ({ url: m[1], title: m[2].replace(/<[^>]+>/g, '').trim() }));
  console.log('DDG', r.status, 'items=', items.length);
  for (const it of items) console.log(' -', it.title.slice(0, 70), '|', it.url.slice(0, 100));
}

async function bing() {
  const url = `https://www.bing.com/search?format=rss&q=${encodeURIComponent(q)}`;
  const r = await fetch(url, { headers: { 'User-Agent': ua } });
  const xml = await r.text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 8);
  console.log('BING', r.status, 'items=', items.length);
  for (const it of items) {
    const t = it[1].match(/<title>([\s\S]*?)<\/title>/)?.[1] || '';
    const l = it[1].match(/<link>([\s\S]*?)<\/link>/)?.[1] || '';
    console.log(' -', t.slice(0, 70), '|', l.slice(0, 100));
  }
}

await ddg().catch((e) => console.log('DDG_ERR', String(e).slice(0, 120)));
await bing().catch((e) => console.log('BING_ERR', String(e).slice(0, 120)));
