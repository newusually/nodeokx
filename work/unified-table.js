/* unified-table.js —— 全品种统一数据表
 * 已组件化：样式/分页/中英对照/选项卡/盈利曲线全部调用共享组件 window.UI（ui-kit.js）。
 * 本文件只保留：数据模型 + 三类表的列定义 + 请求逻辑。
 */
(function (global) {
  'use strict';
  var KIND_META = {
    signal: { label: '买卖信号', cols: ['时间', '品种', '方向', '分时', '策略', '信号明细', '收盘价', '状态'] },
    trade:  { label: '交易记录', cols: ['时间', '品种', '方向', '分时', '策略', '交易明细', '金额($)', '盈亏', '状态'] },
    log:    { label: '运行日志', cols: ['时间', '来源', '级别', '内容', '状态'] }
  };
  var ST = {
    signal: { page: 1, pages: 1, total: 0, rows: null },
    trade:  { page: 1, pages: 1, total: 0, rows: null },
    log:    { page: 1, pages: 1, total: 0, rows: null }
  };
  var active = 'signal', host = null, timer = null, pcTimer = null;
  var U = global.UI, zh = function (s) { return U.i18n.text(s); };

  function fmtValue(v, kind) {
    var x = parseFloat(v);
    if (isNaN(x)) return '<span class="ui-dim">' + (v == null || v === '' ? '--' : v) + '</span>';
    if (kind === 'trade') return '<span class="' + (x > 0 ? 'ui-up' : (x < 0 ? 'ui-dn' : '')) + '">' + (x > 0 ? '+' : '') + x.toFixed(2) + '</span>';
    return x.toFixed(2);
  }
  function statusCell(kind, r) {
    var s = r.status || '';
    if (kind === 'trade') {
      var cls = s === '持仓中' ? 'ui-open' : (s === '已平' ? 'ui-dn' : '');
      return '<span class="' + cls + '">' + zh(s) + '</span>';
    }
    return zh(s);
  }
  function perCell(r) {
    var p = r.period || '';
    return p ? '<span class="' + (p === '5m' ? 'ui-up' : 'ui-dim') + '">' + p + '</span>' : '<span class="ui-dim">--</span>';
  }
  function stratCell(r) { return r.strategy ? '<span title="' + U.util.esc(r.strategy) + '">' + U.util.esc(r.strategy) + '</span>' : '<span class="ui-dim">--</span>'; }
  function symCell(r) {
    if (r.symbolKey) return '<a class="ui-sym" href="/?symbol=' + encodeURIComponent(r.symbolKey) + '" title="点击跳转 ' + U.util.esc(U.i18n.sym(r.symbol)) + ' 的K线页">' + U.util.esc(U.i18n.sym(r.symbol || r.symbolKey)) + '</a>';
    return '<span class="ui-sym" style="border-bottom:0;cursor:default">' + U.util.esc(U.i18n.sym(r.symbol)) + '</span>';
  }

  function toRows(kind, list) {
    return (list || []).map(function (r) {
      var sideCls = r.side === '买入' ? 'ui-up' : (r.side === '卖出' ? 'ui-dn' : 'ui-dim');
      if (kind === 'signal') return [
        { v: r.time }, { v: symCell(r) },
        { v: zh(r.side), c: sideCls }, { v: perCell(r) }, { v: stratCell(r) },
        { v: zh(r.detail || ''), t: zh(r.detail || '') }, { v: fmtValue(r.price, 'signal') }, { v: zh(r.status || '') }
      ];
      if (kind === 'trade') {
        var amt = (r.amount == null || r.amount === '' || isNaN(parseFloat(r.amount))) ? '<span class="ui-dim">--</span>' : parseFloat(r.amount).toFixed(2);
        return [
          { v: r.time }, { v: symCell(r) }, { v: zh(r.side), c: sideCls }, { v: perCell(r) }, { v: stratCell(r) },
          { v: zh(r.detail || ''), t: zh(r.detail || '') }, { v: amt }, { v: fmtValue(r.value, 'trade') }, { v: statusCell(kind, r) }
        ];
      }
      return [
        { v: r.time }, { v: r.source || '--' }, { v: zh(r.level || ''), c: /错误|ERROR/.test(zh(r.level || '')) ? 'ui-up' : '' },
        { v: zh(r.detail || ''), t: zh(r.detail || '') }, { v: statusCell(kind, r) }
      ];
    });
  }
  function colsOf(kind) {
    var w = {
      signal: ['10%', '11%', '6%', '6%', '10%', '31%', '12%', '14%'],
      trade:  ['10%', '10%', '6%', '6%', '9%', '27%', '10%', '10%', '12%'],
      log:    ['13%', '12%', '9%', '52%', '14%']
    }[kind];
    return KIND_META[kind].cols.map(function (t, i) { return { t: t, w: w[i] || '' }; });
  }
  function renderTable(kind) {
    var st = ST[kind];
    U.Table.render(document.getElementById('utBody'), {
      key: 'ut-' + kind,
      cols: colsOf(kind),
      rows: toRows(kind, st.rows),
      bar: '<span>全部品种统一显示 · 当前 <b id="utCount">' + st.total + '</b></span><span style="flex:1"></span><span>点品种名称可跳转该合约 K 线与数据页</span>',
      maxHeight: '420px'
    });
  }
  function load(kind, page) {
    var st = ST[kind]; st.page = page || 1;
    var url = '/api/unified?kind=' + kind + '&page=' + st.page + '&pageSize=10&period=' + (global.__currentPeriod || '15m') + '&_=' + Date.now();
    fetch(url, { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
      if (!j || !j.ok || kind !== active) return;
      st.rows = j.rows || []; st.total = j.total || 0; st.pages = j.pages || 1;
      renderTable(kind);
    }).catch(function () {});
  }
  function loadProfit() {
    fetch('/api/unified?kind=trade&all=1&period=' + (global.__currentPeriod || '15m') + '&_=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.json(); }).then(function (j) { if (j && j.ok) U.ProfitCurve.mount(document.getElementById('utProfit'), j.rows || []); })
      .catch(function () {});
  }
  function switchTab(kind) {
    active = kind;
    Array.prototype.forEach.call(host.querySelectorAll('.ui-tab'), function (b) { b.classList.toggle('on', b.getAttribute('data-k') === kind); });
    load(kind, ST[kind].page);
  }
  function mount(el, opt) {
    host = el; opt = opt || {};
    U.css(); U.i18n.init();
    host.innerHTML =
      '<div class="ui-wrap">' +
        '<div class="ui-tabs">' + U.tabs(Object.keys(KIND_META).map(function (k) { return { k: k, t: KIND_META[k].label }; }), active, 'data-k') + '</div>' +
        '<div id="utBody"><div class="ui-dim" style="padding:18px">加载中…</div></div>' +
        '<div class="ui-pc" id="utProfit"><div class="ui-dim" style="padding:10px;font-size:11px">盈利曲线加载中…</div></div>' +
      '</div>';
    U.bindTabs(host, '.ui-tab', function (b) { switchTab(b.getAttribute('data-k')); });
    load(active, 1); loadProfit();
    /* ★全局周期切换：点任意面板分时按钮后按新周期重载表格与盈利曲线 */
    if (!global.__utPeriodBound) {
      global.__utPeriodBound = true;
      global.addEventListener('periodchange', function () {
        if (!host) return;
        load(active, 1); loadProfit();
      });
    }
    var t = setInterval(function () { if (!document.hidden) load(active, ST[active].page); }, opt.interval || 15000);
    var p = setInterval(function () { if (!document.hidden) loadProfit(); }, 60000);
    host.__timers = [t, p];
  }
  global.UnifiedTable = { mount: mount };
})(window);
