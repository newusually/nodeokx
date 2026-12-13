'use strict';
/**
 * cstrategy-driver.js —— 交易驱动（2026-12-12 · SurgeProb 暴涨概率版）
 * 用户定稿 2026-12-12：
 *   - ★买入信号全部废除重做：唯一买入 = surge-signal（前根K线概率20-30% + 当前K线概率30-40%）
 *   - 不再产生卖出信号；平仓由趋势反转管理（sim-trade.checkReverse，15秒轮询）
 *   - 旧 1m C策略趋势开仓/趋势切换写信号（writeTrendSignal）已删除
 *   - 信号写 1m 库 signal 表（isBuy=1 · strategy=SurgeProb），K线火箭复用原通道
 */
'use strict';
const fs = require('fs');
const path = require('path');
const SimTrade = require('./sim-trade');
const SurgeSignal = require('./surge-signal');
const symbols = require('./symbols');

const KLINE_DIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
let _timer = null;
let _busy = false;

/* 平仓管理轮询：趋势反转 → 逆势组整组平掉（BUY组在趋势转BEAR时平仓） */
async function exitCheckAll() {
  if (_busy) return { busy: true };
  _busy = true;
  const t0 = Date.now();
  try {
    const c = new (require('node:sqlite').DatabaseSync)('/home/ubuntu/hqzx-sdk/data/trades.sqlite', { readOnly: true });
    const rows = c.prepare("SELECT DISTINCT symbol FROM trades WHERE sim=1 AND status='open'").all();
    c.close();
    let closed = 0;
    for (const r of rows) {
      try {
        const out = await SimTrade.getSimTrader(r.symbol).checkReverse();
        if (out && out.closed) closed += out.closed;
      } catch (e) { /* 单品种失败不影响其他 */ }
    }
    if (closed) console.log('[驱动] 平仓', closed, '笔 · 耗时', Date.now() - t0, 'ms');
    return { symbols: rows.length, closed };
  } finally { _busy = false; }
}

/* 兼容旧接口名：driveAll 现在只做平仓管理（开仓已移交 SurgeProb 信号引擎） */
async function driveAll() { return exitCheckAll(); }
async function driveOne(symbol) {
  const out = await SimTrade.getSimTrader(symbol).checkReverse();
  return { symbol, closed: out && out.closed };
}

function start(opts) {
  opts = opts || {};
  const ms = +opts.tickMs || 20000;
  if (_timer) return _timer;
  setTimeout(() => exitCheckAll().catch(e => console.error('[驱动] 首轮平仓检查异常', e.message)), 12000);
  _timer = setInterval(() => exitCheckAll().catch(e => console.error('[驱动] 轮询异常', e.message)), ms);
  console.log('[驱动] 平仓管理已启动（每 ' + (ms / 1000) + 's · 趋势反转平仓）');
  // ★唯一买入入口：暴涨概率信号引擎（前根20-30% + 当前30-40%）
  try { SurgeSignal.start({ tickMs: 60000 }); } catch (e) { console.error('[驱动] SurgeProb引擎启动失败:', e.message); }
  return _timer;
}

module.exports = { start, driveAll, driveOne, exitCheckAll };
