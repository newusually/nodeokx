/* QQQ 5m 面板统一存储层
 * ============================================================
 * 2026-12-06 改造：全部数据统一进 lib/db.js 的统一库
 *   · 主图 K线      → kline 表
 *   · 副图 Taker    → taker 表（与 kline.ts 一一对应）
 *   · 逐笔明细      → trade_raw 表（券商原样全量）
 *   · rubik 原始    → rubik_raw 表
 *   · 行情快照      → ticker 表
 *   · 信号结论      → signal 表（后台算完落库，前端只读）
 *
 * 本文件保留对外 API 形态（saveKline/loadKline/...），内部实现改走 db.js，
 * 便于上层（download.js / panel-server.js）平滑切换。
 */
'use strict';
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const db = require('./db');
const ctx = require('./ctx');
const Rule = require('../signal-rule');

const ROOT = path.resolve(__dirname, '..');
const INST = 'QQQ-USDT-SWAP';
const BAR = '15m';

/* 旧的月分片 K 线库（oqt-quant-node 布局）——保留为归档来源，只读用于迁移 */
const KS = require('./kstore');
const LEGACY_DIR = KS.KLINE_DIR;

/* ------------------------------------------------------------ 月分片归档 */
/* 写月分片：保持与旧项目一致（归档备份），同时写统一库 */
function parts(ts) {
  const d = new Date(Number(ts));
  return {
    d: d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0'),
    ym: d.getUTCFullYear() * 100 + d.getUTCMonth() + 1
  };
}

function archiveKline(rows) {
  try {
    const groups = new Map();
    for (const r of rows) {
      const ts = +r.ts;
      if (!isFinite(ts)) continue;
      const p = parts(ts);
      if (!groups.has(p.ym)) groups.set(p.ym, []);
      groups.get(p.ym).push({ ts, d: p.d, ym: p.ym, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +r.v });
    }
    for (const [ym, g] of groups) {
      const d = KS.openMonth(BAR, ctx.inst(), ym);
      try {
        const ins = d.prepare('INSERT OR REPLACE INTO kline (ts,d,ym,o,h,l,c,v) VALUES (?,?,?,?,?,?,?,?)');
        d.exec('BEGIN');
        try { for (const r of g) ins.run(r.ts, r.d, r.ym, r.o, r.h, r.l, r.c, r.v); d.exec('COMMIT'); }
        catch (e) { try { d.exec('ROLLBACK'); } catch (_) {} throw e; }
      } finally { try { d.close(); } catch (e) {} }
    }
  } catch (e) { /* 归档失败不影响主流程 */ }
}

/* ------------------------------------------------------------ 主图 K 线 */
function saveKline(rows, instId, bar) {
  if (!rows || !rows.length) return { got: 0, added: 0 };
  const norm = rows.map(r => ({
    ts: Math.floor(+r.ts / 1000) * 1000,
    o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +r.v,
    volCcy: r.volCcy == null ? null : +r.volCcy,
    volQuote: r.volQuote == null ? null : +r.volQuote,
    confirm: r.confirm == null ? null : +r.confirm
  }));
  const res = db.saveKline(norm, 'history-candles');
  archiveKline(norm);
  return res;
}

/* ★主图 K 线：游标分页
 *   before>0 → 取该时间之前（向左翻历史）；from/to → 区间过滤
 *   返回 {rows,count,total,first,last,hasMore} —— 前端一次拿到本页 + 分页元信息 */
function loadKline(limit, beforeTs, fromTs, toTs) {
  return db.loadKline(limit, beforeTs, fromTs, toTs);
}

/* ★统一分页封装（前端左移分页直接用这个） */
function klinePage(opt) { return db.klinePage(opt || {}); }

function klineStats() { return db.klineStats(); }

/* ------------------------------------------------------------ 副图 Taker */
/* rows: [{ts,buy,sell,buyUsd,sellUsd,trades,src}] */
function saveTaker(rows) {
  if (!rows || !rows.length) return { got: 0, added: 0 };
  return db.saveTaker(rows);
}

/* 从逐笔明细聚合出 5 分钟桶（权威口径：真实成交张数）
 * fromTs>0 → 只重算该时间之后的桶（增量，回填时用，避免全表扫）
 * ★返回 maxTs：调用方据此知道这次聚合覆盖到哪个桶（用于区间信号重算）
 * ★注意：这条是「从 fromTs 一直扫到表尾」的语义，回填通道（fromTs 很旧）实测 952ms，
 *   新代码一律改用 saveTapeFromBuckets（精确桶集合，走索引，毫秒级）。 */
function saveTapeFromRaw(fromTs) {
  const rows = db.aggregateTrades(300000, fromTs || 0);
  if (!rows.length) return { got: 0, added: 0, maxTs: 0 };
  const r = db.saveTaker(rows);
  let maxTs = 0;
  for (const x of rows) { const t = +x.ts || 0; if (t > maxTs) maxTs = t; }
  return { got: r.got, added: r.added, maxTs: maxTs };
}

/* ★精确桶聚合（增量主力路径）：只重算【本批新成交改动过的桶】。
 *   bucketList = db.saveTrades() 返回的 buckets（新增成交所属的 5 分钟桶）。
 *   走 ix_trade_bucket 索引 → 毫秒级；结果与全量重算完全等价。
 *   ★返回 minTs/maxTs：本次真正被改动的桶区间，
 *     调用方据此做【窄区间】信号重算（而不是从最早桶一路重算到最新）。 */
function saveTapeFromBuckets(bucketList) {
  const rows = db.aggregateTradeBuckets(bucketList);
  if (!rows.length) return { got: 0, added: 0, minTs: 0, maxTs: 0 };
  const r = db.saveTaker(rows);
  let minTs = 0, maxTs = 0;
  for (const x of rows) {
    const t = +x.ts || 0;
    if (!minTs || t < minTs) minTs = t;
    if (t > maxTs) maxTs = t;
  }
  return { got: r.got, added: r.added, minTs: minTs, maxTs: maxTs };
}

/* ★副图 taker：支持区间 + 条数上限（前端左移分页时只取该区间，不全量拉） */
function loadTaker(fromTs, toTs, limit) { return db.loadTaker(fromTs, toTs, limit); }

/* 兼容旧名：merged = taker 表（已内置 tape 优先） */
function loadTakerMerged(fromTs, toTs, limit) { return db.loadTaker(fromTs, toTs, limit); }

/* ★O(1) 统计（meta 计数器），不再全表扫 trade_raw */
function tapeCount() { return db.tradeRawStats().count; }
function tapeRows(fromTs) { return db.loadTaker(fromTs); }
function tapeStats() { return db.tradeRawStats(); }
function takerStats() { return db.takerStats(); }
/* ★taker 覆盖起点（O(1) 单列 MIN 查询，永远最新，不受统计缓存影响） */
function takerFirst() { return db.takerFirst(); }

/* ------------------------------------------------------------ 逐笔明细 */
function saveTrades(rows) {
  const res = db.saveTrades(rows);
  return res;
}
function saveTape(rows) {
  /* 兼容旧调用：直接给 5 分钟桶 */
  return db.saveTaker((rows || []).map(r => ({ ts: r.ts, buy: r.buy, sell: r.sell, buyUsd: r.buyUsd, sellUsd: r.sellUsd, trades: r.trades, src: 'tape' })));
}

/* ------------------------------------------------------------ 价格映射（按品种隔离） */
const _pxCache = new Map(); // instId -> {at,map}
function priceMap(ttlMs) {
  const now = Date.now();
  const ttl = ttlMs == null ? 10000 : Math.max(0, +ttlMs);
  const k = ctx.inst();
  const c = _pxCache.get(k);
  if (c && c.map.size && now - c.at < ttl) return c.map;
  const m = db.priceMap(0);
  _pxCache.set(k, { at: now, map: m });
  return m;
}

/* ------------------------------------------------------------ 信号 */
function isBuySignal(r, rows, i) { return Rule.isBuy(r, rows, i); }
function isSellSignal(r, rows, i) { return Rule.isSell(r, rows, i); }

/* 信号结论全部来自数据库 signal 表（由后台任务计算并落库）
 * opt: { from, to, dir('buy'|'sell'|'all'), offset, asc, tail } */
function signals(limit, mode, opt) {
  return db.loadSignals(mode || 'spike', limit || 50, false, opt || {});
}
/* ★最新 N 条信号（升序返回，末尾是最新）—— /api/live 的增量判断用这个 */
function signalsTail(limit, mode, opt) {
  opt = opt || {};
  opt.tail = true;
  return db.loadSignals(mode || 'spike', limit || 50, false, opt);
}
function countSignals(mode, opt) { return db.countSignals(mode || 'spike', opt || {}); }
/* ★信号映射（前端 K 线画火箭）
 *   opt: { from, to, limit } —— 左移分页时只拉该区间，避免每次全量往返 */
function signalMap(mode, opt) {
  opt = opt || {};
  return db.loadSignalMap(mode || 'spike', opt.from || 0, opt.to || 0, opt.limit || 0);
}
/* 按天汇总 */
function signalDays(mode, from, to) { return db.signalStatsByDay(mode || 'spike', from || 0, to || 0); }
/* ★视图：所有买卖信号汇总成一张宽表 */
function signalView(mode, opt) { return db.signalViewRows(mode || 'spike', opt || {}); }
function saveSignals(rows) { return db.saveSignals(rows); }
function markNotified(ts, msg, dir) { db.markNotified(ts, msg, dir); }
function wasNotified(ts) {
  try { return !!db.loadSignals(null, 0, false).find(s => +s.ts === +ts && s.notifiedAt > 0); }
  catch (e) { return false; }
}
function signalStats() { return db.signalStats(); }

module.exports = {
  ROOT, INST, BAR, LEGACY_DIR,
  saveKline, loadKline, klinePage, klineStats,
  saveTaker, saveTape, saveTapeFromRaw, saveTapeFromBuckets, saveTrades,
  tapeCount, tapeRows, tapeStats, loadTaker, loadTakerMerged, takerStats, takerFirst,
  priceMap, isBuySignal, isSellSignal, signals, signalsTail, countSignals, signalMap, signalDays, signalView,
  saveSignals, markNotified, wasNotified, signalStats,
  db, Rule
};
