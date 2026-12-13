'use strict';
/**
 * surge-model.js —— OKX K线暴涨概率模型（独立组件 · 训练/推理共用核心）
 * ============================================================
 * 「画百分比」功能的服务端核心：输入K线数组，输出每根K线的暴涨概率。
 * - 逻辑回归模型，权重/归一化参数/暴涨阈值存 trades.sqlite.surge_model 表
 * - 特征只用K线自身（波动率滚动分位 / 当前K线涨跌 / 动量 / 大K线 / 高波动交互 / 突破），
 *   任意 OKX 品种只要有K线就能推理，不依赖外部指数
 * - 暴涨定义：未来 H 根最高价相对当前收盘涨幅 >= th（th 取全样本前向涨幅80分位，
 *   训练时确定并存库，保证基准暴涨率≈20%，概率值有区分度）
 */
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = '/home/ubuntu/hqzx-sdk/data/trades.sqlite';
const VOLW = 8;    // 波动率窗口（根）
const QW = 240;    // 波动率分位回看窗口（根）

function sigmoid(z) { return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z)))); }
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/** 每根K线的基础序列：收益率 / 波动率 / 滚动分位（推理与训练共用） */
function computeBase(bars) {
  const n = bars.length;
  const ret = new Array(n).fill(0), vol = new Array(n).fill(0), vp = new Array(n).fill(0.5);
  for (let i = 1; i < n; i++) ret[i] = bars[i].c / bars[i - 1].c - 1;
  for (let i = 1; i < n; i++) {
    let s = 0, c = 0;
    for (let j = Math.max(1, i - VOLW + 1); j <= i; j++) { s += Math.abs(ret[j]); c++; }
    vol[i] = c ? s / c : 0;
  }
  for (let i = 1; i < n; i++) {
    const lo = Math.max(1, i - QW + 1);
    let cnt = 0, tot = 0;
    for (let j = lo; j < i; j++) { if (vol[j] <= vol[i]) cnt++; tot++; }
    vp[i] = tot ? cnt / tot : 0.5;
  }
  return { ret, vol, vp, n };
}

/** 第 i 根K线的原始特征向量（不含截距） */
function featRaw(bars, base, i) {
  const b = bars[i], prev = bars[i - 1] || b;
  const tb = b.c / b.o - 1;
  const tm = i >= 4 ? b.c / bars[i - 4].c - 1 : 0;
  const vp = base.vp[i];
  const big = Math.abs(tb) > 0.003 ? 1 : 0;
  const hiVol = vp >= 0.8 ? 1 : 0;
  const breakout = tb > 0 && b.c > prev.h ? 1 : 0;
  return [clamp(vp, 0, 1), clamp(tb / 0.003, -2, 2), clamp(tm / 0.006, -2, 2),
    big, hiVol, hiVol * big, breakout];
}
const FEATN = 7;

/** 归一化（用模型存的 mu/sd，训练时为全样本统计） */
function normalize(raw, mu, sd) {
  const x = [1];
  for (let j = 0; j < FEATN; j++) x.push((raw[j] - mu[j]) / sd[j]);
  return x;
}

/** 推理：对升序 bars 数组算每根K线的暴涨概率，返回 [{ts, prob}]（前 warmup 根给 0.5 中性值） */
function infer(bars, model) {
  if (!bars || bars.length < 30 || !model || !model.w) return [];
  const base = computeBase(bars);
  const out = [];
  const warm = Math.min(30, bars.length);
  for (let i = 0; i < bars.length; i++) {
    if (i < warm) { out.push({ ts: bars[i].ts, prob: 0.5 }); continue; }
    const x = normalize(featRaw(bars, base, i), model.mu, model.sd);
    let z = 0;
    for (let j = 0; j < x.length; j++) z += model.w[j] * x[j];
    out.push({ ts: bars[i].ts, prob: +sigmoid(z).toFixed(4) });
  }
  return out;
}

/** 模型存取：先取品种专属模型，没有则回退全局模型（symbol='*'，全合约共用） */
function loadModel(symbol, period) {
  try {
    const c = new DatabaseSync(DB_PATH, { readOnly: true });
    let r = c.prepare('SELECT json FROM surge_model WHERE symbol=? AND period=?').get(symbol, period);
    if (!r) r = c.prepare("SELECT json FROM surge_model WHERE symbol='*' AND period=?").get(period);
    c.close();
    return r ? JSON.parse(r.json) : null;
  } catch (e) { return null; }
}
function saveModel(symbol, period, json) {
  // 多worker并行写库：busy_timeout + 重试，避免 database is locked
  for (let attempt = 0; attempt < 5; attempt++) {
    let c;
    try {
      c = new DatabaseSync(DB_PATH);
      c.exec('PRAGMA busy_timeout=5000');
      c.exec(`CREATE TABLE IF NOT EXISTS surge_model (
        symbol TEXT, period TEXT, json TEXT, updated_ms INTEGER,
        PRIMARY KEY(symbol, period))`);
      c.prepare('INSERT OR REPLACE INTO surge_model(symbol,period,json,updated_ms) VALUES(?,?,?,?)')
        .run(symbol, period, JSON.stringify(json), Date.now());
      c.close();
      return;
    } catch (e) {
      try { c && c.close(); } catch (e2) {}
      if (attempt === 4) throw e;
      const t0 = Date.now(); while (Date.now() - t0 < 300 + attempt * 300) {} // 忙等退避
    }
  }
}

/** 共享收尾：逻辑回归拟合 + 校准统计 + 存库（Xs/Ys 由 train/trainPooled 构建） */
function _finalize(Xs, Ys, th, H, symbol, period) {
  const P = FEATN + 1;
  const mu = new Array(FEATN).fill(0), sd = new Array(FEATN).fill(1);
  for (let j = 0; j < FEATN; j++) {
    const col = Xs.map(x => x[j]);
    mu[j] = col.reduce((a, b) => a + b, 0) / col.length;
    sd[j] = Math.sqrt(col.reduce((a, b) => a + (b - mu[j]) ** 2, 0) / col.length) || 1;
  }
  const Xn = Xs.map(x => normalize(x, mu, sd));
  let w = new Array(P).fill(0);
  // 早停：验证损失连续3轮不降则停。逻辑回归通常30-60轮收敛，260轮是浪费。
  const LR = 0.08, EPOCH = 90, PATIENCE = 3;
  const split = Math.max(1, Math.floor(Xn.length * 0.9)); // 前90%训练/后10%早停
  let bestLoss = Infinity, stale = 0;
  for (let e = 0; e < EPOCH; e++) {
    const g = new Array(P).fill(0);
    for (let i = 0; i < split; i++) {
      let z = 0; for (let j = 0; j < P; j++) z += w[j] * Xn[i][j];
      const err = sigmoid(z) - Ys[i];
      for (let j = 0; j < P; j++) g[j] += err * Xn[i][j];
    }
    for (let j = 0; j < P; j++) w[j] -= LR * g[j] / split;
    if (e % 5 === 4) { // 每5轮算一次验证损失
      let loss = 0;
      for (let i = split; i < Xn.length; i++) {
        let z = 0; for (let j = 0; j < P; j++) z += w[j] * Xn[i][j];
        const p = Math.min(1 - 1e-9, Math.max(1e-9, sigmoid(z)));
        loss += -(Ys[i] * Math.log(p) + (1 - Ys[i]) * Math.log(1 - p));
      }
      loss /= (Xn.length - split);
      if (loss < bestLoss - 1e-5) { bestLoss = loss; stale = 0; }
      else if (++stale >= PATIENCE) break;
    }
  }
  // 校准统计
  let hits = 0, o20 = 0, o20hit = 0, o30 = 0, o30hit = 0, o40 = 0, o40hit = 0;
  const model = { w: w.map(v => +v.toFixed(5)), mu: mu.map(v => +v.toFixed(6)), sd: sd.map(v => +v.toFixed(6)), th, H, VOLW, QW, trainedAt: Date.now(), n: Xs.length, pooled: true };
  for (let i = 0; i < Xn.length; i++) {
    let z = 0; for (let j = 0; j < P; j++) z += w[j] * Xn[i][j];
    const p = sigmoid(z), y = Ys[i];
    if ((p >= 0.5 ? 1 : 0) === y) hits++;
    if (p > 0.2) { o20++; o20hit += y; }
    if (p > 0.3) { o30++; o30hit += y; }
    if (p > 0.4) { o40++; o40hit += y; }
  }
  model.acc = +(hits / Xn.length * 100).toFixed(1);
  model.base = +(Ys.reduce((a, b) => a + b, 0) / Ys.length * 100).toFixed(1);
  model.cal = {
    o20: o20, o20hit: +(o20hit / Math.max(1, o20) * 100).toFixed(1),
    o30: o30, o30hit: +(o30hit / Math.max(1, o30) * 100).toFixed(1),
    o40: o40, o40hit: +(o40hit / Math.max(1, o40) * 100).toFixed(1)
  };
  saveModel(symbol, period, model);
  return model;
}

/** 训练：bars 升序 + horizon H。返回模型 json（含校准统计） */
function train(bars, H, symbol, period) {
  const base = computeBase(bars);
  const n = bars.length;
  // 前向最大涨幅 + 80分位阈值
  const fwd = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    let mx = -Infinity;
    for (let k = 1; k <= H && i + k < n; k++) mx = Math.max(mx, bars[i + k].h);
    fwd[i] = mx > 0 ? mx / bars[i].c - 1 : 0;
  }
  const sorted = [...fwd].sort((a, b) => a - b);
  let th = sorted[Math.floor(sorted.length * 0.8)] || 0.003;
  th = Math.round(th * 200) / 200; // 0.05% 精度
  // 保证基准暴涨率≈20%：取整后若偏高则逐步上调阈值
  const baseAt = t => fwd.filter(v => v >= t).length / fwd.length;
  while (th < 0.05 && baseAt(th) > 0.22) th = Math.round((th + 0.005) * 200) / 200;
  // 特征矩阵（从 warm 之后，且要求 i+H 在样本内）
  const Xs = [], Ys = [];
  for (let i = 30; i + H < n; i++) { Xs.push(featRaw(bars, base, i)); Ys.push(fwd[i] >= th ? 1 : 0); }
  return _finalize(Xs, Ys, th, H, symbol, period);
}

/** 池化训练：pool=[{sym,bars}]。关键：每个品种内部独立计算特征/前向涨幅，
 *  绝不跨品种拼接序列（否则 BTC→ETH 的价格跳变会污染 ret/vol/fwd），
 *  只有暴涨阈值 th 在全池统一（同一定义、基准率≈20%）。 */
function trainPooled(pool, H, symbol, period) {
  const ctx = [];
  for (const { sym, bars } of pool) {
    if (!bars || bars.length < 30 + H + 1) continue;
    const base = computeBase(bars);
    const n = bars.length;
    const fwd = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      let mx = -Infinity;
      for (let k = 1; k <= H && i + k < n; k++) mx = Math.max(mx, bars[i + k].h);
      fwd[i] = mx > 0 ? mx / bars[i].c - 1 : 0;
    }
    ctx.push({ sym, bars, base, fwd, n });
  }
  if (ctx.length < 2) return null;
  const allFwd = [];
  for (const p of ctx) for (let i = 30; i + H < p.n; i++) allFwd.push(p.fwd[i]);
  if (allFwd.length < 1000) return null;
  const sorted = [...allFwd].sort((a, b) => a - b);
  let th = sorted[Math.floor(sorted.length * 0.8)] || 0.003;
  th = Math.round(th * 200) / 200;
  const baseAt = t => { let c = 0; for (const v of allFwd) if (v >= t) c++; return c / allFwd.length; };
  while (th < 0.05 && baseAt(th) > 0.22) th = Math.round((th + 0.005) * 200) / 200;
  const Xs = [], Ys = [];
  for (const p of ctx) for (let i = 30; i + H < p.n; i++) { Xs.push(featRaw(p.bars, p.base, i)); Ys.push(p.fwd[i] >= th ? 1 : 0); }
  return _finalize(Xs, Ys, th, H, symbol, period);
}

/** 池化训练（流式低内存版 2026-12-13）：syms 品种列表，loadFn(sym)→整段连续K线。
 *  ★绝不跨品种拼接；绝不步长抽样（步长会把训练视界放大 step 倍，与推理视界错位）。
 *  逐品种载入→算特征/前向涨幅→只保留样本矩阵后释放K线，内存 O(样本数) 而非 O(总K线数)。 */
function trainPooledLazy(syms, H, symbol, period, loadFn) {
  const Xs = [], allFwd = [];
  let used = 0;
  for (const sym of syms) {
    const bars = loadFn(sym);
    if (!bars || bars.length < 30 + H + 1) continue;
    const base = computeBase(bars);
    const n = bars.length;
    const fwd = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      let mx = -Infinity;
      for (let k = 1; k <= H && i + k < n; k++) mx = Math.max(mx, bars[i + k].h);
      fwd[i] = mx > 0 ? mx / bars[i].c - 1 : 0;
    }
    for (let i = 30; i + H < n; i++) { Xs.push(featRaw(bars, base, i)); allFwd.push(fwd[i]); }
    used++;
  }
  if (used < 2 || allFwd.length < 1000) return null;
  const sorted = [...allFwd].sort((a, b) => a - b);
  let th = sorted[Math.floor(sorted.length * 0.8)] || 0.003;
  th = Math.round(th * 200) / 200;
  const baseAt = t => { let c = 0; for (const v of allFwd) if (v >= t) c++; return c / allFwd.length; };
  while (th < 0.05 && baseAt(th) > 0.22) th = Math.round((th + 0.005) * 200) / 200;
  const Ys = new Array(Xs.length);
  for (let i = 0; i < Xs.length; i++) Ys[i] = allFwd[i] >= th ? 1 : 0;
  return _finalize(Xs, Ys, th, H, symbol, period);
}

module.exports = { sigmoid, computeBase, featRaw, infer, loadModel, saveModel, train, trainPooled, trainPooledLazy, DB_PATH, FEATN };
