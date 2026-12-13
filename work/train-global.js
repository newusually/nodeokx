'use strict';
/**
 * train-global.js —— 全合约全局暴涨概率模型（流式低内存 · 连续K线版 2026-12-13）
 * ★教训①：跨品种拼接K线会污染前向涨幅（BTC后接ETH → th=10740 垃圾模型）。
 * ★教训②：整库载入 → 爆内存挂死服务器（1.9G内存机器）。
 * ★教训③：ROW_NUMBER 步长抽样 → 训练视界放大 step 倍，与推理视界(真实H根)错位，校准失效。
 * 正确姿势：每品种整段连续K线（按时间截尾控量），逐品种流式算特征，只保留样本矩阵。
 * 环境变量：GLOBAL_MIN_SYMBOLS(默认8) / ONLY_PERIOD
 */
const fs = require('fs');
const path = require('path');
const SM = require('./surge-model');
const { DatabaseSync } = require('node:sqlite');

const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const HORIZON = { '15m': 4, '5m': 4 };
const PERIOD_MS = { '15m': 900000, '5m': 300000, '3m': 180000, '1m': 60000 };
const MIN_BARS = 6000;
const MIN_DAYS = 60;
// 池内每品种K线上限（按时间截尾保持连续，控制池化样本矩阵内存：~100品种×~7000样本≈70万行）
const POOL_CAP = { '15m': 6000, '5m': 8000, '3m': 8000, '1m': 10000 };
const MIN_SYMBOLS = +(process.env.GLOBAL_MIN_SYMBOLS || 8);

/* 轻量探数：只查 COUNT/MIN，挑出合格品种 */
function probeSym(sym, period) {
  const f = path.join(KDIR, sym + '-' + period + '.sqlite');
  if (!fs.existsSync(f)) return null;
  let c;
  try { c = new DatabaseSync(f, { readOnly: true }); }
  catch (e) { return null; }
  try {
    const r = c.prepare('SELECT COUNT(*) n, MIN(ts) t0 FROM kline WHERE confirm=1').get();
    c.close();
    if (!r.n || r.t0 > Date.now() - MIN_DAYS * 86400000) return null;
    return true;
  } catch (e) { try { c.close(); } catch (e2) {} return null; }
}

/* 流式加载：整段连续，最多 cap 根（按时间截尾取最新段） */
function makeLoader(period) {
  const cap = POOL_CAP[period] || 8000;
  return function (sym) {
    const f = path.join(KDIR, sym + '-' + period + '.sqlite');
    if (!fs.existsSync(f)) return null;
    let c;
    try { c = new DatabaseSync(f, { readOnly: true }); }
    catch (e) { return null; }
    try {
      const st = c.prepare('SELECT COUNT(*) n, MIN(ts) t0, MAX(ts) t1 FROM kline WHERE confirm=1').get();
      if (!st.n || st.t0 > Date.now() - MIN_DAYS * 86400000) { c.close(); return null; }
      const cut = st.t1 - cap * PERIOD_MS[period];
      const rows = c.prepare('SELECT ts,o,h,l,c FROM kline WHERE confirm=1 AND ts >= ? ORDER BY ts ASC').all(cut);
      c.close();
      return rows;
    } catch (e) { try { c.close(); } catch (e2) {} return null; }
  };
}

function trainGlobal(period) {
  const syms = fs.readdirSync(KDIR).filter(f => f.endsWith('-' + period + '.sqlite')).map(f => f.replace(new RegExp('-' + period + '\\.sqlite$'), ''));
  const cand = [];
  for (const sym of syms) if (probeSym(sym, period)) cand.push(sym);
  console.log('[GLOBAL ' + period + '] 可用品种:', cand.length, '/', syms.length);
  if (cand.length < MIN_SYMBOLS) { console.log('  品种不足(' + MIN_SYMBOLS + ')，跳过'); return; }
  const model = SM.trainPooledLazy(cand, HORIZON[period] || 4, '*', period, makeLoader(period));
  if (!model) { console.log('  池化训练失败'); return; }
  console.log('  全局模型: th=' + (model.th * 100).toFixed(2) + '% 基准 ' + model.base + '% 准确率 ' + model.acc + '%' +
    ' | P>20%命中 ' + model.cal.o20hit + '% P>30% ' + model.cal.o30hit + '% P>40% ' + model.cal.o40hit + '%');
}

for (const period of ['15m', '5m']) {
  if (process.env.ONLY_PERIOD && process.env.ONLY_PERIOD !== period) continue;
  try { trainGlobal(period); } catch (e) { console.error('[GLOBAL ' + period + '] 失败:', e.message); }
}
console.log('全局模型训练完成');
