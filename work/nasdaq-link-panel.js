/**
 * nasdaq-link-panel.js —— 纳指联动预判面板（放在页面最下面）
 * 数据源: /api/nasdaq/*  (券商TECH100 + OKX QQQ/US100 一年数据)
 * 内容: 联动统计 / 三线曲线(K线转曲线) / Z-score预判 / 多空双向网格回测 / 信号表
 */
(function () {
  'use strict';
  var HOST_ID = 'nasdaqLinkHost';
  var C = {
    bg: '#131722', panel: '#1a1e28', border: '#2e3340',
    txt: '#d7dce3', dim: '#848e9c',
    up: '#f6465d',   // 中国习惯: 涨=红
    down: '#0ecb81', // 跌=绿
    tech: '#f0b90b', qqq: '#4a9eff', us100: '#b57bff',
    grid: 'rgba(255,255,255,.06)'
  };
  function el(id) { return document.getElementById(id); }
  var _kl = { period: 'M15', th: 0.20, chart: null, bars: [], marks: [], loadedKey: '' };
  function fmt(n, d) { return (n == null || !isFinite(n)) ? '--' : (+n).toFixed(d == null ? 2 : d); }
  function sgn(n, d) { return (n > 0 ? '+' : '') + fmt(n, d); }
  function cls(n) { return n > 0 ? 'nl-up' : (n < 0 ? 'nl-dn' : ''); }
  function ymd(ts) { var d = new Date(ts), p = function(n){return String(n).padStart(2,'0')}; return d.getUTCFullYear()+'-'+p(d.getUTCMonth()+1)+'-'+p(d.getUTCDate()); }
  function ymdhm(ts) { var d = new Date(ts), p = function(n){return String(n).padStart(2,'0')}; return p(d.getUTCMonth()+1)+'-'+p(d.getUTCDate())+' '+p(d.getUTCHours())+':'+p(d.getUTCMinutes()); }

  function mount() {
    if (el(HOST_ID)) return;
    var host = el('aiPanelsHost') || document.body;
    var box = document.createElement('div');
    box.id = HOST_ID;
    box.style.cssText = 'margin:10px 12px 24px;border:1px solid ' + C.border + ';border-radius:9px;background:' + C.panel + ';overflow:hidden';
    box.innerHTML =
      '<div style="display:flex;align-items:center;gap:10px;padding:9px 13px;background:linear-gradient(90deg,#0d2b4a,#1a1e28);border-bottom:1px solid ' + C.border + '">' +
        '<b style="font-size:13px;color:#7fc4ff;letter-spacing:1px">🔗 纳指联动预判 · 一年分时</b>' +
        '<span style="font-size:10px;color:' + C.dim + '">券商同源 TECH100(纳指100) × SP500(标普) × DJ30(道指) · K线转曲线 · 多空双向马丁网格 · 领先滞后预判暴涨</span>' +
        '<span id="nlUpdate" style="margin-left:auto;font-size:9px;color:' + C.dim + '"></span>' +
      '</div>' +
      '<div id="nlStats" style="display:flex;flex-wrap:wrap;gap:8px;padding:9px 12px;border-bottom:1px solid ' + C.border + '"></div>' +
      '<div style="padding:8px 12px">' +
        '<div style="font-size:11px;color:#9aa6b8;margin-bottom:5px;font-weight:700">① 三线联动曲线（归一化 · 一年）</div>' +
        '<div id="nlCurve" style="background:' + C.bg + ';border:1px solid ' + C.border + ';border-radius:6px;min-height:250px"></div>' +
      '</div>' +
      '<div style="padding:8px 12px">' +
        '<div style="font-size:11px;color:#9aa6b8;margin-bottom:5px;font-weight:700">② 价差 Z-score + 预判信号（红=预测涨 / 绿=预测跌）</div>' +
        '<div id="nlZ" style="background:' + C.bg + ';border:1px solid ' + C.border + ';border-radius:6px;min-height:160px"></div>' +
      '</div>' +
      '<div style="padding:8px 12px">' +
        '<div style="font-size:11px;color:#9aa6b8;margin-bottom:5px;font-weight:700">③ 多空双向马丁网格回测（止盈10点 · 浮亏10点加仓 · 5层上限）</div>' +
        '<div id="nlBt" style="background:' + C.bg + ';border:1px solid ' + C.border + ';border-radius:6px;min-height:210px"></div>' +
      '</div>' +
      '<div style="padding:8px 12px">' +
        '<div style="display:flex;align-items:center;gap:8px;margin-bottom:5px"><span style="font-size:11px;color:#9aa6b8;font-weight:700">④ 多空月度盈亏（0.1手 · 市值重估）</span><span id="nlMonthStat" style="font-size:10px;color:' + C.dim + '"></span></div>' +
        '<div id="nlMonth" style="background:' + C.bg + ';border:1px solid ' + C.border + ';border-radius:6px;min-height:120px"></div>' +
      '</div>' +
      '<div style="padding:8px 12px">' +
        '<div style="display:flex;align-items:center;gap:8px;margin-bottom:5px;flex-wrap:wrap">' +
          '<span style="font-size:11px;color:#9aa6b8;font-weight:700">⑤ 暴涨预判信号（最近）</span><span id="nlSigStat" style="font-size:10px;color:' + C.dim + '"></span></div>' +
        '<div style="max-height:230px;overflow:auto;border:1px solid ' + C.border + ';border-radius:6px">' +
          '<table style="width:100%;border-collapse:collapse;font-size:10px;font-variant-numeric:tabular-nums">' +
            '<thead style="position:sticky;top:0;background:#1f2430;color:#9aa6b8;z-index:2">' +
            '<tr><th style="padding:5px">时间(UTC)</th><th>标的</th><th>方向</th><th>价格</th><th>置信度</th><th>命中</th><th>暴涨</th><th style="text-align:left">预判依据</th></tr></thead>' +
            '<tbody id="nlSigBody"><tr><td colspan="8" style="text-align:center;color:' + C.dim + ';padding:10px">加载中…</td></tr></tbody>' +
          '</table>' +
        '</div>' +
      '</div>' +
      /* ===== ⑥ 纳斯达克期货 TECH100 K线图（复制主页K线组件全部功能） ===== */
      '<div style="padding:8px 12px;border-top:1px solid ' + C.border + '">' +
        '<div style="display:flex;align-items:center;gap:8px;margin-bottom:5px;flex-wrap:wrap">' +
          '<span style="font-size:11px;color:#9aa6b8;font-weight:700">⑥ 纳斯达克期货 K线 · TECH100（券商直连 · 暴涨概率&gt;20%标注）</span>' +
          '<span id="nlKlineStat" style="font-size:10px;color:' + C.dim + '"></span>' +
          '<span style="display:inline-flex;gap:2px;background:#0b0e15;border:1px solid ' + C.border + ';border-radius:6px;padding:2px;margin-left:6px">' +
            '<button class="nlKTh active" data-th="0.20" style="background:#5c2b8e;color:#d9b3ff;border:0;border-radius:4px;padding:2px 7px;font-size:9px;cursor:pointer">20%</button>' +
            '<button class="nlKTh" data-th="0.30" style="background:transparent;color:' + C.dim + ';border:0;border-radius:4px;padding:2px 7px;font-size:9px;cursor:pointer">30%</button>' +
            '<button class="nlKTh" data-th="0.40" style="background:transparent;color:' + C.dim + ';border:0;border-radius:4px;padding:2px 7px;font-size:9px;cursor:pointer">40%</button>' +
          '</span>' +
          '<span style="margin-left:auto;display:inline-flex;gap:2px;background:#0b0e15;border:1px solid ' + C.border + ';border-radius:6px;padding:2px">' +
            '<button class="nlKPer active" data-p="M15" style="background:#1d4a7a;color:#8fd0ff;border:0;border-radius:4px;padding:2px 9px;font-size:10px;cursor:pointer">15分钟</button>' +
            '<button class="nlKPer" data-p="M5" style="background:transparent;color:' + C.dim + ';border:0;border-radius:4px;padding:2px 9px;font-size:10px;cursor:pointer">5分钟</button>' +
          '</span>' +
        '</div>' +
        '<div style="font-size:9px;color:' + C.dim + ';margin-bottom:4px">左移加载历史 · 滚轮缩放 · 双击回最新 · 拖动平移 · 🚀=暴涨概率&gt;20%（火箭下方数字为概率，红=命中暴涨/灰=未命中）</div>' +
        '<div id="nlKlineHost" style="background:' + C.bg + ';border:1px solid ' + C.border + ';border-radius:6px;min-height:620px"></div>' +
      '</div>';
    if (host && host.parentNode) host.parentNode.insertBefore(box, host.nextSibling);
    else if (host) host.appendChild(box);
    else document.body.appendChild(box);

    loadAll();
    setInterval(loadAll, 60000);
  }

  function getJSON(url) { return fetch(url, { cache: 'no-store' }).then(function (r) { return r.json(); }); }

  function loadAll() {
    Promise.all([
      getJSON('/api/nasdaq/stats'),
      getJSON('/api/nasdaq/curve'),
      getJSON('/api/nasdaq/backtest'),
      getJSON('/api/nasdaq/signals?limit=300'),
      getJSON('/api/nasdaq/monthly')
    ]).then(function (a) {
      renderStats(a[0]);
      renderCurve(a[1] && a[1].rows || []);
      renderZ(a[1] && a[1].rows || []);
      renderBt(a[2] && a[2].rows || []);
      renderSignals(a[3] && a[3].rows || []);
      renderMonthly(a[4]);
    }).catch(function (e) {
      var s = el('nlStats');
      if (s) s.innerHTML = '<span style="color:' + C.dim + ';font-size:10px">数据未就绪：' + e.message + '</span>';
    });
    loadKline();
    bindPeriodBtns();
  }

  function bindPeriodBtns() {
    if (window.__nlKPerBound) return;
    window.__nlKPerBound = true;
    document.addEventListener('click', function (e) {
      var b = e.target && e.target.closest && e.target.closest('.nlKPer, .nlKTh');
      if (!b) return;
      if (b.classList.contains('nlKPer')) {
        var p = b.getAttribute('data-p');
        if (!p || p === _kl.period) return;
        _kl.period = p;
        var btns = document.querySelectorAll('.nlKPer');
        for (var i = 0; i < btns.length; i++) {
          var on = btns[i].getAttribute('data-p') === p;
          btns[i].className = 'nlKPer' + (on ? ' active' : '');
          btns[i].style.background = on ? '#1d4a7a' : 'transparent';
          btns[i].style.color = on ? '#8fd0ff' : C.dim;
        }
      } else {
        var th = +b.getAttribute('data-th');
        if (!th || th === _kl.th) return;
        _kl.th = th;
        var tbs = document.querySelectorAll('.nlKTh');
        for (var k = 0; k < tbs.length; k++) {
          var on2 = +tbs[k].getAttribute('data-th') === th;
          tbs[k].className = 'nlKTh' + (on2 ? ' active' : '');
          tbs[k].style.background = on2 ? '#5c2b8e' : 'transparent';
          tbs[k].style.color = on2 ? '#d9b3ff' : C.dim;
        }
      }
      loadKline(true);
    });
  }

  function loadKline(force) {
    var host = el('nlKlineHost'); if (!host) return;
    var key = _kl.period;
    if (!force && _kl.loadedKey === key && _kl.chart) return;
    Promise.all([
      getJSON('/api/nasdaq/kline?period=' + key + '&limit=50000'),
      getJSON('/api/nasdaq/surge?period=' + key + '&th=' + _kl.th)
    ]).then(function (a) {
      _kl.bars = (a[0] && a[0].rows || []).map(function (r) {
        return { t: +r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +r.v || 0 };
      });
      _kl.marks = (a[1] && a[1].marks || []);
      var st = a[1] && a[1].stats || {};
      var stat = el('nlKlineStat');
      if (stat) stat.textContent = _kl.bars.length + '根K线 · 概率>20% 共 ' + (st.o20 || _kl.marks.length) + '处 · 标记命中 ' +
        (st.hit20 != null && st.o20 ? (st.hit20 / st.o20 * 100).toFixed(1) + '%' : '--') + ' · 基准 ' + (st.avgp ? (st.avgp * 100).toFixed(1) + '%' : '--');
      host.innerHTML = ''; // 防叠加: 切周期先清空旧画布
      if (!_kl.bars.length) { host.innerHTML = '<div style="padding:20px;color:' + C.dim + '">K线数据未就绪</div>'; return; }
      _kl.chart = window.KChart.create(host, {
        bars: _kl.bars,
        defVis: 90,
        height: 600,
        stateKey: 'nl-tech100-' + key,
        rightPad: 0,
        label: ' TECH100 纳指期货',
        draw: function () {
          return {
            height: 600,
            barsNormalized: true,
            moreEof: true,
            maxBars: 50000,
            /* ★复用独立组件 surge-mark.js：marks→KChart（🚀火箭+百分比） */
            marks: (window.SurgeMark ? SurgeMark.toKChart(_kl.marks, _kl.bars, function (b) { return b.t; })
                                    : _kl.marks.map(function (m) {
                                        return { t: +m.t, dir: 1, buyLabel: Math.round((m.prob || 0) * 100) + '%' + (m.hit ? '🚀' : '') };
                                      }))
          };
        }
      });
      _kl.loadedKey = key;
      if (_kl.chart && _kl.chart._draw) _kl.chart._draw();
    }).catch(function (e) {
      host.innerHTML = '<div style="padding:20px;color:' + C.dim + '">K线加载失败: ' + e.message + '</div>';
    });
  }

  function renderStats(j) {
    var s = el('nlStats'), st = j && j.stats || {};
    if (!s) return;
    function card(label, val, color) {
      return '<div style="flex:1;min-width:130px;padding:7px 10px;background:' + C.bg + ';border:1px solid ' + C.border + ';border-radius:6px">' +
        '<div style="font-size:9px;color:' + C.dim + '">' + label + '</div>' +
        '<div style="font-size:15px;font-weight:800;color:' + (color || '#eaecef') + '">' + val + '</div></div>';
    }
    var llSp = {}, llNv = {};
    try { llSp = JSON.parse(st.leadlag_SP500 || '{}'); } catch (e) {}
    try { llNv = JSON.parse(st.leadlag_DJ30 || '{}'); } catch (e) {}
    s.innerHTML =
      card('纳指~标普 相关', fmt(st.corr_SP500, 4), '#7fc4ff') +
      card('纳指~道指 相关', fmt(st.corr_DJ30, 4), '#7fc4ff') +
      card('标普领先纳指', (llSp.lag != null ? llSp.lag + '根 (' + llSp.corr + ')' : '--'), '#f0b90b') +
      card('道指领先纳指', (llNv.lag != null ? llNv.lag + '根 (' + llNv.corr + ')' : '--'), '#f0b90b') +
      card('预判命中率', (st.hitRate != null ? st.hitRate + '%' : '--'), '#f0b90b') +
      card('暴涨命中', (st.surgeCount != null ? st.surgeCount + '次' : '--'), C.up) +
      card('多空网格总盈亏', (st.gridTotal != null ? sgn(+st.gridTotal, 1) + '点' : '--'), (+st.gridTotal >= 0 ? C.up : C.down)) +
      card('多头 / 空头', (st.gridLongPnl != null ? sgn(+st.gridLongPnl, 1) + ' / ' + sgn(+st.gridShortPnl, 1) : '--'), '#eaecef');
    var u = el('nlUpdate');
    if (u) u.textContent = '更新 ' + ymdhm(+st.updatedAt || Date.now()) + ' UTC';
  }

  /* ---------- 通用SVG折线 ---------- */
  function lineChart(box, series, opts) {
    opts = opts || {};
    var W = Math.max(700, Math.min(1680, box.clientWidth || 1000)), H = opts.h || 240;
    var PL = 52, PR = 56, PT = 12, PB = 26, iw = W - PL - PR, ih = H - PT - PB;
    var all = [], tmin = Infinity, tmax = -Infinity;
    series.forEach(function (s) {
      s.pts.forEach(function (p) { all.push(p.v); if (p.t < tmin) tmin = p.t; if (p.t > tmax) tmax = p.t; });
    });
    if (!all.length) { box.innerHTML = '<div style="padding:20px;color:' + C.dim + '">无数据</div>'; return; }
    var vmin = Math.min.apply(null, all), vmax = Math.max.apply(null, all);
    if (vmin === vmax) { vmin -= 1; vmax += 1; }
    var pad = (vmax - vmin) * 0.06; vmin -= pad; vmax += pad;
    function X(t) { return PL + (tmax === tmin ? iw / 2 : (t - tmin) / (tmax - tmin) * iw); }
    function Y(v) { return PT + ih - (v - vmin) / (vmax - vmin) * ih; }
    var svg = '<svg width="100%" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" style="display:block">';
    // 网格
    for (var gi = 0; gi <= 4; gi++) {
      var gy = PT + gi * ih / 4, gv = vmax - gi * (vmax - vmin) / 4;
      svg += '<line x1="' + PL + '" y1="' + gy + '" x2="' + (W - PR) + '" y2="' + gy + '" stroke="' + C.grid + '"/>';
      svg += '<text x="' + (PL - 5) + '" y="' + (gy + 3) + '" text-anchor="end" font-size="9" fill="' + C.dim + '">' + fmt(gv, opts.dec == null ? 1 : opts.dec) + '</text>';
    }
    // 时间刻度
    for (var ti = 0; ti <= 4; ti++) {
      var tt = tmin + (tmax - tmin) * ti / 4, tx = X(tt);
      svg += '<line x1="' + tx + '" y1="' + PT + '" x2="' + tx + '" y2="' + (PT + ih) + '" stroke="' + C.grid + '"/>';
      svg += '<text x="' + tx + '" y="' + (H - 7) + '" text-anchor="middle" font-size="9" fill="' + C.dim + '">' + ymd(tt) + '</text>';
    }
    // 零轴
    if (opts.zero !== undefined && opts.zero >= vmin && opts.zero <= vmax) {
      var zy = Y(opts.zero);
      svg += '<line x1="' + PL + '" y1="' + zy + '" x2="' + (W - PR) + '" y2="' + zy + '" stroke="#6b7280" stroke-dasharray="4 3"/>';
    }
    // 曲线
    series.forEach(function (s, si) {
      var d = '';
      s.pts.forEach(function (p, i) { d += (i ? 'L' : 'M') + X(p.t).toFixed(1) + ',' + Y(p.v).toFixed(1) + ' '; });
      svg += '<path d="' + d + '" fill="none" stroke="' + s.color + '" stroke-width="' + (s.width || 1.4) + '" opacity="' + (s.opacity || 1) + '"/>';
      if (s.dots) {
        s.pts.forEach(function (p) {
          svg += '<circle cx="' + X(p.t).toFixed(1) + '" cy="' + Y(p.v).toFixed(1) + '" r="2.6" fill="' + (p.v > 0 ? C.up : C.down) + '"/>';
        });
      }
    });
    // 图例
    var lg = '';
    series.forEach(function (s, i) {
      var x = PL + i * 130;
      lg += '<rect x="' + x + '" y="' + (PT + 2) + '" width="10" height="3" fill="' + s.color + '"/>' +
            '<text x="' + (x + 14) + '" y="' + (PT + 6) + '" font-size="9" fill="' + s.color + '">' + s.name + '</text>';
    });
    svg += lg + '</svg>';
    box.innerHTML = svg;
  }

  function renderCurve(rows) {
    var box = el('nlCurve'); if (!box) return;
    if (!rows.length) { box.innerHTML = '<div style="padding:20px;color:' + C.dim + '">联动曲线未生成，请先运行分析引擎</div>'; return; }
    // 归一化: 以一年首值为基准取百分比
    var base = {};
    ['tech100', 'sp500', 'dj30'].forEach(function (k) {
      var f = rows.find(function (r) { return r[k] > 0; });
      base[k] = f ? f[k] : 0;
    });
    var step = Math.max(1, Math.floor(rows.length / 1500));
    var seriesMap = { tech100: [], sp500: [], dj30: [] };
    for (var i = 0; i < rows.length; i += step) {
      var r = rows[i];
      Object.keys(seriesMap).forEach(function (k) {
        if (r[k] > 0 && base[k]) seriesMap[k].push({ t: r.ts, v: (r[k] / base[k] - 1) * 100 });
      });
    }
    lineChart(box, [
      { name: 'TECH100 纳指100', color: C.tech, pts: seriesMap.tech100, width: 1.8 },
      { name: 'SP500 标普', color: C.us100, pts: seriesMap.sp500, width: 1.3 },
      { name: 'DJ30 道指', color: C.qqq, pts: seriesMap.dj30, width: 1.2 }
    ], { h: 250, dec: 1, zero: 0 });
  }

  function renderZ(rows) {
    var box = el('nlZ'); if (!box) return;
    if (!rows.length) return;
    var step = Math.max(1, Math.floor(rows.length / 1500));
    var zPts = [], sigPts = [];
    for (var i = 0; i < rows.length; i += step) {
      var r = rows[i];
      zPts.push({ t: r.ts, v: r.zscore_sp || 0 });
      if (r.signal) sigPts.push({ t: r.ts, v: r.signal > 0 ? 2.4 : -2.4 });
    }
    lineChart(box, [
      { name: '价差Z-score', color: '#7fc4ff', pts: zPts, width: 1.3 },
      { name: '预判信号', color: '#f0b90b', pts: sigPts, width: 1, dots: true }
    ], { h: 160, dec: 1, zero: 0 });
  }

  function renderBt(rows) {
    var box = el('nlBt'); if (!box) return;
    if (!rows.length) { box.innerHTML = '<div style="padding:20px;color:' + C.dim + '">回测数据未生成</div>'; return; }
    var step = Math.max(1, Math.floor(rows.length / 1500));
    var eq = [], lq = [], sq = [];
    for (var i = 0; i < rows.length; i += step) {
      var r = rows[i];
      eq.push({ t: r.ts, v: r.equity });
      lq.push({ t: r.ts, v: r.longEquity });
      sq.push({ t: r.ts, v: r.shortEquity });
    }
    lineChart(box, [
      { name: '总权益', color: '#f0b90b', pts: eq, width: 1.8 },
      { name: '多头已实现', color: C.up, pts: lq, width: 1.2 },
      { name: '空头已实现', color: C.down, pts: sq, width: 1.2 }
    ], { h: 210, dec: 0, zero: 0 });
  }

  function renderMonthly(j) {
    var box = el('nlMonth'), stat = el('nlMonthStat'); if (!box) return;
    var rows = j && j.rows || [], params = j && j.params || [];
    if (!rows.length) { box.innerHTML = '<div style="padding:20px;color:' + C.dim + '">月度数据未生成</div>'; return; }
    var pos = rows.filter(function (r) { return r.total > 0; }).length;
    if (stat) stat.textContent = '正收益 ' + pos + '/' + rows.length + ' 月 · 多头累计 ' + fmt(rows.reduce(function(a,r){return a+r.longPnl;},0),0) + '点 · 空头累计 ' + fmt(rows.reduce(function(a,r){return a+r.shortPnl;},0),0) + '点';
    // 柱状图: 每月多/空双柱
    var W = Math.max(700, Math.min(1680, box.clientWidth || 1000)), H = 150, PL = 46, PR = 10, PT = 12, PB = 26;
    var iw = W - PL - PR, ih = H - PT - PB;
    var maxV = 0;
    rows.forEach(function (r) { maxV = Math.max(maxV, Math.abs(r.longPnl), Math.abs(r.shortPnl)); });
    maxV = maxV || 1;
    function Y(v) { return PT + ih/2 - (v/maxV) * (ih/2); }
    var svg = '<svg width="100%" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">';
    svg += '<line x1="' + PL + '" y1="' + Y(0) + '" x2="' + (W-PR) + '" y2="' + Y(0) + '" stroke="#6b7280"/>';
    var bw = iw / rows.length, barW = Math.max(3, bw/3);
    rows.forEach(function (r, i) {
      var x = PL + i*bw + bw/2;
      var yl = Y(r.longPnl), ys = Y(r.shortPnl);
      svg += '<rect x="' + (x-barW-1) + '" y="' + Math.min(yl,Y(0)) + '" width="' + barW + '" height="' + Math.max(1,Math.abs(yl-Y(0))) + '" fill="' + C.up + '" opacity="0.9"><title>' + r.ym + ' 多头 ' + fmt(r.longPnl,0) + '</title></rect>';
      svg += '<rect x="' + (x+1) + '" y="' + Math.min(ys,Y(0)) + '" width="' + barW + '" height="' + Math.max(1,Math.abs(ys-Y(0))) + '" fill="' + C.down + '" opacity="0.9"><title>' + r.ym + ' 空头 ' + fmt(r.shortPnl,0) + '</title></rect>';
      svg += '<text x="' + x + '" y="' + (H-7) + '" text-anchor="middle" font-size="8" fill="' + C.dim + '">' + r.ym.slice(2) + '</text>';
    });
    svg += '<text x="' + (PL-4) + '" y="' + (PT+8) + '" text-anchor="end" font-size="8" fill="' + C.dim + '">+' + maxV.toFixed(0) + '</text>';
    svg += '<text x="' + (PL-4) + '" y="' + (PT+ih) + '" text-anchor="end" font-size="8" fill="' + C.dim + '">-' + maxV.toFixed(0) + '</text>';
    svg += '</svg>';
    // 参数对比表
    var phtml = '';
    if (params.length) {
      phtml = '<div style="margin-top:8px;font-size:9px;color:' + C.dim + ';line-height:1.8">参数对比（止盈/加仓间隔/层数）: ' +
        params.filter(function(p){return p.k.indexOf('TP')===0;}).map(function (p) {
          var v = JSON.parse(p.v);
          return '<span style="display:inline-block;margin:1px 6px;padding:1px 5px;background:' + C.bg + ';border-radius:3px">' + p.k + ' → 正' + v.posMonths + '月/双赚' + v.bothMonths + '月/' + v.total + '点</span>';
        }).join('') + '</div>';
    }
    box.innerHTML = svg + phtml;
  }

  function renderSignals(rows) {
    var body = el('nlSigBody'), stat = el('nlSigStat'); if (!body) return;
    if (stat) {
      var buy = rows.filter(function (r) { return r.side === '买入'; }).length;
      var sell = rows.filter(function (r) { return r.side === '卖出'; }).length;
      var hit = rows.filter(function (r) { return r.hit === 1; }).length;
      var known = rows.filter(function (r) { return r.hit != null; }).length;
      var surge = rows.filter(function (r) { return r.surge === 1; }).length;
      stat.textContent = '共 ' + rows.length + ' 条 · 买' + buy + ' 卖' + sell + ' · 命中 ' + hit + '/' + known + (known ? ' (' + (hit / known * 100).toFixed(1) + '%)' : '') + ' · 🚀暴涨 ' + surge;
    }
    body.innerHTML = rows.length ? rows.slice(0, 200).map(function (r) {
      return '<tr style="border-bottom:1px solid ' + C.border + '">' +
        '<td style="padding:4px;color:' + C.dim + '">' + ymdhm(r.ts) + '</td>' +
        '<td>' + (r.symbol || '--') + '</td>' +
        '<td class="' + (r.side === '买入' ? 'nl-up' : 'nl-dn') + '" style="font-weight:700">' + r.side + '</td>' +
        '<td>' + fmt(r.price, 2) + '</td>' +
        '<td>' + fmt(r.conf, 2) + '</td>' +
        '<td>' + (r.hit == null ? '--' : (r.hit ? '✅' : '❌')) + '</td>' +
        '<td>' + (r.surge ? '<span style="color:' + C.up + ';font-weight:800">🚀暴涨</span>' : '--') + '</td>' +
        '<td style="text-align:left;color:' + C.dim + '">' + (r.reason || '') + '</td>' +
        '</tr>';
    }).join('') : '<tr><td colspan="8" style="text-align:center;color:' + C.dim + ';padding:10px">暂无信号</td></tr>';
  }

  // 注入样式
  var st = document.createElement('style');
  st.textContent = '.nl-up{color:' + C.up + '!important}.nl-dn{color:' + C.down + '!important}';
  document.head.appendChild(st);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
