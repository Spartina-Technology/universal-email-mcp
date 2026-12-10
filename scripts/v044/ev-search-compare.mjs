/** Search source comparison on runner: Google/Bing HTML/Brave/Mojeek. */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const q = 'shower hose importer Germany distributor contact';
const tests = [
  ['google', `https://www.google.com/search?q=${encodeURIComponent(q)}&num=10`, (h) => (h.match(/<h3/g) || []).length],
  ['bing-html', `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=20`, (h) => (h.match(/<li class="b_algo"/g) || []).length],
  ['brave', `https://search.brave.com/search?q=${encodeURIComponent(q)}&source=web`, (h) => (h.match(/snippet-header|result-header/g) || []).length],
  ['mojeek', `https://www.mojeek.com/search?q=${encodeURIComponent(q)}`, (h) => (h.match(/<h2><a/g) || []).length],
  ['yahoo', `https://search.yahoo.com/search?p=${encodeURIComponent(q)}`, (h) => (h.match(/class="dd algo/g) || []).length],
];
for (const [name, url, count] of tests) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(20000) });
    const h = await r.text();
    console.log(name, r.status, 'bytes=', h.length, 'markers=', count(h));
    if (name === 'bing-html' && r.ok) {
      const titles = [...h.matchAll(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].slice(0, 8);
      for (const t of titles) console.log('  -', t[2].replace(/<[^>]+>/g, '').slice(0, 70), '|', t[1].slice(0, 80));
    }
    if (name === 'google' && r.ok) {
      const titles = [...h.matchAll(/<h3[^>]*>([\s\S]*?)<\/h3>/g)].slice(0, 8);
      for (const t of titles) console.log('  G-', t[1].replace(/<[^>]+>/g, '').slice(0, 70));
    }
  } catch (e) { console.log(name, 'ERR', String(e).slice(0, 100)); }
}
