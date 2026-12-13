'use strict';
/**
 * fetch-binance-5m.js —— 币安期货补 BTC/ETH 5m 一年K线（OKX历史接口深度不够）
 * endTime 往前翻页，落库到本地 kline 表（src=binance-fapi）
 */
const { DatabaseSync } = require('node:sqlite');
const https = require('https');

const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const PAIRS = [['BTC-USDT-SWAP', 'BTCUSDT'], ['ETH-USDT-SWAP', 'ETHUSDT']];
const CUTOFF = Date.now() - 366 * 86400000;
const SLEEP_MS = 300;

function get(url) {
  return new Promise((resolve, reject) => {
    const req = https.get({ host: 'fapi.binance.com', path: url, headers: { 'User-Agent': 'surge-fetch/1.0' } }, res => {
      let buf = ''; res.on('data', d => buf += d);
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    });
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchOne(sym, bSym) {
  const f = KDIR + '/' + sym + '-5m.sqlite';
  const db = new DatabaseSync(f);
  try { db.exec('PRAGMA busy_timeout=8000'); } catch (e) {}
  const ins = db.prepare('INSERT OR IGNORE INTO kline(ts,o,h,l,c,v,volCcy,volQuote,confirm,src,updatedAt) VALUES(?,?,?,?,?,?,?,?,1,?,?)');
  /* 断点续拉：从库内最旧一根开始往前翻，已存在的行 INSERT OR IGNORE 跳过 */
  const minRow = db.prepare('SELECT MIN(ts) t0 FROM kline').get();
  let end = (minRow && minRow.t0 ? minRow.t0 : Date.now()) - 1;
  let pages = 0, total = 0, oldest = Infinity;
  while (end > CUTOFF && pages < 2000) {
    let rows;
    try { rows = await get('/fapi/v1/klines?symbol=' + bSym + '&interval=5m&limit=1000&endTime=' + end); }
    catch (e) { console.log(sym, '请求失败重试', e.message); await sleep(2000); continue; }
    if (!Array.isArray(rows) || !rows.length) break;
    for (const r of rows) {
      const ts = +r[0];
      const r0 = ins.run(ts, +r[1], +r[2], +r[3], +r[4], +r[5], +r[7] || 0, +r[9] || 0, 'binance-fapi', Date.now());
      if (r0.changes > 0) total++;
      if (ts < oldest) oldest = ts;
    }
    end = +rows[0][0] - 1; // 本页最早一根前一毫秒
    pages++;
    if (pages % 20 === 0) console.log(sym, '页', pages, '新插', total, '最早', new Date(oldest).toISOString());
    await sleep(SLEEP_MS);
  }
  const st = db.prepare('SELECT COUNT(*) n, MIN(ts) t0, MAX(ts) t1 FROM kline').get();
  db.close();
  console.log(sym, '5m 完成: 页', pages, '新插', total, '| 库内', st.n,
    new Date(st.t0).toISOString(), '~', new Date(st.t1).toISOString());
}

(async () => {
  for (const [sym, bSym] of PAIRS) await fetchOne(sym, bSym);
  console.log('全部完成');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
