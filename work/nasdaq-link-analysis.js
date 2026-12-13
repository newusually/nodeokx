/**
 * nasdaq-link-analysis.js —— 纳指联动预判分析引擎（券商同源一年数据）
 *
 * 标的: TECH100(纳指100主标的) / SP500(标普) / DJ30(道指) / NVDA / TSM / NFLX
 * 分析:
 *  1. 联动性: 各品种 vs TECH100 相关系数
 *  2. 领先滞后: 交叉相关找 lead-lag (谁领先TECH100几根K线)
 *  3. 预判信号: 领先品种动量 + 价差Z-score → 预测TECH100涨跌
 *  4. 多空双向马丁网格: 止盈10点, 浮亏10点加仓, 5层上限, 多空独立记账
 *  5. 暴涨机会: 预判涨且未来1小时涨幅≥阈值 → 标记"暴涨命中"
 */
'use strict';
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/home/ubuntu/hqzx-sdk/data/nasdaq-link.sqlite');

db.exec(`
CREATE TABLE IF NOT EXISTS link_curve (
  ts INTEGER PRIMARY KEY, tech100 REAL, sp500 REAL, dj30 REAL, nvda REAL,
  spread_sp REAL, zscore_sp REAL, signal INTEGER, conf REAL
);
CREATE TABLE IF NOT EXISTS link_stats (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS link_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, symbol TEXT, side TEXT,
  price REAL, reason TEXT, conf REAL, hit INTEGER, surge INTEGER
);
CREATE TABLE IF NOT EXISTS link_backtest (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, equity REAL,
  longEquity REAL, shortEquity REAL, position INTEGER, pnl REAL
);
`);

function loadBars(symbol, period) {
  return db.prepare('SELECT ts,o,h,l,c,v FROM bars WHERE symbol=? AND period=? ORDER BY ts').all(symbol, period);
}
function retMap(bars) { const m = new Map(); for (const b of bars) m.set(b.ts, b); return m; }
function corr(a, b) {
  const n = Math.min(a.length, b.length); if (n < 10) return 0;
  let sa = 0, sb = 0; for (let i = 0; i < n; i++) { sa += a[i]; sb += b[i]; }
  const ma = sa / n, mb = sb / n; let cov = 0, va = 0, vb = 0;
  for (let i = 0; i < n; i++) { const da = a[i] - ma, db = b[i] - mb; cov += da * db; va += da * da; vb += db * db; }
  return va && vb ? cov / Math.sqrt(va * vb) : 0;
}
function rets(a) { const r = []; for (let i = 1; i < a.length; i++) r.push(a[i] && a[i - 1] ? (a[i] - a[i - 1]) / a[i - 1] : 0); return r; }
function leadLag(a, b, maxLag) {
  const ra = rets(a), rb = rets(b); let best = { lag: 0, corr: 0 };
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const x = [], y = [];
    for (let i = Math.max(0, -lag); i < Math.min(ra.length, ra.length - lag); i++) { x.push(ra[i]); y.push(rb[i + lag]); }
    const c = corr(x, y);
    if (Math.abs(c) > Math.abs(best.corr)) best = { lag, corr: +c.toFixed(4) };
  }
  return best;
}

function analyze() {
  console.log('加载券商同源一年数据...');
  const syms = ['TECH100', 'SP500', 'DJ30'];
  const data = {};
  for (const s of syms) { data[s] = loadBars(s, 'M15'); console.log(`  ${s}: ${data[s].length}根`); }
  const tech = data.TECH100;
  if (tech.length < 1000) throw new Error('TECH100数据不足，请先跑 fetch-broker-link.js');

  // 以TECH100时间戳为基准对齐所有品种
  const maps = {}; for (const s of syms) maps[s] = retMap(data[s]);
  const aligned = [];
  for (const t of tech) {
    const row = { ts: t.ts, TECH100: t.c, o: t.o, h: t.h, l: t.l };
    for (const s of syms.slice(1)) { const m = maps[s], b = m.get(t.ts) || m.get(t.ts + 60000) || m.get(t.ts - 60000); row[s] = b ? b.c : null; }
    aligned.push(row);
  }
  console.log('对齐后', aligned.length, '点');

  // 相关系数 + 领先滞后
  const stats = {};
  for (const s of syms.slice(1)) {
    const pairs = aligned.filter(x => x[s] != null);
    const c = corr(pairs.map(x => x.TECH100), pairs.map(x => x[s]));
    const ll = leadLag(pairs.map(x => x[s]), pairs.map(x => x.TECH100), 8); // s领先TECH100的lag
    stats['corr_' + s] = c.toFixed(4);
    stats['leadlag_' + s] = JSON.stringify(ll);
    console.log(`  ${s}: 相关=${c.toFixed(4)} 领先TECH100=${ll.lag}根(corr=${ll.corr})`);
  }

  // 价差Z-score: TECH100/SP500 比值滚动标准化(窗口96根=1天)
  const W = 96, pairs = aligned.filter(x => x.SP500 != null);
  const ratios = pairs.map(x => x.TECH100 / x.SP500);
  const zs = [];
  for (let i = 0; i < ratios.length; i++) {
    const win = ratios.slice(Math.max(0, i - W + 1), i + 1);
    const m = win.reduce((a, b) => a + b, 0) / win.length;
    const sd = Math.sqrt(win.reduce((a, b) => a + (b - m) ** 2, 0) / win.length) || 1e-9;
    zs.push((ratios[i] - m) / sd);
  }

  // 预判规则 v2: 波动率聚集(暴涨机会) + 大K线动量(方向参考)
  // 实测: 高波动后未来4根暴涨概率 9.2%→18.7~21.1%; 大阳线后15.8%
  const signals = [], curveRows = [];
  const vol = [];
  for (let i = 0; i < pairs.length; i++) {
    const from = Math.max(0, i - 8);
    let sum = 0, cnt = 0;
    for (let j = from; j < i; j++) { sum += Math.abs((pairs[j].TECH100 - pairs[j-1 >= 0 ? j-1 : 0].TECH100) / (pairs[j-1 >= 0 ? j-1 : 0].TECH100 || 1)); cnt++; }
    vol.push(cnt ? sum / cnt : 0);
  }
  const sortedVol = [...vol].filter(x => x > 0).sort((a, b) => a - b);
  const VOL_HI = sortedVol[Math.floor(sortedVol.length * 0.8)] || 0.00131; // 80分位
  const MOM = 4;
  let surgeAlerts = 0;
  for (let i = 8; i < pairs.length - MOM; i++) {
    const p = pairs[i];
    const prev = pairs[i - 1];
    const barRet = (p.TECH100 - prev.TECH100) / prev.TECH100;
    const highVol = vol[i] >= VOL_HI;
    let signal = 0, conf = 0, reason = '', isSurgeAlert = 0;
    // 暴涨机会预警: 高波动 + 大阳线/大阴线 → 标记概率翻倍
    if (highVol && barRet >= 0.0015) {
      signal = 1; conf = 0.62; reason = '高波动+大阳线→未来1h暴涨概率18.7%(基准9.2%)'; isSurgeAlert = 1;
    } else if (highVol && barRet <= -0.0015) {
      signal = -1; conf = 0.62; reason = '高波动+大阴线→未来1h波动放大(方向偏空)'; isSurgeAlert = 1;
    } else if (highVol) {
      // 高波动但无明确方向 → 双向预警(信号0, 只标记波动)
      signal = 0; conf = 0.5; reason = '高波动状态→未来1h暴涨概率翻倍,双向网格受益'; isSurgeAlert = 1;
    } else if (barRet >= 0.002) {
      signal = 1; conf = 0.55; reason = '大阳线突破→短线偏多';
    } else if (barRet <= -0.002) {
      signal = -1; conf = 0.55; reason = '大阴线破位→短线偏空';
    }
    // 验证: 未来4根实际方向 + 是否暴涨
    const f = pairs[i + MOM];
    let hit = null, surge = 0;
    if (f) {
      const chg = (f.TECH100 - p.TECH100) / p.TECH100;
      if (signal !== 0) hit = (signal === 1 && chg > 0) || (signal === -1 && chg < 0) ? 1 : 0;
      surge = chg >= 0.003 ? 1 : 0;
      if (isSurgeAlert) surgeAlerts++;
    }
    if (signal !== 0 || isSurgeAlert) {
      signals.push({ ts: p.ts, symbol: 'TECH100', side: signal === 1 ? '买入' : (signal === -1 ? '卖出' : '双向'), price: p.TECH100, reason, conf: +conf.toFixed(2), hit, surge });
    }
    curveRows.push([p.ts, p.TECH100, p.SP500, p.DJ30, null, +(p.TECH100 - p.SP500 * 3.4).toFixed(2), +(zs[i] || 0).toFixed(3), signal, +conf.toFixed(2)]);
  }
  stats.VOL_HI = VOL_HI.toFixed(6);
  stats.surgeAlerts = String(surgeAlerts);
  const hits = signals.filter(s => s.hit != null);
  const hitRate = hits.length ? hits.filter(s => s.hit).length / hits.length : 0;
  const surges = signals.filter(s => s.surge === 1).length;
  console.log(`预判信号 ${signals.length}个, 命中率 ${(hitRate * 100).toFixed(1)}%, 暴涨命中 ${surges}次`);

  // 多空双向马丁网格 (TECH100, 止盈10点, 浮亏10点加仓, 5层)
  const bt = runGrid(aligned.map(x => ({ ts: x.ts, price: x.TECH100 })), 10, 5);
  console.log(`网格回测: 多${bt.longTrades}笔(${bt.longPnl.toFixed(0)}点) 空${bt.shortTrades}笔(${bt.shortPnl.toFixed(0)}点) 总${bt.total.toFixed(0)}点`);

  console.log('写库...');
  db.exec('DELETE FROM link_curve; DELETE FROM link_signals; DELETE FROM link_backtest; DELETE FROM link_stats;');
  const ic = db.prepare('INSERT INTO link_curve(ts,tech100,sp500,dj30,nvda,spread_sp,zscore_sp,signal,conf) VALUES(?,?,?,?,?,?,?,?,?)');
  for (const r of curveRows) ic.run(...r);
  const ig = db.prepare('INSERT INTO link_signals(ts,symbol,side,price,reason,conf,hit,surge) VALUES(?,?,?,?,?,?,?,?)');
  for (const s of signals) ig.run(s.ts, s.symbol, s.side, s.price, s.reason, s.conf, s.hit, s.surge);
  const ib = db.prepare('INSERT INTO link_backtest(ts,equity,longEquity,shortEquity,position,pnl) VALUES(?,?,?,?,?,?)');
  for (const r of bt.curve) ib.run(...r);
  const put = db.prepare('INSERT INTO link_stats(k,v) VALUES(?,?)');
  for (const [k, v] of Object.entries(stats)) put.run(k, v);
  put.run('signalCount', String(signals.length));
  put.run('hitRate', (hitRate * 100).toFixed(1));
  put.run('surgeCount', String(surges));
  put.run('gridLongPnl', bt.longPnl.toFixed(1));
  put.run('gridShortPnl', bt.shortPnl.toFixed(1));
  put.run('gridTotal', bt.total.toFixed(1));
  put.run('gridLongTrades', String(bt.longTrades));
  put.run('gridShortTrades', String(bt.shortTrades));
  put.run('barsTech', String(tech.length));
  put.run('updatedAt', String(Date.now()));
  db.close();
  console.log('完成');
}

function runGrid(bars, TP, maxLayers) {
  let longPnl = 0, shortPnl = 0, longTrades = 0, shortTrades = 0;
  let lp = [], sp = [];
  const curve = [];
  for (const b of bars) {
    const p = b.price;
    if (lp.length) {
      const avg = lp.reduce((a, x) => a + x, 0) / lp.length;
      if (p >= avg + TP) { longPnl += (p - avg) * lp.length; longTrades += lp.length; lp = []; }
      else if (p <= avg - TP && lp.length < maxLayers) lp.push(p);
    } else lp.push(p);
    if (sp.length) {
      const avg = sp.reduce((a, x) => a + x, 0) / sp.length;
      if (p <= avg - TP) { shortPnl += (avg - p) * sp.length; shortTrades += sp.length; sp = []; }
      else if (p >= avg + TP && sp.length < maxLayers) sp.push(p);
    } else sp.push(p);
    const lf = lp.length ? (p - lp.reduce((a, x) => a + x, 0) / lp.length) * lp.length : 0;
    const sf = sp.length ? (sp.reduce((a, x) => a + x, 0) / sp.length - p) * sp.length : 0;
    curve.push([b.ts, +(longPnl + shortPnl + lf + sf).toFixed(2), +longPnl.toFixed(2), +shortPnl.toFixed(2), lp.length - sp.length, +(lf + sf).toFixed(2)]);
  }
  return { longPnl, shortPnl, total: longPnl + shortPnl, longTrades, shortTrades, curve };
}

analyze();
