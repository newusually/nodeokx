'use strict';
/**
 * fetch-okx-5m-year.js —— 从 OKX 拉 BTC/ETH 5m 一年K线，补齐本地库（本地只有8天）
 * 分页用 after 参数往前翻，落库 kline 表（confirm=1, src=history-candles）
 */
const { DatabaseSync } = require('node:sqlite');
const https = require('https');

const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const SYMBOLS = ['BTC-USDT-SWAP', 'ETH-USDT-SWAP'];
const BAR = '5m';
const CUTOFF = Date.now() - 366 * 86400000; // 一年多一点
const SLEEP_MS = 260; // <10 req/2s 限速

function get(url) {
  return new Promise((resolve, reject) => {
    const req = https.get({ host: 'www.okx.com', path: url, headers: { 'User-Agent': 'surge-fetch/1.0' } }, res => {
      let buf = ''; res.on('data', d => buf += d);
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    });
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchSym(sym) {
  const f = KDIR + '/' + sym + '-' + BAR + '.sqlite';
  const db = new DatabaseSync(f);
  const ins = db.prepare('INSERT OR IGNORE INTO kline(ts,o,h,l,c,v,volCcy,volQuote,confirm,src,updatedAt) VALUES(?,?,?,?,?,?,?,?,1,?,?)');
  let after = Date.now(), pages = 0, total = 0, oldest = null;
  while (after > CUTOFF && pages < 2000) {
    let j;
    try { j = await get('/api/v5/market/history-candles?instId=' + sym + '&bar=' + BAR + '&after=' + after + '&limit=100'); }
    catch (e) { console.log(sym, '请求失败重试', e.message); await sleep(2000); continue; }
    const rows = j.data || [];
    if (!rows.length) break;
    for (const r of rows) {
      const ts = +r[0], o = +r[1], h = +r[2], l = +r[3], c = +r[4], v = +r[5];
      const r0 = ins.run(ts, o, h, l, c, v, +r[6] || 0, +r[7] || 0, 'history-candles', Date.now());
      if (r0.changes > 0) total++;
      if (!oldest || ts < oldest) oldest = ts;
    }
    after = +rows[rows.length - 1][0]; // 本页最早一根，继续往前翻
    pages++;
    if (pages % 100 === 0) console.log(sym, '页', pages, '累计新插', total, '最早', new Date(oldest).toISOString());
    await sleep(SLEEP_MS);
  }
  const st = db.prepare('SELECT COUNT(*) n, MIN(ts) t0, MAX(ts) t1 FROM kline').get();
  db.close();
  console.log(sym, BAR, '完成: 页', pages, '新插', total, '| 库内', st.n,
    new Date(st.t0).toISOString(), '~', new Date(st.t1).toISOString());
}

(async () => {
  for (const sym of SYMBOLS) { await fetchSym(sym); }
  console.log('全部完成');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
