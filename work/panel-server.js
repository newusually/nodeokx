/* 多品种面板服务 —— 独立数据库版 + 券商直连（支持 5m/15m 双周期）
 * ============================================================
 * 启动：node D:\okx-bridge\panel\panel-server.js
 * 端口：80（可通过 PORT 覆盖）
 *
 * 架构（2026-12-07 改版）：
 *   · 直连券商行情，不再使用 edge 代理层
 *   · WebSocket 实时推送（毫秒级）
 *   · 所有数据落库 → 网页/API 只读数据库
 *   · ★用 WHATWG URL API 替代已废弃的 url.parse()
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
// ★删除: const url = require('url'); // 已废弃 DEPRECATED → 改用 WHATWG URL API
const store = require('./lib/store');
const db = require('./lib/db');
const sigWorker = require('./lib/signal-worker');
const wsServer = require('./lib/ws-server');
/* ★券商直连行情（OKX 已全部移除）：与下单同券商同会话 */
const bm = require('./lib/broker-market');
const SIGNAL_MODE = process.env.SIGNAL_MODE || 'spike';
/* ★暴涨概率标记缓存（60秒TTL，key=sym|period|th） */
let _surgeCache = { key: '', ts: 0, data: null };
const ctx = require('./lib/ctx');
const macd = require('./lib/macd');   /* ★MACD(12,26,60)：历史入库 + 最新实时计算 */
const symbols = require('./lib/symbols');
/* ★OKX 统一数据视图：主页持仓/盈亏/分析/管理页共用同一数据源（真实面板也读模拟数据） */
const okxView = require('./lib/okx-view');
const ai = require('./lib/ai-anomaly');   /* ★统一表：日志源 */
/* ★统一表：交易记录源（SDK 单库，券商 symbol 维度） */
const SDK_DIR = process.env.HQZX_SDK_DIR || '/home/ubuntu/hqzx-sdk';
let tradeStore = null;
try { tradeStore = require(path.join(SDK_DIR, 'trade-store.js')); }
catch (e) { try { tradeStore = require(path.join(__dirname, '..', '..', 'hqzx-sdk', 'trade-store.js')); } catch (e2) {} }

const ROOT = __dirname;
const PUB = path.join(ROOT, 'public');
const PORT = +(process.env.PORT || 80);
const LOG = path.join(ROOT, 'logs', 'panel.log');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon'
};

function log(msg) {
  const s = '[' + new Date().toISOString() + '] ' + msg;
  console.log(s);
  try { fs.appendFileSync(LOG, s + '\n'); } catch (e) {}
}

function sendJSON(res, obj, code) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code || 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*'
  });
  res.end(buf);
}

function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const fp = path.normalize(path.join(PUB, rel));
  if (fp.indexOf(PUB) !== 0) { res.writeHead(403); res.end('forbidden'); return; }
  fs.stat(fp, (e, st) => {
    if (e || !st.isFile()) { res.writeHead(404); res.end('not found'); return; }
    fs.readFile(fp, (e2, data) => {
      if (e2) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(data);
    });
  });
}

/* ------------------------------------------------------------ 多品种后台调度
 * 每个后台任务在 ctx.run(instId) 内执行，download/db 自动绑定对应品种库。
 * forEachSymbol 并发受限；schedule 保证同类任务不重入。 */
function allInstIds() {
  return (symbols.list() || []).filter(s => s.enabled !== false).map(s => s.broker);
}
async function forEachSymbol(fn, concurrency) {
  const list = allInstIds();
  const cc = Math.min(concurrency || 3, list.length || 1);
  let idx = 0;
  const workers = [];
  for (let w = 0; w < cc; w++) {
    workers.push((async () => {
      while (idx < list.length) {
        const inst = list[idx++];
        try { await ctx.run(inst, () => fn(inst)); }
        catch (e) { log('品种 ' + inst + ' 后台任务异常: ' + (e && e.message || e)); }
      }
    })());
  }
  await Promise.all(workers);
}
const _loopBusy = {};
function schedule(name, fn, concurrency) {
  if (_loopBusy[name]) return;
  _loopBusy[name] = true;
  forEachSymbol(fn, concurrency)
    .catch(e => log(name + ' 轮次异常: ' + (e && e.message || e)))
    .finally(() => { _loopBusy[name] = false; });
}

/* ------------------------------------------------------------ 券商直连同步（15分钟K线）
 * 数据源：券商 capi/v2 bars M15（与下单同券商同会话）。OKX 连接已全部移除。 */
async function syncSymbolBars(symbol, deep, bar) {
  const b = bar || '15m';
  const r = await bm.syncBars(symbol, deep, b);
  if (r && r.added > 0) log(symbol + ' ' + b + 'K线入库 +' + r.added + ' 根');
  return r;
}

/* ★双周期同步：不传 bar 时默认只跑15m（兼容旧调用）；传 'all' 跑两个周期 */
async function syncAllBars(deep, bar) {
  const bars = bar === 'all' ? ['15m','5m','3m','1m'] : [bar || '15m'];
  const items = bm.loadInstruments();
  let updated = 0;
  for (const b of bars) {
    for (const it of items) {
      try {
        const r = await syncSymbolBars(it.symbol, deep, b);
        /* 新收盘K线入库 → 立即重算该品种该周期信号并驱动下单/钉钉（事件驱动） */
        if (r && r.added > 0) { await sigWorker.tick(SIGNAL_MODE, it.symbol, b); updated++; }
      } catch (e) { log(it.symbol + ' ' + b + ' 同步失败: ' + (e && e.message || e)); }
      /* ★深回填时限速：券商 API 有 429 频率限制，每品种间隔 350ms，避免批量打爆配额 */
      if (deep) await new Promise(res => setTimeout(res, 350));
    }
  }
  return { symbols: items.length, bars: bars, updated };
}

const server = http.createServer((req, res) => {
  // ★修复: 用 WHATWG URL API 替代已废弃的 url.parse() — CVE 安全建议
  const parsedUrl = new URL(req.url, 'http://localhost:' + PORT);
  const p = parsedUrl.pathname;
  const q = Object.fromEntries(parsedUrl.searchParams.entries());
  /* ★多品种：从 ?symbol= 解析当前品种的券商代码，整条请求链绑定该品种上下文 */
  const symDef = symbols.get(q.symbol);
  const reqInst = symDef ? symDef.broker : (q.inst || ctx.DEFAULT);
  /* ★周期：?period=5m/15m，默认15m；整条请求链按 品种+周期 绑定上下文 */
  const reqBar = ['1m','3m','5m','15m'].indexOf(q.period) >= 0 ? q.period : '15m';
  return ctx.run(reqInst, () => handleRequest(req, res, p, q, parsedUrl), reqBar);
});

function handleRequest(req, res, p, q, parsedUrl) {

  /* 统一状态：所有库的覆盖情况一屏看清 */
  if (p === '/api/status') {
    return sendJSON(res, {
      ok: true, inst: ctx.inst(), key: ctx.key(), bar: ctx.bar(),
      signalMode: SIGNAL_MODE, syncing: false,
      kline: store.klineStats(),
      taker: store.takerStats(),
      tradeRaw: store.tapeStats(),
      rubik: db.rubikStats(),
      ticker: db.tickerStats(),
      signal: store.signalStats(),
      dbFile: db.dbFile(ctx.inst(), ctx.bar())
    });
  }

  /* ★主图 K 线：纯读数据库 + 游标分页
   *   ?before=<ts>   向左翻历史（取 ts 之前的一页）
   *   ?from=&to=     区间
   *   ?limit=        每页根数（默认 500，上限 20000）
   *   返回 total/first/last/hasMore —— 前端据此判断 eof，不必再单独查统计。
   *   ★2026-12-09 附带 macd：历史值读库(并增量补算入库)，最新一根实时计算，与 bars 一一对齐。 */
  if (p === '/api/kline') {
    const before = +q.before || 0, from = +q.from || 0, to = +q.to || 0;
    const limit = Math.min(20000, +q.limit || 500);
    try {
      const pg = store.klinePage({ limit: limit, before: before, from: from, to: to });
      /* MACD：对库内全部K线全量计算（约2000根，毫秒级），收盘K线的结果增量写库 */
      let macdRows = [];
      try {
        const all = store.loadKline(20000);
        const full = macd.computeMacd(all);
        macd.persistClosed(db.conn(), full);
        const mmap = new Map(full.map(r => [+r.ts, r]));
        macdRows = pg.rows.map(b => {
          const r = mmap.get(+b.ts);
          return r ? { ts: +b.ts, dif: r.dif, dea: r.dea, hist: r.hist } : null;
        });
      } catch (e) { macdRows = []; }
      return sendJSON(res, {
        ok: true, bars: pg.rows, count: pg.count,
        macd: macdRows, macdParams: { fast: macd.FAST, slow: macd.SLOW, signal: macd.SIG },
        eof: !pg.hasMore, hasMore: pg.hasMore,
        total: pg.total, first: pg.first, last: pg.last
      });
    } catch (e) { return sendJSON(res, { ok: false, err: String(e) }, 500); }
  }

  /* ★副图 Taker B/S：纯读数据库，支持区间 + 条数上限
   *   左移分页时前端只取该区间的一页 → 不再每次全量拉 9221 行（473ms）
   *   ★from/to 一律夹到 >= 0：负数会被当成「无下界」→ 退化成全表返回。 */
  if (p === '/api/taker') {
    try {
      const from = Math.max(0, +q.from || 0);
      const to = Math.max(0, +q.to || 0);
      const limit = Math.min(50000, Math.max(0, +q.limit || 0));
      const rows = store.loadTaker(from, to, limit);
      const out = { ok: true, rows: rows, count: rows.length };
      /* full=1 才带统计（面板状态栏用），默认不带 → 保持响应轻量 */
      if (q.full === '1') { out.tape = store.tapeStats(); out.stats = store.takerStats(); }
      return sendJSON(res, out);
    } catch (e) { return sendJSON(res, { ok: false, err: String(e) }, 500); }
  }

  /* ★★★ 统一数据表：所有品种归到同一张表，品种只是其中一列（不按品种拆表）
   *   kind=signal → 全品种买入信号；kind=trade → 全品种交易记录；kind=log → 全日志
   *   三类各一张表，互不混杂；统一 10 行分页。 */
  /* ===== ★OKX 统一数据 API（2026-12-11）：真实/模拟双面板、分析、盈利、管理页共用 ===== */
  if (p === '/api/okx/positions') {
    return okxView.positions(q.mode).then(d => sendJSON(res, d))
      .catch(e => sendJSON(res, { ok: false, err: String(e && e.message || e), positions: [] }, 500));
  }
  if (p === '/api/okx/account') {
    return okxView.account(q.mode).then(d => sendJSON(res, { ok: true, account: d }))
      .catch(e => sendJSON(res, { ok: false, err: String(e && e.message || e) }, 500));
  }
  if (p === '/api/okx/today-pnl') {
    return okxView.todayPnl(q.mode, q.period).then(d => sendJSON(res, d))
      .catch(e => sendJSON(res, { ok: false, err: String(e && e.message || e), wins: [], losses: [] }, 500));
  }
  if (p === '/api/okx/trades') {
    try { return sendJSON(res, okxView.trades(q)); }
    catch (e) { return sendJSON(res, { ok: false, err: String(e && e.message || e), rows: [] }, 500); }
  }
  if (p === '/api/okx/equity-curve') {
    try { return sendJSON(res, okxView.equityCurve()); }
    catch (e) { return sendJSON(res, { ok: false, err: String(e && e.message || e), points: [] }, 500); }
  }
  if (p === '/api/okx/curve') {
    try {
      const st = require('./lib/sim-trade');
      return sendJSON(res, { ok: true, samples: st.curveSamples() });
    } catch (e) { return sendJSON(res, { ok: false, err: String(e && e.message || e), samples: [] }, 500); }
  }
  if (p === '/api/okx/stats') {
    try { return sendJSON(res, { ok: true, stats: okxView.stats() }); }
    catch (e) { return sendJSON(res, { ok: false, err: String(e && e.message || e) }, 500); }
  }
  /* 全品种交易记录统一切换到 OKX（原 /api/unified?kind=trade 走券商库，已废弃） */
  if (p === '/api/unified' && q.kind === 'trade') {
    try { return sendJSON(res, okxView.trades(q)); }
    catch (e) { return sendJSON(res, { ok: false, err: String(e && e.message || e), rows: [] }, 500); }
  }

  if (p === '/api/unified') {
    try {
      const kind = q.kind || 'signal';
      const page = Math.max(1, +q.page || 1);
      const pageSize = Math.min(10, Math.max(1, +q.pageSize || 10)); /* 表格最多10行 */
      const list = (symbols.list() || []).filter(s => s.enabled !== false);
      const brokerName = {};
      list.forEach(s => { brokerName[s.broker] = s.name; });
      /* ★保证金估算（与 admin-server 同一套逻辑）：金额($) = 该笔持仓占用的保证金
       *   = 开仓价 × 手数 × cs × rate；cs 由该笔盈亏反推，rate 从实时持仓学习持久化
       *   （admin-server 的 /api/at/positions-all 每次轮询都在更新 margin-rates.json），
       *   未学习品种用分类默认率：FX 0.10% / 指数 0.13% / 商品 0.45% */
      let __rates = null;
      function ratesMap() {
        if (!__rates) { try { __rates = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'margin-rates.json'), 'utf8')); } catch (e) { __rates = {}; } }
        return __rates;
      }
      function estMargin(symbol, openPrice, volume, price2, profit) {
        const op = +openPrice || 0, v = +volume || 0;
        if (!op || !v) return null;
        const L = ratesMap()[symbol];
        const d = Math.abs((+price2 || 0) - op), p = Math.abs(+profit || 0);
        let cs = (d > 1e-9 && p > 0.005) ? p / (d * v) : null;
        if (!(cs > 0.01 && cs < 1e8)) cs = L && L.cs ? L.cs : null;
        if (!cs) return null;
        const cat = (list.find(x => x.broker === symbol) || {}).category;
        const rate = L ? L.rate : (cat === 'FX' ? 0.0010 : (cat === 'INDICES' ? 0.0013 : 0.0045));
        return +(op * v * cs * rate).toFixed(2);
      }
      function cn(t) {
        if (!t) return '--';
        const d = new Date(+t), p2 = n => String(n).padStart(2, '0');
        return (d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
      }
      let all = [];

      if (kind === 'signal') {
        /* 全品种买入信号：每品种在自己的库上下文里取最新买入信号 */
        const fmtH = v => {                       /* ★MACD柱统一 6 位小数 */
          v = +v || 0;
          return (v >= 0 ? '+' : '') + v.toFixed(6);
        };
        /* ★2026-12-10 修复：买入信号表合并 5m+15m 双周期
           根因：auto-order 两个周期都下单（5m 信号占多数），但信号表原先只按主页
           当前周期读单库 → 主页在 15m 时，5m Buy 信号全部不显示，看起来像
           “有买入记录却没买入信号”。现在两个周期库都读，按 ts 去重，标注周期。 */
        const seenSig = new Set();
        /* ★周期过滤：请求指定周期时只扫描对应库（all=全部周期） */
        const reqPer = q.period && q.period !== 'all' ? q.period : '';
        const perList = reqPer ? [reqPer] : ['1m','3m','5m','15m'];
        for (const s of list) {
          for (const per of perList) {
            ctx.run(s.broker, () => {
              const rows = db.loadSignals(SIGNAL_MODE, 200, false, { dir: 'buy' });
              for (const r of rows) {
                const dedup = s.key + '|' + per + '|' + r.ts;
                if (seenSig.has(dedup)) continue;
                seenSig.add(dedup);
                all.push({
                  ts: +r.ts || 0, time: cn(+r.ts),
                  symbol: s.name, symbolKey: s.key,
                  side: '买入',
                  detail: r.strategy === 'SurgeProb'
                    ? '[' + per + '] SurgeProb买入：前一根K线概率 ' + (+r.buy1 * 100 || 0).toFixed(1) + '% + 当前K线概率 ' + (+r.buy * 100 || 0).toFixed(1) + '% · 收=' + (+r.close || 0)
                    : '[' + per + '] MACD柱=' + fmtH(r.buy) + '（前一根 ' + fmtH(r.buy1) + '，前5根均<0）首次翻红 · 收=' + (+r.close || 0),
                  price: +r.close || 0,
                  period: r.period || per,
                  strategy: r.strategy || 'SurgeProb',
                  value: '', status: r.signalType || '买入信号'
                });
              }
            }, per);
          }
        }
        /* ★回测一年买卖信号（sim_signal 表）合并显示：dir=BUY/SELL */
        try {
          if (reqPer && reqPer !== '15m') throw new Error('skip'); /* 回测信号均为15m */
          const { DatabaseSync: DS } = require('node:sqlite');
          const dc = new DS('/home/ubuntu/hqzx-sdk/data/trades.sqlite', { readOnly: true });
          const sigs = dc.prepare('SELECT * FROM sim_signal ORDER BY ts DESC LIMIT 500').all();
          dc.close();
          const nm2 = {};
          for (const s of list) nm2[s.key] = s.name;
          for (const g of sigs) {
            all.push({
              ts: +g.ts, time: cn(+g.ts),
              symbol: nm2[g.symbol] || g.symbol, symbolKey: g.symbol,
              side: g.dir === 'SELL' ? '卖出' : '买入',
              detail: '[回测·' + (g.period || '15m') + '] ' + (g.dir === 'SELL'
                ? 'SurgeProb卖出信号'
                : 'SurgeProb买入：前一根K线暴涨概率20-30% + 当前K线概率30-40%'),
              price: +g.price || 0,
              period: g.period || '15m',
              strategy: g.strategy || '',
              value: '', status: g.dir === 'SELL' ? 'SurgeProb卖出信号' : 'SurgeProb买入信号'
            });
          }
        } catch (e) { /* sim_signal 未建表时静默 */ }
      } else if (kind === 'trade') {
        /* 全品种交易记录：SDK 单库，不传 symbol 即读全部，券商代码→中文名 */
        if (tradeStore) {
          let pg = 1, guard = 0;
          while (guard++ < 100) {
            const r = tradeStore.listTrades({ page: pg, pageSize: 200, status: '', days: +q.days || 0 });
            for (const t of (r.rows || [])) {
              all.push({
                ts: Date.parse(t.closeTime || t.openTime) || 0,
                time: cn(Date.parse(t.closeTime || t.openTime)),
                /* ★symbolKey 统一规范成页面代码（key）：否则券商代码（如 XAUUSD）
                   拼出的 /?symbol=XAUUSD 链接在前端校验失败 → 自动跳回 TECH100(QQQ) */
                symbol: brokerName[t.symbol] || t.symbol || '-',
                symbolKey: (symbols.keyOf(t.symbol) || t.symbol || ''),
                side: t.side === 'BUY' ? '买入' : '卖出',
                detail: '开=' + (t.openPrice || '--') + ' 平=' + (t.closePrice || '--') + ' 手=' + (t.volume || '-') + ' 点数=' + (t.points || '--'),
                price: +t.openPrice || 0,
                /* ★金额($) = 该笔占用的保证金（估算口径同持仓表，非名义市值） */
                amount: estMargin(t.symbol, t.openPrice, t.volume, t.closePrice, t.profit),
                period: t.period || '',
                strategy: t.strategy || '',
                value: +t.profit || 0,
                status: t.status === 'CLOSED' ? '已平' : '持仓中',
                closeReason: t.closeReason || ''
              });
            }
            if (pg >= (r.pages || 1)) break;
            pg++;
          }
        }
      } else if (kind === 'log') {
        /* 全日志：单库，分品种只是来源文本 */
        let offset = 0, guard = 0;
        while (guard++ < 100) {
          const r = ai.listLogs({ limit: 200, offset });
          for (const g of (r.rows || [])) {
            all.push({
              ts: +g.ts || 0, time: cn(+g.ts),
              symbol: g.source || '系统', symbolKey: '',
              side: g.level || '信息',
              detail: (g.summary || '') + (g.detail ? ' · ' + g.detail : ''),
              price: '', value: '', status: g.level || ''
            });
          }
          offset += 200;
          if (offset >= (r.total || 0)) break;
        }
      }

      all.sort((a, b) => b.ts - a.ts);
      const total = all.length;
      if (q.all === '1') {
        /* 全量模式：盈利曲线等需要一次性读取全部记录 */
        return sendJSON(res, { ok: true, kind, rows: all, total, pages: 1, page: 1, pageSize: total || 1, count: total });
      }
      const pages = Math.max(1, Math.ceil(total / pageSize));
      const rows = all.slice((page - 1) * pageSize, page * pageSize);
      return sendJSON(res, { ok: true, kind, rows, total, pages, page, pageSize, count: rows.length });
    } catch (e) { return sendJSON(res, { ok: false, err: String(e && e.message || e) }, 500); }
  }

  /* 信号：只读数据库里的后台计算结论
   * 支持：limit / offset（服务端分页）、from / to（时间范围）、dir（buy|sell|all） */
  if (p === '/api/signals') {
    try {
      const mode = q.mode || SIGNAL_MODE;
      const opt = { from: +q.from || 0, to: +q.to || 0, dir: q.dir || 'all', offset: +q.offset || 0, asc: q.asc === '1' };
      const total = store.countSignals(mode, opt);
      const rows = store.signals(Math.min(1000, +q.limit || 50), mode, opt);
      return sendJSON(res, {
        ok: true, rows, count: rows.length, total, mode,
        stats: store.signalStats()
      });
    } catch (e) { return sendJSON(res, { ok: false, err: String(e) }, 500); }
  }

  /* ★信号映射：前端 K 线画火箭用
   *   ★新增 from/to/limit：左移分页时只拉【该区间】的信号 → 不再每次全量往返 */
  if (p === '/api/signal-map') {
    try {
      const from = Math.max(0, +q.from || 0);
      const to = Math.max(0, +q.to || 0);
      const rows = store.signalMap(q.mode || SIGNAL_MODE, { from: from, to: to, limit: Math.min(50000, Math.max(0, +q.limit || 0)) });
      return sendJSON(res, { ok: true, rows: rows, count: rows.length, stats: store.signalStats() });
    } catch (e) { return sendJSON(res, { ok: false, err: String(e) }, 500); }
  }

  /* ★信号按天汇总：所有日期的买卖信号统计（数据库直接 GROUP BY） */
  if (p === '/api/signal-days') {
    try {
      const rows = store.signalDays(q.mode || SIGNAL_MODE, +q.from || 0, +q.to || 0);
      return sendJSON(res, { ok: true, rows, count: rows.length, stats: store.signalStats() });
    } catch (e) { return sendJSON(res, { ok: false, err: String(e) }, 500); }
  }

  /* ★★ 买卖信号全表导出 CSV：数据库视图 v_signal_all 直接导出，可当 Excel 表格用 */
  if (p === '/api/signal-csv') {
    try {
      const mode = q.mode || SIGNAL_MODE;
      const opt = { from: +q.from || 0, to: +q.to || 0, dir: q.dir || 'all' };
      const rows = db.signalViewRows(mode, opt);
      const head = ['时间(北京)', '日期', '时刻', '方向', '买2', '卖2', '买1', '卖1', '买跳变', '卖跳变',
        '收盘价', '成交笔数', '数据源', '已推送'];
      /* ★数值统一保留 2 位小数（避免 427.09000000000003 这种浮点尾数） */
      const n2 = v => {
        const x = +v || 0;
        return (Math.round(x * 100) / 100).toFixed(2);
      };
      const lines = [head.join(',')];
      for (const r of rows) {
        lines.push([
          r.dt_bj, r.day_bj, r.tm_bj, r.dir || '',
          n2(r.buy2), n2(r.sell2), n2(r.buy1), n2(r.sell1), n2(r.buyJump), n2(r.sellJump),
          n2(r.close), r.trades == null ? '' : r.trades, r.src || '', r.notified ? 'Y' : ''
        ].join(','));
      }
      const csv = '\ufeff' + lines.join('\r\n');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="' + (ctx.key() || 'signals') + '-signals.csv"',
        'Cache-Control': 'no-store'
      });
      res.end(csv);
    } catch (e) { return sendJSON(res, { ok: false, err: String(e) }, 500); }
    return;
  }

  /* 毫秒级 AJAX 增量接口：全部读数据库
   * ★关键性能约束：这条路径每 250ms 调一次，必须【全程 O(1)/O(小页)】。
   *   历史版本在这里调 tradeRawStats() → 380 万行 COUNT+SUM 全表聚合 = 428ms，
   *   而 node:sqlite 是同步 API → 直接阻塞事件循环，
   *   左移分页请求因此从 8ms 被拖到 500~1300ms（实测并发压测）。
   *   现在 trade_raw 统计走 meta 增量计数器（O(1)），taker 只取增量行。 */
  if (p === '/api/live') {
    try {
      const kSince = +q.kSince || 0, tSince = +q.tSince || 0;
      const kb = store.loadKline(8);
      const kLast = kb.length ? kb[kb.length - 1].ts : 0;
      const bars = kSince ? kb.filter(b => b.ts > kSince) : kb;
      const tk = store.takerStats();
      /* ★tSince=0（前端还没拿到任何 taker）→ 只取尾部 50 行，绝不全量拉 9221 行 */
      const rows = tSince ? store.loadTaker(tSince + 1, 0, 200) : store.loadTaker(0, 0, 50);
      const out = {
        ok: true, now: Date.now(), syncing: false,
        kline: { last: kLast, bars: bars },
        taker: { last: tk.last, count: tk.count, rows: rows },
        tape: store.tapeStats()
      };
      /* ★2026-12-09 MACD 尾部实时值：用最近 400 根K线重算（EMA60 预热误差 <1e-4，可忽略），
         顺带把新收盘K线的 macd 增量入库。历史值已在 /api/kline 下发，这里只回尾部 3 根。 */
      try {
        const tail = store.loadKline(400);
        const tRows = macd.computeMacd(tail);
        macd.persistClosed(db.conn(), tRows);
        out.macd = tRows.slice(-3).map(r => ({ ts: r.ts, dif: r.dif, dea: r.dea, hist: r.hist }));
        out.macdParams = { fast: macd.FAST, slow: macd.SLOW, signal: macd.SIG };
      } catch (e) { out.macd = []; }
      // ★latest ticker from DB (ticker table)
      let lt = null;
      try {
        const t = db.conn().prepare('SELECT last, open24h, high24h, low24h FROM ticker ORDER BY ts DESC LIMIT 1').get();
        if (t) lt = { price: +t.last, open24h: +t.open24h, high24h: +t.high24h, low24h: +t.low24h };
      } catch (e) {}
      out.ticker = lt;
      /* 信号结论由后台 worker 落库，这里只回传数据库里的最新结果
       * ★必须用 signalsTail（取最新 N 条）而不是 signals（默认 asc → 取最早 N 条）：
       *   前端 liveLoop 拿 sigRows 末位的 ts 与本地 signalMap 的末位 ts 比较，
       *   判定「有没有新信号」。若拿到的是最早的几条，永远判定无新信号，
       *   新信号只能等 60 秒兜底刷新才出现在图上 → 用户看到的 2~4 分钟延迟。 */
      if (q.sig === '1') out.signals = store.signalsTail(30, SIGNAL_MODE);
      else out.signals = store.signalsTail(5, SIGNAL_MODE);
      return sendJSON(res, out);
    } catch (e) { return sendJSON(res, { ok: false, err: String(e && e.message || e) }, 500); }
  }

  /* 手动触发券商15分钟K线同步（写入数据库） */
  if (p === '/api/sync') {
    syncAllBars(q.deep === '1', q.period === 'all' ? 'all' : (q.period || '15m'))
      .then(r => sendJSON(res, { ok: true, ...r }))
      .catch(e => sendJSON(res, { ok: false, err: String(e) }, 500));
    return;
  }
  /* 手动触发信号重算 + 钉钉补发 */
  if (p === '/api/signal-run') {
    sigWorker.tick(SIGNAL_MODE, undefined, q.period || '15m')
      .then(r => sendJSON(res, { ok: true, ...r }))
      .catch(e => sendJSON(res, { ok: false, err: String(e) }, 500));
    return;
  }
  /* 数据库覆盖详情（诊断用） */
  if (p === '/api/db-stats') {
    try {
      const recent = db.loadKline(20, 0, 0);
      return sendJSON(res, {
        ok: true,
        kline: store.klineStats(), taker: store.takerStats(),
        tradeRaw: store.tapeStats(), rubik: db.rubikStats(),
        ticker: db.tickerStats(), signal: store.signalStats(),
        syncLog: db.conn().prepare('SELECT at,task,got,added,err FROM sync_log ORDER BY id DESC LIMIT 30').all(),
        recentKline: recent
      });
    } catch (e) { return sendJSON(res, { ok: false, err: String(e) }, 500); }
  }
  /* ★暴涨概率百分比标记（独立组件 surge-mark.js 的数据源 · 顶部OKX K线图用）
   *   /api/surge/marks?symbol=BTC-USDT-SWAP&period=15m&th=0.20
   *   → marks:[{t,prob,hit}]  hit=该K线后 H 根内最高价涨幅≥模型暴涨阈值(实测命中) */
  if (p === '/api/surge/marks') {
    try {
      const SM = require('./lib/surge-model');
      const sym = String(q.symbol || 'BTC-USDT-SWAP').replace(/[^A-Za-z0-9-]/g, '');
      const period = String(q.period || '15m').replace(/[^A-Za-z0-9]/g, '');
      const th = Math.min(0.95, Math.max(0.05, +q.th || 0.2));
      const key = sym + '|' + period + '|' + th;
      const nowMs = Date.now();
      if (_surgeCache.data && _surgeCache.key === key && nowMs - _surgeCache.ts < 60000) {
        return sendJSON(res, _surgeCache.data);
      }
      const model = SM.loadModel(sym, period);
      if (!model) { return sendJSON(res, { ok: true, model: false, th, marks: [], stats: null }); }
      const f = '/home/ubuntu/okx-bridge/panel/data/broker/panel/' + sym + '-' + period + '.sqlite';
      if (!fs.existsSync(f)) { return sendJSON(res, { ok: true, model: true, th, marks: [], stats: null }); }
      const { DatabaseSync } = require('node:sqlite');
      const kc = new DatabaseSync(f, { readOnly: true });
      const bars = kc.prepare('SELECT ts,o,h,l,c FROM kline WHERE confirm=1 ORDER BY ts DESC LIMIT 40000').all().reverse();
      kc.close();
      const probs = SM.infer(bars, model);
      let marked = 0, hitN = 0, surgedN = 0;
      const marks = [];
      for (let i = 0; i < probs.length; i++) {
        const pr = probs[i].prob;
        let hit = 0;
        for (let k = 1; k <= model.H && i + k < bars.length; k++) {
          if (bars[i + k].h >= bars[i].c * (1 + model.th)) { hit = 1; break; }
        }
        surgedN += hit;
        if (pr >= th) {
          marked++; hitN += hit;
          marks.push({ t: probs[i].ts, prob: pr, hit });
        }
      }
      const out = { ok: true, model: true, th, marks, stats: {
        n: probs.length, marked, markedHit: +(hitN / Math.max(1, marked) * 100).toFixed(1),
        baseSurge: +(surgedN / Math.max(1, probs.length) * 100).toFixed(1),
        surgeTh: model.th, acc: model.acc, trainedAt: model.trainedAt } };
      _surgeCache = { key, ts: nowMs, data: out };
      return sendJSON(res, out);
    } catch (e) { return sendJSON(res, { ok: false, err: String(e) }, 500); }
  }

  /* ★2026-12-12 用户指令：纳斯达克联动面板(API/数据/交易/分析)已全部删除 */
  if (p.startsWith('/api/')) return sendJSON(res, { ok: false, err: 'unknown api' }, 404);
  /* favicon：浏览器每次都会自动请求，没有就 404 —— 直接回 204，别污染控制台 */
  if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
  return serveStatic(res, p);
}

server.on('error', (e) => {
  log('服务启动失败: ' + e.code + ' ' + e.message);
  process.exit(1);
});

/* ★自动交易管理页面 + API（/admin, /api/at/*） */
try {
  require('./admin-server').mount(server);
  log('自动交易管理已挂载: /admin');
} catch (e) { log('管理模块挂载失败: ' + (e && e.message || e)); }

server.listen(PORT, () => {
  log('多品种面板启动（券商直连 · 5m/15m双周期）http://127.0.0.1:' + PORT);
  log('已注册品种: ' + symbols.list().map(s => s.name + '(' + s.key + ')').join('、'));
  log('默认品种库: ' + db.dbFile(ctx.DEFAULT, '15m'));
  const st = ctx.run(ctx.DEFAULT, () => store.klineStats());
  log('默认品种库内K线: ' + st.count + ' 根');

  /* ★信号判定 + 钉钉 + 自动交易：后台遍历全部启用品种（每品种独立上下文） */
  sigWorker.start({ tickMs: 15000, mode: SIGNAL_MODE });
  /* ★1m/3m 信号补算：后台独立慢轮询（60秒），避免这两周期只在人工打开页面时才算 */
  for (const _b of ['1m','3m']) {
    sigWorker.tickAll(SIGNAL_MODE, _b).catch(e => log(_b + ' 信号首轮异常: ' + e.message));
    setInterval(() => sigWorker.tickAll(SIGNAL_MODE, _b).catch(e => log(_b + ' 信号轮询异常: ' + e.message)), 60000);
  }
  /* ★2026-12-11 OKX模拟交易：启动止盈轮询（真实下单已封禁） */
  try { require('./lib/cstrategy-driver').start({ tickMs: 20000 }); log('1m C策略交易驱动已启动（唯一交易入口 · 全品种）'); } catch(e){ log('C策略驱动启动失败: '+e.message); }
  try { const st = require('./lib/sim-trade'); st.startCheck(); st.startCurve(); log('OKX模拟交易已启动（100万虚拟资金 · 20X杠杆 · 每笔保证金小于1美金 · 不下真实单）'); } catch(e){ log('模拟交易启动失败: '+e.message); }
  log('信号后台已启动（全品种 5m/15m 每15秒 + 1m/3m 每60秒 · K线事件驱动+兜底双通道）');

  /* 钉钉推送已按用户要求移除（含买入信号与资金报告） */
  /* 行情广播：每 5s 推送当前品种券商报价 + 最新15分钟K线（复用前端 WebSocket 通道） */
  setInterval(async function(){
    try {
      const items = await bm.quotesAll();
      const cur = ctx.DEFAULT;
      const q = items.find(x => x.symbol === cur);
      if (q) wsServer.broadcast(JSON.stringify({ type: 'ticker', symbol: cur, data: { price: +q.last, open24h: +q.prevClose || +q.open, ts: Date.now() } }));
      const cb = ctx.run(cur, () => store.loadKline(1));
      if (cb.length) {
        const c = cb[0];
        wsServer.broadcast(JSON.stringify({ type: 'candle', symbol: cur, data: {
          ts: +c.ts, o: +c.o, h: +c.h, l: +c.l, c: +c.c, vol: +c.v, confirm: true
        }}));
      }
    } catch (e) {}
  }, 5000);

  /* 首次启动：刷新券商全品种清单（外汇/商品/指数）+ 播种全部品种15分钟K线（每品种2000根） */
  setTimeout(async () => {
    try {
      const items = await bm.syncInstruments();
      log('券商全品种清单已刷新: ' + items.length + ' 个（外汇/商品/指数，中文品名来自券商）');
    } catch (e) { log('券商品种清单刷新失败: ' + (e && e.message || e)); }
    try {
      const r15 = await syncAllBars(true, '15m');
      log('15分钟K线播种完成: ' + JSON.stringify(r15));
      const r5 = await syncAllBars(true, '5m');
      log('5分钟K线播种完成(2000根): ' + JSON.stringify(r5));
    } catch (e) { log('K线播种失败: ' + (e && e.message || e)); }
  }, 800);

  /* 慢通道：每 60 秒增量同步全部品种最新15分钟K线（新增收盘K线自动触发信号重算→下单/钉钉） */
  /* ★防重入：上一轮没跑完就跳过本轮，杜绝多轮并发互相拖死（信号延迟的根因之一） */
  setInterval(() => {
    if (_loopBusy['bars']) return;
    _loopBusy['bars'] = true;
    syncAllBars(false, 'all')
      .catch(e => log('同步轮次异常: ' + (e && e.message || e)))
      .finally(() => { _loopBusy['bars'] = false; });
  }, 60000);
});

/* ★WebSocket 实时推送 —— 接管 /ws upgrade 请求到现有 server */
server.on('upgrade', wsServer.handleUpgrade);

process.on('uncaughtException', e => log('uncaughtException: ' + (e && e.stack || e)));
process.on('unhandledRejection', e => log('unhandledRejection: ' + (e && e.stack || e)));
