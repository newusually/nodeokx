'use strict';
/**
 * train-okx-surge.js —— 用本地K线训练 OKX 品种暴涨概率模型，权重落库 surge_model
 * 15m 用本地一年数据直接训；5m 等拉取脚本补完一年后训（数据不足则跳过并提示）
 * ONLY_SYM / ONLY_PERIOD 可只跑一个组合
 */
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const SM = require('./surge-model');

const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const HORIZON = { '15m': 4, '5m': 4, '1m': 15 }; // 未来1h(15m) / 20min(5m)
const SYMBOLS = ['BTC-USDT-SWAP', 'ETH-USDT-SWAP'];
const PERIODS = ['15m', '5m'];

function loadBars(sym, period) {
  const f = path.join(KDIR, sym + '-' + period + '.sqlite');
  const c = new DatabaseSync(f, { readOnly: true });
  const rows = c.prepare('SELECT ts,o,h,l,c FROM kline ORDER BY ts ASC').all();
  c.close();
  return rows;
}

function run(sym, period) {
  const bars = loadBars(sym, period);
  const days = bars.length > 1 ? ((bars[bars.length - 1].ts - bars[0].ts) / 86400000).toFixed(0) : 0;
  console.log('== ' + sym + ' ' + period + ': ' + bars.length + '根, 覆盖' + days + '天');
  if (bars.length < 3000 || days < 60) { console.log('  数据不足(需≥3000根且≥60天)，跳过'); return; }
  const H = HORIZON[period] || 4;
  const m = SM.train(bars, H, sym, period);
  console.log('  暴涨阈值 th=' + (m.th * 100).toFixed(2) + '% | 基准暴涨率 ' + m.base + '% | 训练准确率 ' + m.acc + '%');
  console.log('  P>20%: ' + m.cal.o20 + '根(命中' + m.cal.o20hit + '%) | P>30%: ' + m.cal.o30 + '根(命中' + m.cal.o30hit + '%) | P>40%: ' + m.cal.o40 + '根(命中' + m.cal.o40hit + '%)');
}

const onlySym = process.env.ONLY_SYM, onlyPer = process.env.ONLY_PERIOD;
for (const sym of SYMBOLS) {
  if (onlySym && sym !== onlySym) continue;
  for (const period of PERIODS) {
    if (onlyPer && period !== onlyPer) continue;
    try { run(sym, period); } catch (e) { console.log(sym, period, '训练失败:', e.message); }
  }
}
console.log('训练完成');
