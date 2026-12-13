/* 信号后台计算器（券商直连 · 支持 5m/15m 双周期）
 * ============================================================
 * 用户需求（2026-12-09 第二版定稿）：
 *   · 数据源：券商 15 分钟 K 线，只做 15 分钟
 *   · 买入信号 = MACD 柱翻红：
 *       前 5 根已收盘 15 分钟 K 线的 MACD 柱（2×(DIF−DEA)）全部 < 0，
 *       且本根 MACD 柱 > 0（首次由负转正）→ 产生买入信号
 *   · MACD 数据与图表副图同源：直接读各品种库的 macd 表（macd.js 入库），
 *     保证 信号列表 / 数据库 / K线图 三处判定完全一致
 *   · 每一根【已收盘】15 分钟 K 线都写一行 signal 表（命中与否都写），前端只读结论
 *   · 命中 → 钉钉推送 + 自动下单桥接（auto-order：冷却/持仓上限/整组摊平不变）
 */
'use strict';
const store = require('./store');
const db = require('./db');
/* 钉钉推送已按用户要求移除：买入推送本来就关闭，保留空壳避免删除 dingtalk.js 后崩溃 */
const ding = { sendBuySignal: async () => ({ ok: false, removed: true }) };
const autoOrder = require('./auto-order');
const ai = require('./ai-anomaly');   /* 轻量日志（AI 检测已移除，只留 recordLog） */
const macd = require('./macd');   /* ★MACD 增量入库：后台事件链路必须自给自足，不再依赖前端 /api/kline 轮询 */
const ctx = require('./ctx');
const symbols = require('./symbols');
const path = require('path');

const MODE = process.env.SIGNAL_MODE || 'spike';
/* ★按周期上下文动态取 K线毫秒数（5m/15m） */
function barMs() { return macd.barMs(ctx.bar()); }
/* 买入条件：前面 N 根 MACD 柱全部 < 0 */
const PREV_N = 5;

function curSymName() {
  try { const s = symbols.get(ctx.inst()); return s ? s.name : (ctx.key() || ''); }
  catch (e) { return ''; }
}

/* 该周期 K 线是否已收盘（开盘时刻 + 周期ms <= 现在，按 ctx.bar() 周期） */
function closedBar(ts) { return (+ts) + barMs() <= Date.now(); }

/* ------------------------------------------------------------ 计算 MACD 翻红信号
 * opt.tail —— 只写最后 N 根已收盘K线（增量，默认 3）；tail<=0 → 全量（重算播种用）
 * MACD 柱读 macd 表（与图表副图同一数据源），不再本地重算，避免口径不一致 */
/* ★6条件共振：配置 + 指标序列（EMA20 / RSI14）
 * C1 = 基础首次翻红（原有条件）；C2 = DIF>DEA；C3 = 收盘>EMA20；
 * C4 = EMA20上行(5根前比较)；C5 = RSI14∈[rsiMin,rsiMax]；C6 = 阳线
 * 开关/参数：data/confluence-config.json（enabled:false 恢复单条件） */
function confluenceConf() {
  try {
    const c = JSON.parse(require('fs').readFileSync(path.join(__dirname, '..', 'data', 'confluence-config.json'), 'utf8'));
    return { enabled: c.enabled !== false, rsiMin: +c.rsiMin || 45, rsiMax: +c.rsiMax || 70 };
  } catch (e) { return { enabled: true, rsiMin: 45, rsiMax: 70 }; }
}
function emaSeries(vals, n) {
  const k = 2 / (n + 1); const out = []; let e = null;
  for (const v of vals) { e = (e == null) ? v : v * k + e * (1 - k); out.push(e); }
  return out;
}
function rsiSeries(closes, n) {
  const out = new Array(closes.length).fill(null);
  let gains = 0, losses = 0, ag = null, al = null;
  for (let i = 1; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    const g = Math.max(ch, 0), l = Math.max(-ch, 0);
    if (i < n) { gains += g; losses += l; }
    else if (i === n) { ag = (gains + g) / n; al = (losses + l) / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); }
    else { ag = (ag * (n - 1) + g) / n; al = (al * (n - 1) + l) / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); }
  }
  return out;
}
function computeSignals(mode, opt) {
  /* ★2026-12-12 用户指令：其余买入信号全部废除。
   * 唯一买入信号 = SurgeProb 暴涨概率规则（surge-signal.js：前根20-30% + 当前30-40%）。
   * 本 worker 的 6共振MACD 信号停产（返回空），所有旧入口(tick/tickAll/事件驱动)变成无操作，
   * 防止旧逻辑把已删除的买入信号写回数据库。 */
  return [];
  /* kline 升序（提供收盘价 + 增量窗口）；macd 表升序（提供 MACD 柱序列） */
  const rows = store.loadKline(tail > 0 ? tail + 80 : 3000, 0, 0);
  if (!rows.length) return { got: 0, hits: 0, buys: 0, sells: 0, ms: 0 };
  /* macd 表只存已收盘K线，直接升序遍历即可；
     增量模式多取一点（400根）保证「前5根」回看完整 */
  const mrows = db.loadMacd(tail > 0 ? 400 : 5000);

  const closeByTs = new Map();
  for (const r of rows) closeByTs.set(+r.ts, +r.c);
  /* 增量模式：只写尾部 N 根【已收盘】K线的时间戳集合 */
  let tailTsSet = null;
  if (tail > 0) {
    const closedK = rows.filter(r => closedBar(+r.ts));
    tailTsSet = new Set(closedK.slice(-tail).map(r => +r.ts));
  }

  /* ★6共振：构建 O/C 序列与指标 */
  const CF = confluenceConf();
  const tsIdx = new Map(), openByTs = new Map();
  const closesArr = [];
  for (const r of rows) {
    const t = +r.ts;
    tsIdx.set(t, closesArr.length);
    openByTs.set(t, +r.o);
    closesArr.push(+r.c);
  }
  const e20Arr = emaSeries(closesArr, 20);
  const rsiArr = rsiSeries(closesArr, 14);

  const out = [];
  let hits = 0, buys = 0;
  for (let j = PREV_N; j < mrows.length; j++) {
    const ts = +mrows[j].ts;
    if (tail > 0) {
      if (!tailTsSet.has(ts)) continue;
    } else if (!closedBar(ts)) {
      continue;
    }
    const h = +mrows[j].hist;                                    /* 本根 MACD 柱 */
    let okPrev = true;
    for (let k = j - PREV_N; k < j; k++) {
      const v = +mrows[k].hist;
      if (!isFinite(v) || v >= 0) { okPrev = false; break; }     /* 前5根必须全部 < 0 */
    }
    let isBuy = okPrev && isFinite(h) && h > 0;                  /* C1: 本根首次翻红 */
    if (isBuy && CF.enabled) {
      const _idx = tsIdx.get(ts);
      const _c = closeByTs.get(ts), _o = openByTs.get(ts);
      const _dif = +mrows[j].dif, _dea = +mrows[j].dea;
      const _e20 = e20Arr[_idx], _e20p = e20Arr[Math.max(0, _idx - 5)];
      const _rv = rsiArr[_idx];
      const c2 = isFinite(_dif) && isFinite(_dea) && _dif > _dea;                 /* C2 金叉状态 */
      const c3 = isFinite(_c) && isFinite(_e20) && _c > _e20;                     /* C3 均线上方 */
      const c4 = isFinite(_e20) && isFinite(_e20p) && _e20 > _e20p;               /* C4 均线上行 */
      const c5 = _rv != null && _rv >= CF.rsiMin && _rv <= CF.rsiMax;             /* C5 RSI区间 */
      const c6 = isFinite(_c) && isFinite(_o) && _c > _o;                         /* C6 阳线 */
      isBuy = c2 && c3 && c4 && c5 && c6;
    }
    if (isBuy) { hits++; buys++; }
    out.push({
      ts: ts, mode: mode,
      buy: isFinite(h) ? h : 0, sell: 0,          /* buy = 本根 MACD 柱 */
      buy1: +mrows[j - 1].hist || 0,              /* buy1 = 前一根 MACD 柱 */
      sell1: 0,
      isBuy: isBuy, isSell: false,
      signalType: isBuy ? 'buy' : null,
      close: closeByTs.get(ts) || 0,
      period: ctx.bar(), strategy: '6共振MACD'
    });
  }
  if (out.length) db.saveSignals(out);
  db.logSync('computeSignals', out.length, hits, null);
  return { got: out.length, hits: hits, buys: buys, sells: 0, incremental: tail > 0 };
}

/* ------------------------------------------------------------ 钉钉发送 */
/* ★2026-12-10 用户要求：关闭「买入信号」钉钉推送，改为每4小时推送面板资金报告。
 *  BUY_PUSH_ENABLED 默认 false；如需恢复买入推送，设环境变量 DING_BUY_PUSH=1 重启即可。
 *  自动下单链路（autoOrder.processNewSignals）不受影响，照常执行。 */
const BUY_PUSH_ENABLED = String(process.env.DING_BUY_PUSH || '') === '1';

/* ★只推「实时新信号」：最近窗口内命中且未通知的买入信号，历史不补发 */
const REALTIME_WIN_MS = 20 * 60 * 1000;

async function sendPendingSignals(mode, opt) {
  if (!BUY_PUSH_ENABLED) return { sent: 0, skipped: 0, pending: 0, disabled: true };
  mode = mode || MODE;
  opt = opt || {};
  const winMs = opt.windowMs == null ? REALTIME_WIN_MS : +opt.windowMs;
  const now = Date.now();
  const from = now - winMs;
  const rows = db.loadSignals(mode, 200, true, { dir: 'buy', from: from, to: now + 60000 });
  if (!rows.length) return { sent: 0, skipped: 0, pending: 0 };
  let sent = 0, skipped = 0;
  for (const s of rows) {
    if (now - (+s.ts) > winMs) { skipped++; continue; }
    try {
      const r = await ding.sendBuySignal({ ts: s.ts, buy: s.buy, sell: s.sell, close: s.close, buy1: s.buy1 });
      if (r.ok) {
        db.markNotified(s.ts, 'dingtalk', 'buy');
        sent++;
        ai.recordLog({ level: 'INFO', source: '钉钉', summary: curSymName() + ' 买入信号钉钉发送成功 ts=' + s.ts,
          detail: JSON.stringify({ ts: s.ts, macdHist: s.buy, close: s.close, notifiedAt: Date.now() }), signalTs: s.ts });
      } else {
        const why = (r && r.err) || (r && r.json && r.json.errmsg) || '';
        console.error('[signal] 钉钉发送失败 ts=' + s.ts, why);
        ai.recordLog({ level: 'ERROR', source: '钉钉', summary: curSymName() + ' 买入信号钉钉发送失败 ts=' + s.ts,
          detail: String(why), signalTs: s.ts });
      }
    } catch (e) {
      console.error('[signal] 钉钉发送异常 ts=' + s.ts, (e && e.message) || e);
      ai.recordLog({ level: 'ERROR', source: '钉钉', summary: curSymName() + ' 买入信号钉钉发送异常 ts=' + s.ts,
        detail: (e && e.stack) || String(e), signalTs: s.ts });
    }
  }
  return { sent: sent, skipped: skipped, pending: rows.length };
}

/* ------------------------------------------------------------ 主循环（多品种） */
const runningSet = new Set();

async function tickOne(mode, instId) {
  const lockKey = (instId || ctx.inst()) + '@' + ctx.bar();   /* ★锁按 品种+周期 隔离 */
  if (runningSet.has(lockKey)) return null;
  runningSet.add(lockKey);
  try {
    /* ★MACD 增量入库：读 macd 表算信号的链路，必须先保证 macd 表是最新的。
     * 2026-12-10 事故根因之一：macd 表只由前端 /api/kline 轮询更新，面板没人开 → 后台信号停摆。 */
    try {
      const k = store.loadKline(400);
      if (k.length) macd.persistClosed(db.conn(), macd.computeMacd(k));
    } catch (e) { console.error('[signal] macd 增量入库异常', (e && e.message) || e); }
    const c = computeSignals(mode);
    let a = null; /* ★2026-12-11: 交易统一由 cstrategy-driver 独立定时器驱动(20s)，此处只算信号供展示，不下单 */
    const s = await sendPendingSignals(mode);
    return { computed: c, ordered: a, sent: s };
  } catch (e) {
    console.error('[signal] tick 异常', (e && e.stack) || e);
    return null;
  } finally { runningSet.delete(lockKey); }
}

async function tick(mode, instId, barId) {
  const inst = instId || ctx.DEFAULT;
  const b = barId || '15m';
  return ctx.run(inst, () => tickOne(mode, inst), b);
}

async function tickAll(mode, barId) {
  const b = barId || '15m';
  const list = (symbols.list() || []).filter(s => s.enabled !== false);   /* ★已下架/禁用品种不同步 */
  const out = {};
  for (const s of list) {
    try { out[s.key] = await ctx.run(s.broker, () => tickOne(mode, s.broker), b); }
    catch (e) { out[s.key] = { err: (e && e.message) || String(e) }; }
  }
  return out;
}

/* 后台循环：15 分钟信号不需要秒级轮询，15 秒兜底 + K线入库事件驱动即可 */
function start(opts) {
  opts = opts || {};
  const tickMs = +opts.tickMs || 15000;
  /* ★修复(2026-12-10): 恢复15秒兜底轮询。
   * 仅靠K线入库事件驱动时,信号要等下一根K线收盘(≈15分钟)才算出来,
   * 导致信号ts已过期、auto-order窗口判定漏单,自动买卖全停。
   * 事件驱动(快) + 兜底轮询(兜底) 双通道,信号秒级写出,不再漏单。 */
  const timers = [];
  const bars = (opts.bars || ['15m', '5m']);
  for (const b of bars) {
    timers.push(setInterval(() => {
      tickAll(MODE, b).catch(e => console.error('[signal] 兜底轮询异常 ' + b, (e && e.message) || e));
    }, tickMs));
    /* 启动即算一轮，避免等 15s */
    tickAll(MODE, b).catch(e => console.error('[signal] 启动轮询异常 ' + b, (e && e.message) || e));
  }
  console.log('[signal] 兜底轮询(每 ' + (tickMs/1000) + 's) + K线事件驱动 双通道 · 周期: ' + bars.join('/'));
  return timers;
}

module.exports = { computeSignals, sendPendingSignals, tick, tickOne, tickAll, start, MODE, TAIL: 3, PREV_N, closeOf };

function closeOf(ts) {
  const rows = db.loadKline(3000, 0, 0);
  const m = new Map();
  for (const r of rows) m.set(+r.ts, +r.c);
  return m.get(+ts);
}
