const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const q = 'stainless steel shower hose importer Germany';
const sources = [
  ['bing-plus', `https://www.bing.com/search?q=stainless+steel+shower+hose+importer+Germany&setlang=en&cc=DE`, (h) => [...h.matchAll(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].slice(0,6).map(m=>m[2].replace(/<[^>]+>/g,'').slice(0,60))],
  ['startpage', `https://www.startpage.com/sp/search?query=${encodeURIComponent(q)}`, (h) => (h.match(/result-link/g)||[]).length],
  ['yandex', `https://yandex.com/search/?text=${encodeURIComponent(q)}`, (h) => (h.match(/OrganicTitle/g)||[]).length],
  ['ecosia', `https://www.ecosia.org/search?q=${encodeURIComponent(q)}`, (h) => (h.match(/result-title|result__title/g)||[]).length],
  ['qwant', `https://www.qwant.com/?q=${encodeURIComponent(q)}&t=web`, (h) => (h.match(/result/g)||[]).length],
  ['searx-be', `https://searx.be/search?q=${encodeURIComponent(q)}&format=json`, (h) => h.slice(0,100)],
];
for (const [name,url,extract] of sources) {
  try {
    const r = await fetch(url,{headers:{'User-Agent':UA,'Accept-Language':'en-US,en;q=0.9'},signal:AbortSignal.timeout(18000)});
    const h=await r.text();
    console.log('==',name,r.status,'bytes',h.length);
    const out=extract(h);
    if (Array.isArray(out)) out.forEach(t=>console.log('   -',t));
    else console.log('   marker:',out);
  } catch(e){ console.log('==',name,'ERR',String(e).slice(0,90)); }
}
