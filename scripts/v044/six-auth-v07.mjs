/**
 * V0.7 P2b — six-account RAW IMAP/SMTP authentication against NetEase
 * (imap.qiye.163.com:993 / smtp.qiye.163.com:465, TLS), executed on a GitHub
 * runner because the campus network blocks direct mail-port egress.
 *
 * Passwords arrive via env (GitHub encrypted secrets); they are never printed.
 * Each account is tested independently — one failure must not block others.
 * Serial with a delay to respect NetEase auth throttling.
 *
 * Dispatch: gh workflow run email-mcp-ops.yml --ref feat/six-accounts-v0.6
 *   -f script=six-auth-v07.mjs -f run_id=v07-p2b
 */
import tls from 'node:tls';

const ACCOUNTS = [
  { id: 'jinhong-sales-01', email: 'jinhong.sales@spartina.tech', env: 'EMAIL_JINHONG_CLIENT_PASSWORD' },
  { id: 'jinhong-sales-02', email: 'jinhong.sales02@spartina.tech', env: 'EMAIL_JINHONG_SALES_02_CLIENT_PASSWORD' },
  { id: 'jinhong-sales-03', email: 'jinhong.sales03@spartina.tech', env: 'EMAIL_JINHONG_SALES_03_CLIENT_PASSWORD' },
  { id: 'jinhong-sales-04', email: 'jinhong.sales04@spartina.tech', env: 'EMAIL_JINHONG_SALES_04_CLIENT_PASSWORD' },
  { id: 'jinhong-sales-05', email: 'jinhong.sales05@spartina.tech', env: 'EMAIL_JINHONG_SALES_05_CLIENT_PASSWORD' },
  { id: 'ailandao-sales-01', email: 'ailandao.sales@spartina.tech', env: 'EMAIL_AILANDAO_SALES_01_CLIENT_PASSWORD' },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readUntil(sock, marker, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`timeout waiting for ${marker}`)); }, timeoutMs);
    const onData = (d) => {
      buf += d.toString('utf8');
      if (buf.includes(marker)) { clearTimeout(timer); sock.removeListener('data', onData); resolve(buf); }
    };
    sock.on('data', onData);
    sock.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

async function testImap(acc) {
  const pw = process.env[acc.env];
  if (!pw) return { ok: false, detail: 'env password missing (secret not provisioned)' };
  return new Promise((resolve) => {
    const sock = tls.connect({ host: 'imap.qiye.163.com', port: 993, servername: 'imap.qiye.163.com' }, async () => {
      try {
        const greet = await readUntil(sock, '* OK');
        sock.write(`a1 LOGIN "${acc.email}" "${pw}"\r\n`);
        const resp = await readUntil(sock, 'a1 ');
        const ok = /a1 OK/.test(resp);
        let detail = ok ? `auth OK` : (resp.match(/a1 (?:NO|BAD).*/)?.[0] ?? 'reject').slice(0, 90);
        if (ok) {
          sock.write('a2 LIST "" "*"\r\n');
          const list = await readUntil(sock, 'a2 ');
          const folders = (list.match(/"([^"]+)"/g) ?? []).length;
          sock.write('a3 SELECT INBOX\r\n');
          const sel = await readUntil(sock, 'a3 ');
          const msgs = sel.match(/\[([\d-]+) MESSAGES\]/)?.[1] ?? '?';
          detail += `; tls=${greet.includes('CAPABILITY') || greet.length > 0 ? 'yes' : 'no'}; folders~${folders}; INBOX=${msgs} msgs`;
        }
        sock.write('a9 LOGOUT\r\n');
        sock.destroy();
        resolve({ ok, detail });
      } catch (e) { sock.destroy(); resolve({ ok: false, detail: String(e.message ?? e).slice(0, 110) }); }
    });
    sock.setTimeout(25000, () => { sock.destroy(); resolve({ ok: false, detail: 'tcp/tls timeout' }); });
    sock.once('error', (e) => resolve({ ok: false, detail: `tls: ${String(e.message ?? e).slice(0, 90)}` }));
  });
}

async function testSmtp(acc) {
  const pw = process.env[acc.env];
  if (!pw) return { ok: false, detail: 'env password missing (secret not provisioned)' };
  return new Promise((resolve) => {
    const sock = tls.connect({ host: 'smtp.qiye.163.com', port: 465, servername: 'smtp.qiye.163.com' }, async () => {
      try {
        const greet = await readUntil(sock, '220 ');
        sock.write('EHLO spartina.tech\r\n');
        await readUntil(sock, '250 ');
        const b64 = Buffer.from(`\u0000${acc.email}\u0000${pw}`).toString('base64');
        sock.write(`AUTH PLAIN ${b64}\r\n`);
        const resp = await readUntil(sock, '2');
        const ok = /235 /.test(resp);
        sock.write('QUIT\r\n');
        sock.destroy();
        resolve({ ok, detail: ok ? `auth OK (greeting ${greet.slice(0, 30).trim()})` : resp.slice(-140).replace(/\r?\n/g, ' | ').slice(0, 120) });
      } catch (e) { sock.destroy(); resolve({ ok: false, detail: String(e.message ?? e).slice(0, 110) }); }
    });
    sock.setTimeout(25000, () => { sock.destroy(); resolve({ ok: false, detail: 'tcp/tls timeout' }); });
    sock.once('error', (e) => resolve({ ok: false, detail: `tls: ${String(e.message ?? e).slice(0, 90)}` }));
  });
}

let pass = 0, fail = 0;
for (const acc of ACCOUNTS) {
  const imap = await testImap(acc);
  await sleep(4000);
  const smtp = await testSmtp(acc);
  const status = imap.ok && smtp.ok ? 'PASS' : 'FAIL';
  if (status === 'PASS') pass++; else fail++;
  console.log(`${status} ${acc.id} ${acc.email}`);
  console.log(`  IMAP 993: ${imap.ok ? 'OK' : 'FAIL'} — ${imap.detail}`);
  console.log(`  SMTP 465: ${smtp.ok ? 'OK' : 'FAIL'} — ${smtp.detail}`);
  await sleep(5000);
}
console.log(`\nSUMMARY: ${pass}/${ACCOUNTS.length} accounts fully authenticated (IMAP+SMTP), ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
