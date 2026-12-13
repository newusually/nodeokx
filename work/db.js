/* 统一数据库层（SQLite / node:sqlite）
 * ============================================================
 * 设计目标（用户 2026-12-06 需求）：
 *   1. 主图数据、副图数据、逐笔明细、rubik 原始、行情快照全部落库；
 *   2. 多张表之间通过 ts 一一对应，主图 K 线 ↔ 副图 Taker B/S；
 *   3. 所有从券商拉到的原始响应先入 raw 表，再由后台聚合成业务表；
 *   4. 网页/API 只读数据库，不再在请求路径上直连行情源；
 *   5. 信号判定与钉钉发送在数据库后台完成，结论落 signal 表供前端读取。
 *
 * 表清单：
 *   kline      主图 K 线       ts PK ─┐
 *   taker      副图 Taker B/S  ts PK ─┴─ 同 ts 一一对应
 *   trade_raw  逐笔成交明细（券商原样，全量保存）
 *   rubik_raw  rubik taker-volume 原始 USDT 成交额
 *   ticker     行情快照历史
 *   signal     后台算出的买入信号结论（含钉钉发送状态）
 *   sync_log   每次同步任务的审计日志
 *   meta       键值元信息（游标 / 覆盖范围 / 版本）
 */
'use strict';
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const ctx = require('./ctx');

const ROOT = path.resolve(__dirname, '..');
const DB_DIR = path.join(ROOT, 'data/broker/panel');
const SCHEMA_VERSION = '3';

const DDL = `
CREATE TABLE IF NOT EXISTS kline (
  ts       INTEGER PRIMARY KEY,   -- K线开始时间(ms)，与 taker.ts 严格对应
  o REAL, h REAL, l REAL, c REAL, v REAL,
  volCcy  REAL,                  -- 券商原始字段：计价货币成交量
  volQuote REAL,                 -- 券商原始字段：计价货币成交额
  confirm INTEGER,               -- 券商原始字段：0未收盘 1已收盘
  src     TEXT,                  -- 来源：candles / history-candles
  updatedAt INTEGER
);
CREATE TABLE IF NOT EXISTS taker (
  ts     INTEGER PRIMARY KEY,     -- 与 kline.ts 同值 → 主副图一一对应
  buy    REAL,                    -- 主动买（合约张数）
  sell   REAL,                    -- 主动卖（合约张数）
  buyUsd REAL,
  sellUsd REAL,
  trades INTEGER,                 -- 该根成交笔数
  src    TEXT,                    -- tape(逐笔真实) / rubik(金额换算)
  updatedAt INTEGER
);
CREATE TABLE IF NOT EXISTS trade_raw (
  tradeId  TEXT PRIMARY KEY,      -- 券商成交编号（去重键）
  ts       INTEGER,               -- 成交时间(ms)
  bucketTs INTEGER,               -- 归属的 5 分钟 K 线时间（= ts 向下取整）
  px       REAL,                  -- 成交价
  sz       REAL,                  -- 成交张数
  side     TEXT,                  -- buy / sell
  fetchedAt INTEGER
);
CREATE TABLE IF NOT EXISTS rubik_raw (
  ts        INTEGER PRIMARY KEY,  -- rubik 原始时间戳（比 K 线晚一根）
  buyUsd    REAL,                 -- 券商原始：主动买成交额(USDT)
  sellUsd   REAL,                 -- 券商原始：主动卖成交额(USDT)
  fetchedAt INTEGER
);
CREATE TABLE IF NOT EXISTS ticker (
  ts        INTEGER PRIMARY KEY,  -- 快照时间
  last REAL, bidPx REAL, askPx REAL,
  open24h REAL, high24h REAL, low24h REAL,
  vol24h REAL, volCcy24h REAL,
  fetchedAt INTEGER
);
CREATE TABLE IF NOT EXISTS signal (
  ts         INTEGER PRIMARY KEY, -- 与 taker.ts 同值
  mode       TEXT,
  buy        REAL,                -- 买2
  sell       REAL,                -- 卖2
  buy1       REAL,                -- 买1（前一根主动买）
  sell1      REAL,                -- 卖1（前一根主动卖）
  isBuy      INTEGER,             -- 1=命中买入信号
  isSell     INTEGER,             -- 1=命中卖出信号
  signalType TEXT,                -- buy / sell（该根命中的方向）
  close      REAL,                -- 对应 K 线收盘价
  notifiedAt INTEGER,             -- 钉钉发送成功时间（0=未发）
  createdAt  INTEGER,
  msg        TEXT,
  period     TEXT,                -- 分时周期 5m/15m
  strategy   TEXT                 -- 策略名称
);
CREATE TABLE IF NOT EXISTS sync_log (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  at    INTEGER,
  task  TEXT,
  got   INTEGER,
  added INTEGER,
  err   TEXT
);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE INDEX IF NOT EXISTS ix_trade_bucket ON trade_raw(bucketTs);
CREATE INDEX IF NOT EXISTS ix_trade_ts     ON trade_raw(ts);
CREATE INDEX IF NOT EXISTS ix_signal_mode ON signal(mode, isBuy, notifiedAt);
CREATE INDEX IF NOT EXISTS ix_taker_src   ON taker(src);
CREATE INDEX IF NOT EXISTS ix_signal_type ON signal(signalType, ts);

/* ★★ 视图：所有【买卖信号命中】汇总成一张可直接查询的表
 *   把 signal（后台结论）+ taker（真实张数）+ kline（收盘价）三表 JOIN 成一张宽表，
 *   方便直接用 SQL 查「某天所有买卖信号」「某段区间命中统计」。
 *   ★只含命中行（isBuy=1 或 isSell=1），未命中的 K 线不在此视图中。 */
CREATE VIEW IF NOT EXISTS v_signal_all AS
SELECT
  s.ts,
  datetime(s.ts/1000, 'unixepoch', '+8 hours') AS dt_bj,
  date(s.ts/1000, 'unixepoch', '+8 hours')      AS day_bj,
  time(s.ts/1000, 'unixepoch', '+8 hours')      AS tm_bj,
  s.mode,
  s.signalType,
  CASE WHEN s.isBuy=1 THEN 'BUY' WHEN s.isSell=1 THEN 'SELL' ELSE '' END AS dir,
  s.isBuy, s.isSell,
  s.buy   AS buy2,  s.sell  AS sell2,
  s.buy1, s.sell1,
  (s.buy - s.buy1)   AS buyJump,
  (s.sell - s.sell1) AS sellJump,
  s.close,
  t.src,
  t.trades,
  CASE WHEN s.notifiedAt > 0 THEN 1 ELSE 0 END AS notified,
  s.notifiedAt
FROM signal s
LEFT JOIN taker  t ON t.ts = s.ts
LEFT JOIN kline  k ON k.ts = s.ts
WHERE s.isBuy = 1 OR s.isSell = 1;

/* ★★ 视图：按天汇总的买卖信号统计表 */
CREATE VIEW IF NOT EXISTS v_signal_daily AS
SELECT
  date(ts/1000, 'unixepoch', '+8 hours') AS day_bj,
  COUNT(*)                     AS total,
  SUM(CASE WHEN isBuy=1  THEN 1 ELSE 0 END) AS buys,
  SUM(CASE WHEN isSell=1 THEN 1 ELSE 0 END) AS sells,
  SUM(buy)   AS sumBuy,
  SUM(sell)  AS sumSell,
  MIN(ts)    AS firstTs,
  MAX(ts)    AS lastTs
FROM signal
WHERE isBuy=1 OR isSell=1
GROUP BY day_bj
ORDER BY day_bj;
`;

/* ------------------------------------------------------------ 连接管理（多品种连接池） */
/* ★每个 instId 一个独立库文件，连接按 instId 缓存；conn() 无参时读当前 ctx 品种。
 *   这样上层几十个 conn() 调用点无需改动，自动按品种隔离。 */
const _dbPool = new Map();

function dbFile(instId, bar) {
  const safe = String(instId || 'XAUUSD').replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(DB_DIR, safe + '-' + String(bar || '15m') + '.sqlite');
}

function open(instId, bar) {
  const inst = instId || ctx.inst();
  const f = dbFile(inst, bar);
  if (_dbPool.has(f)) return _dbPool.get(f);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const d = new DatabaseSync(f);
  d.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=30000; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;');
  d.exec(DDL);
  migrateColumns(d);
  _dbPool.set(f, d);
  try { d.prepare('INSERT OR REPLACE INTO meta (k,v) VALUES (?,?)').run('schema_version', SCHEMA_VERSION); } catch (e) {}
  return d;
}

/* 幂等列迁移：老库加字段（SQLite 不支持 IF NOT EXISTS 的 ADD COLUMN，用 PRAGMA 判断） */
function migrateColumns(d) {
  /* ★视图定义可能升级 → 先 DROP 再由 DDL 重建（CREATE VIEW IF NOT EXISTS 不会更新旧定义） */
  try { d.exec('DROP VIEW IF EXISTS v_signal_all'); } catch (e) {}
  try { d.exec('DROP VIEW IF EXISTS v_signal_daily'); } catch (e) {}
  try { d.exec(DDL); } catch (e) {}
  const adds = [
    ['signal', 'sell1', 'REAL'],
    ['signal', 'isSell', 'INTEGER DEFAULT 0'],
    ['signal', 'signalType', 'TEXT'],
    ['signal', 'notifiedDir', 'TEXT']
  ];
  for (const [tbl, col, typ] of adds) {
    try {
      const cols = d.prepare('PRAGMA table_info(' + tbl + ')').all();
      if (!cols.length) continue;
      if (cols.some(c => c.name === col)) continue;
      d.exec('ALTER TABLE ' + tbl + ' ADD COLUMN ' + col + ' ' + typ);
    } catch (e) {}
  }
  try { d.exec('CREATE INDEX IF NOT EXISTS ix_signal_type ON signal(signalType, ts)'); } catch (e) {}
}

function conn(instId, barId) { return open(instId || ctx.inst(), barId || ctx.bar()); }  /* ★按周期上下文选库 */

/* ------------------------------------------------------------ 通用工具 */
function nowMs() { return Date.now(); }

function metaGet(k, def) {
  try {
    const r = conn().prepare('SELECT v FROM meta WHERE k=?').get(String(k));
    return r ? r.v : def;
  } catch (e) { return def; }
}
function metaSet(k, v) {
  try { conn().prepare('INSERT OR REPLACE INTO meta (k,v) VALUES (?,?)').run(String(k), String(v)); } catch (e) {}
}

function tx(fn) {
  const d = conn();
  try { d.exec('BEGIN'); } catch (e) { return fn(); }
  try { const r = fn(); try { d.exec('COMMIT'); } catch (e) {} return r; }
  catch (e) { try { d.exec('ROLLBACK'); } catch (e2) {} throw e; }
}

function logSync(task, got, added, err) {
  try {
    conn().prepare('INSERT INTO sync_log (at,task,got,added,err) VALUES (?,?,?,?,?)')
      .run(nowMs(), String(task || ''), got | 0, added | 0, err ? String(err).slice(0, 500) : null);
  } catch (e) {}
}

/* ============================================================
 * 主图：K 线
 * ============================================================ */
/* rows: [{ts,o,h,l,c,v,volCcy,volQuote,confirm}] */
function saveKline(rows, src) {
  const d = conn();
  const ins = d.prepare(
    'INSERT INTO kline (ts,o,h,l,c,v,volCcy,volQuote,confirm,src,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(ts) DO UPDATE SET o=excluded.o,h=excluded.h,l=excluded.l,c=excluded.c,v=excluded.v,' +
    'volCcy=excluded.volCcy,volQuote=excluded.volQuote,confirm=excluded.confirm,src=excluded.src,updatedAt=excluded.updatedAt');
  /* ★added 只统计【真正新增】的 ts（首次入库），upsert 更新旧K线不再计入。
   * 旧逻辑把本批去重数当 added，导致每轮同步都"伪新增"，全品种每分钟都被误触发信号重算。 */
  let added = 0, got = 0;
  const uniq = new Map();
  for (const r of rows || []) {
    const ts = Math.floor(+r.ts / 1000) * 1000;
    if (!isFinite(ts) || ts <= 0) continue;
    got++;
    if (!uniq.has(ts)) uniq.set(ts, r);
  }
  const tsList = Array.from(uniq.keys());
  const existing = new Set();
  for (let i = 0; i < tsList.length; i += 500) {
    const chunk = tsList.slice(i, i + 500);
    const qs = chunk.map(() => '?').join(',');
    for (const row of d.prepare('SELECT ts FROM kline WHERE ts IN (' + qs + ')').all(...chunk)) existing.add(+row.ts);
  }
  tx(() => {
    for (const [ts, r] of uniq) {
      if (!existing.has(ts)) added++;
      ins.run(ts, +r.o || 0, +r.h || 0, +r.l || 0, +r.c || 0, +r.v || 0,
        r.volCcy == null ? null : +r.volCcy, r.volQuote == null ? null : +r.volQuote,
        r.confirm == null ? null : (+r.confirm | 0), src || 'candles', nowMs());
    }
  });
  return { got, added };
}

/* 游标分页（★左移分页的核心查询）
 *   beforeTs>0 → ts < beforeTs（向左翻历史）
 *   fromTs >0 → ts >= fromTs
 *   toTs   >0 → ts <= toTs
 *   返回【升序】数组。
 *   kline.ts 是 INTEGER PRIMARY KEY(=rowid) → WHERE ts<? ORDER BY ts DESC LIMIT ?
 *   天然走主键索引，实测 500 根 1ms / 5 万根 147ms，无需额外建索引。 */
function loadKline(limit, beforeTs, fromTs, toTs) {
  limit = Math.max(1, Math.min(200000, +limit || 500));
  beforeTs = +beforeTs || 0; fromTs = +fromTs || 0; toTs = +toTs || 0;
  const d = conn();
  let sql = 'SELECT ts,o,h,l,c,v FROM kline WHERE 1=1';
  const args = [];
  if (beforeTs > 0) { sql += ' AND ts < ?'; args.push(beforeTs); }
  if (fromTs > 0) { sql += ' AND ts >= ?'; args.push(fromTs); }
  if (toTs > 0) { sql += ' AND ts <= ?'; args.push(toTs); }
  sql += ' ORDER BY ts DESC LIMIT ?';
  args.push(limit);
  const rows = d.prepare(sql).all(...args);
  return rows.reverse();
}

/* ★统一分页封装：一次返回「这一页 + 总数 + 边界 + 还有没有下一页」
 *   前端左移时只需要这一个接口就能判断 eof，不必再单独查一次统计。 */
function klinePage(opt) {
  opt = opt || {};
  const limit = Math.max(1, Math.min(200000, +opt.limit || 500));
  const rows = loadKline(limit, opt.before || 0, opt.from || 0, opt.to || 0);
  const st = klineStats(opt.ttlMs);
  /* 还有没有更早的：本次取满 limit 且第一根 > 库内最早 ts → 说明还有下一页 */
  const hasMore = rows.length >= limit && st.first > 0 && rows.length > 0 && rows[0].ts > st.first;
  return {
    rows: rows,
    count: rows.length,
    total: st.count,
    first: st.first,
    last: st.last,
    hasMore: hasMore
  };
}

/* K线总览：★带 5 秒 TTL 缓存
 *   /api/kline 每次分页请求都会取它（前端要 total/first/last），
 *   COUNT(*) 扫 8 万行每次都要几毫秒 —— 缓存后左移分页几乎零开销。 */
const _klineStatCache = new Map(); // instId -> {at,v}
function klineStats(ttlMs) {
  const now = Date.now();
  const ttl = ttlMs == null ? 5000 : Math.max(0, +ttlMs);
  const k = ctx.inst() + '|' + ctx.bar();
  const c = _klineStatCache.get(k);
  if (c && c.v && now - c.at < ttl) return c.v;
  const s = conn().prepare('SELECT COUNT(*) c, MIN(ts) mn, MAX(ts) mx FROM kline').get();
  const v = { count: s.c || 0, first: s.mn || 0, last: s.mx || 0 };
  _klineStatCache.set(k, { at: now, v: v });
  return v;
}

/* ts → 收盘价（rubik 金额换算张数的基准，必须用该根自己的收盘价）
 * ★带缓存：回填几千页时每批都全表扫 8 万行 kline 会成为瓶颈 */
const _pxCache = new Map(); // instId -> {at,map}
function priceMap(fromTs, ttlMs) {
  const now = Date.now();
  const ttl = ttlMs == null ? 30000 : Math.max(0, +ttlMs);
  const k = ctx.inst() + '|' + ctx.bar();
  const c = _pxCache.get(k);
  if (c && c.map.size && now - c.at < ttl) return c.map;
  const m = new Map();
  const d = conn();
  let sql = 'SELECT ts,c FROM kline WHERE c > 0';
  const args = [];
  if (fromTs > 0) { sql += ' AND ts >= ?'; args.push(fromTs); }
  sql += ' ORDER BY ts DESC LIMIT 200000';
  for (const r of d.prepare(sql).all(...args)) m.set(+r.ts, +r.c);
  _pxCache.set(k, { at: now, map: m });
  return m;
}

/* ★区间收盘价映射（增量信号计算用）
 *   kline.ts 是 INTEGER PRIMARY KEY(=rowid) → ts>=? AND ts<=? 走主键索引，
 *   只取几百根是毫秒级；不像 priceMap(0) 那样每次扫 8 万行。 */
function closeMap(fromTs, toTs) {
  const m = new Map();
  let sql = 'SELECT ts,c FROM kline WHERE c > 0';
  const args = [];
  if (+fromTs > 0) { sql += ' AND ts >= ?'; args.push(+fromTs); }
  if (+toTs > 0) { sql += ' AND ts <= ?'; args.push(+toTs); }
  for (const r of conn().prepare(sql).all(...args)) m.set(+r.ts, +r.c);
  return m;
}

/* ============================================================
 * 副图：Taker B/S
 * ============================================================ */
/* rows: [{ts,buy,sell,buyUsd,sellUsd,trades,src}] */
/* ★src='rubik' 是「金额÷价格」推算值，绝不能覆盖 src='tape' 的真实成交张数。
   逐笔是权威口径（券商客户端 Taker B/S 同源），rubik 只填补逐笔未覆盖的时段。 */
function saveTaker(rows) {
  const d = conn();
  const ins = d.prepare(
    'INSERT INTO taker (ts,buy,sell,buyUsd,sellUsd,trades,src,updatedAt) VALUES (?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(ts) DO UPDATE SET buy=excluded.buy,sell=excluded.sell,buyUsd=excluded.buyUsd,' +
    'sellUsd=excluded.sellUsd,trades=excluded.trades,src=excluded.src,updatedAt=excluded.updatedAt');
  const insRubik = d.prepare(
    'INSERT INTO taker (ts,buy,sell,buyUsd,sellUsd,trades,src,updatedAt) VALUES (?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(ts) DO UPDATE SET buy=excluded.buy,sell=excluded.sell,buyUsd=excluded.buyUsd,' +
    'sellUsd=excluded.sellUsd,trades=excluded.trades,src=excluded.src,updatedAt=excluded.updatedAt ' +
    'WHERE taker.src IS NULL OR taker.src != \'tape\'');
  let added = 0, got = 0, skipped = 0;
  const seen = new Set();
  tx(() => {
    for (const r of rows || []) {
      const ts = Math.floor(+r.ts / 1000) * 1000;
      if (!isFinite(ts) || ts <= 0) continue;
      got++;
      if (!seen.has(ts)) { seen.add(ts); added++; }
      const args = [ts, +r.buy || 0, +r.sell || 0, +r.buyUsd || 0, +r.sellUsd || 0,
        r.trades == null ? null : (+r.trades | 0), r.src || 'rubik', nowMs()];
      if ((r.src || 'rubik') === 'rubik') {
        const res = insRubik.run(...args);
        if (res && !res.changes) skipped++;
      } else {
        ins.run(...args);
      }
    }
  });
  return { got, added, skipped };
}

/* ★副图 taker：区间 + 条数上限
 *   fromTs/toTs > 0 才生效（负数一律当 0 处理，避免退化成全表返回）
 *   ★给了 limit 时取【区间内最新的 N 行】再翻回升序 —— 保证响应体积有上限，
 *     区间再宽也不会一次吐 1MB（实测全表 9527 行 = 1.1MB）。 */
function loadTaker(fromTs, toTs, limit) {
  const d = conn();
  fromTs = Math.max(0, +fromTs || 0);
  toTs = Math.max(0, +toTs || 0);
  limit = Math.max(0, +limit || 0);
  let sql = 'SELECT ts,buy,sell,buyUsd,sellUsd,trades,src FROM taker WHERE 1=1';
  const args = [];
  if (fromTs > 0) { sql += ' AND ts >= ?'; args.push(fromTs); }
  if (toTs > 0) { sql += ' AND ts <= ?'; args.push(toTs); }
  if (limit > 0) {
    sql += ' ORDER BY ts DESC LIMIT ?';
    args.push(limit);
    const rows = d.prepare(sql).all(...args);
    rows.reverse();
    return rows;
  }
  sql += ' ORDER BY ts';
  return d.prepare(sql).all(...args);
}

/* 副图统计：★不再做 COUNT(*) FROM trade_raw（380 万行 = 96ms）→ 改读 O(1) meta 计数器
 *   ★带 1 秒 TTL 缓存：/api/kline 每次左移分页都会取它（判断是否要回填）。
 *   计数口径要「够新」——状态栏显示的根数不能比库里真实值差太多。 */
const _takerStatCache = new Map(); // instId -> {at,v}
function takerStats(ttlMs) {
  const now = Date.now();
  const ttl = ttlMs == null ? 1000 : Math.max(0, +ttlMs);
  const k = ctx.inst() + '|' + ctx.bar();
  const c = _takerStatCache.get(k);
  if (c && c.v && now - c.at < ttl) return c.v;
  const s = conn().prepare('SELECT COUNT(*) c, MIN(ts) mn, MAX(ts) mx FROM taker').get();
  const v = {
    count: s.c || 0, first: s.mn || 0, last: s.mx || 0,
    unit: '合约张数', source: '逐笔成交(真实张数) + rubik(按各根收盘价换算)',
    tradeRawCount: tradeRawStats().count
  };
  _takerStatCache.set(k, { at: now, v: v });
  return v;
}

/* ★taker 覆盖起点：单列 MIN(ts) 查询
 *   taker.ts 是 INTEGER PRIMARY KEY(rowid) → MIN 走主键，O(1) 恒定开销。
 *   /api/kline 的「是否需要回填逐笔」判断只依赖这个值，
 *   用它替代带 TTL 的 takerStats() → 永远拿到最新覆盖范围，不受缓存影响。 */
function takerFirst() {
  try {
    const r = conn().prepare('SELECT MIN(ts) m FROM taker').get();
    return (r && r.m) ? +r.m : 0;
  } catch (e) { return 0; }
}

/* ============================================================
 * 逐笔成交明细（券商原样全量保存）
 * ============================================================ */
/* rows: [{tradeId,ts,px,sz,side}] */
function saveTrades(rows) {
  const d = conn();
  const ins = d.prepare(
    'INSERT INTO trade_raw (tradeId,ts,bucketTs,px,sz,side,fetchedAt) VALUES (?,?,?,?,?,?,?) ' +
    'ON CONFLICT(tradeId) DO NOTHING');
  let added = 0, got = 0, minBucket = 0;
  /* ★本批【真正新插入】的成交所属桶集合。
   *   这是精确增量聚合的输入：只有这些桶的 taker 汇总值发生了变化，
   *   其余桶完全不需要重算（见 aggregateTradeBuckets 的注释）。 */
  const touched = new Set();
  /* ★增量统计累加器（本次新插入的行才计入）——用于 O(1) 读取 trade_raw 统计，
     彻底避开 380 万行的 COUNT/MIN/MAX/SUM 全表聚合。 */
  let addCount = 0, addSumSz = 0, addMinTs = 0, addMaxTs = 0, addMinId = 0;
  tx(() => {
    for (const r of rows || []) {
      const tid = String(r.tradeId == null ? '' : r.tradeId);
      if (!tid) continue;
      const ts = +r.ts || 0;
      if (!isFinite(ts) || ts <= 0) continue;
      got++;
      const b = Math.floor(ts / 300000) * 300000;
      if (!minBucket || b < minBucket) minBucket = b;
      const sz = +r.sz || 0;
      const res = ins.run(tid, ts, b, +r.px || 0, sz, r.side || '', nowMs());
      if (res && res.changes) {
        added++;
        touched.add(b);
        addCount++;
        addSumSz += sz;
        if (!addMinTs || ts < addMinTs) addMinTs = ts;
        if (ts > addMaxTs) addMaxTs = ts;
        const numId = +tid;
        if (isFinite(numId) && (!addMinId || numId < addMinId)) addMinId = numId;
      }
    }
    /* ★把本次增量写进 meta → tradeRawStats() 变成 O(1) 读，不再全表扫 */
    if (addCount > 0) bumpTradeStats(addCount, addSumSz, addMinTs, addMaxTs, addMinId);
  });
  /* 返回本批的最早桶 + 被改动的桶集合 → 调用方用它做【精确】增量聚合
   * （不再用「fromTs→表尾」的全量 GROUP BY） */
  return {
    got, added, minBucket: minBucket,
    buckets: touched.size ? Array.from(touched).sort((a, b) => a - b) : []
  };
}

/* ★逐笔明细统计的 meta 累加器
 *   trade_raw 有 380 万行，COUNT(*)+MIN+MAX+SUM 全表聚合实测 428ms，
 *   而 node:sqlite 是【同步 API】→ 直接阻塞 Node 事件循环，
 *   左移分页请求因此从 8ms 被拖到 500~1300ms。
 *   方案：写入时增量累加到 meta 表，读取时 O(1)。 */
const TR_KEYS = { ver: 'tr_ver', count: 'tr_count', sum: 'tr_sum_sz', min: 'tr_min_ts', max: 'tr_max_ts', minId: 'tr_min_id' };

function bumpTradeStats(dCount, dSum, dMin, dMax, dMinId) {
  try {
    const cur = metaGet(TR_KEYS.ver, '');
    /* 首次初始化（或计数器版本不匹配）→ 直接重算一次并落 meta */
    if (cur !== 'v1') { rebuildTradeStats(); return; }
    const c0 = +metaGet(TR_KEYS.count, '0') || 0;
    const s0 = +metaGet(TR_KEYS.sum, '0') || 0;
    const mn0 = +metaGet(TR_KEYS.min, '0') || 0;
    const mx0 = +metaGet(TR_KEYS.max, '0') || 0;
    const mn = (dMin && (!mn0 || dMin < mn0)) ? dMin : mn0;
    const mx = (dMax && dMax > mx0) ? dMax : mx0;
    metaSet(TR_KEYS.count, String(c0 + dCount));
    metaSet(TR_KEYS.sum, String(s0 + dSum));
    metaSet(TR_KEYS.min, String(mn));
    metaSet(TR_KEYS.max, String(mx));
    if (dMinId) {
      const id0 = +metaGet(TR_KEYS.minId, '0') || 0;
      metaSet(TR_KEYS.minId, String((!id0 || dMinId < id0) ? dMinId : id0));
    }
  } catch (e) {}
}

/* 一次性全表重算 trade_raw 统计（只在首次或计数器损坏时执行一次） */
function rebuildTradeStats() {
  try {
    const s = conn().prepare('SELECT COUNT(*) c, MIN(ts) mn, MAX(ts) mx, SUM(sz) sz FROM trade_raw').get();
    metaSet(TR_KEYS.ver, 'v1');
    metaSet(TR_KEYS.count, String(s.c || 0));
    metaSet(TR_KEYS.sum, String(s.sz || 0));
    metaSet(TR_KEYS.min, String(s.mn || 0));
    metaSet(TR_KEYS.max, String(s.mx || 0));
    /* 最小 tradeId（回填游标）——一次性扫，之后增量维护 */
    try {
      const r = conn().prepare('SELECT MIN(CAST(tradeId AS INTEGER)) m FROM trade_raw').get();
      metaSet(TR_KEYS.minId, String((r && r.m) ? r.m : 0));
    } catch (e2) { metaSet(TR_KEYS.minId, '0'); }
  } catch (e) {}
}

/* 从 trade_raw 聚合成 5 分钟桶（副图权威口径：真实成交张数）
 * ★增量聚合：只重算「有新成交落入」的桶，避免每次都全表 GROUP BY
 *   （回填 3000 页时全表扫会越来越慢，拖垮整条链路）。
 *   传入 fromTs=本批新增成交的最早 bucketTs → 只扫这个时间之后的桶。
 * fromTs=0 → 全量重算（首次迁移/修复用）。 */
function aggregateTrades(bucketMs, fromTs) {
  const B = bucketMs || 300000;
  const d = conn();
  let sql = 'SELECT bucketTs AS ts, SUM(CASE WHEN side=\'buy\' THEN sz ELSE 0 END) buy, ' +
    'SUM(CASE WHEN side=\'sell\' THEN sz ELSE 0 END) sell, COUNT(*) trades ' +
    'FROM trade_raw';
  const args = [];
  if (fromTs > 0) { sql += ' WHERE bucketTs >= ?'; args.push(fromTs); }
  sql += ' GROUP BY bucketTs';
  const rows = d.prepare(sql).all(...args);
  const out = [];
  const px = priceMap(0);
  let lastPx = 0;
  for (const r of rows) {
    const p = px.get(+r.ts) || lastPx;
    if (p) lastPx = p;
    const buy = +r.buy || 0, sell = +r.sell || 0;
    out.push({ ts: +r.ts, buy, sell, buyUsd: buy * p, sellUsd: sell * p, trades: +r.trades || 0, src: 'tape' });
  }
  return out;
}

/* ★增量聚合（精确桶集合）：只重算【本批新成交真正改动过的桶】。
 *
 *   为什么不能用 aggregateTrades(fromTs)：
 *     它的语义是「bucketTs >= fromTs 的【全部】桶」= 从 fromTs 一直扫到表尾。
 *     实时通道里 fromTs 很新（只扫最后几桶，很快），
 *     但【回填通道】是从最新往历史翻页，fromTs 是很旧的时间 →
 *     等于每次都扫 483 万行做 GROUP BY，实测 952ms。
 *     node:sqlite 是【同步 API】→ 每 25 页批次就阻塞事件循环近 1 秒，
 *     实测把 /api/live 的 p99 拖到 1142ms、max 1257ms，直接违背「毫秒级」要求。
 *
 *   这里的做法：WHERE bucketTs IN (...) → 走 ix_trade_bucket 索引 → 毫秒级。
 *
 *   ★语义等价性：每个桶的买/卖张数本来就是由该桶【全部】逐笔聚合出来的，
 *     只重算被改动过的桶，得到的值与全量重算完全一致（未改动的桶本来就无需重算）。
 *   ★saveTaker 对 src='tape' 是【覆盖式】写入 → 重复写入同值也安全。 */
function aggregateTradeBuckets(bucketList) {
  const list = [];
  const seen = new Set();
  for (const x of bucketList || []) {
    const t = +x || 0;
    if (t > 0 && !seen.has(t)) { seen.add(t); list.push(t); }
  }
  if (!list.length) return [];
  list.sort((a, b) => a - b);
  const d = conn();
  /* ★收盘价用【区间受限】的 closeMap（走 kline 主键索引），
   *   不用 priceMap(0) —— 后者会扫全表 8 万行（冷缓存实测 103ms，
   *   且有 30 秒 TTL → 每 30 秒制造一次百毫秒级尖峰）。
   *   这里只需要桶区间内的那几根 → closeMap 只取几十行，毫秒级。 */
  const px = closeMap(list[0], list[list.length - 1] + 300000);
  let lastPx = 0;
  const out = [];
  /* SQLite 单条 SQL 的变量数上限保守取 400，分批 IN */
  const CHUNK = 400;
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK);
    const ph = part.map(() => '?').join(',');
    const sql = 'SELECT bucketTs AS ts, SUM(CASE WHEN side=\'buy\' THEN sz ELSE 0 END) buy, ' +
      'SUM(CASE WHEN side=\'sell\' THEN sz ELSE 0 END) sell, COUNT(*) trades ' +
      'FROM trade_raw WHERE bucketTs IN (' + ph + ') GROUP BY bucketTs';
    for (const r of d.prepare(sql).all(...part)) {
      const p = px.get(+r.ts) || lastPx;
      if (p) lastPx = p;
      const buy = +r.buy || 0, sell = +r.sell || 0;
      out.push({ ts: +r.ts, buy, sell, buyUsd: buy * p, sellUsd: sell * p, trades: +r.trades || 0, src: 'tape' });
    }
  }
  out.sort((a, b) => a.ts - b.ts);
  return out;
}

/* ★增量聚合的起点：本批新增成交的最早 bucketTs。
   传 0 会导致全表扫 → 回填几千页时每次都重扫全表，是主要瓶颈。 */
function minBucketSince(afterTradeId) {
  try {
    let r;
    if (afterTradeId) {
      r = conn().prepare('SELECT MIN(bucketTs) m FROM trade_raw WHERE CAST(tradeId AS INTEGER) >= ?')
        .get(+afterTradeId);
    }
    if (!r || !r.m) r = conn().prepare('SELECT MIN(bucketTs) m FROM trade_raw').get();
    return r && r.m ? +r.m : 0;
  } catch (e) { return 0; }
}

/* ★逐笔明细统计：O(1) 读 meta 计数器
 *   （历史库首次访问会自动重算一次并落 meta，之后全部 O(1)） */
function tradeRawStats() {
  if (metaGet(TR_KEYS.ver, '') !== 'v1') rebuildTradeStats();
  const count = +metaGet(TR_KEYS.count, '0') || 0;
  const sum = +metaGet(TR_KEYS.sum, '0') || 0;
  const mn = +metaGet(TR_KEYS.min, '0') || 0;
  const mx = +metaGet(TR_KEYS.max, '0') || 0;
  return { count: count, first: mn, last: mx, contracts: sum };
}

/* ★回填续传游标：库里已存的最小 tradeId（券商 tradeId 单调递增，可作 after 参数）
 *   ★走 meta 计数器（O(1)）——旧的 MIN(CAST(tradeId AS INTEGER)) 全表扫 380 万行要 ~100ms，
 *   回填守护每 8 秒一轮，每次都扫一遍纯属浪费。 */
function minTradeId() {
  try {
    if (metaGet(TR_KEYS.ver, '') !== 'v1') rebuildTradeStats();
    const v = +metaGet(TR_KEYS.minId, '0') || 0;
    return v > 0 ? String(v) : null;
  } catch (e) { return null; }
}

/* ============================================================
 * rubik 原始（券商原样）
 * ============================================================ */
function saveRubik(rows) {
  const d = conn();
  const ins = d.prepare(
    'INSERT INTO rubik_raw (ts,buyUsd,sellUsd,fetchedAt) VALUES (?,?,?,?) ' +
    'ON CONFLICT(ts) DO UPDATE SET buyUsd=excluded.buyUsd,sellUsd=excluded.sellUsd,fetchedAt=excluded.fetchedAt');
  let added = 0, got = 0;
  const seen = new Set();
  tx(() => {
    for (const r of rows || []) {
      const ts = Math.floor(+r.ts / 1000) * 1000;
      if (!isFinite(ts) || ts <= 0) continue;
      got++;
      if (!seen.has(ts)) { seen.add(ts); added++; }
      ins.run(ts, +r.buyUsd || 0, +r.sellUsd || 0, nowMs());
    }
  });
  return { got, added };
}

function rubikStats() {
  const s = conn().prepare('SELECT COUNT(*) c, MIN(ts) mn, MAX(ts) mx FROM rubik_raw').get();
  return { count: s.c || 0, first: s.mn || 0, last: s.mx || 0 };
}

/* ============================================================
 * 行情快照
 * ============================================================ */
function saveTicker(r) {
  if (!r) return;
  const ts = Math.floor(+r.ts / 1000) * 1000;
  if (!isFinite(ts) || ts <= 0) return;
  try {
    conn().prepare(
      'INSERT INTO ticker (ts,last,bidPx,askPx,open24h,high24h,low24h,vol24h,volCcy24h,fetchedAt) ' +
      'VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(ts) DO UPDATE SET last=excluded.last,bidPx=excluded.bidPx,' +
      'askPx=excluded.askPx,open24h=excluded.open24h,high24h=excluded.high24h,low24h=excluded.low24h,' +
      'vol24h=excluded.vol24h,volCcy24h=excluded.volCcy24h,fetchedAt=excluded.fetchedAt')
      .run(ts, +r.last || 0, +r.bidPx || 0, +r.askPx || 0, +r.open24h || 0, +r.high24h || 0,
        +r.low24h || 0, +r.vol24h || 0, +r.volCcy24h || 0, nowMs());
  } catch (e) {}
}

function tickerStats() {
  const s = conn().prepare('SELECT COUNT(*) c, MIN(ts) mn, MAX(ts) mx FROM ticker').get();
  return { count: s.c || 0, first: s.mn || 0, last: s.mx || 0 };
}

/* ============================================================
 * 信号（后台计算结论落库）
 * ============================================================ */
function saveSignals(rows) {
  const d = conn();
  const ins = d.prepare(
    'INSERT INTO signal (ts,mode,buy,sell,buy1,sell1,isBuy,isSell,signalType,close,createdAt,msg,period,strategy) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(ts) DO UPDATE SET mode=excluded.mode,buy=excluded.buy,sell=excluded.sell,' +
    'buy1=excluded.buy1,sell1=excluded.sell1,isBuy=excluded.isBuy,isSell=excluded.isSell,' +
    'signalType=excluded.signalType,close=excluded.close,period=excluded.period,strategy=excluded.strategy,' +
    /* ★msg 用 COALESCE 保留：增量重算每次都会覆盖这行，
       若直接写 excluded.msg（null）会把已发钉钉的 'dingtalk' 标记抹掉。 */
    'msg=COALESCE(excluded.msg,signal.msg)');
  let added = 0, got = 0;
  const seen = new Set();
  tx(() => {
    for (const r of rows || []) {
      const ts = Math.floor(+r.ts / 1000) * 1000;
      if (!isFinite(ts) || ts <= 0) continue;
      got++;
      if (!seen.has(ts)) { seen.add(ts); added++; }
      ins.run(ts, r.mode || 'spike', +r.buy || 0, +r.sell || 0, +r.buy1 || 0, +r.sell1 || 0,
        r.isBuy ? 1 : 0, r.isSell ? 1 : 0, r.signalType || (r.isBuy ? 'buy' : (r.isSell ? 'sell' : null)),
        +r.close || 0, nowMs(), r.msg || null, r.period || null, r.strategy || null);
    }
  });
  return { got, added };
}

/* 只返回命中信号，按时间倒序
 * ★onlyUnnotified：notifiedAt 为 NULL 或 0 都算「未发送」
 *   （新插入的行 notifiedAt 默认是 NULL，用 =0 判断会漏掉全部）
 * opt: { from, to, dir('buy'|'sell'|'all'), offset, asc, tail } */
function loadSignals(mode, limit, onlyUnnotified, opt) {
  const d = conn();
  opt = opt || {};
  let sql = 'SELECT ts,mode,buy,sell,buy1,sell1,isBuy,isSell,signalType,close,notifiedAt,createdAt,msg,period,strategy ' +
    'FROM signal WHERE (isBuy=1 OR isSell=1)';
  const args = [];
  if (mode) { sql += ' AND mode=?'; args.push(mode); }
  if (onlyUnnotified) sql += ' AND (notifiedAt IS NULL OR notifiedAt=0)';
  if (opt.from) { sql += ' AND ts>=?'; args.push(+opt.from); }
  if (opt.to) { sql += ' AND ts<=?'; args.push(+opt.to); }
  if (opt.dir === 'buy') sql += ' AND isBuy=1';
  else if (opt.dir === 'sell') sql += ' AND isSell=1';
  /* ★tail：取【最新】N 条（再翻回升序返回）
   *   默认 ORDER BY ts ASC + LIMIT N 取的是【最早】的 N 条 —— 语义完全相反，
   *   /api/live 用它做「有没有新信号」的增量判断时永远拿到 2026-10-28 的老数据，
   *   前端 liveLoop 因此永远判定「无新信号」，只能靠 60 秒兜底刷新 → 用户看到的 2~4 分钟延迟。 */
  if (opt.tail) {
    sql += ' ORDER BY ts DESC';
    if (limit) { sql += ' LIMIT ?'; args.push(+limit); }
    const rows = d.prepare(sql).all(...args);
    rows.reverse();
    return rows;
  }
  sql += ' ORDER BY ts ' + (opt.asc ? 'ASC' : 'DESC');
  if (opt.offset) { sql += ' LIMIT ? OFFSET ?'; args.push(+limit || 0, +opt.offset); }
  else if (limit) { sql += ' LIMIT ?'; args.push(+limit); }
  return d.prepare(sql).all(...args);
}

/* 命中信号总数（配合 offset 分页） */
function countSignals(mode, opt) {
  const d = conn();
  opt = opt || {};
  let sql = 'SELECT COUNT(*) c FROM signal WHERE (isBuy=1 OR isSell=1)';
  const args = [];
  if (mode) { sql += ' AND mode=?'; args.push(mode); }
  if (opt.from) { sql += ' AND ts>=?'; args.push(+opt.from); }
  if (opt.to) { sql += ' AND ts<=?'; args.push(+opt.to); }
  if (opt.dir === 'buy') sql += ' AND isBuy=1';
  else if (opt.dir === 'sell') sql += ' AND isSell=1';
  const r = d.prepare(sql).get(...args);
  return r ? r.c : 0;
}

/* ★信号映射：给前端 K 线画火箭用（ts → 方向/买入张数）
 * ★新增区间参数 from/to：左移分页时前端只拉【这一页对应区间】的信号，
 *   不再每次左移都全量重拉 800 条（原来每次 90KB 全量往返）。 */
function loadSignalMap(mode, fromTs, toTs, limit) {
  const d = conn();
  let sql = 'SELECT ts,buy,sell,isBuy,isSell,signalType,close,notifiedAt FROM signal WHERE (isBuy=1 OR isSell=1)';
  const args = [];
  if (mode) { sql += ' AND mode=?'; args.push(mode); }
  if (+fromTs > 0) { sql += ' AND ts>=?'; args.push(+fromTs); }
  if (+toTs > 0) { sql += ' AND ts<=?'; args.push(+toTs); }
  sql += ' ORDER BY ts ASC';
  if (+limit > 0) { sql += ' LIMIT ?'; args.push(+limit); }
  return d.prepare(sql).all(...args);
}

/* ★★ 视图查询：所有买卖信号汇总成一张宽表（signal + taker + kline 三表 JOIN）
 *   用户需求：「所有数据买卖信号全部做成表格」—— 直接用 SQL 查 v_signal_all 即可 */
function signalViewRows(mode, opt) {
  const d = conn();
  opt = opt || {};
  let sql = 'SELECT * FROM v_signal_all WHERE 1=1';
  const args = [];
  if (mode) { sql += ' AND mode=?'; args.push(mode); }
  if (opt.from) { sql += ' AND ts>=?'; args.push(+opt.from); }
  if (opt.to) { sql += ' AND ts<=?'; args.push(+opt.to); }
  if (opt.dir === 'buy') sql += ' AND isBuy=1';
  else if (opt.dir === 'sell') sql += ' AND isSell=1';
  sql += ' ORDER BY ts ASC';
  return d.prepare(sql).all(...args);
}

/* ★按天统计：信号表按日期汇总（页面「信号日历/日汇总」用） */
function signalStatsByDay(mode, from, to) {
  const d = conn();
  let sql = 'SELECT date(ts/1000,\'unixepoch\',\'+8 hours\') d, COUNT(*) total, ' +
    'SUM(CASE WHEN isBuy=1 THEN 1 ELSE 0 END) buys, ' +
    'SUM(CASE WHEN isSell=1 THEN 1 ELSE 0 END) sells, ' +
    'SUM(buy) sumBuy, SUM(sell) sumSell, MIN(ts) mn, MAX(ts) mx ' +
    'FROM signal WHERE (isBuy=1 OR isSell=1)';
  const args = [];
  if (mode) { sql += ' AND mode=?'; args.push(mode); }
  if (from) { sql += ' AND ts>=?'; args.push(+from); }
  if (to) { sql += ' AND ts<=?'; args.push(+to); }
  sql += ' GROUP BY d ORDER BY d ASC';
  return d.prepare(sql).all(...args);
}

function markNotified(ts, msg, dir) {
  try {
    conn().prepare('UPDATE signal SET notifiedAt=?, msg=COALESCE(?,msg), notifiedDir=COALESCE(?,notifiedDir) WHERE ts=?')
      .run(nowMs(), msg || null, dir || null, +ts);
  } catch (e) {}
}

/* ★读取 macd 表（升序）：signal-worker 判定「MACD柱翻红」买入条件的数据源，
 *   与图表副图同一张表，保证三处口径完全一致。表不存在（未回填）时返回空数组 */
function loadMacd(limit) {
  try {
    return conn().prepare('SELECT ts, dif, dea, hist FROM macd ORDER BY ts DESC LIMIT ?')
      .all(Math.max(1, +limit || 400)).reverse();
  } catch (e) { return []; }
}

function signalStats() {
  const s = conn().prepare(
    'SELECT COUNT(*) c, MIN(ts) mn, MAX(ts) mx, ' +
    'SUM(CASE WHEN isBuy=1 THEN 1 ELSE 0 END) buys, ' +
    'SUM(CASE WHEN isSell=1 THEN 1 ELSE 0 END) sells, ' +
    'SUM(CASE WHEN isBuy=1 AND notifiedAt>0 THEN 1 ELSE 0 END) sent FROM signal').get();
  return {
    count: s.c || 0, hits: (s.buys || 0) + (s.sells || 0),
    buys: s.buys || 0, sells: s.sells || 0,
    notified: s.sent || 0,
    first: s.mn || 0, last: s.mx || 0
  };
}

module.exports = {
  ROOT, DB_DIR, SCHEMA_VERSION, dbFile, open, conn, metaGet, metaSet, tx, logSync,
  saveKline, loadKline, klinePage, klineStats, priceMap, closeMap,
  saveTaker, loadTaker, takerStats, takerFirst,
  saveTrades, aggregateTrades, aggregateTradeBuckets, tradeRawStats, minTradeId,
  saveRubik, rubikStats,
  saveTicker, tickerStats,
  saveSignals, loadSignals, countSignals, loadSignalMap, signalStatsByDay,
  signalViewRows, markNotified, signalStats, loadMacd
};
