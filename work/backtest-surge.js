/* backtest-surge.js —— 最近30天回测（2026-12-12 · SurgeProb 暴涨概率信号版）
 * ★信号规则（用户定稿，其余买入信号全部废除）：
 *   · 前一根收盘15m K线的暴涨概率 ∈ [20%, 30%)
 *   · 且 当前收盘15m K线的暴涨概率 ∈ [30%, 40%]
 *   · → 买入信号（只做多）
 * 概率模型：surge-model 逻辑回归（权重存 surge_model 表，一年数据训练）
 * 其余规则沿用：
 *   · 每笔保证金 0.1U（20X → 名义 2U）；同组首仓+加仓 ≤6 笔
 *   · 浮亏>10% 才马丁加仓，加仓量=首仓3倍；组均价盈利 ≥0.3% → 全部平仓
 *   · 曲线每 2 小时采样；期末不强平（保留 open 反映浮动盈亏）
 *   · 清旧 sim=1 数据 → 灌 trades / sim_curve / sim_signal / sim_account
 */
'use strict';
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const SM = require('./surge-model');

const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const TDB = '/home/ubuntu/hqzx-sdk/data/trades.sqlite';
const SYMBOLS = (process.env.BT_SYMBOLS || 'BTC-USDT-SWAP,ETH-USDT-SWAP').split(',');
const DRY = !!process.env.BT_DRY;
const LEVERAGE = 20, MARGIN = 0.1, NOTIONAL = MARGIN * LEVERAGE, TP_PCT = 0.003, MAX_ADD = 5;
const MARTIN_LOSS = 0.10, MARTIN_MULT = 3;
const INIT = 1000000;
const NOW = Date.now();
const START = NOW - 30 * 86400000;
const SAMPLE_MS = 2 * 3600 * 1000;

/* ---------- 读K线 + 暴涨概率信号（只做多） ---------- */
function loadSymbol(inst) {
  const model = SM.loadModel(inst, '15m');
  if (!model) { console.log('[BT]', inst, '无概率模型，跳过'); return null; }
  const file = path.join(KDIR, inst + '-15m.sqlite');
  const c = new DatabaseSync(file, { readOnly: true });
  const rows = c.prepare('SELECT ts,o,h,l,c FROM kline WHERE ts>=? AND confirm=1 ORDER BY ts ASC').all(START - 40 * 86400000);
  c.close();
  if (rows.length < 300) return null;
  const probs = SM.infer(rows, model);
  const sigs = [];
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].ts < START) continue;
    const p0 = probs[i - 1].prob, p1 = probs[i].prob;
    if (p0 >= 0.20 && p0 < 0.30 && p1 >= 0.30 && p1 <= 0.40) {
      sigs.push({ ts: rows[i].ts, dir: 'BUY', price: rows[i].c, inst, p0, p1 });
    }
  }
  const win = rows.filter(x => x.ts >= START);
  return { inst, rows: win, sigs };
}

/* ---------- 回测主循环（与 backtest-30d 相同的组管理逻辑） ---------- */
(async () => {
  console.log('[BT] SurgeProb 30天回测 · 窗口', new Date(START).toISOString(), '~', new Date(NOW).toISOString());
  const syms = [];
  for (const s of SYMBOLS) {
    const d = loadSymbol(s);
    if (d) { syms.push(d); console.log('[BT]', s, '窗口K线', d.rows.length, '买入信号', d.sigs.length); }
    else console.log('[BT]', s, '数据不足跳过');
  }
  if (!syms.length) { console.log('[BT] 无可用品种'); return; }
  const byTs = new Map();
  for (const d of syms) for (const k of d.rows) {
    if (!byTs.has(k.ts)) byTs.set(k.ts, {});
    byTs.get(k.ts)[d.inst] = k;
  }
  const sigByTs = new Map();
  for (const d of syms) for (const sg of d.sigs) {
    if (!sigByTs.has(sg.ts)) sigByTs.set(sg.ts, []);
    sigByTs.get(sg.ts).push(sg);
  }
  const tsList = [...byTs.keys()].sort((a, b) => a - b);

  const pools = new Map();
  const closedTrades = [], signalRows = [], openTrades = [];
  let realized = 0, roundTrips = 0, winTrips = 0;
  const perInst = new Map();
  const curve = [];
  let lastSampleTs = 0;

  function getPool(inst, dir) {
    if (!pools.has(inst)) pools.set(inst, {});
    const p = pools.get(inst);
    if (!p[dir]) p[dir] = { entries: [], adds: 0, avg: 0, vol: 0 };
    return p[dir];
  }
  function floatOf(ts) {
    const ks = byTs.get(ts) || {};
    let margin = 0, float = 0;
    for (const inst of [...pools.keys()]) {
      const px = ks[inst] ? ks[inst].c : 0;
      for (const dir of ['BUY', 'SELL']) {
        const pool = pools.get(inst)[dir];
        for (const e of pool.entries) {
          margin += (e.op * e.vol) / LEVERAGE;
          if (px > 0) float += dir === 'BUY' ? (px - e.op) * e.vol : (e.op - px) * e.vol;
        }
      }
    }
    return { margin, float };
  }
  function closeAll(inst, dir, price, ts, reason) {
    const pool = getPool(inst, dir);
    if (!pool.entries.length) return;
    let pnl = 0, win = true;
    for (const e of pool.entries) {
      const p = dir === 'BUY' ? (price - e.op) * e.vol : (e.op - price) * e.vol;
      pnl += p;
      if (p <= 0) win = false;
      closedTrades.push({ openMs: e.ts, closeMs: ts, inst, side: dir, op: e.op, cp: price,
        vol: e.vol, profit: p, reason: e.reason, tripReason: reason });
    }
    realized += pnl;
    roundTrips++;
    if (win) winTrips++;
    const st = perInst.get(inst) || { pnl: 0, trips: 0, buy: 0, sell: 0 };
    st.pnl += pnl; st.trips++;
    if (dir === 'BUY') st.buy += pnl; else st.sell += pnl;
    perInst.set(inst, st);
    pools.get(inst)[dir] = { entries: [], adds: 0, avg: 0, vol: 0 };
  }

  for (const ts of tsList) {
    const ks = byTs.get(ts);
    for (const inst of Object.keys(ks)) {
      const price = ks[inst].c;
      for (const dir of ['BUY', 'SELL']) {
        const pool = getPool(inst, dir);
        if (!pool.entries.length) continue;
        const hit = dir === 'BUY' ? price >= pool.avg * (1 + TP_PCT) : price <= pool.avg * (1 - TP_PCT);
        if (hit) closeAll(inst, dir, price, ts, '组均价止盈');
      }
    }
    const sigs = sigByTs.get(ts);
    if (sigs) for (const sg of sigs) {
      const inst = sg.inst || sg.symbol;
      const pool = getPool(inst, sg.dir);
      signalRows.push({ ts, inst, dir: sg.dir, price: sg.price, period: '15m', strategy: 'SurgeProb' });
      if (pool.entries.length >= MAX_ADD + 1) continue;
      if (!(sg.price > 0)) continue;
      const floatPct = pool.entries.length
        ? (sg.dir === 'BUY' ? (sg.price - pool.avg) / pool.avg : (pool.avg - sg.price) / pool.avg) : 0;
      if (pool.entries.length && floatPct > -MARTIN_LOSS) continue;
      const vol = pool.entries.length ? pool.entries[0].vol * MARTIN_MULT : NOTIONAL / sg.price;
      const reason = pool.entries.length === 0 ? 'SurgeProb首仓(前根' + (sg.p0 * 100).toFixed(1) + '%→当前' + (sg.p1 * 100).toFixed(1) + '%)' : '马丁加仓(浮亏>10%)';
      pool.entries.push({ op: sg.price, vol, ts, reason });
      pool.vol += vol;
      pool.avg = pool.entries.reduce((s2, e) => s2 + e.op * e.vol, 0) / pool.vol;
    }
    if (ts - lastSampleTs >= SAMPLE_MS) {
      const f = floatOf(ts);
      curve.push({ ts, margin: +f.margin.toFixed(4), float_pnl: +f.float.toFixed(4),
        realized: +realized.toFixed(4), total: +(realized + f.float).toFixed(4) });
      lastSampleTs = ts;
    }
  }
  /* 期末不强平 */
  const lastTs = tsList[tsList.length - 1];
  for (const inst of [...pools.keys()]) {
    for (const dir of ['BUY', 'SELL']) {
      for (const e of pools.get(inst)[dir].entries) {
        openTrades.push({ openMs: e.ts, inst, side: dir, op: e.op, vol: e.vol, reason: e.reason });
      }
    }
  }
  const fEnd = floatOf(lastTs);
  curve.push({ ts: NOW, margin: +fEnd.margin.toFixed(4), float_pnl: +fEnd.float.toFixed(4),
    realized: +realized.toFixed(4), total: +(realized + fEnd.float).toFixed(4) });

  const buyPnl = closedTrades.filter(t => t.side === 'BUY').reduce((s, t) => s + t.profit, 0);
  const sellPnl = closedTrades.filter(t => t.side === 'SELL').reduce((s, t) => s + t.profit, 0);
  console.log('========== SurgeProb 30天回测统计 ==========');
  console.log('区间:', new Date(curve[0].ts).toISOString(), '~', new Date(curve[curve.length - 1].ts).toISOString(), '·', curve.length, '采样点');
  console.log('已实现:', realized.toFixed(4), 'USDT · 多', buyPnl.toFixed(4), '· 空', sellPnl.toFixed(4));
  console.log('浮动:', fEnd.float.toFixed(4), '· 总盈亏', (realized + fEnd.float).toFixed(4));
  console.log('平仓轮次:', roundTrips, '· 逐笔', closedTrades.length, '· 胜率', (winTrips / (roundTrips || 1) * 100).toFixed(1) + '%');
  console.log('信号:', signalRows.length, '(全部BUY) · 期末持仓', openTrades.length, '笔');
  for (const [inst, st] of [...perInst.entries()])
    console.log(' ', inst, '盈亏', st.pnl.toFixed(4), '轮次', st.trips);

  if (DRY) { console.log('[DRY] 跳过灌库'); return; }
  console.log('[DB] 清旧 sim=1 → 灌 SurgeProb 回测…');
  const db = new DatabaseSync(TDB);
  db.exec('DELETE FROM trades WHERE sim=1; DELETE FROM sim_curve; DELETE FROM sim_signal;');
  const insT = db.prepare(`INSERT INTO trades(position_id,symbol,side,volume,open_price,close_price,open_ms,open_time,open_reason,
    close_ms,close_time,points,profit,swap,commission,status,updated_ms,period,strategy,close_reason,sim)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,?,?,?,?,1)`);
  const p2 = n => String(n).padStart(2, '0');
  const fmt = ms => { const d = new Date(ms + 8 * 3600000); return (d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()) + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()); };
  db.exec('BEGIN');
  let seq = 0;
  for (const t of closedTrades) {
    const pts = t.side === 'SELL' ? (t.op - t.cp) : (t.cp - t.op);
    insT.run('BT30-' + (++seq), t.inst, t.side, String(t.vol), String(t.op), String(t.cp), t.openMs, fmt(t.openMs), t.reason,
      t.closeMs, fmt(t.closeMs), +pts.toFixed(8), +t.profit.toFixed(6), 'closed', Date.now(), '15m', 'SurgeProb', t.tripReason);
  }
  for (const t of openTrades) {
    insT.run('BT30-O' + (++seq), t.inst, t.side, String(t.vol), String(t.op), 0, t.openMs, fmt(t.openMs), t.reason,
      0, '', 0, 0, 'open', Date.now(), '15m', 'SurgeProb', '');
  }
  const insS = db.prepare('INSERT OR REPLACE INTO sim_signal(ts,symbol,dir,price,period,strategy) VALUES(?,?,?,?,?,?)');
  for (const sg of signalRows) insS.run(sg.ts, sg.inst, sg.dir, sg.price, sg.period, sg.strategy);
  const insC = db.prepare('INSERT OR REPLACE INTO sim_curve(ts,margin,float_pnl,realized,total) VALUES(?,?,?,?,?)');
  for (const c of curve) insC.run(c.ts, c.margin, c.float_pnl, c.realized, c.total);
  const usedMargin = openTrades.reduce((s, t) => s + (t.op * t.vol) / LEVERAGE, 0);
  db.prepare('UPDATE sim_account SET capital=?,used_margin=?,realized_pnl=?,open_count=?,updated_ms=? WHERE id=1')
    .run(+(INIT + realized).toFixed(4), +usedMargin.toFixed(4), +realized.toFixed(4), openTrades.length, Date.now());
  db.exec('COMMIT');
  const chk = db.prepare("SELECT (SELECT COUNT(*) FROM trades WHERE sim=1) t,(SELECT COUNT(*) FROM sim_curve) c,(SELECT COUNT(*) FROM sim_signal) s").get();
  console.log('[DB] 灌库完成: trades', chk.t, '· curve', chk.c, '· signal', chk.s);
  db.close();
})().catch(e => { console.error('[BT] FAIL', e.message); process.exit(1); });
