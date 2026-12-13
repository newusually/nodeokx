/* ============================================================
 * analytics.js —— 盈亏与风险分析面板（组件化版）
 * 全部样式/中英对照/表格/分页/选项卡/KPI/图表/盈利曲线调用共享组件 window.UI。
 * 本文件只保留：数据加载 + 业务汇总 + 图文解读 + 组装挂载。
 * ============================================================ */
(function (global) {
  'use strict';
  var U = global.UI;
  var HOST = null, PER = '15m', timer = null;
  var D = { pos: [], trades: [], signals: [] };
  var UP = '#f6465d', DN = '#0ecb81';
  var u = U.util, zhSym = function (k) { return U.i18n.sym(k); }, zhText = U.i18n.text;
  function fnum(v) { return u.fnum(v); }
  function fx(v, d) { return u.fx(v, d); }
  function esc(s) { return u.esc(s); }

  /* ---------- 数据加载 ---------- */
  function api(url) { return fetch(url, { cache: 'no-store' }).then(function (r) { return r.json(); }); }
  function loadAll() {
    var per = PER;
    return Promise.all([
      api('/api/okx/positions?mode=sim'),   /* ★OKX 统一数据源（原券商体验金账户已废弃） */
      api('/api/unified?kind=trade&all=1&period=' + per + '&_=' + Date.now()),
      api('/api/unified?kind=signal&all=1&period=' + per + '&_=' + Date.now())
    ]).then(function (rs) {
      U.i18n.init();
      var p = rs[0], items = p.positions || p.items || p;
      if (items && !Array.isArray(items)) items = items.data || [];
      D.pos = items || [];
      D.trades = rs[1].rows || [];
      D.signals = (rs[2].rows || []).filter(function (s) { return !s.period || s.period === per; });
      render();
    }).catch(function (e) {
      if (HOST) HOST.innerHTML = '<div style="padding:14px;color:#f6465d">分析数据加载失败：' + esc(e.message) + '</div>';
    });
  }

  /* ---------- 汇总计算 ---------- */
  function summarize() {
    var posMargin = 0, posPl = 0, bySym = {};
    D.pos.forEach(function (p) {
      var m = fnum(p.margin), pl = fnum(p.profit), sym = p.symbolKey || p.symbol;
      posMargin += m; posPl += pl;
      var g = bySym[sym] || (bySym[sym] = { margin: 0, float: 0, realized: 0, n: 0, win: 0, loss: 0 });
      g.margin += m; g.float += pl; g.n++;
    });
    var realized = 0, wins = 0, losses = 0;
    D.trades.forEach(function (t) {
      var v = fnum(t.value), sym = t.symbolKey || t.symbol;
      if (t.status === '已平') {
        realized += v;
        if (v > 0) wins++; else if (v < 0) losses++;
      }
      var g = bySym[sym] || (bySym[sym] = { margin: 0, float: 0, realized: 0, n: 0, win: 0, loss: 0 });
      if (t.status === '已平') { g.realized += v; if (v > 0) g.win++; else if (v < 0) g.loss++; }
    });
    var sigBuy = D.signals.filter(function (s) { return s.isBuy || s.side === '买入'; }).length;
    return { posMargin: posMargin, posPl: posPl, realized: realized, wins: wins, losses: losses,
      bySym: bySym, sigBuy: sigBuy, total: posPl + realized };
  }

  /* ---------- 图文解读 ---------- */
  function noteSymbol(S) {
    var ks = Object.keys(S.bySym), best = null, worst = null;
    ks.forEach(function (k) {
      var v = S.bySym[k].realized + S.bySym[k].float;
      if (!best || v > best.v) best = { k: k, v: v };
      if (!worst || v < worst.v) worst = { k: k, v: v };
    });
    if (!best) return '暂无成交数据。';
    return '<b>解读：</b><span class="ui-up">' + esc(zhSym(best.k)) + '</span> 当前贡献最大 +' + fx(best.v, 2) + 'U；' +
      '<span class="ui-dn">' + esc(zhSym(worst.k)) + '</span> 拖累最大 ' + fx(worst.v, 2) + 'U。' +
      '盈利集中在少数品种，说明K线上应优先跟踪强势品种的买入时机，弱势品种的浮亏单避免盲目摊平。';
  }
  function noteMargin(S, mItems) {
    var top = mItems.slice(0, 3).reduce(function (a, x) { return a + x.v; }, 0);
    var conc = S.posMargin ? top / S.posMargin * 100 : 0;
    return '<b>风险：</b>占用保证金 $' + fx(S.posMargin, 1) + '，前3品种占 ' + fx(conc, 0) + '%' +
      (S.posMargin > 140 ? '，<span class="ui-up">已达高风险区</span>，新买入信号会继续推高占用，建议关注组均价止盈是否及时兑现。' : '，处于可控区间。');
  }
  /* ---------- 加仓 / 平仓 / 均价分析 ---------- */
  function addAnalyze() {
    var bySym = {};
    D.pos.forEach(function (p) {
      var k = p.symbolKey || p.symbol;
      var g = bySym[k] || (bySym[k] = { sym: k, n: 0, sum: 0, vol: 0, pl: 0, cur: 0, tp: 0, margin: 0 });
      g.n++; g.sum += fnum(p.openPrice) * fnum(p.volume); g.vol += fnum(p.volume);
      g.pl += fnum(p.profit); g.cur = fnum(p.currentPrice); g.tp = fnum(p.takeProfit);
      g.margin += fnum(p.margin);
    });
    var rows = Object.keys(bySym).map(function (k) {
      var g = bySym[k], avg = g.vol ? g.sum / g.vol : 0;
      return { sym: k, n: g.n, avg: avg, cur: g.cur, pl: g.pl, tp: g.tp, margin: g.margin,
        dev: avg ? (g.cur / avg - 1) * 100 : 0,
        gap: (g.tp && g.cur) ? (g.tp / g.cur - 1) * 100 : 0,
        state: g.n > 1 ? (g.cur >= g.tp && g.tp ? '到价待平' : '摊平中') : '首仓' };
    }).sort(function (a, b) { return b.n - a.n || Math.abs(b.pl) - Math.abs(a.pl); });
    var totalAdd = rows.reduce(function (a, r) { return a + Math.max(0, r.n - 1); }, 0);
    var multi = rows.filter(function (r) { return r.n > 1; });
    var nearTp = rows.filter(function (r) { return r.gap > 0 && r.gap < 0.4; });
    var totalMargin = rows.reduce(function (a, r) { return a + r.margin; }, 0);
    var note = '<b>机制：</b>当前 ' + rows.length + ' 个持仓品种、共发生 ' + totalAdd + ' 次加仓（' + multi.length + ' 个品种多笔持仓），' +
      '全部持仓合计占用保证金 <b>' + fx(totalMargin, 2) + ' USDT</b>。' +
      '马丁规则：组浮亏超过 10% 才允许加仓，单次加仓资金为首个仓位的 3 倍（首仓 0.1U → 加仓 0.3U），每组最多首仓+5次加仓。' +
      '<b>均价偏离</b>为负说明现价低于组均价（浮亏摊平中），为正说明已回到均价上方。' +
      (nearTp.length ? '<span class="ui-up">' + nearTp.length + ' 个品种接近组止盈线</span>；' : '');
    return { rows: rows, note: note, totalMargin: totalMargin };
  }

  /* ---------- 买入信号指标分析 ---------- */
  function signalAnalyze() {
    var n = D.signals.length, macdSum = 0, macdN = 0, closeSum = 0, closeN = 0;
    var buckets = { '极小(<0.0001)': 0, '小(0.0001-0.001)': 0, '中(0.001-0.01)': 0, '大(>=0.01)': 0 };
    var strategy = '6共振MACD';
    D.signals.forEach(function (s) {
      strategy = s.strategy || strategy;
      var m = /MACD柱=([+-]?[\d.]+)/.exec(s.detail || '');
      var v = m ? Math.abs(fnum(m[1])) : 0;
      if (m) { macdSum += fnum(m[1]); macdN++; }
      if (v < 0.0001) buckets['极小(<0.0001)']++;
      else if (v < 0.001) buckets['小(0.0001-0.001)']++;
      else if (v < 0.01) buckets['中(0.001-0.01)']++;
      else buckets['大(>=0.01)']++;
      if (s.price) { closeSum += fnum(s.price); closeN++; }
    });
    var afterPl = 0, symSig = {};
    D.signals.forEach(function (s) { symSig[s.symbolKey || s.symbol] = 1; });
    D.trades.forEach(function (t) { if (t.status === '已平' && symSig[t.symbolKey || t.symbol]) afterPl += fnum(t.value); });
    var hist = Object.keys(buckets).map(function (k) { return { k: k, v: buckets[k], c: '#5b8def' }; });
    var note = '<b>指标：</b>本周期共 ' + n + ' 个买入信号，全部由「' + esc(strategy) + '」六条件共振产生：' +
      'MACD柱前5根全负 + 本根首次翻红 + DIF&gt;DEA + 收盘&gt;EMA20 + EMA20上行 + RSI14∈[45,70] + 阳线。' +
      '柱高分布见上图——极小柱（贴近零轴翻红）占比高时，信号更敏感但也更容易假突破；' +
      '大柱翻红通常对应强反转，但入场价已偏离低点。' +
      '这些信号对应的已平仓单合计 <span class="' + (afterPl >= 0 ? 'ui-up' : 'ui-dn') + '">' + (afterPl > 0 ? '+' : '') + fx(afterPl, 2) + 'U</span>，' +
      '可结合下方K线对照判断买点质量。';
    return { n: n, avgMacd: macdN ? (macdSum / macdN).toPrecision(3) : '--', avgClose: closeN ? (closeSum / closeN).toPrecision(5) : '--',
      afterPl: afterPl, hist: hist, strategy: strategy, note: note };
  }

  /* ---------- 渲染主流程 ---------- */
  function render() {
    if (!HOST) return;
    U.css();
    var S = summarize();
    var ratio = S.posMargin > 0 ? (S.posMargin / 200 * 100) : 0;
    var html = '';

    html += '<div class="ui-bar" style="border-radius:5px 5px 0 0"><b style="color:#eaecef;font-size:13px">盈亏与风险分析</b>' +
      '<span>全品种 · ' + PER + ' · 实时行情 / 持仓 / 成交 / 信号对照</span><span style="flex:1"></span>' +
      '<span class="ui-tabs" style="border:1px solid #2a2e39;border-radius:5px;overflow:hidden">' +
        U.tabs([{ k: '1m', t: '1分钟' }, { k: '3m', t: '3分钟' }, { k: '5m', t: '5分钟' }, { k: '15m', t: '15分钟' }], PER, 'data-per') + '</span></div>';

    html += U.kpi([
      { k: '占用保证金', v: '$' + fx(S.posMargin, 1), s: '本金约200U · 占比 ' + fx(ratio, 0) + '%', c: S.posMargin > 140 ? UP : '#eaecef' },
      { k: '实时浮动盈亏', v: (S.posPl > 0 ? '+' : '') + fx(S.posPl, 2), s: D.pos.length + ' 笔持仓', c: u.col(S.posPl) },
      { v: (S.realized > 0 ? '+' : '') + fx(S.realized, 2), k: '已实现盈亏', s: '胜 ' + S.wins + ' / 负 ' + S.losses, c: u.col(S.realized) },
      { k: '累计总盈亏', v: (S.total > 0 ? '+' : '') + fx(S.total, 2), s: '浮动 + 已实现', c: u.col(S.total) },
      { k: '胜率', v: fx(S.wins + S.losses ? S.wins / (S.wins + S.losses) * 100 : 0, 1) + '%', s: S.wins + '胜 / ' + S.losses + '负', c: '#eaecef' },
      { k: ({'1m':'1分钟','3m':'3分钟','5m':'5分钟','15m':'15分钟'}[PER]||PER) + ' 买入信号', v: String(S.sigBuy), s: '本周期信号数', c: '#eaecef' }
    ]);

    html += '<div class="ui-grid">';

    /* 1. 各品种盈亏 */
    var symItems = Object.keys(S.bySym).map(function (k) { var g = S.bySym[k]; return { k: k, v: g.realized + g.float }; })
      .sort(function (a, b) { return b.v - a.v; }).slice(0, 16);
    html += U.card('各品种盈亏排行', '红=盈利 绿=亏损 · 已实现+浮动',
      U.Chart.hbars(symItems) + '<div class="ui-note">' + noteSymbol(S) + '</div>');

    /* 2. 保证金占用 */
    var mItems = Object.keys(S.bySym).map(function (k) { return { k: k, v: S.bySym[k].margin }; })
      .filter(function (x) { return x.v > 0; }).sort(function (a, b) { return b.v - a.v; }).slice(0, 14);
    html += U.card('保证金占用排行', '单位 U · 合计 $' + fx(S.posMargin, 1),
      U.Chart.hbars(mItems.map(function (x) { return { k: x.k, v: x.v, c: '#5b8def', txt: fx(x.v, 1) + ' (' + fx(S.posMargin ? x.v / S.posMargin * 100 : 0, 0) + '%)' }; })) +
      '<div class="ui-note">' + noteMargin(S, mItems) + '</div>');

    /* 6. 加仓/平仓/均价 —— 共享表格组件 + 分页 */
    var addStat = addAnalyze();
    var addRows = addStat.rows.map(function (r) {
      return [
        { v: U.Table.symLink(r.sym), t: r.sym + ' · ' + zhSym(r.sym) },
        { v: String(r.n) },
        { v: r.n > 1 ? '<span class="ui-up">' + (r.n - 1) + ' 次</span>' : '首仓' },
        { v: U.Table.num(r.margin, 2) },
        { v: U.Table.num(r.avg, 4) }, { v: U.Table.num(r.cur, 4) },
        { v: U.Table.num(r.dev, 2, r.dev > 0 ? 'ui-dn' : 'ui-up') + '<small>%</small>' },
        { v: r.tp ? U.Table.num(r.tp, 4) : '--' },
        { v: r.gap ? U.Table.num(r.gap, 2) + '<small>%</small>' : '--' },
        { v: U.Table.num(r.pl, 2, r.pl >= 0 ? 'ui-up' : 'ui-dn') },
        { v: r.state }
      ];
    });
    html += U.card('加仓 · 平仓 · 均价分析',
      '明细保证金 + 合计 ' + fx(addStat.totalMargin, 2) + ' U · 马丁：浮亏>10% 加仓 3 倍首仓 · 组均价止盈',
      '<div id="anAdd"></div><div class="ui-note">' + addStat.note + '</div>', 'ui-full');

    /* 6b. 全品种盈亏明细 —— 共享表格组件 + 分页 */
    var detailRows = Object.keys(S.bySym).map(function (k) {
      var g = S.bySym[k], sum = g.realized + g.float;
      return [
        { v: U.Table.symLink(k), t: k + ' · ' + zhSym(k) },
        { v: String(g.n) },
        { v: U.Table.num(g.margin, 1) },
        { v: U.Table.num(g.float, 2, g.float > 0 ? 'ui-up' : (g.float < 0 ? 'ui-dn' : '')) },
        { v: U.Table.num(g.realized, 2, g.realized > 0 ? 'ui-up' : (g.realized < 0 ? 'ui-dn' : '')) },
        { v: U.Table.num(sum, 2, sum > 0 ? 'ui-up' : (sum < 0 ? 'ui-dn' : '')) },
        { v: g.n > 1 ? '<span class="ui-up">加仓 ' + (g.n - 1) + ' 次</span>' : (g.n === 1 ? '单仓' : '<span class="ui-dim">无持仓</span>') }
      ];
    }).sort(function (a, b) { return fnum(String(b[6].v).replace(/[^\-\d.]/g, '')) - fnum(String(a[6].v).replace(/[^\-\d.]/g, '')); });
    html += U.card('全品种盈亏明细', 'OKX全品种 · 保证金 · 浮动 + 已实现 + 合计 · 共用组件 + 分页',
      '<div id="anDetail"></div>', 'ui-full');

    /* ★2026-12-12 用户指令：「买入信号指标分析」「买入/平仓时机对照」两个面板已删除 */

    html += '</div>';
    HOST.innerHTML = html;

    /* 用共享表格组件渲染两张表（分页交给组件统一处理） */
    U.Table.render(HOST.querySelector('#anAdd'), {
      key: 'an-add',
      cols: [['品种','12%'],['持仓笔数','8%'],['加仓次数','8%'],['占用保证金(U)','10%'],['组均价','10%'],['现价','10%'],['均价偏离','9%'],['组止盈线','10%'],['距止盈','8%'],['浮动盈亏','9%'],['状态','6%']]
        .map(function (x) { return { t: x[0], w: x[1] }; }),
      rows: addRows, maxHeight: '420px',
      bar: '<span>全部持仓品种 · 当前 <b>' + addRows.length + '</b> 个 · 组均价摊平机制</span><span style="flex:1"></span><span>点品种名跳转 K 线</span>'
    });
    U.Table.render(HOST.querySelector('#anDetail'), {
      key: 'an-detail',
      cols: [['品种','17%'],['持仓笔','11%'],['保证金(U)','14%'],['浮动盈亏(U)','15%'],['已实现(U)','14%'],['合计(U)','14%'],['状态','15%']]
        .map(function (x) { return { t: x[0], w: x[1] }; }),
      rows: detailRows, maxHeight: '420px',
      bar: '<span>全品种盈亏明细 · 共 <b>' + detailRows.length + '</b> 个品种 · 红盈绿亏</span><span style="flex:1"></span>'
    });

    /* 周期选项卡（共享组件） */
    U.bindTabs(HOST, '.ui-tab[data-per]', function (b) {
      var p = b.getAttribute('data-per');
      if (p === PER) return;
      /* 统一由主K线按钮触发全局 periodchange，再由监听器刷新本面板，避免双重加载 */
      var main = document.querySelector('#periodSeg .periodBtn[data-period="' + p + '"]');
      if (main) main.click(); else { PER = p; loadAll(); }
    });
    /* ★2026-12-12：品种K线对照(#anSymPick/#anKline)随「买入/平仓时机对照」面板一并删除 */
  }

  /* ---------- 挂载 ---------- */
  function mount() {
    U.css();
    HOST = document.getElementById('analytics');
    if (!HOST) {
      HOST = document.createElement('div'); HOST.id = 'analytics';
      var base = document.getElementById('unifiedHostMain');
      if (base && base.parentNode) base.parentNode.insertBefore(HOST, base.nextSibling);
      else document.body.appendChild(HOST);
    }
    var perBtn = document.querySelector('#periodSeg .periodBtn.active');
    PER = (global.__currentPeriod) || (perBtn ? perBtn.getAttribute('data-period') : '15m');
    loadAll();
    if (timer) clearInterval(timer);
    timer = setInterval(function () { if (!document.hidden) loadAll(); }, 30000);
    /* ★监听全局周期切换：主K线/任意面板分时按钮点击后同步刷新本分析面板 */
    if (!global.__anPeriodBound) {
      global.__anPeriodBound = true;
      global.addEventListener('periodchange', function (e) {
        var np = e && e.detail;
        if (np && np !== PER) { PER = np; if (HOST) loadAll(); }
      });
    }
  }
  global.Analytics = { mount: mount };
})(window);
