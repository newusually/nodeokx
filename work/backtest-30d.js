/* backtest-30d.js —— 最近30天 15m 双向对冲回测（2026-12-12 重做三曲线）
 * 规则（沿用用户定稿）:
 *   · 每笔保证金 0.1U（20X → 名义 2U）
 *   · 6共振MACD 多头开多；镜像空头开空（双向对冲）
 *   · 同品种同方向: 首仓+加仓 ≤6 笔；浮亏>10% 才马丁加仓，加仓量=首仓3倍
 *   · 组均价盈利 ≥0.3% → 该方向全部平仓
 * 本版针对三曲线重做:
 *   · 交易窗口严格最近 30 天（指标用前 60 天预热，但不产生交易/信号）
 *   · 曲线每 2 小时采样一个点（30 天 ≈ 360 点，X 轴按真实时间均匀铺开）
 *   · 期末不强平：未平仓保留为 open（真实反映浮动盈亏，避免最后一天砸出巨额已实现亏损）
 *   · 清旧 sim=1 数据 → 灌回测 trades / sim_curve / sim_signal / sim_account
 */
'use strict';
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const TDB = '/home/ubuntu/hqzx-sdk/data/trades.sqlite';
const SYMBOLS = (process.env.BT_SYMBOLS || 'BTC-USDT-SWAP,ETH-USDT-SWAP,SOL-USDT-SWAP,BNB-USDT-SWAP,OKB-USDT-SWAP,XRP-USDT-SWAP,' +
  'DOGE-USDT-SWAP,ADA-USDT-SWAP,LINK-USDT-SWAP,AVAX-USDT-SWAP,LTC-USDT-SWAP,DOT-USDT-SWAP').split(',');
const DRY = !!process.env.BT_DRY;
const LEVERAGE = 20, MARGIN = 0.1, NOTIONAL = MARGIN * LEVERAGE, TP_PCT = 0.003, MAX_ADD = 5;
const MARTIN_LOSS = 0.10, MARTIN_MULT = 3;
const INIT = 1000000;
const NOW = Date.now();
const START = NOW - 30 * 86400000;          // 交易窗口起点（最近30天）
const WARMUP = 75 * 86400000;               // 指标预热（多读75天，不产生交易）
const SAMPLE_MS = 2 * 3600 * 1000;          // 曲线每2小时一个点

/* ---------- 指标 ---------- */
function ema(vals, n) {
  const k = 2 / (n + 1), out = [vals[0]];
  for (let i = 1; i < vals.length; i++) out.push(vals[i] * k + out[i - 1] * (1 - k));
  return out;
}
function macd(closes) {
  const e12 = ema(closes, 12), e26 = ema(closes, 26);
  const dif = closes.map((_, i) => e12[i] - e26[i]);
  const dea = ema(dif, 9);
  const bar = dif.map((d, i) => (d - dea[i]) * 2);
  return { dif, dea, bar };
}
function rsi(closes, n) {
  const out = new Array(closes.length).fill(50);
  let g = 0, l = 0;
  for (let i = 1; i <= n && i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) g += d; else l -= d;
  }
  let ag = g / n, al = l / n;
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    ag = (ag * (n - 1) + Math.max(d, 0)) / n;
    al = (al * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}

/* ---------- 读K线+算信号（预热全量，信号只在窗口内） ---------- */
function loadSymbol(inst) {
  const file = path.join(KDIR, inst + '-15m.sqlite');
  const c = new DatabaseSync(file, { readOnly: true });
  const rows = c.prepare('SELECT ts,o,h,l,c FROM kline WHERE ts>=? ORDER BY ts ASC').all(START - WARMUP);
  c.close();
  if (rows.length < 200) return null;
  const closes = rows.map(r => r.c);
  const m = macd(closes), e20 = ema(closes, 20), r = rsi(closes, 14);
  const sigs = [];
  for (let i = 30; i < rows.length; i++) {
    if (rows[i].ts < START) continue;           // ★信号只在最近30天
    const bar5 = (m.bar[i - 1] + m.bar[i - 2] + m.bar[i - 3] + m.bar[i - 4] + m.bar[i - 5]) / 5;
    const k = rows[i];
    const bull = m.bar[i - 1] < 0 && m.bar[i] > 0 && bar5 < 0 && m.dif[i] > m.dea[i] &&
      k.c > e20[i] && e20[i] > e20[i - 1] && r[i] >= 45 && r[i] <= 70 && k.c > k.o;
    const bear = m.bar[i - 1] > 0 && m.bar[i] < 0 && bar5 > 0 && m.dif[i] < m.dea[i] &&
      k.c < e20[i] && e20[i] < e20[i - 1] && r[i] >= 30 && r[i] <= 55 && k.c < k.o;
    if (bull) sigs.push({ ts: k.ts, dir: 'BUY', price: k.c, inst });
    else if (bear) sigs.push({ ts: k.ts, dir: 'SELL', price: k.c, inst });
  }
  const win = rows.filter(x => x.ts >= START);
  return { inst, rows: win, sigs };
}

/* ---------- 回测主循环 ---------- */
(async () => {
  console.log('[BT30] 读K线+算信号… 窗口', new Date(START).toISOString(), '~', new Date(NOW).toISOString());
  const syms = [];
  for (const s of SYMBOLS) {
    const d = loadSymbol(s);
    if (d) { syms.push(d); console.log('[BT30]', s, '窗口K线', d.rows.length, '信号', d.sigs.length); }
    else console.log('[BT30]', s, '数据不足跳过');
  }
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
  console.log('[BT30] 时间轴', tsList.length, '根 · 开始推演');

  const pools = new Map();
  const closedTrades = [];   // {openMs, closeMs, inst, side, op, cp, vol, profit, reason, tripReason}
  const signalRows = [];
  let realized = 0, roundTrips = 0, winTrips = 0;
  const perInst = new Map();
  const curve = [];          // 每2小时采样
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
    /* 1) 平仓检查（各品种各方向，用本根收盘价） */
    for (const inst of Object.keys(ks)) {
      const price = ks[inst].c;
      for (const dir of ['BUY', 'SELL']) {
        const pool = getPool(inst, dir);
        if (!pool.entries.length) continue;
        const hit = dir === 'BUY' ? price >= pool.avg * (1 + TP_PCT) : price <= pool.avg * (1 - TP_PCT);
        if (hit) closeAll(inst, dir, price, ts, '组均价止盈');
      }
    }
    /* 2) 信号开仓/加仓 */
    const sigs = sigByTs.get(ts);
    if (sigs) for (const sg of sigs) {
      const inst = sg.inst || sg.symbol;
      const pool = getPool(inst, sg.dir);
      signalRows.push({ ts, inst, dir: sg.dir, price: sg.price, period: '15m', strategy: sg.dir === 'BUY' ? '6共振MACD' : '6共振MACD空' });
      if (pool.entries.length >= MAX_ADD + 1) continue;
      if (!(sg.price > 0)) continue;
      const floatPct = pool.entries.length
        ? (sg.dir === 'BUY' ? (sg.price - pool.avg) / pool.avg : (pool.avg - sg.price) / pool.avg) : 0;
      if (pool.entries.length && floatPct > -MARTIN_LOSS) continue;
      const vol = pool.entries.length ? pool.entries[0].vol * MARTIN_MULT : NOTIONAL / sg.price;
      const reason = pool.entries.length === 0 ? '回测首仓' : '马丁加仓(浮亏>10%)';
      pool.entries.push({ op: sg.price, vol, ts, reason });
      pool.vol += vol;
      pool.avg = pool.entries.reduce((s2, e) => s2 + e.op * e.vol, 0) / pool.vol;
    }
    /* 3) 每2小时采样曲线 */
    if (ts - lastSampleTs >= SAMPLE_MS) {
      const f = floatOf(ts);
      curve.push({ ts, margin: +f.margin.toFixed(4), float_pnl: +f.float.toFixed(4),
        realized: +realized.toFixed(4), total: +(realized + f.float).toFixed(4) });
      lastSampleTs = ts;
    }
  }
  /* ★期末不强平：保留 open 持仓，真实反映浮动盈亏 */
  const openTrades = [];
  const lastTs = tsList[tsList.length - 1];
  for (const inst of [...pools.keys()]) {
    for (const dir of ['BUY', 'SELL']) {
      const pool = pools.get(inst)[dir];
      for (const e of pool.entries) {
        openTrades.push({ openMs: e.ts, inst, side: dir, op: e.op, vol: e.vol, reason: e.reason });
      }
    }
  }
  // 末点补一个采样（含最新浮动），确保曲线到"今天"
  const fEnd = floatOf(lastTs);
  curve.push({ ts: NOW, margin: +fEnd.margin.toFixed(4), float_pnl: +fEnd.float.toFixed(4),
    realized: +realized.toFixed(4), total: +(realized + fEnd.float).toFixed(4) });

  /* ---------- 统计 ---------- */
  const totalPnl = closedTrades.reduce((s, t) => s + t.profit, 0);
  const buyPnl = closedTrades.filter(t => t.side === 'BUY').reduce((s, t) => s + t.profit, 0);
  const sellPnl = closedTrades.filter(t => t.side === 'SELL').reduce((s, t) => s + t.profit, 0);
  const peakMargin = Math.max(...curve.map(c => c.margin));
  const avgMargin = curve.reduce((s, c) => s + c.margin, 0) / (curve.length || 1);
  console.log('========== 最近30天回测统计 ==========');
  console.log('区间:', new Date(curve[0].ts).toISOString(), '~', new Date(curve[curve.length-1].ts).toISOString(), '·', curve.length, '个采样点(每2h)');
  console.log('已实现盈亏:', realized.toFixed(4), 'USDT · 多头', buyPnl.toFixed(4), '· 空头', sellPnl.toFixed(4));
  console.log('浮动盈亏:', fEnd.float.toFixed(4), 'USDT · 实时总盈亏', (realized + fEnd.float).toFixed(4));
  console.log('平仓轮次:', roundTrips, '· 逐笔', closedTrades.length, '· 胜率', (winTrips/(roundTrips||1)*100).toFixed(1)+'%');
  console.log('期末持仓:', openTrades.length, '笔 · 占用保证金', fEnd.margin.toFixed(4));
  console.log('信号总数:', signalRows.length, '· 多', signalRows.filter(s=>s.dir==='BUY').length, '· 空', signalRows.filter(s=>s.dir==='SELL').length);
  console.log('保证金占用: 峰值', peakMargin.toFixed(2), '· 日均', avgMargin.toFixed(2), 'USDT');
  console.log('--- 各品种 ---');
  for (const [inst, st] of [...perInst.entries()].sort((a,b)=>b[1].pnl-a[1].pnl))
    console.log(inst, '盈亏', st.pnl.toFixed(4), '轮次', st.trips, '多', st.buy.toFixed(4), '空', st.sell.toFixed(4));

  /* ---------- 灌库 ---------- */
  if (DRY) { console.log('[DRY] 跳过灌库'); return; }
  console.log('[DB] 清旧数据 → 灌30天回测结果…');
  const db = new DatabaseSync(TDB);
  db.exec("DELETE FROM trades WHERE sim=1; DELETE FROM sim_curve; DELETE FROM sim_signal;");
  const insT = db.prepare(`INSERT INTO trades(position_id,symbol,side,volume,open_price,close_price,open_ms,open_time,open_reason,
    close_ms,close_time,points,profit,swap,commission,status,updated_ms,period,strategy,close_reason,sim)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,?,?,?,?,1)`);
  const p2 = n => String(n).padStart(2, '0');
  const fmt = ms => { const d = new Date(ms + 8*3600000); return (d.getUTCMonth()+1)+'-'+p2(d.getUTCDate())+' '+p2(d.getUTCHours())+':'+p2(d.getUTCMinutes()); };
  db.exec('BEGIN');
  let seq = 0;
  for (const t of closedTrades) {
    const pts = t.side === 'SELL' ? (t.op - t.cp) : (t.cp - t.op);
    insT.run('BT30-'+(++seq), t.inst, t.side, String(t.vol), String(t.op), String(t.cp), t.openMs, fmt(t.openMs), t.reason,
      t.closeMs, fmt(t.closeMs), +pts.toFixed(8), +t.profit.toFixed(6), 'closed', Date.now(), '15m',
      t.side === 'BUY' ? '6共振MACD' : '6共振MACD空', t.tripReason);
  }
  for (const t of openTrades) {
    insT.run('BT30-O'+(++seq), t.inst, t.side, String(t.vol), String(t.op), 0, t.openMs, fmt(t.openMs), t.reason,
      0, '', 0, 0, 'open', Date.now(), '15m',
      t.side === 'BUY' ? '6共振MACD' : '6共振MACD空', '');
  }
  const insS = db.prepare('INSERT OR REPLACE INTO sim_signal(ts,symbol,dir,price,period,strategy) VALUES(?,?,?,?,?,?)');
  for (const sg of signalRows) insS.run(sg.ts, sg.inst, sg.dir, sg.price, sg.period, sg.strategy);
  const insC = db.prepare('INSERT OR REPLACE INTO sim_curve(ts,margin,float_pnl,realized,total) VALUES(?,?,?,?,?)');
  for (const c of curve) insC.run(c.ts, c.margin, c.float_pnl, c.realized, c.total);
  // 账户口径同 recomputeAccount（重启后也会被重算成一致）
  const usedMargin = openTrades.reduce((s,t)=>s + (t.op*t.vol)/LEVERAGE, 0);
  db.prepare('UPDATE sim_account SET capital=?,used_margin=?,realized_pnl=?,open_count=?,updated_ms=? WHERE id=1')
    .run(+(INIT+realized).toFixed(4), +usedMargin.toFixed(4), +realized.toFixed(4), openTrades.length, Date.now());
  db.exec('COMMIT');
  const chk = db.prepare("SELECT (SELECT COUNT(*) FROM trades WHERE sim=1) t,(SELECT COUNT(*) FROM sim_curve) c,(SELECT COUNT(*) FROM sim_signal) s").get();
  console.log('[DB] 灌库完成: trades', chk.t, '· curve', chk.c, '· signal', chk.s);
  db.close();
})();
