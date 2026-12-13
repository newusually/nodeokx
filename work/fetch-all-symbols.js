'use strict';
/**
 * fetch-all-symbols.js —— 所有 OKX 合约 × 15m/5m 一年K线补充（用于暴涨概率训练/标记）
 * 品种来源：本地 KLINE_DIR 全部 *-1m.sqlite；可拉取的以币安期货 exchangeInfo 为准
 * 断点续拉：从各库最旧一根继续往前翻；OKX 本地已有的行 INSERT OR IGNORE 跳过
 * 结果：每品种每周期尽量覆盖一年（2025-12 至今）
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const https = require('https');

const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const CUTOFF = Date.now() - 366 * 86400000;
const SLEEP_MS = 240;
const PERIODS = ['15m', '5m'];
const BIN_MS = { '15m': '15m', '5m': '5m' };

function get(host, p2) {
  return new Promise((resolve, reject) => {
    const req = https.get({ host, path: p2, headers: { 'User-Agent': 'surge-fetch/1.0' } }, res => {
      let buf = ''; res.on('data', d => buf += d);
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    });
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function binanceSymbols() {
  const j = await get('fapi.binance.com', '/fapi/v1/exchangeInfo');
  const set = new Set();
  for (const s of (j.symbols || [])) {
    if (s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT' && s.status === 'TRADING') set.add(s.symbol);
  }
  return set;
}

async function fetchOne(sym, period, bSym) {
  const f = path.join(KDIR, sym + '-' + period + '.sqlite');
  const db = new DatabaseSync(f);
  try { db.exec('PRAGMA busy_timeout=8000'); } catch (e) {}
  const have = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='kline'").get();
  if (!have) { db.exec(`CREATE TABLE IF NOT EXISTS kline(ts INTEGER PRIMARY KEY,o REAL,h REAL,l REAL,c REAL,v REAL,volCcy REAL,volQuote REAL,confirm INTEGER,src TEXT,updatedAt INTEGER)`); }
  const ins = db.prepare('INSERT OR IGNORE INTO kline(ts,o,h,l,c,v,volCcy,volQuote,confirm,src,updatedAt) VALUES(?,?,?,?,?,?,?,?,1,?,?)');
  const minRow = db.prepare('SELECT MIN(ts) t0, COUNT(*) n FROM kline').get();
  let end = (minRow && minRow.t0 ? minRow.t0 : Date.now()) - 1;
  // 已覆盖一年以上则跳过
  if (minRow && minRow.t0 && minRow.t0 <= CUTOFF) { db.close(); return { skipped: true, n: minRow.n }; }
  let pages = 0, total = 0;
  while (end > CUTOFF && pages < 1200) {
    let rows;
    try { rows = await get('fapi.binance.com', '/fapi/v1/klines?symbol=' + bSym + '&interval=' + (BIN_MS[period] || period) + '&limit=1000&endTime=' + end); }
    catch (e) { await sleep(2000); continue; }
    if (!Array.isArray(rows) || !rows.length) break;
    for (const r of rows) {
      const r0 = ins.run(+r[0], +r[1], +r[2], +r[3], +r[4], +r[5], +r[7] || 0, +r[9] || 0, 'binance-fapi', Date.now());
      if (r0.changes > 0) total++;
    }
    end = +rows[0][0] - 1;
    pages++;
    if (pages % 20 === 0) await sleep(SLEEP_MS); else await sleep(SLEEP_MS);
  }
  const st = db.prepare('SELECT COUNT(*) n, MIN(ts) t0 FROM kline').get();
  db.close();
  return { skipped: false, total, n: st.n, oldest: st.t0 ? new Date(st.t0).toISOString().slice(0, 10) : null };
}

(async () => {
  console.log('== 全合约K线补充开始 ==');
  const set = await binanceSymbols();
  console.log('币安期货可交易USDT永续:', set.size);
  const syms = fs.readdirSync(KDIR).filter(f => f.endsWith('-1m.sqlite')).map(f => f.replace(/-1m\.sqlite$/, ''));
  console.log('本地1m库品种:', syms.length);
  const jobs = [];
  for (const sym of syms) {
    const bSym = sym.replace('-USDT-SWAP', '') + 'USDT'; // OKX BTC-USDT-SWAP → 币安 BTCUSDT
    if (!sym.endsWith('-USDT-SWAP')) continue;
    if (!set.has(bSym)) continue;
    jobs.push({ sym, bSym });
  }
  console.log('匹配币安期货:', jobs.length, '个品种 ×', PERIODS.length, '周期');
  const doneFile = '/home/ubuntu/fetch-all-done.json';
  let done = {};
  try { done = JSON.parse(fs.readFileSync(doneFile, 'utf8')); } catch (e) {}
  let i = 0;
  for (const j of jobs) {
    for (const period of PERIODS) {
      const key = j.sym + '|' + period;
      if (done[key]) { continue; }
      i++;
      try {
        const r = await fetchOne(j.sym, period, j.bSym);
        done[key] = r;
        if (i % 10 === 0 || (r && !r.skipped)) {
          console.log('[' + i + '/' + jobs.length * PERIODS.length + ']', j.sym, period, JSON.stringify(r));
          fs.writeFileSync(doneFile, JSON.stringify(done));
        }
      } catch (e) { console.error(j.sym, period, 'FAIL', e.message); }
      await sleep(SLEEP_MS);
    }
  }
  fs.writeFileSync(doneFile, JSON.stringify(done));
  console.log('== 全部完成 ==');
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
