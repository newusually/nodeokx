'use strict';
/* okx-view.js —— OKX 统一只读数据视图（2026-12-11 v2）
 * 主页持仓/盈亏/分析/管理页共用同一数据源。
 * mode=sim  : 模拟账户（sim_account + trades(sim=1)，100万起始/20X/0.9U每笔）
 * mode=real : OKX 真实账户（/api/v5 私有接口：balance/positions/bills），如实显示
 * 数据源：hqzx-sdk/data/trades.sqlite + okx_symbols 中文名 + OKX 私有API
 */
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const bm = require('./broker-market');
const symbols = require('./symbols');
const edge = require('../../okx-edge');
// 真实账户私有接口凭证：从独立配置文件加载（okx-edge 默认不加载凭证）
try {
  const creds = require('../../okx-creds.json');
  if (creds && creds.key && creds.secret && creds.pass) edge.setCreds(creds.key, creds.secret, creds.pass);
} catch (e) { /* 凭证文件缺失时真实模式将报错提示 */ }

const DB = '/home/ubuntu/hqzx-sdk/data/trades.sqlite';
const INIT = 1000000;
const LEVERAGE = 20;

function conn() { return new DatabaseSync(DB, { readOnly: true }); }
function bjDay(ms) { return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10); }
function cnDay(ms) { return new Date(ms + 8 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' '); }
function cn(ms) {
  const d = new Date(ms), p = n => String(n).padStart(2, '0');
  return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function metaMap() { const m = {}; for (const s of symbols.list()) m[s.key] = s; return m; }
async function priceMap() {
  const r = {};
  try { const items = await bm.quotesAll(); for (const it of items) r[it.symbol] = +it.last || 0; } catch (e) {}
  return r;
}

/* ============ 真实账户：OKX 私有接口（5秒缓存防限流） ============ */
const REAL_CACHE = { ts: 0, data: null };
const REAL_TTL = 5000;

async function realSnapshot() {
  const now = Date.now();
  if (REAL_CACHE.data && now - REAL_CACHE.ts < REAL_TTL) return REAL_CACHE.data;
  const [bal, pos, bills] = await Promise.all([
    edge.okxRequest('GET', '/api/v5/account/balance', '', true),
    edge.okxRequest('GET', '/api/v5/account/positions', 'instType=SWAP', true),
    edge.okxRequest('GET', '/api/v5/account/bills', 'limit=100', true)
  ]);
  const out = { balance: bal, positions: pos, bills };
  REAL_CACHE.ts = now;
  REAL_CACHE.data = out;
  return out;
}

async function realAccount() {
  const snap = await realSnapshot();
  if (snap.balance.code !== '0') throw new Error('OKX余额接口: ' + (snap.balance.msg || snap.balance.code));
  const d = (snap.balance.data || [])[0] || {};
  const meta = metaMap();
  const px = await priceMap();
  const posList = await realPositionList(snap, meta, px);
  const float = posList.reduce((s, p) => s + (+p.profit || 0), 0);
  const margin = posList.reduce((s, p) => s + (+p.margin || 0), 0);
  const totalEq = +d.totalEq || 0;
  // 今日已实现盈亏：账单 type=trade 的 pnl+fee 汇总（北京时间当天）
  const today = bjDay(Date.now());
  let dayPnl = 0;
  for (const b of (snap.bills.data || [])) {
    if ((b.type === 'trade' || b.type === '5') && bjDay(+b.ts) === today) dayPnl += (+b.pnl || 0) + (+b.fee || 0);
  }
  const detailStr = (d.details || []).map(x => x.ccy + ':' + (+x.eq || 0)).filter(s => !s.endsWith(':0')).join(', ');
  return {
    balance: totalEq.toFixed(4), equity: (totalEq + float).toFixed(4),
    freeMargin: ((+d.availEq || 0) || (totalEq + float - margin)).toFixed(4),
    floatingPnl: float.toFixed(4),
    margin: margin.toFixed(4), dayStartEquity: totalEq.toFixed(4),
    marginLevelPct: margin > 0 ? ((totalEq + float) / margin * 100).toFixed(2) : '',
    todayPnl: dayPnl.toFixed(4), initial: '',
    totalPnl: '', currency: 'USDT', asOf: new Date().toISOString(),
    openCount: posList.length, mode: 'real', label: '真实账户',
    ccyDetail: detailStr, uid: d.uid || ''
  };
}

async function realPositionList(snap, meta, px) {
  if (snap.positions.code !== '0') throw new Error('OKX持仓接口: ' + (snap.positions.msg || snap.positions.code));
  const list = [];
  for (const p of (snap.positions.data || [])) {
    const pos = +p.pos || 0;
    if (!pos) continue;
    const inst = p.instId;
    const s = meta[inst] || {};
    const last = +p.markPx || px[inst] || +p.avgPx || 0;
    list.push({
      id: inst + ':' + p.posSide, symbol: inst,
      name: s.name || inst, symbolKey: inst,
      digits: s.digits != null ? s.digits : 5,
      side: p.posSide === 'short' ? 'SELL' : 'BUY',
      volume: pos,
      openPrice: +p.avgPx || 0, currentPrice: last,
      amount: (+p.imr || +p.margin || 0).toFixed(4),
      margin: (+p.imr || +p.margin || 0).toFixed(4),
      openedAt: p.cTime ? cn(+p.cTime) : '',
      takeProfit: '', stopLoss: '',
      profit: (+p.upl || 0).toFixed(4),
      uplRatio: p.uplRatio || '',
      period: '', strategy: '真实持仓',
      leverage: p.lever || '', mgnMode: p.mgnMode === 'cross' ? '全仓' : '逐仓'
    });
  }
  return list;
}

async function realPositions() {
  const snap = await realSnapshot();
  const meta = metaMap();
  const px = await priceMap();
  const list = await realPositionList(snap, meta, px);
  return { ok: true, mode: 'real', label: '真实账户',
    account: await realAccount(), positions: list, ts: Date.now() };
}

function realTodayPnl(snap) {
  if (!snap) throw new Error('真实账户数据尚未加载');
  const meta = metaMap();
  const today = bjDay(Date.now());
  const rows = [];
  for (const b of (snap.bills.data || [])) {
    if (b.type !== 'trade' && b.type !== '5') continue;
    if (bjDay(+b.ts) !== today) continue;
    const inst = b.instId || '';
    const profit = (+b.pnl || 0) + (+b.fee || 0);
    rows.push({
      closeTs: +b.ts, closeTime: cnDay(+b.ts),
      symbol: inst, name: (meta[inst] || {}).name || inst,
      side: (b.side === 'sell' || b.side === '2') ? '卖出' : '买入',
      volume: +b.sz || 0,
      openPrice: +b.fillPx || 0, closePrice: +b.fillPx || 0,
      reason: '真实成交',
      profit: profit,
      amount: ((+b.fillPx || 0) * (+b.sz || 0)) || 0
    });
  }
  const wins = rows.filter(r => r.profit >= 0).sort((a, b) => b.closeTs - a.closeTs);
  const losses = rows.filter(r => r.profit < 0).sort((a, b) => b.closeTs - a.closeTs);
  return { ok: true, mode: 'real', wins, losses,
    winSum: wins.reduce((s, r) => s + r.profit, 0).toFixed(4),
    lossSum: losses.reduce((s, r) => s + r.profit, 0).toFixed(4) };
}

/* ============ 模拟账户（原有逻辑） ============ */

async function account(mode) {
  if (mode === 'real') return realAccount();
  const c = conn();
  let a = c.prepare('SELECT * FROM sim_account WHERE id=1').get()
    || { capital: INIT, used_margin: 0, realized_pnl: 0, open_count: 0 };
  const open = c.prepare("SELECT symbol,volume,open_price FROM trades WHERE sim=1 AND status='open'").all();
  const closed = c.prepare("SELECT profit,close_ms FROM trades WHERE sim=1 AND status='closed' AND close_ms>0").all();
  c.close();
  const px = await priceMap();
  let float = 0;
  for (const t of open) {
    const last = px[t.symbol] || +t.open_price || 0;
    const d = t.side === 'SELL' ? -1 : 1;
    float += (last - (+t.open_price || 0)) * (+t.volume || 0) * d;
  }
  const today = bjDay(Date.now());
  let dayPnl = 0;
  for (const r of closed) if (bjDay(r.close_ms) === today) dayPnl += (+r.profit || 0);
  const balance = +a.capital || INIT;
  const equity = balance + float;
  const margin = +a.used_margin || 0;
  const freeMargin = equity - margin;
  const totalPnl = balance - INIT;
  return {
    balance: balance.toFixed(2), equity: equity.toFixed(2),
    freeMargin: freeMargin.toFixed(2), floatingPnl: float.toFixed(4),
    margin: margin.toFixed(2), dayStartEquity: balance.toFixed(2),
    marginLevelPct: margin > 0 ? (equity / margin * 100).toFixed(2) : '',
    todayPnl: dayPnl.toFixed(2), initial: String(INIT),
    totalPnl: totalPnl.toFixed(2), currency: 'USDT', asOf: new Date().toISOString(),
    openCount: open.length, mode: 'sim', label: '模拟账户'
  };
}

async function positions(mode) {
  if (mode === 'real') return realPositions();
  const c = conn();
  const rows = c.prepare("SELECT * FROM trades WHERE sim=1 AND status='open' ORDER BY open_ms DESC").all();
  c.close();
  const px = await priceMap();
  const meta = metaMap();
  const list = rows.map(t => {
    const s = meta[t.symbol] || {};
    const op = +t.open_price || 0, vol = +t.volume || 0;
    const last = px[t.symbol] || op;
    const dg = s.digits != null ? s.digits : 5;
    const profit = (last - op) * vol * (t.side === 'SELL' ? -1 : 1);
    const tp = +(op * 1.003).toFixed(dg);
    return {
      id: t.position_id, symbol: t.symbol,
      name: s.name || t.symbol, symbolKey: t.symbol, digits: dg,
      side: t.side || 'BUY', volume: vol,
      openPrice: op, currentPrice: last,
      amount: (op * vol / LEVERAGE).toFixed(2),
      margin: (op * vol / LEVERAGE).toFixed(2),
      openedAt: t.open_time || '', takeProfit: t.side === 'SELL' ? +(op * 0.997).toFixed(dg) : tp, stopLoss: '',
      profit: profit.toFixed(4), period: t.period || '', strategy: t.strategy || ''
    };
  });
  return { ok: true, mode: 'sim', label: '模拟账户',
    account: await account('sim'), positions: list, ts: Date.now() };
}

async function todayPnl(mode, period) {
  if (mode === 'real') {
    try { return realTodayPnl(REAL_CACHE.data); }
    catch (e) {
      try { return realTodayPnl(await realSnapshot()); }
      catch (e2) {
        return { ok: false, mode: 'real', wins: [], losses: [], winSum: '0', lossSum: '0', error: String(e2.message || e2) };
      }
    }
  }
  const c = conn();
  const rows0 = c.prepare("SELECT * FROM trades WHERE sim=1 AND status='closed' AND close_ms>0").all();
  c.close();
  const meta = metaMap();
  const today = bjDay(Date.now());
  const wp = (period && period !== 'all') ? period : '';
  const rows = wp ? rows0.filter(r => (r.period || '') === wp) : rows0;
  const list = rows.filter(r => bjDay(r.close_ms) === today).map(r => ({
    closeTs: +r.close_ms, closeTime: cnDay(r.close_ms),
    symbol: r.symbol, name: (meta[r.symbol] || {}).name || r.symbol,
    side: r.side === 'SELL' ? '卖出' : '买入', volume: +r.volume || 0,
    openPrice: +r.open_price || 0, closePrice: +r.close_price || 0,
    reason: r.close_reason === 'TAKE_PROFIT' ? '止盈平仓' : (r.close_reason === 'STOP_LOSS' ? '止损平仓' : (r.close_reason || '市价平仓')),
    profit: +r.profit || 0,
    amount: ((+r.open_price || 0) * (+r.volume || 0) / LEVERAGE).toFixed(2)
  }));
  const wins = list.filter(r => r.profit >= 0).sort((a, b) => b.closeTs - a.closeTs);
  const losses = list.filter(r => r.profit < 0).sort((a, b) => b.closeTs - a.closeTs);
  return { ok: true, mode: 'sim', wins, losses,
    winSum: wins.reduce((s, r) => s + r.profit, 0).toFixed(2),
    lossSum: losses.reduce((s, r) => s + r.profit, 0).toFixed(2) };
}

/* 交易记录：兼容 /api/unified?kind=trade 行结构，供统一表/盈利曲线/分析共用 */
function trades(opts) {
  opts = opts || {};
  const c = conn();
  const rows = c.prepare("SELECT * FROM trades WHERE sim=1 ORDER BY CASE WHEN status='closed' THEN close_ms ELSE open_ms END DESC").all();
  c.close();
  const meta = metaMap();
  let all = rows.map(r => {
    const s = meta[r.symbol] || {};
    const closed = r.status === 'closed';
    return {
      ts: closed ? (+r.close_ms || +r.open_ms || 0) : (+r.open_ms || 0),
      time: cn(closed ? (+r.close_ms || +r.open_ms || 0) : (+r.open_ms || 0)),
      symbol: s.name || r.symbol, symbolKey: r.symbol,
      side: r.side === 'SELL' ? '卖出' : '买入',
      detail: '开=' + (r.open_price || '--') + ' 平=' + (r.close_price || '--') + ' 量=' + (r.volume || '-') + '币 名义2U/20X/保证金0.1U',
      price: +r.open_price || 0,
      amount: ((+r.open_price || 0) * (+r.volume || 0) / LEVERAGE).toFixed(2),
      period: r.period || '', strategy: r.strategy || '',
      value: +r.profit || 0,
      status: closed ? '已平' : '持仓中',
      closeReason: r.close_reason || ''
    };
  });
  /* period filter: per-trade period field (all=no filter) */
  const wp = (opts.period && opts.period !== 'all') ? opts.period : '';
  if (wp) all = all.filter(x => (x.period || '') === wp);
  if (opts.all === '1') return { ok: true, kind: 'trade', rows: all, total: all.length, pages: 1, page: 1, count: all.length };
  const pageSize = Math.min(10, Math.max(1, +opts.pageSize || 10));
  const page = Math.max(1, +opts.page || 1);
  const pages = Math.max(1, Math.ceil(all.length / pageSize));
  return { ok: true, kind: 'trade', rows: all.slice((page - 1) * pageSize, page * pageSize),
    total: all.length, pages, page, count: all.length };
}

function stats() {
  const c = conn();
  const r = c.prepare("SELECT count(*) total, sum(status='closed') closed, sum(status='open') opened, COALESCE(sum(profit),0) profit FROM trades WHERE sim=1").get();
  c.close();
  return { total: r.total || 0, closed: r.closed || 0, open: r.opened || 0, profit: +(r.profit || 0), dealCount: r.total || 0 };
}


/* ===== 逐笔真实资产曲线：初始资金 + 每笔平仓profit累加 ===== */
function equityCurve() {
  const c = conn();
  const INIT = 1000000;
  const closed = c.prepare("SELECT close_ms ts, profit FROM trades WHERE sim=1 AND status=? AND close_ms>0 ORDER BY close_ms ASC").all("closed");
  const open = c.prepare("SELECT symbol,volume,open_price,side,open_ms FROM trades WHERE sim=1 AND status=?").all("open");
  c.close();
  let cum = INIT;
  const pts = [{ ts: 1765454400000, equity: INIT, realized: 0, float: 0, n: 0 }];
  for (const r of closed) {
    cum += (+r.profit || 0);
    pts.push({ ts: +r.ts, equity: +cum.toFixed(4), realized: +(cum-INIT).toFixed(4), float: 0, n: pts.length });
  }
  return { ok: true, initial: INIT, points: pts, realized: +(cum-INIT).toFixed(4), openCount: open.length, open: open };
}

module.exports = { account, positions, todayPnl, trades, stats, equityCurve, INIT, LEVERAGE };
