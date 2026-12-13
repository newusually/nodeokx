/* 多品种 5m 面板：11 品种切换 / 数据库分页加载 / 左移 AJAX 增量 / 火箭标记 / 副图同步
 * ============================================================
 * 2026-12-06 分页改造：
 *   · 首屏只取最近一页（PAGE 根），不再一次性拉 5 万根（3.71MB）
 *   · 左移历史 → 按页 AJAX 向数据库要下一段（K线 + 该区间 taker + 该区间信号）
 *   · 前端只保留「已加载窗口」，越界部分按需从数据库补
 */
(function () {
  'use strict';
  var Rule = window.SignalRule;
  /* ★分页参数 */
  var PAGE = 100;           /* ★首屏只留最近100根（约5小时），往左再分页加载 */
  var MORE_PAGE = 500;      /* 左移时每页加载根数（约1.7天） */
  /* ★周期: 5m=300000 / 15m=900000，按当前 state.period 动态 */
  var PERIOD_MS = { '1m': 60000, '3m': 180000, '5m': 300000, '15m': 900000 };
  var VALID_PERIODS = ['1m','3m','5m','15m'];
  function barMs() { return PERIOD_MS[state.period] || 900000; }
  function validPeriod(x){ return VALID_PERIODS.indexOf(x)>=0; }
  /* ★从 URL ?symbol=KEY 读取初始品种（管理页/合约列表点「看K线」自动跳转过来） */
  var _initSymbol = 'BTC-USDT-SWAP';
  try {
    var _q = new URLSearchParams(location.search).get('symbol');
    if (_q) _initSymbol = decodeURIComponent(_q);
  } catch (e) {}
  /* ★从 URL ?period=5m/15m 读取初始周期（默认15m） */
  var _initPeriod = '15m';
  try { var _qp = new URLSearchParams(location.search).get('period'); if (_qp && validPeriod(_qp)) _initPeriod = _qp; } catch (e) {}
  var state = { symbol: _initSymbol, period: _initPeriod, symbols: [], symGen: 0,
                bars: [], macdMap: new Map(), signals: [], signalMap: [], eof: false, loading: false, chart: null, mode: 'spike', cv: null,
                pg: 0, pgSize: 10, jumped: false, sigTotal: 0, sigDir: 'buy',
                pollMs: 250, lastLive: 0, pollErr: 0, liveBusy: false, hoverI: null,
                surgeMarks: [],   /* ★暴涨概率百分比标记（surge-mark.js 组件） */
                /* ★分页游标 */
                firstTs: 0, lastTs: 0,
                /* 脏标记 */
                sigDirty: false, lastPageMs: 0,
                /* ★WS 连接状态 */
                wsConnected: false,
                /* ★订单簿 */
                obDepth: 10, obLast: null, obPollMs: 2000,
                /* ★右侧信号分页 */
                sigRightPg: 0, sigRightTotal: 0, sigRightPageSize: 20 };
  var $ = function (s) { return document.querySelector(s); };

  /* ===== ★★★ 11 品种切换：共享状态与工具函数 ★★★ ===== */
  /* 默认品种 TECH100；下面的映射作为 /api/symbols 尚未返回时的兜底 */
  var DEFAULT_SYMS = [
    { key: 'TECH100',  name: '纳斯达克100' },
    { key: 'SP500',    name: '标普500' },
    { key: 'USOil',    name: '美国原油' },
    { key: 'UKOil',    name: '布伦特原油' },
    { key: 'LLG',      name: '伦敦金' },
    { key: 'LLS',      name: '伦敦银' },
    { key: 'COPPER_2', name: '铜' },
    { key: 'NGAS',     name: '天然气' },
  ];
  /* 需要带 symbol 参数的取数接口 */
  var SYM_API = { '/api/kline':1, '/api/taker':1, '/api/signal-map':1, '/api/live':1,
                  '/api/depth':1, '/api/trades':1, '/api/signals':1, '/api/signal-days':1,
                  '/api/status':1, '/api/at/status':1 }; /* ★交易记录全品种混排，不带 symbol */
  /* 跨模块共享的当前品种（index.html 内联脚本也读取这两个全局变量） */
  window.__currentSymbol = _initSymbol;
  window.__currentPeriod = _initPeriod;
  window.__symbolsMeta = DEFAULT_SYMS.slice();

  function symbolName(key) {
    var list = window.__symbolsMeta || DEFAULT_SYMS, i;
    for (i = 0; i < list.length; i++) if (list[i].key === key) return list[i].name || key;
    for (i = 0; i < DEFAULT_SYMS.length; i++) if (DEFAULT_SYMS[i].key === key) return DEFAULT_SYMS[i].name;
    return key;
  }
  function applySymbolName() {
    try { document.title = symbolName(state.symbol) + ' · ' + (({1:'1',3:'3',5:'5',15:'15'}[parseInt(state.period,10)]||'15')) + '分钟实时面板'; } catch (e) {}
    var badge = document.getElementById('symBadge');
    if (badge) badge.textContent = symbolName(state.symbol);
  }
  function withSymbol(p) {
    var base = p.split('?')[0];
    if (SYM_API[base]) p += (p.indexOf('?') >= 0 ? '&' : '?') + 'symbol=' + encodeURIComponent(state.symbol);
    /* ★所有取数接口统一注入周期，服务端按 period 选 5m/15m 库 */
    if (base.indexOf('/api/') === 0) p += (p.indexOf('?') >= 0 ? '&' : '?') + 'period=' + state.period;
    return p;
  }

  function api(p) {
    p = withSymbol(p);
    return fetch(p + (p.indexOf('?') >= 0 ? '&' : '?') + '_t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.json(); });
  }
  function fmtTs(t) {
    var d = new Date(+t), p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  /* ★统一取 ts / 统一条形格式（数据库返回 ts/o/h/l/c/v，内部统一用 t/o/h/l/c/v） */
  function tsOf(b) { return +b.t || +b.ts || 0; }
  function normBar(x) { return { t: +x.ts, o: +x.o, h: +x.h, l: +x.l, c: +x.c, v: +x.v }; }
  function status() { liveStatus(); }

  /* 实时状态栏：显示轮询周期与最近一次 AJAX 更新时间（含毫秒） */
  function liveStatus() {
    var el = $('#status'); if (!el) return;
    var d = new Date(state.lastLive), p = function (n) { return String(n).padStart(2, '0'); };
    var hh = state.lastLive
      ? p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0')
      : '-';
    var b = state.bars[state.bars.length - 1];
    var sigN = (state.signalMap && state.signalMap.length) ? state.signalMap.length
             : (state.sigTotal != null ? state.sigTotal : (state.signals || []).length);
    /* ★分页状态：已加载根数 / 库内总根数 + 上一页耗时 */
    var pageTxt = '';
    if (state.lastPageMs) pageTxt = ' · 上页 ' + state.lastPageMs + 'ms';
    el.textContent = '实时轮询 ' + state.pollMs + 'ms · 更新 ' + hh +
      ' · K线 ' + state.bars.length + ' 根 · 最新 ' + (b ? fmtTs(b.ts || b.t) : '-') +
      ' · 信号 ' + sigN + pageTxt + ' · ' +
      (state.pollErr ? '连接异常(' + state.pollErr + ')' : (state.eof ? '已到历史尽头' : '左移可继续加载'));
  }

  /* ★增量合并且【不做全量重建】
   *   左移分页拿到的是「严格更早」的一页 → 直接前插（O(页大小)）
   *   实时轮询拿到的是「最新几根」→ 直接追加（O(页大小)）
   *   旧实现每次都建全量 Map + sort（5 万根实测 13ms），左移一次白花 13ms。 */
  function prependBars(rows) {
    if (!rows || !rows.length) return 0;
    var add = [];
    for (var i = 0; i < rows.length; i++) {
      var b = normBar(rows[i]);
      if (b.t > 0) add.push(b);
    }
    if (!add.length) return 0;
    add.sort(function (x, y) { return x.t - y.t; });
    var first = state.bars.length ? state.bars[0].t : 0;
    var out = [];
    for (var j = 0; j < add.length; j++) {
      if (first && add[j].t >= first) break;   /* 与现有最旧一根重叠 → 丢弃 */
      out.push(add[j]);
    }
    if (!out.length) return 0;
    state.bars = out.concat(state.bars);
    state.firstTs = state.bars[0].t;
    state.lastTs = state.bars[state.bars.length - 1].t;
    return out.length;
  }

  function appendBars(rows) {
    if (!rows || !rows.length) return 0;
    var add = [];
    for (var i = 0; i < rows.length; i++) {
      var b = normBar(rows[i]);
      if (b.t > 0) add.push(b);
    }
    if (!add.length) return 0;
    add.sort(function (x, y) { return x.t - y.t; });
    var arr = state.bars.slice();          /* ★新引用 → 引擎的归一化缓存自动失效 */
    var n = 0, extra = [];
    for (var j = 0; j < add.length; j++) {
      var bb = add[j];
      var idx = barIdxIn(arr, bb.t);
      if (idx >= 0) { arr[idx] = bb; n++; }         /* 已有 → 原地更新（当前 5m K 线会变） */
      else extra.push(bb);                           /* 更新 → 追加到尾部 */
    }
    if (extra.length) { arr = arr.concat(extra); n += extra.length; }
    if (!n) return 0;
    state.bars = arr;
    state.lastTs = state.bars.length ? tsOf(state.bars[state.bars.length - 1]) : 0;
    if (!state.firstTs && state.bars.length) state.firstTs = tsOf(state.bars[0]);
    return n;
  }

  /* bars 二分定位（按 ts 升序） */
  function barIdx(ts) { return barIdxIn(state.bars, ts); }
  function barIdxIn(arr, ts) {
    var lo = 0, hi = arr.length - 1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1, v = tsOf(arr[mid]);
      if (v === ts) return mid;
      if (v < ts) lo = mid + 1; else hi = mid - 1;
    }
    return -1;
  }
  /* 第一根 ts >= 目标的下标（找不到精确命中时用） */
  function barAtOrAfter(ts) {
    var lo = 0, hi = state.bars.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (tsOf(state.bars[mid]) < ts) lo = mid + 1; else hi = mid;
    }
    return lo < state.bars.length ? lo : -1;
  }

  /* ★信号：全部来自数据库后台计算结论（signal 表），前端不再自行判定。
     后台 lib/signal-worker.js 每 5 秒从 taker 表重算并落库，同时自动补发钉钉。
     signalMap = 已加载区间内的命中信号（ts → 方向），供 K 线火箭标记使用；
     左移分页时按【区间】增量补进来 → 不再每次左移都全量重拉 800 条。 */
  function signalRows() {
    return state.signals || [];
  }

  /* ★信号映射增量合并（按 ts 去重，保持升序） */
  function mergeSignalRows(rows) {
    if (!rows || !rows.length) return 0;
    var m = state.signalMapMap || (state.signalMapMap = new Map());
    var n = 0;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i], ts = +r.ts || 0;
      if (!ts) continue;
      var old = m.get(ts);
      if (old && +old.buy === +r.buy && +old.sell === +r.sell &&
          +old.isBuy === +r.isBuy && +old.isSell === +r.isSell) continue;
      m.set(ts, r);
      n++;
    }
    if (n) {
      /* ★重新生成数组（新引用）→ buildMarks 的缓存自动失效 */
      state.signalMap = Array.from(m.values()).sort(function (a, b) { return +a.ts - +b.ts; });
    }
    return n;
  }

  function setSignalMap(rows) {
    var m = new Map();
    (rows || []).forEach(function (r) { var ts = +r.ts || 0; if (ts) m.set(ts, r); });
    state.signalMapMap = m;
    state.signalMap = Array.from(m.values()).sort(function (a, b) { return +a.ts - +b.ts; });
  }

  /* ★火箭/绿叶标记：★带缓存
     draw() 在每次重绘（含鼠标移动触发的重绘）都会调 buildMarks()，
     旧实现每次都建全量 ts→index Map（5 万根 ≈ 2ms）→ 鼠标一动就卡一下。
     现在只在 bars / signalMap 真正变化时重算。 */
  var _marksCache = { bars: null, sig: null, surge: null, out: [] };
  /* ★暴涨概率百分比标记（surge-mark.js 独立组件 · 前一根/当前根概率见右侧信号） */
  function loadSurgeMarks(force) {
    if (!window.SurgeMark) return;
    var sym = state.symbol, per = state.period;
    /* 概率模型只在 15m/5m 训练过；1m/3m 不标 */
    if (per !== '15m' && per !== '5m') { state.surgeMarks = []; return; }
    SurgeMark.fetchMarks('/api/surge/marks', sym, per, 0.2, force).then(function (j) {
      if (state.symbol !== sym || state.period !== per) return;   /* 期间已切换 */
      state.surgeMarks = (j && j.ok && j.marks) || [];
      if (state.chart) { try { state.chart._draw(); } catch (e) {} }
    }).catch(function () {});
  }
  function buildMarks() {
    if (_marksCache.bars === state.bars && _marksCache.sig === state.signalMap && _marksCache.surge === state.surgeMarks) return _marksCache.out;
    var idx = new Map();
    state.bars.forEach(function (b, i) { idx.set(tsOf(b), i); });
    var list = (state.signalMap && state.signalMap.length) ? state.signalMap : signalRows();
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      /* ★只给【真正命中】的行打标记（防御性过滤）。
         signalMap 理论上只含 isBuy/isSell=1 的行（接口层已过滤），
         但万一混进未命中行，也不能画成买入火箭。 */
      var hitBuy = !!r.isBuy;
      var hitSell = !!r.isSell && !r.isBuy;
      if (!hitBuy && !hitSell) continue;
      var ts = +r.ts;
      var b = idx.get(ts);
      var isSell = hitSell;
      out.push({
        t: ts,
        dir: isSell ? -1 : 1,
        price: b ? (+b.c || +b.h) : (+r.buy),
        label: (isSell ? '🔻 ' : '🚀 ') + Rule.fmtK(isSell ? r.sell : r.buy) + '张'
      });
    }
    /* ★暴涨概率百分比标记（独立组件 surge-mark.js）：🚀火箭+百分比，与买卖信号火箭并列 */
    if (state.surgeMarks && state.surgeMarks.length && window.SurgeMark) {
      var sm = SurgeMark.toKChart(state.surgeMarks, state.bars, tsOf);
      for (var j = 0; j < sm.length; j++) out.push(sm[j]);
    }
    _marksCache = { bars: state.bars, sig: state.signalMap, surge: state.surgeMarks, out: out };
    return out;
  }

  /* ★诊断钩子（供 test/browser-signal-live-check.js 验证「新信号实时感知」耗时）
   *   前端平时不需要用，只暴露只读视图，不影响业务逻辑。 */
  window.__panelState = function () {
    return {
      bars: state.bars.length,
      macd: state.macdMap.size,
      signalMap: state.signalMap.length,
      lastSignalTs: state.signalMap.length ? +state.signalMap[state.signalMap.length - 1].ts : 0,
      pollMs: state.pollMs,
      lastLive: state.lastLive,
      pollErr: state.pollErr
    };
  };
  window.__panelMarks = function () { return buildMarks(); };

  /* ★MACD 副图数据（2026-12-09）：历史值由服务端从数据库 macd 表下发，最新一根实时计算。
     前端按 ts 对齐成与 state.bars 等长的 {dif, dea, hist} 数组，交给 ind-engine 绘制，
     主图 K 线 / 副图 MACD / 悬浮窗读数三处共用同一份数据 → 光标与数值严格对齐。 */
  function setMacdRows(rows) {
    var list = rows || [];
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (r && r.ts != null) state.macdMap.set(+r.ts, { ts: +r.ts, dif: +r.dif, dea: +r.dea, hist: +r.hist });
    }
  }
  /* 合并增量行（/api/live 轮询）：有数值变化或新增 ts → 返回 true */
  function mergeMacdRows(rows) {
    var changed = false, list = rows || [];
    for (var i = 0; i < list.length; i++) {
      var r = list[i]; if (!r || r.ts == null) continue;
      var old = state.macdMap.get(+r.ts);
      if (!old || old.dif !== +r.dif || old.dea !== +r.dea || old.hist !== +r.hist) {
        state.macdMap.set(+r.ts, { ts: +r.ts, dif: +r.dif, dea: +r.dea, hist: +r.hist });
        changed = true;
      }
    }
    return changed;
  }
  /* 构建与 state.bars 一一对齐的 MACD 数组（覆盖不足的旧区间返回 null，副图自动留空） */
  function buildMacdData() {
    var n = state.bars.length;
    var dif = new Array(n).fill(null), dea = new Array(n).fill(null), hist = new Array(n).fill(null);
    for (var i = 0; i < n; i++) {
      var r = state.macdMap.get(+(state.bars[i].t || state.bars[i].ts || 0));
      if (r) { dif[i] = r.dif; dea[i] = r.dea; hist[i] = r.hist; }
    }
    return { dif: dif, dea: dea, hist: hist };
  }


  /* ★毫秒级 AJAX 轮询：只拉增量，K线/MACD 有变化才重绘对应图层
   *   ★每 250ms 跑一次 → 这一段里任何 O(n) 操作都会直接变成卡顿。 */
  function liveLoop() {
    if (state.liveBusy) { setTimeout(liveLoop, state.pollMs); return; }
    state.liveBusy = true;
    var lastB = state.bars[state.bars.length - 1];
    /* 回看一根：当前 15m K 线的 c/h/l 会持续变化，也要实时刷新 */
    var kSince = lastB ? Math.max(0, tsOf(lastB) - barMs()) : 0;
    /* ★固定一个请求品种：循环只有一条，但切换品种时旧请求可能仍在途中 → 丢弃旧响应 */
    var reqSym = state.symbol, reqGen = state.symGen;
    var url = '/api/live?kSince=' + kSince +
              '&symbol=' + encodeURIComponent(reqSym) + '&_=' + Date.now();
    fetch(url, { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (reqGen !== state.symGen) return;   /* 品种已切换，旧响应直接丢弃 */
        if (!j || !j.ok) throw new Error((j && j.err) || 'live api error');
        var kChanged = false, mChanged = false;
        var nb = (j.kline && j.kline.bars) || [];
        if (nb.length) {
          /* ★每一根都交给 appendBars：已有 ts 原地覆盖 c/h/l（当前 15m K 线实时变化），
             新 ts 一律追加到尾部。纯 AJAX 实时追加，不刷新页面也会自动长出最新的 K 线。 */
          if (appendBars(nb)) kChanged = true;
        }
        /* ★MACD 增量：服务端随每轮返回尾部几根（含最新未收盘那根的实时计算值），按 ts 合并 */
        var nm = j.macd || [];
        if (nm.length) mChanged = mergeMacdRows(nm);
        /* ★信号：结论在数据库里。轮询时只取「比本地已知更新的信号」，
           若最新 ts 变了 → 按【已加载区间】增量补 signalMap（火箭标记）+ 刷新当前页列表。 */
        var sigRows = j.signals || [];
        if (sigRows.length) {
          var lastMapTs = state.signalMap.length ? +state.signalMap[state.signalMap.length - 1].ts : 0;
          var lastSigTs = sigRows.length ? +sigRows[sigRows.length - 1].ts : 0;
          if (lastSigTs > lastMapTs) {
            /* 有新信号 → 只拉已加载区间的那一段
               ★上界取 max(已加载最后一根K线, 最新信号ts)：
               信号所在桶的 K 线可能还没进已加载窗口，用 state.lastTs 会漏掉它。 */
            var sigTo = Math.max(state.lastTs || 0, lastSigTs);
            api('/api/signal-map?from=' + state.firstTs + '&to=' + sigTo).then(function (j2) {
              if (j2 && j2.rows) {
                mergeSignalRows(j2.rows);
                if (state.chart) state.chart._draw();
                loadSignalsPage(state.pg);
              }
            }).catch(function () {});
          }
        }
        /* ★左上角实时价格：从 /api/live 的 ticker 字段更新 */
        if (j.ticker && j.ticker.price) {
          var t = j.ticker;
          var changePct = t.open24h ? ((t.price - t.open24h) / t.open24h * 100).toFixed(3) : '0.000';
          renderTicker(t.price, changePct, t.open24h);
        }
        if (kChanged && state.chart) state.chart.setBars(state.bars);   /* 主图+副图同步重绘 */
        else if (mChanged && state.chart) state.chart._draw();          /* 只刷新 MACD 副图数据 */
        state.pollErr = 0;
        state.lastLive = Date.now();
        liveStatus();
      })
      .catch(function (e) {
        state.pollErr++;
        window.__panelLiveErr = (e && (e.stack || e.message)) || String(e);
        if (state.pollErr === 3) console.warn('[live] AJAX 轮询异常:', e);
        liveStatus();
      })
      .then(function () {
        state.liveBusy = false;
        setTimeout(liveLoop, state.pollMs);
      });
  }

  function totalPages() {
    var total = (state.sigTotal != null ? state.sigTotal : (state.signals || []).length);
    return Math.max(1, Math.ceil(total / state.pgSize));
  }

  /* 点击信号行 → 把主图视口定位到那根 K 线，让🚀出现在可见区 */
  function gotoSignal(ts) {
    if (!state.chart) return;
    /* ★目标信号可能落在「已加载窗口」之外（分页后才有的历史）→
       先按页把那段历史补进来，再定位。 */
    if (ts < state.firstTs && !state.eof) {
      loadUntil(ts).then(function () { jumpToTs(ts); });
      return;
    }
    jumpToTs(ts);
  }

  function jumpToTs(ts) {
    if (!state.chart) return;
    var i = barIdx(ts);
    if (i < 0) i = barAtOrAfter(ts);
    if (i < 0) i = state.bars.length - 1;
    if (i < 0) return;
    var vis = state.chart.state.vis || 200;
    var total = state.bars.length;
    /* 让目标 K 线落在视口中间：off = total - i - vis/2 */
    var off = Math.max(0, Math.min(Math.max(0, total - vis), total - i - Math.floor(vis / 2)));
    state.chart.state.off = off;
    state.chart._draw();
  }

  /* ★把历史一路补到能覆盖目标 ts（最多 200 页，够翻到数据库尽头） */
  function loadUntil(ts) {
    var guard = 0;
    function step() {
      if (state.eof || !state.bars.length) return Promise.resolve();
      if (state.firstTs <= ts) return Promise.resolve();
      if (++guard > 200) return Promise.resolve();
      return loadMorePage().then(step);
    }
    return step();
  }

  /* ★信号列表：服务端分页（直接查数据库 signal 表）
     原实现是前端全量 slice，被 /api/signals?limit=200 截断 → 12-04 及之前的信号进不来。
     现在按 offset 从数据库分页拉，总数取自后端 total。 */
  function loadSignalsPage(pg, full) {
    var off = Math.max(0, (pg || 0) * state.pgSize);
    return api('/api/signals?limit=' + state.pgSize + '&offset=' + off + '&mode=' + state.mode + '&dir=buy')
      .then(function (j) {
        // ★只有 full=true 时才覆盖（来自 loadSignals 全量加载）
        // ★普通翻页（bindPager/refreshSignalMap）只渲染不覆盖
        if (full === true) {
          state.signals = j.rows || [];
          state.sigTotal = j.total != null ? j.total : state.signals.length;
        }
        renderSignals();
      }).catch(function () {});
  }

  function renderSignals() {
    /* ★买入信号列表已由 index.html 的独立内联模块渲染（不依赖 state），
       app.js 不再写 #sigList，避免覆盖。 */
    return;
  }

  function bindPager() {
    var sizeSel = $('#pgSize');
    if (sizeSel) sizeSel.addEventListener('change', function () {
      state.pgSize = +sizeSel.value || 10; state.pg = 0; loadSignalsPage(0);
    });
    var dirSel = $('#sigDir');
    if (dirSel) dirSel.addEventListener('change', function () {
      /* ★列表口径已固定为「仅买入」→ 方向选择器只保留买入项，
         无论用户怎么点都不可能把卖出信号放回列表。 */
      state.sigDir = 'buy'; state.pg = 0; loadSignalsPage(0);
    });
    /* ★导出表格：与右侧列表同口径 —— 只导出【买入信号】 */
    var expBtn = $('#sigExport');
    if (expBtn) expBtn.addEventListener('click', function () {
      var u = '/api/signal-csv?mode=' + state.mode + '&dir=buy&symbol=' + encodeURIComponent(state.symbol);
      window.open(u, '_blank');
    });
    /* ★按天汇总：数据库 GROUP BY 直接出表 */
    var daysBtn = $('#sigDaysBtn');
    if (daysBtn) daysBtn.addEventListener('click', function () {
      var box = $('#sigDays');
      if (!box) return;
      if (box.style.display !== 'none') { box.style.display = 'none'; return; }
      api('/api/signal-days?mode=' + state.mode).then(function (j) {
        var rows = j.rows || [];
        if (!rows.length) { box.innerHTML = '<div class="hint">暂无信号</div>'; box.style.display = 'block'; return; }
        var html = '<table><thead><tr><th>日期</th><th>总数</th><th>买入</th><th>卖出</th><th>买量(张)</th><th>卖量(张)</th></tr></thead><tbody>';
        rows.forEach(function (r) {
          html += '<tr><td>' + r.d + '</td><td>' + r.total + '</td>' +
            '<td class="b">' + r.buys + '</td><td class="s">' + r.sells + '</td>' +
            '<td>' + Math.round(r.sumBuy) + '</td><td>' + Math.round(r.sumSell) + '</td></tr>';
        });
        html += '</tbody></table>';
        box.innerHTML = html;
        box.style.display = 'block';
      }).catch(function () {});
    });
    var nav = [
      ['#pgFirst', function () { return 0; }],
      ['#pgPrev', function () { return Math.max(0, state.pg - 1); }],
      ['#pgNext', function () { return Math.min(totalPages() - 1, state.pg + 1); }],
      ['#pgLast', function () { return totalPages() - 1; }]
    ];
    nav.forEach(function (x) {
      var b = $(x[0]);
      if (!b) return;
      b.addEventListener('click', function () {
        var target = x[1]();
        if (target === state.pg) { renderSignals(); return; }
        state.pg = target;
        loadSignalsPage(state.pg);   /* ★服务端分页 */
      });
    });
  }

  /* ★★ 核心分页动作：向数据库要【更早的一页】
   *   一次并发三路 AJAX：
   *     ① /api/kline     更早的 K 线页（before 游标分页）
   *     ② /api/taker     同一区间的副图买卖张数
   *     ③ /api/signal-map 同一区间的历史买入/卖出信号
   *   三路都按【同一时间窗口】取 → 主图、副图、火箭标记永远对齐。
   *   旧实现左移一次要拉 3.71MB 全量 K线 + 1MB 全量 taker + 90KB 全量信号，
   *   现在一次只取一页（500 根 ≈ 40KB），实测端到端 < 100ms。 */
  function loadMorePage() {
    if (state.loading || state.eof || !state.bars.length) return Promise.resolve(0);
    state.loading = true;
    var t0 = Date.now();
    var before = state.firstTs;
    var winFrom = before - (MORE_PAGE + 2) * barMs();
    return Promise.all([
      api('/api/kline?limit=' + MORE_PAGE + '&before=' + before),
      api('/api/signal-map?from=' + winFrom + '&to=' + before)
    ]).then(function (a) {
      var k = a[0] || {};
      var rows = k.bars || [];
      var n = prependBars(rows);
      if (!rows.length || !k.hasMore) state.eof = true;
      if (k.macd && k.macd.length) setMacdRows(k.macd);   /* ★左移历史页的 MACD 一并入库到内存 */
      mergeSignalRows((a[1] || {}).rows || []);
      state.lastPageMs = Date.now() - t0;
      return n;
    }).then(function (n) {
      if (state.chart) state.chart.setBars(state.bars);
      status();
      return n;
    }).catch(function (e) { return 0; })
      .finally(function () {
        state.loading = false;
        /* 视口仍贴着左沿 → 下一帧继续补下一页（延到下一帧，避免重入） */
        if (!state.eof && state.chart && state.chart.state) {
          var vis = state.chart.state.vis || 200, off = state.chart.state.off || 0;
          var total = state.bars.length;
          if (total - off - vis <= 80) {
            setTimeout(function () { if (state.chart) state.chart._draw(); }, 0);
          }
        }
      });
  }

  /* ★左移分页回调（由渲染引擎在视口贴到左沿时调用） */
  function onMore() {
    return loadMorePage();
  }


  /* ★独立加载左侧信号列表：直接从数据库拉全部买入信号，不依赖K线 */
  function loadSignals() {
    console.log('[loadSignals] 开始加载...');
    api('/api/signals?limit=1000&offset=0&mode=spike&dir=buy&asc=1')
      .then(function (j) {
        console.log('[loadSignals] 收到数据：total=' + j.total + ' rows=' + (j.rows||[]).length);
        state.signals = j.rows || [];
        state.sigTotal = j.total || 0;
        console.log('[loadSignals] state.signals.length=' + state.signals.length + ' sigTotal=' + state.sigTotal);
        renderSignals();
        console.log('[loadSignals] renderSignals 完成');
      })
      .catch(function (e) { console.error('[loadSignals] ERROR:', e); });
  }

  /* ★刷新信号映射：只拉「已加载窗口」对应区间的信号 */
  function refreshSignalMap() {
    if (!state.firstTs || !state.lastTs) return Promise.resolve();
    return api('/api/signal-map?from=' + state.firstTs + '&to=' + state.lastTs).then(function (j) {
      mergeSignalRows(j.rows || []);
      if (state.chart) state.chart._draw();
      // 不覆盖 state.signals，只更新 signalMap（用于 K 线画火箭）
    }).catch(function () {});
  }

  function refreshLatest() {
    return api('/api/kline?limit=600').then(function (j) {
      var rows = (j.bars || []).map(normBar);
      if (j.macd && j.macd.length) setMacdRows(j.macd);
      if (appendBars(rows) && state.chart) state.chart.setBars(state.bars);
      status();
    }).catch(function () {});
  }

  /* ★统一几何：所有像素换算只用主图 ind-engine 写回的 cv.__vis
     （startI / bw / l 与主图逐像素一致）。
     主图 K 线、副图柱子、DOM 竖线光标三者因此永远指向同一根 K 线。 */
  function geo() {
    var v = state.cv && state.cv.__vis;
    if (v && v.bw) return { sI: v.startI | 0, bw: v.bw, l: (v.l == null ? 8 : v.l) };
    var st = (state.chart && state.chart.state) || {};
    var total = state.bars.length, vis = st.vis || 200, off = st.off || 0;
    var W = (state.cv && state.cv.clientWidth) || 900;
    return { sI: Math.max(0, total - off - vis), bw: Math.max(1, (W - 8 - 62) / Math.max(1, vis)), l: 8 };
  }
  /* 主图 canvas 内 x → K 线全量索引 */
  function idxFromX(x) {
    var g = geo();
    var i = g.sI + Math.floor((x - g.l) / g.bw);
    if (i < 0 || i >= state.bars.length) return null;
    return i;
  }
  /* K 线全量索引 → 主图 canvas 内该根柱中心 x（与 ind-engine 的 x() 完全一致） */
  function centerX(i) {
    var g = geo();
    return g.l + (i - g.sI + .5) * g.bw;
  }

  function bindHover() {
    if (!state.cv) return;
    var wrap = document.getElementById('chartWrap');
    var line = document.getElementById('crossLine');
    var tag = document.getElementById('crossTag');

    /* ★DOM 竖线光标：与主图 canvas（内含 MACD 副图区域）同一坐标系。
       悬浮窗(OHLC+涨跌幅+DIF/DEA/MACD)由 ind-engine 依据 cv._cross 绘制，
       竖线 / 时间标签 / 悬浮窗 / 副图读数四者永远指向同一根 K 线。 */
    function showLine(cx, ts) {
      if (!wrap || !line) return;
      var cr = state.cv.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
      var x = cx + (cr.left - wr.left);
      line.style.left = x + 'px';
      line.style.display = 'block';
      var top = cr.top - wr.top;
      var bottom = cr.bottom - wr.top;
      line.style.top = Math.max(0, top) + 'px';
      line.style.bottom = Math.max(0, wr.bottom - bottom) + 'px';
      if (tag) {
        tag.style.left = x + 'px';
        tag.style.top = Math.max(0, top + 2) + 'px';
        tag.style.display = 'block';
        tag.textContent = ts ? fmtTs(ts).slice(-5) : '';
      }
    }
    function hideLine() {
      if (line) line.style.display = 'none';
      if (tag) tag.style.display = 'none';
    }
    /* 统一驱动：主图悬浮窗（含 MACD 行）、DOM 竖线、时间标签 —— 全部同一根 K 线 */
    function applyHover(i, myInMain) {
      var bar = state.bars[i];
      if (!bar) return;
      var ts = +bar.t || +bar.ts;
      var cx = centerX(i);
      showLine(cx, ts);
      /* 主图十字/OHLC 浮窗：mx 用柱中心，保证浮窗与竖线指向同一根 */
      state.cv._cross = { mx: cx, my: myInMain };
      if (typeof state.cv.__redraw === 'function') { try { state.cv.__redraw(); } catch (e) {} }
    }
    function clearHover() {
      hideLine();
      if (state.cv) {
        state.cv._cross = null;
        if (typeof state.cv.__redraw === 'function') { try { state.cv.__redraw(); } catch (e) {} }
      }
    }

    /* 主图 mousemove → 悬浮窗 + DOM 竖线 */
    state.cv.addEventListener('mousemove', function (e) {
      var r = state.cv.getBoundingClientRect();
      var i = idxFromX(e.clientX - r.left);
      if (i == null) { hideLine(); return; }
      applyHover(i, e.clientY - r.top);
    });
    state.cv.addEventListener('mouseleave', function (e) {
      var rel = e.relatedTarget;
      if (rel && wrap && wrap.contains(rel)) return;
      clearHover();
    });
  }

  /* ===== ★品种栏：/api/symbols 渲染 + /api/tickers 每 2 秒轮询涨跌 ===== */
  function loadSymbols() {
    var gen = state.symGen;
    return api('/api/symbols').then(function (j) {
      if (gen !== state.symGen) return;
      if (j && j.ok && j.symbols && j.symbols.length) {
        state.symbols = j.symbols;
        window.__symbolsMeta = j.symbols;
      } else {
        state.symbols = DEFAULT_SYMS.slice();
      }
      /* ★校验/规范 URL 初始品种：支持页面代码、券商代码两种写法，
         统一规范成页面代码 key；完全找不到才回退到列表第一个 */
      var canon = null, i;
      for (i = 0; i < state.symbols.length; i++) {
        var sd = state.symbols[i];
        if (sd.key === state.symbol || sd.broker === state.symbol) { canon = sd.key; break; }
      }
      if (canon && canon !== state.symbol) { state.symbol = canon; window.__currentSymbol = canon; }
      if (!canon) { state.symbol = (state.symbols[0] && state.symbols[0].key) || 'TECH100'; window.__currentSymbol = state.symbol; }
      renderSymbolBar();
      applySymbolName();
    }).catch(function () {
      if (gen !== state.symGen) return;
      state.symbols = DEFAULT_SYMS.slice();
      var ok0 = false, k;
      for (k = 0; k < state.symbols.length; k++) if (state.symbols[k].key === state.symbol || state.symbols[k].broker === state.symbol) { ok0 = true; break; }
      if (!ok0) { state.symbol = state.symbols[0] ? state.symbols[0].key : 'TECH100'; window.__currentSymbol = state.symbol; }
      renderSymbolBar();
      applySymbolName();
    });
  }

  /* ★合约列表：不分页，一次显示全部合约（名称 + 最新价 + 24h涨跌，实时 ajax 刷新）
     实时刷新只改文字不重建 DOM → 价格/名称不会在浏览途中突然跳动 */

  /* ★交易所式品种列表：分类选项卡（全部/外汇/商品/指数）+ 中文行列表 */
  /* ★2026-12-11 OKX：分类选项卡从数据库接口 /api/symbols 动态生成（数据库化+组件化，不再写死）
     顺序固定：主流币/公链/Layer2/DeFi/Meme/AI/GameFi/美股科技/ETF杠杆/指数/商品/稳定币/其他 */
  var MKT_ORDER = ['主流币','Layer1公链','Layer2扩容','DeFi','Meme迷因','AI概念','GameFi元宇宙','美股科技','ETF杠杆','指数','贵金属商品','稳定币','其他代币','其他'];
  function buildMktTabs() {
    var seen = {}, out = [['', '全部']];
    var list = state.symbols || [];
    for (var i = 0; i < list.length; i++) { var c = list[i].category; if (c) seen[c] = 1; }
    var keys = Object.keys(seen);
    keys.sort(function(a,b){ var ia=MKT_ORDER.indexOf(a), ib=MKT_ORDER.indexOf(b);
      return (ia<0?99:ia)-(ib<0?99:ib); });
    for (var j = 0; j < keys.length; j++) {
      var s0 = list.find(function(x){ return x.category === keys[j]; });
      out.push([keys[j], (s0 && s0.categoryZh) || keys[j]]);
    }
    return out;
  }
  var MKT_TABS = buildMktTabs();
  var mktCat = '';
  var mktPage = 0;   /* ★合约列表分页：每页约1/3 */
  function ensureMktCss() {
    if (document.getElementById('mktCss')) return;
    var s = document.createElement('style'); s.id = 'mktCss';
    s.textContent = [
      '.mktTabs{display:flex;gap:6px;padding:8px 10px 0;flex-wrap:wrap}',
      '.mktTab{background:#131722;border:1px solid #2b3a5e;color:#848e9c;border-radius:6px;padding:5px 14px;font-size:12px;font-weight:700;cursor:pointer}',
      '.mktTab.active{background:rgba(99,120,255,.18);border-color:#6378ff;color:#cdd6ff}',
      '.mktList{display:grid;grid-template-columns:repeat(auto-fill,minmax(185px,1fr));gap:6px;padding:8px;width:100%}',
      '.mktRow{cursor:pointer}',
      '.mktRow .row1{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}',
      '.mktRow .symName{flex:1;font-weight:800;color:#eaecef;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.mktRow .symPrice{font-size:14px;font-weight:800;font-variant-numeric:tabular-nums;letter-spacing:.3px}',
      '.mktPager{display:flex;align-items:center;justify-content:center;gap:14px;padding:4px 10px 10px}',
      '.mktPg{background:#131722;border:1px solid #2b3a5e;color:#cdd6ff;border-radius:6px;padding:4px 14px;font-size:12px;font-weight:700;cursor:pointer}',
      '.mktPg:disabled{opacity:.35;cursor:default}',
      '.mktPgInfo{color:#848e9c;font-size:11px}'
    ].join('');
    document.head.appendChild(s);
  }
  function renderSymbolBar() {
    var host = document.getElementById('symbolBar');
    if (!host) return;
    ensureMktCss();
    var list = state.symbols || DEFAULT_SYMS, i;
    MKT_TABS = buildMktTabs();  /* 分类随数据库实时刷新 */
    var tabs = '';
    for (i = 0; i < MKT_TABS.length; i++) {
      tabs += '<button type="button" class="mktTab' + (mktCat === MKT_TABS[i][0] ? ' active' : '') + '" data-cat="' + MKT_TABS[i][0] + '">' + MKT_TABS[i][1] + '</button>';
    }
    /* ★分页：先收集本分类全部品种，每页只显示约 1/3 */
    var shownList = [];
    for (i = 0; i < list.length; i++) {
      var s = list[i];
      if (s.enabled === false) continue;   /* ★已下架/禁用品种不在行情列表显示 */
      if (mktCat && (s.category || '') !== mktCat) continue;
      shownList.push(s.key);
    }
    /* ★2026-12-11：每页最多显示 3 行（用户定稿：一页三行，其余分页）
       列数按容器宽度动态算，pageSize = 列数 × 3，保证任意屏宽都是整 3 行 */
    var cols = Math.max(1, Math.floor(((host.clientWidth || 1200) - 16 + 6) / 191));
    var pageSize = cols * 3;
    var pages = Math.max(1, Math.ceil(shownList.length / pageSize));
    if (mktPage >= pages) mktPage = pages - 1;
    if (mktPage < 0) mktPage = 0;
    var start = mktPage * pageSize;
    var rows = '';
    var shown = 0;
    for (i = start; i < start + pageSize && i < shownList.length; i++) {
      var key = shownList[i];
      shown++;
      rows += '<button type="button" class="symCard mktRow" data-sym="' + key + '" title="点击切换到 ' + symbolName(key) + '（15分钟K线）">' +
        '<span class="row1"><span class="symName">' + symbolName(key) + '</span>' +
        '<span class="symChg" data-c="' + key + '">--</span></span>' +
        '<span class="symPrice" data-p="' + key + '">--</span>' +
        '</button>';
    }
    if (!shown) rows = '<div style="padding:10px;color:#848e9c;font-size:11px">暂无合约</div>';
    var pager = '';
    if (pages > 1) {
      pager = '<div class="mktPager">' +
        '<button type="button" class="mktPg" data-pg="' + (mktPage - 1) + '"' + (mktPage <= 0 ? ' disabled' : '') + '>上一页</button>' +
        '<span class="mktPgInfo">第 ' + (mktPage + 1) + ' / ' + pages + ' 页 · 共 ' + shownList.length + ' 个</span>' +
        '<button type="button" class="mktPg" data-pg="' + (mktPage + 1) + '"' + (mktPage >= pages - 1 ? ' disabled' : '') + '>下一页</button>' +
        '</div>';
    }
    host.innerHTML = '<div class="mktTabs">' + tabs + '</div><div class="mktList" style="grid-template-columns:repeat(' + cols + ',minmax(0,1fr))">' + rows + '</div>' + pager;
    var tabBtns = host.querySelectorAll('.mktTab');
    for (i = 0; i < tabBtns.length; i++) {
      tabBtns[i].onclick = function () { mktCat = this.getAttribute('data-cat'); mktPage = 0; renderSymbolBar(); loadTickers(); };
    }
    var pgBtns = host.querySelectorAll('.mktPg');
    for (i = 0; i < pgBtns.length; i++) {
      pgBtns[i].onclick = function () { mktPage = +this.getAttribute('data-pg') || 0; renderSymbolBar(); };
    }
    /* 事件委托：点品种行即切换图表 */
    host.onclick = function (e) {
      var btn = e.target;
      while (btn && btn !== host && !(btn.classList && btn.classList.contains('symCard'))) btn = btn.parentNode;
      if (!btn || btn === host) return;
      var k = btn.getAttribute('data-sym');
      if (k) { switchSymbol(k); scrollToChart(); }
    };
    /* ★点击品种行后自动跳转/定位到 K线主图 */
    function scrollToChart() {
      var cw = document.getElementById('chartWrap');
      if (!cw) return;
      try { cw.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      catch (e) { cw.scrollIntoView(); }
    }
    updateSymbolBar();
    updateActiveCard();
  }

  function updateActiveCard() {
    var host = document.getElementById('symbolBar');
    if (!host) return;
    var cards = host.querySelectorAll('.symCard');
    for (var i = 0; i < cards.length; i++) {
      cards[i].classList.toggle('active', cards[i].getAttribute('data-sym') === state.symbol);
    }
  }

  function updateSymbolBar() {
    var host = document.getElementById('symbolBar');
    if (!host) return;
    var tk = window.__tickers || {}, i, nameEls, priceEls, chgEls;
    nameEls = host.querySelectorAll('.symName');
    for (i = 0; i < nameEls.length; i++) {
      var card = nameEls[i].closest ? nameEls[i].closest('.symCard') : nameEls[i].parentNode.parentNode;
      if (card) nameEls[i].textContent = symbolName(card.getAttribute('data-sym'));
    }
    priceEls = host.querySelectorAll('.symPrice');
    for (i = 0; i < priceEls.length; i++) {
      var pk = priceEls[i].getAttribute('data-p'), pt = tk[pk];
      var digs = (pt && pt.digits != null) ? pt.digits : 4;
      priceEls[i].textContent = (pt && pt.price != null) ? (+pt.price).toFixed(digs) : '--';
    }
    chgEls = host.querySelectorAll('.symChg');
    for (i = 0; i < chgEls.length; i++) {
      var ck = chgEls[i].getAttribute('data-c'), ct = tk[ck];
      var pct = ct ? (+ct.changePct || 0) : 0;
      /* ★0.00%（无变动/无数据）灰色不染色，正红负绿 */
      chgEls[i].textContent = (pct > 0 ? '+' : '') + pct.toFixed(2) + '%';
      chgEls[i].style.color = (!ct || pct === 0) ? '#848e9c' : (pct > 0 ? '#f6465d' : '#0ecb81');
      /* ★v2 模块卡：涨跌胶囊底色随红绿切换（红涨绿跌） */
      if (chgEls[i].classList) {
        chgEls[i].classList.toggle('upbg', !!ct && pct > 0);
        chgEls[i].classList.toggle('dnbg', !!ct && pct < 0);
      }
      if (priceEls[i]) priceEls[i].style.color = ct ? (pct >= 0 ? '#f6465d' : '#0ecb81') : '#eaecef';
    }
    updateActiveCard();
  }

  function loadTickers() {
    return api('/api/tickers').then(function (j) {
      if (j && j.ok && j.tickers) {
        window.__tickers = j.tickers;
        updateSymbolBar();
      }
    }).catch(function () {});
  }

  /* ===== ★加载当前品种主数据：K线 + 状态 + 副图 + 信号映射 ===== */
  function loadAllData() {
    var gen = state.symGen;
    return Promise.all([
      api('/api/kline?limit=' + PAGE),
      api('/api/status')
    ]).then(function (a) {
      if (gen !== state.symGen) return null;
      var rows = (a[0] && a[0].bars) || [];
      state.bars = rows.map(normBar);
      setMacdRows((a[0] && a[0].macd) || []);   /* ★MACD 历史：数据库 macd 表 + 最新一根实时计算值 */
      state.firstTs = state.bars.length ? state.bars[0].t : 0;
      state.lastTs = state.bars.length ? state.bars[state.bars.length - 1].t : 0;
      state.eof = !(a[0] && a[0].hasMore);
      var from = state.firstTs, to = state.lastTs;
      if (!from || !to) return null;
      return api('/api/signal-map?from=' + from + '&to=' + to).then(function (b) {
        if (gen !== state.symGen) return;
        setSignalMap((b && b.rows) || []);
      });
    });
  }

  /* 由 init 注入的重载函数（订单簿 / 最新成交），切换品种时复用 */
  var _reloadOb = null, _reloadTrades = null;

  function afterDataLoaded(first) {
    loadSignalsPage(0, true);
    loadSignals();
    loadSurgeMarks(false);   /* ★暴涨概率百分比标记 */
    if (first) {
      /* ★防叠加：切换周期会再次走 afterDataLoaded(true)，而 KChart.create 是
       * 直接向容器 append 新画布、不清空旧画布 → 主页叠出两个K线区。
       * 重建前必须先销毁/清空旧画布。 */
      var __chartHost = $('#chart');
      if (state.chart && state.chart.destroy) { try { state.chart.destroy(); } catch (e) {} }
      if (__chartHost) __chartHost.innerHTML = '';
      state.chart = window.KChart.create(__chartHost, {
        bars: state.bars, defVis: 80, height: 710,
        stateKey: state.symbol + '-' + state.period, rightPad: 0, prefetchAhead: 30,
        onMore: onMore,
        draw: function () { return { height: 710, marks: buildMarks(), moreEof: state.eof, maxBars: 20000,
                                     /* ★MACD 副图数据源：数据库下发 + 最新实时计算，与 bars 等长对齐 */
                                     macdData: buildMacdData(),
                                     /* ★宿主统一驱动光标：组件不再自绑鼠标事件、也不再自绘竖线 */
                                     noCrossBind: true, noCrossV: true,
                                     barsNormalized: true }; }
      });
      state.cv = $('#chart').querySelector('canvas');
      /* ★右栏买入信号面板底边 = K线画布底边（副图最底部对齐）；窗口缩放时重算 */
      var alignSigPanel = function () {
        try {
          var rp = document.querySelector('.right-panel');
          if (!rp || !state.cv) return;
          var cr = state.cv.getBoundingClientRect(), rr = rp.getBoundingClientRect();
          rp.style.height = Math.max(300, Math.round(cr.bottom - rr.top)) + 'px';
        } catch (e) {}
      };
      setTimeout(alignSigPanel, 80);
      window.addEventListener('resize', function () { setTimeout(alignSigPanel, 60); });
      bindHover();
      bindPager();
      state.chart._draw();
      if (state.bars.length) { state.chart.state.off = 0; state.chart._draw(); }
      if (!state.bars.length) {
        var tries = 0, t = setInterval(function () {
          if (++tries > 40) { clearInterval(t); return; }
          refreshLatest();
        }, 3000);
      }
    } else {
      /* ★stateKey 变更 → KChart 自动复位视口；setBars 同步重绘主图 + 副图 */
      state.chart.o.stateKey = state.symbol + '-' + state.period;
      state.chart.setBars(state.bars);
      state.chart.state.off = 0;
      state.chart._draw();
      /* 订单簿 / 最新成交立即按新品种重拉 */
      if (_reloadOb) _reloadOb();
      if (_reloadTrades) _reloadTrades();
    }
    status();
  }

  /* ===== ★点击品种切换 ===== */
  function switchSymbol(key) {
    if (!key || key === state.symbol) return;
    state.symGen++;                 /* 使仍在途中的旧请求失效 */
    var gen = state.symGen;
    state.symbol = key;
    window.__currentSymbol = key;
    applySymbolName();
    updateActiveCard();

    /* 清空数据状态：绝不让旧品种的 K线/MACD/信号混进新图 */
    state.bars = [];
    state.macdMap = new Map();
    state.signals = [];
    state.signalMap = [];
    state.signalMapMap = new Map();
    state.sigTotal = 0;
    state.eof = false;
    state.firstTs = 0;
    state.lastTs = 0;
    state.loading = false;
    state.pollErr = 0;
    state.lastLive = 0;
    state.hoverI = null;
    state.obLast = null;
    state.surgeMarks = [];          /* ★换品种：清空概率标记后重拉 */
    setTimeout(function () { loadSurgeMarks(false); }, 0);
    state.sigRightPg = 0;
    _marksCache = { bars: null, sig: null, out: [] };

    /* 清空右侧信号列表 / 订单簿 / 持仓镜像，随后重新拉取 */
    var el = document.getElementById('sigListR'); if (el) el.innerHTML = '<div class="hint">加载中…</div>';
    el = document.getElementById('pmPos'); if (el) el.innerHTML = '<tr><td colspan="9" class="dim">加载中…</td></tr>';
    el = document.getElementById('pmTrades'); if (el) el.innerHTML = '<tr><td colspan="13" class="dim">加载中…</td></tr>';
    /* 顶部实时价格先切到新品种（若已有 tickers 快照） */
    var t = (window.__tickers || {})[key];
    if (t && t.price > 0) renderTicker(t.price, t.changePct, t.open24h);
    else { var pe = $('#tickerPrice'); if (pe) pe.textContent = '--.--'; }
    status();

    /* 通知 index.html 内联模块（右侧信号列表、持仓镜像）同步切换 */
    try { window.dispatchEvent(new Event('symbolchange')); } catch (e) {}

    /* 重新走加载流程；liveLoop 不重启，循环内读 state.symbol */
    loadAllData().then(function () {
      if (gen === state.symGen && state.chart) afterDataLoaded(false);
    }).catch(function (e) {
      window.__panelSwitchErr = (e && (e.stack || e.message)) || String(e);
      var s = $('#status'); if (s) s.textContent = '切换失败: ' + ((e && e.message) || e);
    });
  }

  /* ★★ 周期切换：5m/15m —— 清空数据后按新周期重新加载全链路 */
  function switchPeriod(period) {
    if (!validPeriod(period)) return;
    if (period === state.period) return;
    state.period = period;
    window.__currentPeriod = period;
    /* 更新 URL 参数（不刷新页面） */
    try {
      var u = new URL(location.href);
      u.searchParams.set('period', period);
      history.replaceState(null, '', u.toString());
    } catch (e) {}
    document.querySelectorAll('.periodBtn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-period') === period);
    });
    applySymbolName();
    /* ★通知 index.html 内联面板（右侧信号）与K线标题同步切周期 */
    try { window.dispatchEvent(new CustomEvent('periodchange', { detail: period })); } catch (e) {}
    /* 清空周期相关数据，重新加载 */
    state.bars = []; state.macdMap = new Map(); state.signals = []; state.signalMap = [];
    state.firstTs = 0; state.lastTs = 0;     state.eof = false; state.pg = 0;
    state.sigRightPg = 0; state.sigDirty = true;
    state.surgeMarks = [];          /* ★换周期：清空概率标记后重拉 */
    setTimeout(function () { loadSurgeMarks(false); }, 0);
    $('#status').textContent = '切换到 ' + period + ' 加载中…';
    loadAllData().then(function () { afterDataLoaded(true); loadSigRight(); })
      .catch(function (e) { $('#status').textContent = '加载失败: ' + (e && e.message || e); });
  }
  window.__panelSwitchPeriod = switchPeriod;   /* 供 index.html 内联按钮调用 */

  function init() {
    if (window.ChanLun) window.ChanLun.setParam({ minBars: 5, showAngles: true });
    /* ★规则指标热更新：从管理页读取三指标，文案实时同步（判定仍只在后端做） */
    api('/api/rule-config').then(function (rc) {
      if (rc && rc.ok && rc.cfg && Rule && Rule.setConfig) {
        Rule.setConfig(rc.cfg);
        var l = $('#sigModeLabel');
        if (l) l.textContent = Rule.LABELS.spike;
      }
    }).catch(function () {});
    /* ★★★ 多品种加载：先取品种表并渲染选择栏 → 每 2 秒轮询涨跌 → 加载当前品种数据。
       数据分两步：先取最近一页 K 线 + 状态，再并发取该区间的 taker + signal-map。
       左移历史仍走 loadMorePage 按页增量补（见上），不再一次性把整库塞进浏览器。 */
    state.mode = 'spike';
    var sigModeLabel = $('#sigModeLabel');
    if (sigModeLabel) sigModeLabel.textContent = Rule.LABELS.spike;

    loadSymbols()
      .then(function () {
        applySymbolName();
        loadTickers();
        setInterval(loadTickers, 2000);
        return loadAllData();
      })
      .then(function () { afterDataLoaded(true); })
      .catch(function (e) {
        /* ★把错误挂到 window 上：状态栏会被轮询覆盖，看不到真实原因时用
           window.__panelInitErr / window.__panelLiveErr 查（浏览器控制台）。 */
        window.__panelInitErr = (e && (e.stack || e.message)) || String(e);
        $('#status').textContent = '加载失败: ' + (e && e.message || e);
      });


    /* ★右侧信号列表：从数据库拉历史买入信号，分页 */
    function initSigRight() {
      // 分页按钮事件
      $('#pgFirstR') && $('#pgFirstR').addEventListener('click', function() { state.sigRightPg = 0; loadSigRight(); });
      $('#pgPrevR') && $('#pgPrevR').addEventListener('click', function() { if (state.sigRightPg > 0) { state.sigRightPg--; loadSigRight(); } });
      $('#pgNextR') && $('#pgNextR').addEventListener('click', function() { if (state.sigRightPg < Math.ceil(state.sigRightTotal / state.sigRightPageSize) - 1) { state.sigRightPg++; loadSigRight(); } });
      $('#pgLastR') && $('#pgLastR').addEventListener('click', function() { state.sigRightPg = Math.max(0, Math.ceil(state.sigRightTotal / state.sigRightPageSize) - 1); loadSigRight(); });

      loadSigRight();
      setInterval(loadSigRight, 15000);
    }

    function loadSigRight() {
      var offset = state.sigRightPg * state.sigRightPageSize;
      api('/api/signals?limit=' + state.sigRightPageSize + '&offset=' + offset + '&mode=' + state.mode + '&dir=buy&asc=1')
        .then(function (j) {
          var rows = j.rows || [];
          var total = j.total || 0;
          state.sigRightTotal = total;
          $('#sigCountR').textContent = rows.length;
          $('#sigTotalR').textContent = '共' + total + '条';
          var el = $('#sigListR');
          if (!el) return;
          if (!rows.length) { el.innerHTML = '<div class="hint">暂无买入信号</div>'; return; }
          el.innerHTML = rows.map(function (r) {
            var b1 = +r.buy1 || 0;
            var diff = (r.buy - b1).toFixed(6);   /* ★MACD 6位小数 */
            var timeStr = '';
            if (r.ts) {
              var d = new Date(+r.ts);
              timeStr = String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0') + ' ' + String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0');
            }
            return '<div class="sig" data-ts="' + r.ts + '">' +
              '<span class="t">🚀 ' + timeStr + '</span>' +
              '<span class="v">' + (+r.buy).toFixed(6) + ' · 差 ' + diff + '</span></div>';   /* ★MACD 6位小数 */
          }).join('');
          var totalPages = Math.ceil(total / state.sigRightPageSize) || 1;
          $('#pgInfoR').textContent = (state.sigRightPg + 1) + '/' + totalPages + ' (共' + total + '条)';
        })
        .catch(function (e) { console.error('[sigRight] ERROR:', e); });
    }

    /* ★毫秒级 AJAX 轮询（增量），另每分钟做一次全量校准兜底 */
    
    /* ★WebSocket 实时推送（替代 REST 轮询的 K 线 + ticker） */
    initWs();
    
    /* ★周期选项卡按钮 */
    document.querySelectorAll('.periodBtn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-period') === state.period);
      b.addEventListener('click', function () { switchPeriod(b.getAttribute('data-period')); });
    });
    var ps = $('#pollSel');
    if (ps) ps.addEventListener('change', function () {
      state.pollMs = Math.max(100, +ps.value || 250);
      liveStatus();
    });
    setTimeout(liveLoop, 0);
    setInterval(function () { refreshLatest().then(refreshSignalMap); }, 60000);
    $('#syncBtn').addEventListener('click', function () {
      $('#status').textContent = '同步中…';
      api('/api/sync?pages=3&takerPages=3').then(function () { return refreshLatest(); })
        .then(refreshSignalMap).then(function () { $('#status').textContent = '同步完成'; });
    });
    /* ★订单簿/最新成交面板已按需求删除 */
    _reloadOb = function () {};
    _reloadTrades = function () {};
  }

  /* ---------- WebSocket 实时推送连接 ---------- */
  function initWs() {
    if (!window.WebSocket) return;
    var wsUrl = 'ws://' + location.host + '/ws';
    try {
      var ws = new WebSocket(wsUrl);
    } catch (e) { return; }

    ws.onopen = function () {
      state.wsConnected = true;
      $('#tickerStatus').textContent = '（实时推送）';
      $('#tickerStatus').style.color = '#4caf50';
      console.log('[app] WS connected');
    };
    ws.onclose = function () {
      state.wsConnected = false;
      $('#tickerStatus').textContent = '（轮询）';
      $('#tickerStatus').style.color = '';
      console.log('[app] WS closed, falling back to AJAX polling');
    };
    ws.onerror = function () {};

    ws.onmessage = function (evt) {
      try {
        var msg = JSON.parse(evt.data);
      } catch (e) { return; }

      if (msg.type === 'subscribed') return;

      /* ★左上角价格修复：WS 广播的消息不带品种字段（服务端只轮询默认品种=QQQ），
         旧逻辑「无 symbol 字段按当前品种兼容」导致左上角永远被 QQQ 价格每秒覆盖一次
         → 表现为"总是显示QQQ"并且与正确价格交替出现乱闪烁。
         现改为严格校验：不带品种或品种不符一律丢弃；
         左上角价格统一由按品种请求的 /api/live 轮询 + tickers 快照提供。 */
      if (msg.type === 'ticker' || msg.type === 'candle') {
        var ms2 = msg.symbol || (msg.data && msg.data.symbol);
        if (!ms2 || ms2 !== state.symbol) return;
      }

      if (msg.type === 'ticker' && msg.data) {
        var d = msg.data;
        renderTicker(d.price, d.changePct, d.open24h);
      }

      if (msg.type === 'candle' && msg.data) {
        /* 最新 K 线实时更新 → 更新 bars 末尾一根的 c/h/l，触发重绘 */
        var cd = msg.data;
        if (state.bars.length) {
          var lastBar = state.bars[state.bars.length - 1];
          if (+lastBar.t === cd.ts) {
            /* 同一根 K 线在运行中 → 实时更新高低价和收盘价 */
            if (cd.h > +lastBar.h) lastBar.h = cd.h;
            if (cd.l < +lastBar.l) lastBar.l = cd.l;
            lastBar.c = cd.c;
            if (state.chart && state.chart._draw) state.chart._draw();
          }
        }
      }
    };

    window.__panelWs = ws; /* 暴露给浏览器测试 */
  }

  /* ---------- 实时价格条渲染 ---------- */
  function renderTicker(price, changePct, open24h) {
    if (!price || price <= 0) return;
    var el = $('#liveTicker');
    var priceEl = $('#tickerPrice');
    var changeEl = $('#tickerChange');
    var openEl = $('#tickerOpen');
    if (!el || !priceEl) return;

    el.style.display = '';
    /* ★按当前品种的报价小数位显示（tickers 快照里有 digits），不同品种不再统一 4 位 */
    var meta = (window.__tickers || {})[state.symbol];
    var digs = (meta && meta.digits != null) ? meta.digits : 4;
    priceEl.textContent = price.toFixed(digs);

    /* 涨跌幅颜色：红涨绿跌 */
    var change = parseFloat(changePct || 0);
    var isUp = change >= 0;
    var sign = isUp ? '+' : '';
    changeEl.textContent = sign + change.toFixed(3) + '%';
    changeEl.style.color = isUp ? '#f6465d' : '#0ecb81';
    priceEl.style.color = isUp ? '#f6465d' : '#0ecb81';

    if (openEl) openEl.textContent = '(24h开 ' + (open24h || 0).toFixed(digs) + ')';
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
