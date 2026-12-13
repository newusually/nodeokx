/**
 * fetch-broker-link.js —— 券商同源联动数据（全部一年 M15）
 * TECH100(纳指100) / SP500(标普) / DJ30(道指) / NVDA / TSM / NFLX
 * 修复: 主键改为 (symbol,period,ts) 复合键，避免M5/M15时间戳覆盖
 */
'use strict';
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { login, req } = require('/home/ubuntu/hqzx-rest.js');

const OUT = '/home/ubuntu/hqzx-sdk/data/nasdaq-link.sqlite';
const CUTOFF = '2025-12-01T00:00:00Z';
const SYMBOLS = ['TECH100', 'SP500', 'DJ30', 'NVDA', 'TSM', 'NFLX'];
const db = new DatabaseSync(OUT);

// 重建 bars 表（复合主键）
db.exec(`DROP TABLE IF EXISTS bars_old;
ALTER TABLE bars RENAME TO bars_old;
CREATE TABLE bars (
  symbol TEXT NOT NULL, period TEXT NOT NULL, ts INTEGER NOT NULL,
  o REAL, h REAL, l REAL, c REAL, v REAL, src TEXT, updatedAt INTEGER,
  PRIMARY KEY(symbol, period, ts)
);
INSERT OR IGNORE INTO bars SELECT symbol,period,ts,o,h,l,c,v,src,updatedAt FROM bars_old;
DROP TABLE bars_old;
CREATE INDEX IF NOT EXISTS ix_bars ON bars(symbol,period,ts);
`);
console.log('表结构已修复为复合主键');

function upsert(symbol, period, items) {
  const ins = db.prepare(`INSERT INTO bars(symbol,period,ts,o,h,l,c,v,src,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(symbol,period,ts) DO UPDATE SET o=excluded.o,h=excluded.h,l=excluded.l,c=excluded.c,v=excluded.v,updatedAt=excluded.updatedAt`);
  let n = 0, now = Date.now();
  for (const it of items) {
    const ts = Date.parse(it.time);
    if (!isFinite(ts)) continue;
    ins.run(symbol, period, ts, +it.open, +it.high, +it.low, +it.close, +it.volume || 0, 'broker', now);
    n++;
  }
  return n;
}

async function fetch(sess, symbol, period, brokerPeriod, maxPages) {
  let cursor = null, total = 0, pages = 0, earliest = null;
  while (pages < maxPages) {
    let url = `/capi/v2/market/instruments/${symbol}/bars?period=${brokerPeriod}&limit=1000&accountId=${sess.accountId}`;
    if (cursor) url += '&endTime=' + encodeURIComponent(cursor);
    let b;
    for (let retry = 0; retry < 3; retry++) {
      try { b = await req(sess, 'GET', url); break; }
      catch (e) { if (retry === 2) throw e; await new Promise(r => setTimeout(r, 400 * (retry + 1))); }
    }
    const items = b.items || [];
    if (!items.length) break;
    total += upsert(symbol, period, items);
    pages++;
    const t0 = items[0].time;
    earliest = t0;
    cursor = t0;
    if (pages % 10 === 0) console.log(`  [${symbol} ${period}] 页${pages} 累计${total} 最早${t0}`);
    if (t0 < CUTOFF) break;
  }
  console.log(`[${symbol} ${period}] 完成: ${total}根, ${pages}页, 最早${earliest}`);
  return { total, pages, earliest };
}

(async () => {
  const sess = await login(crypto.randomUUID());
  console.log('券商登录OK');
  for (const sym of SYMBOLS) {
    try { await fetch(sess, sym, 'M15', 'M15', 40); }
    catch (e) { console.log(`[${sym}] 失败: ${e.message}`); }
  }
  console.log('\n=== 落库统计 ===');
  const rows = db.prepare(`SELECT symbol,period,COUNT(*) n,datetime(MIN(ts)/1000,'unixepoch') tmin,datetime(MAX(ts)/1000,'unixepoch') tmax FROM bars GROUP BY symbol,period ORDER BY symbol,period`).all();
  for (const r of rows) console.log(`  ${r.symbol} ${r.period}: ${r.n}根 ${r.tmin} ~ ${r.tmax}`);
  db.close();
  console.log('完成');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
