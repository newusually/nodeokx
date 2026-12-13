'use strict';
/**
 * surge-signal.js —— 暴涨概率买入信号引擎（唯一买入信号来源 · 全品种版 2026-12-13）
 * ============================================================
 * ★买入信号规则（其余买入信号全部废除）：
 *   前一根收盘K线的暴涨概率 ∈ [20%, 30%)
 *   且 当前收盘K线的暴涨概率 ∈ [30%, 40%]
 *   → 买入信号（写 signal 表 isBuy=1，K线画火箭；同时驱动模拟交易开多）
 * 概率由 surge-model（逻辑回归，权重存 surge_model 表）推理；
 * 无品种专属模型时自动回退全局模型(symbol='*') → 全部合约可出概率、可出信号。
 * 品种：全部（动态枚举 KDIR 下有足够K线的合约）；周期：15m / 5m。
 * 不再产生卖出信号；平仓仍由趋势反转管理（sim-trade.checkReverse）。
 */
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const SM = require('./surge-model');
const SimTrade = require('./sim-trade');

const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const PERIODS = ['15m', '5m'];
const NEED_BARS = 300;   // 推理最少K线（QW=240 分位窗 + warm 30 + 余量）

let _timer = null, _busy = false, _addTimer = null, _lastStat = '';

function loadBars(sym, period) {
  const f = path.join(KDIR, sym + '-' + period + '.sqlite');
  if (!fs.existsSync(f)) return null;
  let c;
  try { c = new DatabaseSync(f, { readOnly: true }); }
  catch (e) { return null; }  // 拉数/写库瞬间锁定 → 本轮跳过
  try {
    const rows = c.prepare('SELECT ts,o,h,l,c FROM kline WHERE confirm=1 ORDER BY ts DESC LIMIT ?').all(NEED_BARS + 40);
    c.close();
    rows.reverse();
    return rows.length >= NEED_BARS ? rows : null;
  } catch (e) { try { c.close(); } catch (e2) {} return null; }
}

function ensureSignalTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS signal (
    ts INTEGER PRIMARY KEY, mode TEXT, buy REAL, sell REAL, buy1 REAL, sell1 REAL,
    isBuy INTEGER, isSell INTEGER, signalType TEXT, close REAL, notifiedAt INTEGER,
    createdAt INTEGER, msg TEXT, period TEXT, strategy TEXT)`);
  try { db.exec('ALTER TABLE signal ADD COLUMN notifiedDir TEXT'); } catch (e) {}
}

/* 写买入信号到 signal 表（★按信号周期分库：15m→sym-15m.sqlite，5m→sym-5m.sqlite，
 * 右侧买入信号面板/K线火箭按图表周期读对应库的 signal 表） */
function writeBuySignal(sym, ts, price, p0, p1, period) {
  const f = path.join(KDIR, sym + '-' + period + '.sqlite');
  if (!fs.existsSync(f)) return false;
  let c;
  try { c = new DatabaseSync(f); } catch (e) { return false; }
  try {
    ensureSignalTable(c);
    const dup = c.prepare('SELECT ts FROM signal WHERE ts=?').get(ts);
    if (dup) { c.close(); return false; }
    c.prepare(`INSERT INTO signal(ts,mode,buy,sell,buy1,sell1,isBuy,isSell,signalType,close,notifiedAt,createdAt,msg,period,strategy,notifiedDir)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(ts, 'spike', p1, 0, p0, 0, 1, 0, 'buy', price, 1, Date.now(),
        '暴涨概率买入:前根' + (p0 * 100).toFixed(1) + '%+当前' + (p1 * 100).toFixed(1) + '%',
        period, 'SurgeProb', 'buy');
    c.close();
    return true;
  } catch (e) { try { c.close(); } catch (e2) {} return false; }
}

/* 检查一次（symbol × period）：规则命中 → 写信号 + 驱动开仓 */
async function checkOnce(sym, period) {
  const model = SM.loadModel(sym, period);
  if (!model) return null;
  const bars = loadBars(sym, period);
  if (!bars) return null;
  const probs = SM.infer(bars, model);
  const n = probs.length;
  if (n < 40) return null;
  const p0 = probs[n - 2].prob, p1 = probs[n - 1].prob;   // 前一根 / 当前（均已收盘）
  const fire = (p0 >= 0.20 && p0 < 0.30) && (p1 >= 0.30 && p1 <= 0.40);
  if (!fire) return { sym, period, p0, p1, fire: false };
  const cur = bars[n - 1];
  const ok = writeBuySignal(sym, cur.ts, cur.c, p0, p1, period);
  if (!ok) return { sym, period, p0, p1, fire: false, why: 'dup' };
  let tr = null;
  try {
    const trader = SimTrade.getSimTrader(sym);
    tr = await trader.openPosition(
      'SurgeProb买入(' + period + ') 前根' + (p0 * 100).toFixed(1) + '%→当前' + (p1 * 100).toFixed(1) + '%', 'BUY');
  } catch (e) { tr = { ok: false, err: e.message }; }
  console.log('[SurgeSig] ★买入信号', sym, period, '前根' + (p0 * 100).toFixed(1) + '% 当前' + (p1 * 100).toFixed(1) + '%',
    JSON.stringify(tr && (tr.ok ? { opened: tr.result && tr.result.trade && tr.result.trade.side } : tr)));
  return { sym, period, p0, p1, fire: true };
}

/* 动态枚举：KDIR 下该周期所有品种库（无模型/无数据会在 checkOnce 内自然跳过） */
function listSymbols(period) {
  try {
    return fs.readdirSync(KDIR)
      .filter(f => f.endsWith('-' + period + '.sqlite'))
      .map(f => f.slice(0, -('.' + period + '.sqlite').length));
  } catch (e) { return []; }
}

/* 马丁加仓检查：BUY 组浮亏>10% 才加（这是仓位管理，不是新信号） */
async function addCheck() {
  const { DatabaseSync: D } = require('node:sqlite');
  let syms = [];
  try {
    const c = new D(SM.DB_PATH, { readOnly: true });
    syms = c.prepare("SELECT DISTINCT symbol FROM trades WHERE sim=1 AND status='open' AND side='BUY'").all().map(r => r.symbol);
    c.close();
  } catch (e) { return; }
  for (const sym of syms) {
    try { await SimTrade.getSimTrader(sym).tryAdd('SurgeProb马丁加仓检查'); }
    catch (e) { console.error('[SurgeSig] 加仓检查异常', sym, e.message); }
  }
}

async function runAll() {
  if (_busy) return { busy: true };
  _busy = true;
  const t0 = Date.now();
  try {
    const out = [];
    let checked = 0;
    for (const period of PERIODS) {
      for (const sym of listSymbols(period)) {
        try {
          const r = await checkOnce(sym, period);
          checked++;
          if (r && r.fire) out.push(r);
        } catch (e) { /* 单品种异常（含库锁）不打断整轮 */ }
      }
    }
    const stat = 'checked=' + checked + ' fired=' + out.length + ' ' + (Date.now() - t0) + 'ms';
    if (out.length || stat !== _lastStat) { console.log('[SurgeSig] 全品种轮询 ' + stat); _lastStat = stat; }
    return { checked, fired: out.length, out };
  } finally { _busy = false; }
}

function start(opts) {
  opts = opts || {};
  if (_timer) return _timer;
  const ms = +opts.tickMs || 60000;
  setTimeout(() => runAll().catch(e => console.error('[SurgeSig] 首轮异常', e.message)), 15000);
  _timer = setInterval(() => runAll().catch(e => console.error('[SurgeSig] 轮询异常', e.message)), ms);
  _addTimer = setInterval(() => addCheck().catch(e => console.error('[SurgeSig] 加仓轮询异常', e.message)), 5 * 60000);
  console.log('[SurgeSig] 暴涨概率买入信号引擎已启动（每' + (ms / 1000) + 's · 规则:前根20-30%+当前30-40% · 全品种动态枚举15m/5m · 唯一买入入口）');
  return _timer;
}

module.exports = { start, runAll, checkOnce, addCheck, PERIODS };
