'use strict';
/**
 * surge-prob.js —— TECH100 纳斯达克期货暴涨概率引擎
 * 逻辑回归模型: 用一年券商三指数数据训练, 输出每根K线未来1h暴涨(最高价涨幅>=0.3%)概率
 * 特征: 波动率分位 / 当前K线涨跌 / 三线同向(TECH100+SP500+DJ30) / 动量 / 价差Z-score / 交互项
 * 落库: link_surge(ts,period,prob,volpct,tri,bigbar,surge_actual)
 * 验证过的结论: 三线同涨反而-5%, 高波动+102%, 高波动+三线同涨+大阳线+133%
 */
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/home/ubuntu/hqzx-sdk/data/nasdaq-link.sqlite');
db.exec(`
CREATE TABLE IF NOT EXISTS link_surge (
  ts INTEGER, period TEXT, prob REAL, volpct REAL, tri INTEGER, bigbar INTEGER, surge_actual INTEGER,
  PRIMARY KEY(ts,period)
);
CREATE INDEX IF NOT EXISTS idx_surge_period ON link_surge(period,ts);
`);
function load(sym, period) {
  return db.prepare('SELECT ts,o,h,l,c FROM bars WHERE symbol=? AND period=? ORDER BY ts').all(sym, period);
}
const M = { M5: 12, M15: 4 }; // 未来1小时对应根数

function sigmoid(z) { return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z)))); }

function build(period) {
  const tech = load('TECH100', period);
  // 三指数只有M15数据: 统一加载M15, 按时间戳向下对齐到所属15分钟bar
  const sp = load('SP500', 'M15'), dj = load('DJ30', 'M15');
  if (tech.length < 500) { console.log(period, '数据不足', tech.length); return; }
  const BK = 900000; // 15分钟ms
  const ms = new Map(sp.map(b => [b.ts, b])), md = new Map(dj.map(b => [b.ts, b]));
  const spIdx = new Map(sp.map((b, i) => [b.ts, i])), djIdx = new Map(dj.map((b, i) => [b.ts, i]));
  const H = M[period] || 4;
  const R = [];
  for (let i = 0; i < tech.length; i++) {
    const t = tech[i];
    const key = Math.floor(t.ts / BK) * BK;
    const s = ms.get(key), d = md.get(key);
    if (!s || !d) continue;
    let mx = -Infinity;
    for (let k = 1; k <= H && i + k < tech.length; k++) mx = Math.max(mx, tech[i + k].h);
    const fwd = mx > 0 ? (mx / t.c - 1) : 0;
    const tb = t.c / t.o - 1, sb = s.c / s.o - 1, db2 = d.c / d.o - 1;
    let vol = 0, cnt = 0;
    for (let j = Math.max(1, i - 8); j < i; j++) vol += Math.abs(tech[j].c / tech[j - 1].c - 1), cnt++;
    const si = spIdx.get(key), di = djIdx.get(key);
    R.push({
      ts: t.ts, c: t.c, o: t.o, h: t.h, l: t.l,
      tb, sb, db: db2, vol: cnt ? vol / cnt : 0,
      tm: i >= 4 ? t.c / tech[i - 4].c - 1 : 0,
      sm: si >= 4 ? s.c / sp[si - 4].c - 1 : 0,
      dm: di >= 4 ? d.c / dj[di - 4].c - 1 : 0,
      surge: fwd >= 0.003 ? 1 : 0
    });
  }
  // 波动率分位(全样本rank)
  const vs = R.map(r => r.vol).sort((a, b) => a - b);
  const volAt = v => { let lo = 0, hi = vs.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (vs[m] < v) lo = m + 1; else hi = m; } return lo / (vs.length - 1 || 1); };
  // 价差Z-score (TECH/SP500 滚动96根), 直接用已对齐的 sp 收盘价
  const W = 96;
  const spMap = new Map(sp.map(b => [b.ts, b.c]));
  const ratios = R.map(r => r.c / (spMap.get(Math.floor(r.ts / BK) * BK) || r.c));
  const zs = [];
  for (let i = 0; i < ratios.length; i++) {
    const win = ratios.slice(Math.max(0, i - W + 1), i + 1);
    const m = win.reduce((a, b) => a + b, 0) / win.length;
    const sd = Math.sqrt(win.reduce((a, b) => a + (b - m) ** 2, 0) / win.length) || 1e-9;
    zs.push((ratios[i] - m) / sd);
  }

  // 特征矩阵
  function feat(i) {
    const r = R[i], vp = volAt(r.vol);
    const triUp = r.tb > 0 && r.sb > 0 && r.db > 0 ? 1 : 0;
    const triDn = r.tb < 0 && r.sb < 0 && r.db < 0 ? 1 : 0;
    const triMomUp = r.tm > 0 && r.sm > 0 && r.dm > 0 ? 1 : 0;
    const big = Math.abs(r.tb) > 0.0015 ? 1 : 0;
    const hiVol = vp >= 0.8 ? 1 : 0;
    return [
      1,
      vp,                                    // 波动率分位
      Math.max(-2, Math.min(2, r.tb / 0.002)), // 当前K线涨跌
      triUp, triDn, triMomUp, big, hiVol,
      hiVol * big, hiVol * triUp, hiVol * triDn,
      Math.max(-2, Math.min(2, (zs[i] || 0) / 3))
    ];
  }
  const Xs = R.map((r, i) => feat(i)), Y = R.map(r => r.surge);
  const P = Xs[0].length;
  let w = new Array(P).fill(0);
  // 标准化(除截距)
  const mu = new Array(P).fill(0), sd = new Array(P).fill(1);
  for (let j = 1; j < P; j++) {
    const col = Xs.map(x => x[j]);
    mu[j] = col.reduce((a, b) => a + b, 0) / col.length;
    sd[j] = Math.sqrt(col.reduce((a, b) => a + (b - mu[j]) ** 2, 0) / col.length) || 1;
  }
  const Xn = Xs.map(x => x.map((v, j) => j === 0 ? 1 : (v - mu[j]) / sd[j]));
  // 梯度下降
  const LR = 0.08, EPOCH = 260;
  for (let e = 0; e < EPOCH; e++) {
    const g = new Array(P).fill(0);
    for (let i = 0; i < Xn.length; i++) {
      const p = sigmoid(w.reduce((a, v, j) => a + v * Xn[i][j], 0));
      const err = p - Y[i];
      for (let j = 0; j < P; j++) g[j] += err * Xn[i][j];
    }
    for (let j = 0; j < P; j++) w[j] -= LR * g[j] / Xn.length;
  }
  // 评估 + 落库
  let hits = 0, probSum = 0, over20 = 0, over20surg = 0;
  const rows = [];
  for (let i = 0; i < Xn.length; i++) {
    const p = sigmoid(w.reduce((a, v, j) => a + v * Xn[i][j], 0));
    const r = R[i];
    if ((p >= 0.5 ? 1 : 0) === Y[i]) hits++;
    probSum += p;
    if (p > 0.20) { over20++; over20surg += Y[i]; }
    rows.push([r.ts, period, +p.toFixed(4), +volAt(r.vol).toFixed(3),
      (r.tb > 0 && r.sb > 0 && r.db > 0) ? 1 : ((r.tb < 0 && r.sb < 0 && r.db < 0) ? -1 : 0),
      Math.abs(r.tb) > 0.0015 ? 1 : 0, Y[i]]);
  }
  db.prepare('DELETE FROM link_surge WHERE period=?').run(period);
  const ins = db.prepare('INSERT INTO link_surge(ts,period,prob,volpct,tri,bigbar,surge_actual) VALUES(?,?,?,?,?,?,?)');
  for (const r of rows) ins.run(...r);
  console.log(`${period}: ${R.length}根 | 训练准确率 ${(hits / R.length * 100).toFixed(1)}% | 平均概率 ${(probSum / R.length * 100).toFixed(1)}% | 实际暴涨率 ${(Y.reduce((a, b) => a + b, 0) / Y.length * 100).toFixed(1)}%`);
  console.log(`  P>20%: ${over20}根(${(over20 / R.length * 100).toFixed(1)}%) 其中真实暴涨 ${over20surg}次(${(over20surg / over20 * 100).toFixed(1)}%)`);
  console.log('  权重:', w.map((v, j) => j === 0 ? '' : v.toFixed(2)).join(' '));
}

console.log('TECH100 暴涨概率引擎 — 逻辑回归(一年训练)');
const only = process.env.ONLY_PERIOD;
const periods = only ? [only] : ['M15', 'M5'];
for (const pd of periods) build(pd);
// 统计落表
for (const p of periods) {
  const r = db.prepare('SELECT COUNT(*) n, SUM(prob>0.2) o20, ROUND(AVG(prob),4) avgp FROM link_surge WHERE period=?').get(p);
  console.log('落库', p, JSON.stringify(r));
}
db.close();
console.log('完成');
