/* sim-trade.js —— OKX 模拟交易引擎（2026-12-11 · 纯趋势跟随版）
 * ============================================================
 * 100万虚拟资金，20X杠杆，每笔保证金 0.1U（名义2U）。OKX真实ticker撮合，不下真实单。
 * 记入 trades.sqlite 的 trades/sim_account（sim=1）。
 *
 * ★本版规则（用户 2026-12-11 定稿）：
 *   - 买/卖两个组都做「顺势」：BULL 持 BUY 组，BEAR 持 SELL 组
 *   - 逆势就平仓（唯一平仓条件）：趋势反转 → 逆势组整组平掉，按组结算盈亏
 *   - 马丁加仓：顺势组内浮亏超过 10% 才加仓，单次加仓=首仓仓位的 3 倍（0.1U→0.3U），每组最多首仓+5次
 *   - RANGE 震荡：保持仓位不动（不新开/不加/不平）
 *   - 不止盈、不止损（原 0.3% 组止盈已取消）
 *   - 期末/每轮无强平，仅逆势触发平仓
 *   - 大趋势 = 六指标净方向，W=64根平滑，阈值 ±1.5（回测最优，净+55.56U）
 * 对外接口：{cfg, openPosition, basketManage, ensureClient, ...}
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const { DatabaseSync } = require('node:sqlite');

const DB = '/home/ubuntu/hqzx-sdk/data/trades.sqlite';
const KLINE_DIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const INIT_CAPITAL = 1000000;
const LEVERAGE = 20;
const MAX_MARGIN = 0.1;
const MAX_NOTIONAL = MAX_MARGIN * LEVERAGE;   // 2U
const MIN_MARGIN = 0.05;

/* ★趋势/加仓参数（回测最优 W64 / thr1.5 / drop0.5%） */
const TREND_W = 260;
const TREND_THR = 1.9;
const ADD_LOSS_PCT = 0.10;   // 马丁门槛：组内浮亏(逆向价格偏离)超过 10% 才允许加仓
const ADD_MULT = 3;          // 马丁加仓量 = 首仓仓位的 3 倍
const MAX_BATCH = 5;         // 每组最多 首仓+5 = 6笔

/* ---------- OKX 真实报价 ---------- */
function okxLast(symbol) {
  return new Promise((resolve, reject) => {
    const url = '/api/v5/market/ticker?instId=' + encodeURIComponent(symbol);
    const req = https.get({ host: 'www.okx.com', path: url, headers: { 'User-Agent': 'sim-trade/1.0' } }, res => {
      let buf = ''; res.on('data', d => buf += d);
      res.on('end', () => {
        try { const j = JSON.parse(buf);
          if (j.code === '0' && j.data && j.data[0]) resolve(+j.data[0].last);
          else reject(new Error('OKX报价失败:' + (j.msg || buf.slice(0, 60))));
        } catch (e) { reject(e); }
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error('OKX报价超时')));
    req.on('error', reject);
  });
}

/* ---------- 六指标大趋势 ---------- */
function ema(vals, n) {
  const k = 2 / (n + 1); const out = []; let e = null;
  for (const v of vals) { e = (e == null) ? v : v * k + e * (1 - k); out.push(e); }
  return out;
}
function rsiSeries(closes, n) {
  const out = new Array(closes.length).fill(null); let ag = null, al = null;
  for (let i = 1; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1]; const g = Math.max(ch, 0), l = Math.max(-ch, 0);
    if (i < n) { ag = (ag == null ? g : (ag * (i - 1) + g) / i); al = (al == null ? l : (al * (i - 1) + l) / i); }
    else { ag = (ag * (n - 1) + g) / n; al = (al * (n - 1) + l) / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); }
  }
  return out;
}
/* 返回 {dir:'BULL'|'BEAR'|'RANGE', score} —— W64 根平滑的六指标净方向 */
function trendOf(symbol) {
  try {
    const f = path.join(KLINE_DIR, String(symbol).replace(/[^\w-]/g, '') + '-1m.sqlite');
    if (!fs.existsSync(f)) return { dir: 'RANGE', score: 0, why: 'no_kline' };
    const c = new DatabaseSync(f, { readOnly: true });
    const rows = c.prepare('SELECT c FROM kline ORDER BY ts DESC LIMIT ?').all(TREND_W + 90);
    c.close();
    if (!rows || rows.length < TREND_W) return { dir: 'RANGE', score: 0, why: 'few_kline' };
    const cl = rows.map(r => +r.c).reverse(), n = cl.length;
    const e12 = ema(cl, 12), e26 = ema(cl, 26);
    const dif = cl.map((_, i) => e12[i] - e26[i]);
    const dea = ema(dif, 9);
    const hist = dif.map((d, i) => (d - dea[i]) * 2);
    const e20 = ema(cl, 20), rsi = rsiSeries(cl, 14);
    const sc = [];
    for (let i = 0; i < n; i++) {
      let s = 0;
      if (dif[i] > dea[i] && hist[i] > 0) s += 1; else if (dif[i] < dea[i] && hist[i] < 0) s -= 1;
      s += (cl[i] > e20[i]) ? 1 : -1;
      if (i >= 5) s += (e20[i] > e20[i - 5]) ? 1 : -1;
      if (rsi[i] != null) s += (rsi[i] > 55) ? 1 : (rsi[i] < 45 ? -1 : 0);
      if (i >= 10) s += (cl[i] > cl[i - 10]) ? 1 : -1;
      if (i >= 3) { let up = 0; for (let k = i - 2; k <= i; k++) if (cl[k] > cl[k - 1]) up++; s += (up >= 2) ? 1 : -1; }
      sc.push(s);
    }
    const buf = sc.slice(-TREND_W);
    const score = buf.reduce((a, b) => a + b, 0) / buf.length;
    const dir = score >= TREND_THR ? 'BULL' : (score <= -TREND_THR ? 'BEAR' : 'RANGE');
    return { dir, score: +score.toFixed(3) };
  } catch (e) { return { dir: 'RANGE', score: 0, why: 'err:' + e.message }; }
}

/* ---------- 数据库 ---------- */
function db() { return new DatabaseSync(DB); }
function initTables() {
  const c = db();
  c.exec(`CREATE TABLE IF NOT EXISTS sim_account (
    id INTEGER PRIMARY KEY CHECK(id=1), capital REAL, used_margin REAL, realized_pnl REAL,
    open_count INTEGER, updated_ms INTEGER)`);
  const row = c.prepare('SELECT id FROM sim_account WHERE id=1').get();
  if (!row) c.prepare('INSERT INTO sim_account(id,capital,used_margin,realized_pnl,open_count,updated_ms) VALUES(1,?,?,?,?,?)')
    .run(INIT_CAPITAL, 0, 0, 0, Date.now());
  try { c.exec('ALTER TABLE trades ADD COLUMN sim INTEGER DEFAULT 0'); } catch (e) {}
  c.exec(`CREATE TABLE IF NOT EXISTS sim_curve (ts INTEGER PRIMARY KEY, margin REAL, float_pnl REAL, realized REAL, total REAL)`);
  c.close();
}
function account() { const c = db(); const r = c.prepare('SELECT * FROM sim_account WHERE id=1').get(); c.close(); return r; }
function recomputeAccount() {
  const c = db();
  const o = c.prepare("SELECT COUNT(*) n, COALESCE(SUM(volume*open_price),0) nm FROM trades WHERE sim=1 AND status='open'").get();
  const cl = c.prepare("SELECT COALESCE(SUM(profit),0) p FROM trades WHERE sim=1 AND status='closed'").get();
  c.prepare('UPDATE sim_account SET capital=?, used_margin=?, realized_pnl=?, open_count=?, updated_ms=? WHERE id=1')
    .run(+(INIT_CAPITAL + cl.p).toFixed(4), +(o.nm / LEVERAGE).toFixed(4), +cl.p.toFixed(4), o.n, Date.now());
  c.close();
}

/* 取该品种该方向的 open 组（按 open_ms 升序） */
function openGroup(symbol, side) {
  const c = db();
  const rows = c.prepare("SELECT * FROM trades WHERE sim=1 AND status='open' AND symbol=? AND side=? ORDER BY open_ms ASC").all(symbol, side);
  c.close(); return rows;
}
/* 组均价 */
function groupAvg(rows) {
  let v = 0, nm = 0;
  for (const r of rows) { const vol = +r.volume; v += vol; nm += (+r.open_price) * vol; }
  return v > 0 ? nm / v : 0;
}

/* 逆势整组平仓：按组均价 vs 平仓价，整组结算盈亏 */
async function closeAgainstGroup(symbol, dir) {
  // dir=BULL → SELL组逆势平仓; dir=BEAR → BUY组逆势平仓
  const side = (dir === 'BULL') ? 'SELL' : 'BUY';
  const rows = openGroup(symbol, side);
  if (!rows.length) return { closed: 0 };
  let last = 0;
  try { last = await okxLast(symbol); } catch (e) { return { closed: 0, why: 'price_fail' }; }
  if (!(last > 0)) return { closed: 0, why: 'bad_price' };
  const c = db();
  let pnl = 0;
  for (const r of rows) {
    const op = +r.open_price, vol = +r.volume;
    const gross = (side === 'BUY') ? (last - op) * vol : (op - last) * vol;
    const profit = gross - MAX_NOTIONAL * 0.0005;   // 点差
    pnl += profit;
    c.prepare(`UPDATE trades SET close_price=?,close_ms=?,close_time=?,close_reason='TREND_REVERSE',
      points=?,profit=?,status='closed',updated_ms=? WHERE position_id=?`)
      .run(String(last), Date.now(), new Date().toISOString(),
        +((side === 'BUY' ? last - op : op - last)).toFixed(8), +profit.toFixed(4), Date.now(), r.position_id);
  }
  c.close();
  if (rows.length) recomputeAccount();
  console.log('[SIM] 逆势平仓', dir === 'BULL' ? 'SELL组(逆势)' : 'BUY组(逆势)', symbol,
    '组均价', groupAvg(rows).toFixed(6), '平仓价', last, '组盈亏', pnl.toFixed(4), '笔数', rows.length);
  return { closed: rows.length, pnl: +pnl.toFixed(4), side };
}

/* ---------- 模拟交易器 ---------- */
class SimTrader {
  constructor(opts = {}) {
    this.symbol = opts.symbol || 'BTC-USDT-SWAP';
    this.cfg = { enabled: true, symbol: this.symbol, volume: 'auto',
      maxPositions: 5, basketEnabled: true, trendMode: 'follow', trendW: TREND_W, trendThr: TREND_THR,
      addLossPct: ADD_LOSS_PCT, addMultiplier: ADD_MULT };
    this.state = { lastActionAt: 0 };
    this._trend = trendOf(this.symbol);
  }
  async ensureClient() { return { sim: true }; }
  refreshTrend() { this._trend = trendOf(this.symbol); return this._trend; }
  trend() { return this._trend; }

  /* ★2026-12-12 新规则：开仓只由暴涨概率买入信号触发（surge-signal 传 dir='BUY'）。
   * 旧趋势开仓（BULL→BUY/BEAR→SELL）已废除；趋势只用于平仓（checkReverse）。 */
  async openPosition(reason, dir) {
    const a = account();
    if (a.capital <= 0) return { skipped: 'no_capital' };
    if (a.used_margin + MAX_MARGIN > a.capital) return { skipped: 'insufficient_capital' };
    const side = (dir === 'BUY' || dir === 'SELL') ? dir : null;
    if (!side) return { skipped: 'no_dir' };
    const tr = this.refreshTrend();

    // 逆势组先平（清理遗留持仓）
    const against = (side === 'BUY') ? 'SELL' : 'BUY';
    const againstRows = openGroup(this.symbol, against);
    if (againstRows.length) await closeAgainstGroup(this.symbol, side === 'BUY' ? 'BULL' : 'BEAR');

    const price = await okxLast(this.symbol);
    if (!(price > 0)) return { skipped: 'bad_price' };

    const rows = openGroup(this.symbol, side);
    // 马丁加仓：浮亏未超过 10% 一律不加；超过则按首仓 3 倍加仓
    if (rows.length) {
      if (rows.length >= MAX_BATCH + 1) return { skipped: 'max_batch', side, open: rows.length };
      const avg = groupAvg(rows);
      const lossPct = (side === 'BUY') ? (avg - price) / avg : (price - avg) / avg;
      if (lossPct <= ADD_LOSS_PCT) return { skipped: 'no_add_pending', side, avg: +avg.toFixed(6), price,
        lossPct: +(lossPct * 100).toFixed(2), need: ADD_LOSS_PCT * 100 };
    }
    return this._open(side, price, rows.length ? +rows[0].volume * ADD_MULT : 0, reason);
  }

  /* 马丁加仓检查（仓位管理，不是新信号）：BUY 组存在且浮亏>10% → 加仓（首仓3倍） */
  async tryAdd(reason) {
    const rows = openGroup(this.symbol, 'BUY');
    if (!rows.length) return { skipped: 'no_group' };
    if (rows.length >= MAX_BATCH + 1) return { skipped: 'max_batch', open: rows.length };
    const price = await okxLast(this.symbol);
    if (!(price > 0)) return { skipped: 'bad_price' };
    const avg = groupAvg(rows);
    const lossPct = (avg - price) / avg;
    if (lossPct <= ADD_LOSS_PCT) return { skipped: 'no_add_pending', lossPct: +(lossPct * 100).toFixed(2) };
    console.log('[SIM] 马丁加仓触发', this.symbol, '浮亏', (lossPct * 100).toFixed(1) + '%', '组内', rows.length + '笔');
    return this._open('BUY', price, +rows[0].volume * ADD_MULT, '马丁加仓(浮亏>10%) · ' + String(reason || ''));
  }

  /* 实际写入开仓/加仓记录（vol=0 表示按首仓名义自动算） */
  async _open(side, price, volGiven, reason) {
    const a = account();
    if (a.capital <= 0) return { skipped: 'no_capital' };
    if (a.used_margin + MAX_MARGIN > a.capital) return { skipped: 'insufficient_capital' };
    const rows = openGroup(this.symbol, side);
    const contracts = volGiven > 0 ? volGiven : MAX_NOTIONAL / price;
    const margin = (contracts * price) / LEVERAGE;
    if (margin < MIN_MARGIN) return { skipped: 'too_small', margin };
    const openReason = rows.length ? String(reason || '加仓') : String(reason || '');
    const pid = 'SIM-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const c = db();
    c.prepare(`INSERT INTO trades(position_id,symbol,side,volume,open_price,open_ms,open_time,open_reason,
      close_ms,points,profit,swap,commission,status,updated_ms,period,strategy,sim)
      VALUES(?,?,?,?,?,?,?,?,0,0,0,0,0,'open',?,?,?,1)`)
      .run(pid, this.symbol, side, String(+contracts.toFixed(8)), String(price), Date.now(),
        new Date().toISOString(), openReason.slice(0, 200), Date.now(), '15m',
        side + '|SurgeProb暴涨概率');
    c.close();
    recomputeAccount();
    console.log('[SIM] SurgeProb开仓', side, this.symbol, '价', price, '保证金', margin.toFixed(3),
      '组持仓', rows.length + 1 + '/' + (MAX_BATCH + 1), '·', openReason.slice(0, 80));
    return { ok: true, result: { trade: { positionId: pid, price, contracts, margin, side } } };
  }

  /* 兼容旧调用：改为「逆势平仓检查」，不再止盈 */
  async basketManage() { return this.checkReverse(); }

  /* 逆势平仓轮询：BULL→平SELL组，BEAR→平BUY组；RANGE不动 */
  async checkReverse() {
    const tr = this.refreshTrend();
    if (tr.dir === 'RANGE') return { checked: 0, trend: 'RANGE' };
    const r = await closeAgainstGroup(this.symbol, tr.dir);
    return { checked: 1, trend: tr.dir, ...r };
  }

  async listPositions() { const c = db(); const r = c.prepare("SELECT * FROM trades WHERE sim=1 AND status='open'").all(); c.close(); return { items: r }; }
}

const _traders = new Map();
function getSimTrader(symbol) {
  const key = symbol || 'BTC-USDT-SWAP';
  if (!_traders.has(key)) _traders.set(key, new SimTrader({ symbol: key }));
  return _traders.get(key);
}

/* 逆势平仓轮询：每 15 秒检查所有有持仓的品种 */
let _timer = null;
function startCheck() {
  if (_timer) return;
  _timer = setInterval(() => {
    const c = db();
    const rows = c.prepare('SELECT DISTINCT symbol FROM trades WHERE sim=1 AND status=?').all('open');
    c.close();
    for (const r of rows) getSimTrader(r.symbol).checkReverse().catch(e => console.error('[SIM] 逆势平仓检查异常', e.message));
  }, 15000);
  console.log('[SIM] 逆势平仓轮询已启动（15秒 · 不再是止盈）');
}

/* 保证金/浮盈曲线采样 */
let _curveTimer = null;
async function writeCurveSample() {
  try {
    const c = db();
    const rows = c.prepare("SELECT symbol, volume, open_price, side FROM trades WHERE sim=1 AND status='open'").all();
    const r2 = c.prepare("SELECT COALESCE(SUM(profit),0) p FROM trades WHERE sim=1 AND status='closed'").get();
    c.close();
    let margin = 0, float = 0;
    for (const r of rows) {
      margin += (+r.volume * +r.open_price) / LEVERAGE;
      try { const last = await okxLast(r.symbol);
        if (last > 0) float += ((r.side === 'BUY' ? last - (+r.open_price) : (+r.open_price) - last)) * (+r.volume);
      } catch (e) {}
    }
    const realized = +r2.p || 0;
    const c2 = db();
    c2.prepare('INSERT OR REPLACE INTO sim_curve(ts,margin,float_pnl,realized,total) VALUES(?,?,?,?,?)')
      .run(Date.now(), +margin.toFixed(4), +float.toFixed(4), +realized.toFixed(4), +(realized + float).toFixed(4));
    /* 30天窗口：与回测曲线/三个图表口径一致；每2小时一个点，防止分钟点堆积塌缩时间轴 */
    c2.prepare('DELETE FROM sim_curve WHERE ts < ?').run(Date.now() - 30 * 86400000);
    c2.close(); return true;
  } catch (e) { console.error('[SIM] 曲线采样异常', e.message); return false; }
}
function startCurve() {
  if (_curveTimer) return;
  _curveTimer = setInterval(writeCurveSample, 2 * 3600 * 1000); /* 2小时/点，与回测采样对齐 */
  console.log('[SIM] 保证金占用/实时盈亏曲线采样已启动（2小时/点 · 保留30天）');
}
function curveSamples() { const c = db(); const rows = c.prepare('SELECT ts, margin, float_pnl, realized, total FROM sim_curve ORDER BY ts ASC').all(); c.close(); return rows; }

initTables();
recomputeAccount();
module.exports = { SimTrader, getSimTrader, trendOf, closeAgainstGroup, openGroup, groupAvg, startCheck, startCurve, curveSamples, writeCurveSample, account,
  INIT_CAPITAL, LEVERAGE, MAX_MARGIN, MAX_NOTIONAL, TREND_W, TREND_THR, ADD_LOSS_PCT, ADD_MULT, MAX_BATCH };
