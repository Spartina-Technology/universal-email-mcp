/**
 * V0.7 P1 — send_unknown 实证核验：对 jinhong.sales@spartina.tech 的已发送
 * 文件夹做 IMAP SEARCH（2026-11-25 以来），提取 To + Message-ID，与 CRM 中
 * 53 封 send_unknown 的收件人逐一比对。
 *
 * 背景：CRM 侧全部 53 封 providerMessageId=null。其中 46 封失败原因明确为
 * SMTP 451 MI:SFQ（网易临时拒绝，提交未获接受）；7 封为"Recovered
 * interrupted send"（连接中断，结果不确定）。若已发送文件夹存在对应记录，
 * 说明 SMTP 已接受并落库，可改判 Confirmed Sent。
 *
 * Dispatch: gh workflow run email-mcp-ops.yml --ref feat/six-accounts-v0.6
 *   -f script=unknown-verify-v07.mjs -f run_id=v07-p1
 */
import tls from 'node:tls';

const HOST = 'imap.qiye.163.com';
const EMAIL = 'jinhong.sales@spartina.tech';
const PW = process.env.EMAIL_JINHONG_CLIENT_PASSWORD || '';

/** CRM OutreachMessage.status='send_unknown' 的全部 53 个收件地址（2026-12-09 提取） */
const RECIPIENTS = [
  ['e-commerce@novagrocr.com', 'MI:SFQ'],
  ['sales@toolboxsupply.com', 'MI:SFQ'],
  ['tiendavirtual@conselva.com', 'MI:SFQ'],
  ['contacto@socodima.cl', 'MI:SFQ'],
  ['micasaferretera.adm@gmail.com', 'MI:SFQ'],
  ['online@heathfieldled.co.uk', 'MI:SFQ'],
  ['sales@bhl.co.uk', 'MI:SFQ'],
  ['info@discount-trade-supplies.com', 'MI:SFQ'],
  ['info@apmi.uk', 'MI:SFQ'],
  ['office@fort-m.com', 'MI:SFQ'],
  ['sales@orion.supplies', 'MI:SFQ'],
  ['support@theplumbersmerchant.com', 'MI:SFQ'],
  ['hello@zensupply.com', 'MI:SFQ'],
  ['compras@orfesa.net', 'MI:SFQ'],
  ['ventas@grumosa.com', 'MI:SFQ'],
  ['sales@rjpryce.co.uk', 'MI:SFQ'],
  ['ventasenlinea@plomerama.mx', 'MI:SFQ'],
  ['ventas@cotus.com.mx', 'MI:SFQ'],
  ['ventas@maissa.cl', 'MI:SFQ'],
  ['pirkimai@santechnikos-centras.lt', 'MI:SFQ'],
  ['igoris.sabaliauskas@jupoja.lt', 'MI:SFQ'],
  ['impex@impexsubministres.com', 'MI:SFQ'],
  ['suppliers@cetechbpa.com', 'MI:SFQ'],
  ['sales@zbms.co.zw', 'MI:SFQ'],
  ['info@hidromar.com', 'MI:SFQ'],
  ['cuartillas@tudogar.com', 'MI:SFQ'],
  ['ventas@nidogroup.net', 'MI:SFQ'],
  ['info@fontia.es', 'MI:SFQ'],
  ['tradecounter@kjbromell.co.uk', 'MI:SFQ'],
  ['comercial@suministrosruiz.es', 'MI:SFQ'],
  ['info@arcashop.es', 'MI:SFQ'],
  ['consultas@gremiline.es', 'MI:SFQ'],
  ['pedidos@foncalma.com', 'MI:SFQ'],
  ['info@ilikodomiki.com', 'MI:SFQ'],
  ['sales@a1supplies.eu', 'MI:SFQ'],
  ['info@mcemalta.com', 'MI:SFQ'],
  ['atulado@rodriguezvalero.com', 'MI:SFQ'],
  ['info@progasca.com', 'MI:SFQ'],
  ['pedidos@fontacobre.com', 'MI:SFQ'],
  ['info@suministrosserpis.com', 'MI:SFQ'],
  ['info@khsmalta.com', 'MI:SFQ'],
  ['central@juliancelda.com', 'MI:SFQ'],
  ['info@aftgrupo.com', 'MI:SFQ'],
  ['sales@coastmetalstradersltd.co.ke', 'MI:SFQ'],
  ['ventas@dispragua.com', 'MI:SFQ'],
  ['compras@tuberplas.com', 'MI:SFQ'],
  ['sb@sbshop.lv', 'interrupted'],
  ['gestion@shureco-sl.com', 'interrupted'],
  ['almacenes@ferragut.com', 'interrupted'],
  ['sales@plumbflex.co.uk', 'interrupted'],
  ['purchasing@coremultifamily.com', 'interrupted'],
  ['sales@mkhardware.com.my', 'interrupted'],
  ['enquiries@aqualine.co.nz', 'interrupted'],
];

function connect() {
  return new Promise((resolve, reject) => {
    if (!PW) { reject(new Error('EMAIL_JINHONG_CLIENT_PASSWORD missing')); return; }
    const sock = tls.connect({ host: HOST, port: 993, servername: HOST }, () => resolve(sock));
    sock.once('error', reject);
  });
}

function readUntil(sock, marker, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`timeout waiting ${marker.slice(0, 6)}`)); }, timeoutMs);
    const onData = (d) => {
      buf += d.toString('utf8');
      if (buf.includes(marker)) { clearTimeout(timer); sock.removeListener('data', onData); resolve(buf); }
    };
    sock.on('data', onData);
    sock.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

/** RFC 3501 modified UTF-7 decode（网易中文文件夹名如 &XfJT0ZAB- = 已发送） */
function decodeMUtf7(s) {
  if (!s.includes('&')) return s;
  return s.replace(/&([A-Za-z0-9+,]*)-?/g, (m, b64) => {
    if (b64 === '') return '&';
    const base = b64.replace(/,/g, '/');
    const pad = base.length % 4 === 2 ? '==' : base.length % 4 === 3 ? '=' : '';
    try {
      const bytes = Buffer.from(base + pad, 'base64');
      return bytes.swap16().toString('utf16le');
    } catch { return m; }
  });
}

let n = 0;
const cmd = (sock, payload, timeoutMs = 90000) => {
  const t = `v${++n}`;
  sock.write(`${t} ${payload}\r\n`);
  return readUntil(sock, `${t} `, timeoutMs).then((buf) => buf);
};

function extractAddrs(lines) {
  const joined = lines.join(' ');
  const bare = joined.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
  return bare.map((s) => s.toLowerCase());
}

async function main() {
  const sock = await connect();
  const greet = await readUntil(sock, '* OK');
  console.log(`greeting OK (${greet.length} bytes)`);

  const login = await cmd(sock, `LOGIN "${EMAIL}" "${PW}"`);
  if (!/ OK\b/.test(login.split('\r\n').find((l) => l.startsWith('v1 ')) ?? '')) {
    throw new Error(`login rejected: ${login.slice(-160)}`);
  }
  console.log(`login OK ${EMAIL}`);

  const list = await cmd(sock, 'LIST "" "*"');
  console.log(`LIST raw (first 600):\n${list.split('\r\n').slice(0, 12).join('\n').slice(0, 600)}`);
  const decoded = [...list.matchAll(/"([^"]+)"/g)].map((m) => decodeMUtf7(m[1]));
  const candidates = decoded
    .filter((f) => /已发送|Sent/i.test(f) && !/草稿|Draft|垃圾|Junk|删除|Trash|SC/i.test(f));
  const sentName = candidates[0] ?? '已发送';
  const rawName = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1])[decoded.indexOf(sentName)] ?? sentName;
  console.log(`decoded folders: ${JSON.stringify(decoded)} -> using "${sentName}" (raw ${rawName})`);

  const sel = await cmd(sock, `SELECT ${JSON.stringify(rawName)}`);
  const selOk = /\bOK\b/.test(sel.split('\r\n').find((l) => l.startsWith('v3 ')) ?? '');
  if (!selOk) throw new Error(`SELECT failed: ${sel.slice(-200)}`);
  const total = Number(sel.match(/\[(\d+) MESSAGES\]/)?.[1] ?? 0);
  console.log(`sent messages total: ${total}`);

  const sr = await cmd(sock, 'SEARCH SINCE 25-Nov-2026');
  const ids = (sr.split('\r\n').find((l) => l.startsWith('* SEARCH')) ?? '')
    .replace('* SEARCH', '').trim().split(/\s+/).filter(Boolean).map(Number);
  if (!sr.includes('* SEARCH')) throw new Error(`SEARCH failed: ${sr.slice(-200)}`);
  console.log(`search SINCE 25-Nov-2026: ${ids.length} messages`);

  const found = new Map();
  for (const id of ids) {
    const fr = await cmd(sock, `FETCH ${id} (BODY.PEEK[HEADER.FIELDS (TO MESSAGE-ID DATE)])`);
    const msgId = fr.match(/^MESSAGE-ID:\s*(.+)$/im)?.[1]?.trim();
    const date = fr.match(/^DATE:\s*(.+)$/im)?.[1]?.trim();
    for (const a of extractAddrs(fr.split('\r\n'))) {
      if (!found.has(a)) found.set(a, { date, msgId, imapId: id });
    }
  }
  console.log(`unique To addresses in Sent since 11-25: ${found.size}`);

  let confirmedSent = 0, stillMissing = 0;
  console.log('\n--- per-recipient result ---');
  for (const [addr, kind] of RECIPIENTS) {
    const hit = found.get(addr.toLowerCase());
    if (hit) {
      confirmedSent++;
      console.log(`IN-SENT  [${kind}] ${addr} imapId=${hit.imapId} date=${hit.date ?? '?'} msgid=${hit.msgId ?? '?'}`);
    } else {
      stillMissing++;
      console.log(`NOT-SENT [${kind}] ${addr}`);
    }
  }
  console.log(`\nSUMMARY: in-sent=${confirmedSent} not-sent=${stillMissing} total=${RECIPIENTS.length}`);
  sock.write('v99 LOGOUT\r\n').catch?.(() => {});
  sock.destroy();
}

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
