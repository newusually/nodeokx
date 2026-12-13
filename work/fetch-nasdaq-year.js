/**
 * fetch-nasdaq-year.js —— 拉取纳斯达克100指数(券商TECH100)+OKX QQQ/US100 一年分时数据
 *
 * 券商: TECH100 (纳斯达克100指数, 26343点) M15/M5 bars, 分页 endTime 回溯
 * OKX:  QQQ-USDT-SWAP(纳指ETF 643) + US100-USDT-SWAP(纳斯达克100 26381) 15m/5m
 * 落库: /home/ubuntu/hqzx-sdk/data/nasdaq-link.sqlite
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { DatabaseSync } = require('node:sqlite');
const { login, req } = require('/home/ubuntu/hqzx-rest.js');

const OUT = '/home/ubuntu/hqzx-sdk/data/nasdaq-link.sqlite';
const CUTOFF = '2025-12-01T00:00:00Z';
const db = new DatabaseSync(OUT);

db.exec(`
CREATE TABLE IF NOT EXISTS bars (
  symbol TEXT NOT NULL,       -- TECH100 / QQQ / US100
  period TEXT NOT NULL,       -- M15 / M5 / 15m / 5m
  ts     INTEGER PRIMARY KEY, -- UTC ms
  o REAL, h REAL, l REAL, c REAL, v REAL,
  src TEXT,
  updatedAt INTEGER
);
CREATE INDEX IF NOT EXISTS ix_bars_sym_period ON bars(symbol, period, ts);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
`);

function isoToMs(s) { return Date.parse(s); }

function upsertBars(symbol, period, items, parseTime) {
  const ins = db.prepare(`INSERT INTO bars(symbol,period,ts,o,h,l,c,v,src,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(ts) DO UPDATE SET o=excluded.o,h=excluded.h,l=excluded.l,c=excluded.c,v=excluded.v,src=excluded.src,updatedAt=excluded.updatedAt`);
  let n = 0;
  const now = Date.now();
  for (const it of items) {
    const ts = parseTime(it);
    if (!isFinite(ts)) continue;
    ins.run(symbol, period, ts, +it.o || +it.open, +it.h || +it.high, +it.l || +it.low, +it.c || +it.close, +it.v || +it.volume || 0, it.src || 'broker', now);
    n++;
  }
  return n;
}

/* ---------- 券商 TECH100 ---------- */
async function fetchBroker(sess, period, brokerPeriod, maxPages) {
  let cursor = null, total = 0, pages = 0, earliest = null;
  while (pages < maxPages) {
    let url = `/capi/v2/market/instruments/TECH100/bars?period=${brokerPeriod}&limit=1000&accountId=${sess.accountId}`;
    if (cursor) url += '&endTime=' + encodeURIComponent(cursor);
    let b;
    for (let retry = 0; retry < 3; retry++) {
      try { b = await req(sess, 'GET', url); break; }
      catch (e) { if (retry === 2) throw e; await new Promise(r => setTimeout(r, 500 * (retry + 1))); }
    }
    const items = b.items || b.bars || [];
    if (!items.length) break;
    const rows = items.map(x => ({
      o: x.open, h: x.high, l: x.low, c: x.close, v: x.volume || 0,
      ts: isoToMs(x.time), src: 'broker', time: x.time,
    }));
    const n = upsertBars('TECH100', period, rows, r => r.ts);
    total += n; pages++;
    const t0 = items[0].time;
    earliest = t0;
    if (pages % 5 === 0) console.log(`  [TECH100 ${period}] 页${pages} 累计${total} 最早${t0}`);
    cursor = t0;
    if (t0 < CUTOFF) break;
  }
  console.log(`[TECH100 ${period}] 完成: ${total}根, ${pages}页, 最早${earliest}`);
  return { total, pages, earliest };
}

/* ---------- OKX ---------- */
function okxGet(pathWithQuery) {
  return new Promise((resolve, reject) => {
    const req = https.get({ host: 'www.okx.com', path: pathWithQuery,
      headers: { 'User-Agent': 'nasdaq-link/1.0', 'Accept': 'application/json' } }, res => {
      let buf = '';
      res.on('data', d => buf += d);
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('OKX JSON: ' + buf.slice(0, 80))); } });
    });
    req.setTimeout(12000, () => req.destroy(new Error('OKX timeout')));
    req.on('error', reject);
  });
}
async function okxCandles(instId, bar, period, maxPages) {
  let after = '', total = 0, pages = 0, earliest = null;
  while (pages < maxPages) {
    let url = `/api/v5/market/history-candles?instId=${instId}&bar=${bar}&limit=100${after ? '&after=' + after : ''}`;
    const r = await okxGet(url);
    if (r.code !== '0' || !r.data || !r.data.length) break;
    const items = r.data.map(x => ({
      o: x[1], h: x[2], l: x[3], c: x[4], v: x[5], ts: +x[0], src: 'okx',
    }));
    total += upsertBars(instId, period, items, r => +r.ts);
    pages++;
    const t0 = Math.min(...items.map(x => x.ts));
    earliest = new Date(t0).toISOString();
    after = String(t0);
    if (pages % 10 === 0) console.log(`  [${instId} ${period}] 页${pages} 累计${total} 最早${earliest}`);
    if (t0 < Date.parse(CUTOFF)) break;
    await new Promise(r => setTimeout(r, 120));
  }
  console.log(`[${instId} ${period}] 完成: ${total}根, ${pages}页, 最早${earliest}`);
  return { total, pages, earliest };
}

(async () => {
  console.log('=== 券商登录 ===');
  const sess = await login(crypto.randomUUID());
  console.log('登录OK, accounts:', sess.accounts.length);

  console.log('\n=== 券商 TECH100 一年数据 ===');
  await fetchBroker(sess, 'M15', 'M15', 40);
  await fetchBroker(sess, 'M5', 'M5', 100);

  console.log('\n=== OKX QQQ / US100 一年数据 ===');
  await okxCandles('QQQ-USDT-SWAP', '15m', '15m', 60);
  await okxCandles('QQQ-USDT-SWAP', '5m', '5m', 150);
  await okxCandles('US100-USDT-SWAP', '15m', '15m', 60);
  await okxCandles('US100-USDT-SWAP', '5m', '5m', 150);

  console.log('\n=== 落库统计 ===');
  const rows = db.prepare(`SELECT symbol,period,COUNT(*) n,datetime(MIN(ts)/1000,'unixepoch') tmin,datetime(MAX(ts)/1000,'unixepoch') tmax FROM bars GROUP BY symbol,period ORDER BY symbol,period`).all();
  for (const r of rows) console.log(`  ${r.symbol} ${r.period}: ${r.n}根 ${r.tmin} ~ ${r.tmax}`);
  db.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)').run('lastFetch', String(Date.now()));
  db.close();
  console.log('\n完成:', OUT);
})().catch(e => { console.error('FAIL', e.message, e.body ? JSON.stringify(e.body).slice(0, 300) : ''); process.exit(1); });
