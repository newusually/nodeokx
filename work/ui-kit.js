/* ============================================================================
 * ui-kit.js —— 全站共享组件库（唯一入口 window.UI）
 * 组件：i18n 中英对照 / Table 漂亮表格+分页 / Tabs 选项卡 /
 *       Category 分类 / KPI 卡片 / Charts 图表 / ProfitCurve 盈利曲线
 * 所有表格与分析页面统一调用本文件，样式与行为只维护这一份。
 * 颜色遵循中国习惯：盈利红、亏损绿。
 * ========================================================================== */
(function (global) {
  'use strict';

  var UI = {};
  var UP = '#f6465d', DN = '#0ecb81', DIM = '#848e9c', GRID = '#2a2e39';

  /* ======================= 1. i18n 中英对照（共享） ======================= */
  var i18n = (function () {
    /* 静态兜底：代码 -> 中文名。运行时会被 /api/symbols 的 name 覆盖补全 */
    var CODE = {
      'QQQ-USDT-SWAP': '纳斯达克100', 'SPX-USDT-SWAP': '标普500', 'CL-USDT-SWAP': '美国原油',
      'BZ-USDT-SWAP': '布伦特原油', 'XAU-USDT-SWAP': '伦敦金', 'XAG-USDT-SWAP': '伦敦银',
      'NG-USDT-SWAP': '天然气', 'XCU-USDT-SWAP': '铜', 'XPT-USDT-SWAP': '铂金', 'XPD-USDT-SWAP': '钯金',
      'JP225-USDT-SWAP': '日经225', 'COPPER_2': '铜', 'TECH100': '纳斯达克100指数', 'SP500': '标普500指数',
      'USOil': '美国原油', 'UKOil': '布伦特原油', 'XAUUSD': '黄金', 'XAGUSD': '白银',
      'NGAS': '天然气', 'LLG': '伦敦金', 'LLS': '伦敦银', 'JPN225': '日经225指数', 'PAD': '钯金', 'PLT': '铂金'
    };
    var NAMES = {}, CATS = {}, loaded = null;
    /* 术语翻译规则（日志/状态/明细里的英文） */
    var RULES = [
      [/\bINFO\b/gi, '信息'], [/\bWARN\b/gi, '警告'], [/\bERROR\b/gi, '错误'], [/\bBUY\b/gi, '买入'], [/\bSELL\b/gi, '卖出'],
      [/max_positions/g, '已达最大持仓数上限'], [/autotrade_disabled/g, '该品种自动交易未启用'],
      [/trader_unavailable/g, '交易模块未加载'], [/rule_rejected/g, '规则复验不通过'],
      [/throttled/g, '下单冷却间隔未到'], [/cooldown/g, '冷却中'],
      [/TAKE_PROFIT/g, '止盈平仓'], [/STOP_LOSS/g, '止损平仓'], [/MARKET/g, '市价'], [/MANUAL/g, '手动'],
      [/SERVER_TP/g, '服务端止盈'], [/MARGIN_CALL/g, '强制平仓'], [/PENDING/g, '挂单'], [/CANCELLED/g, '已撤销'],
      [/REJECTED/g, '已拒绝'], [/EXPIRED/g, '已过期'], [/\bOPEN\b/g, '持仓中'], [/\bCLOSED\b/g, '已平仓'],
      [/signal_ts/g, '信号时间戳'], [/notifiedAt/g, '通知时间'], [/signalType/g, '信号类型'],
      ['skipped', '跳过原因'], ['rejected', '券商拒绝'], ['error', '错误'], ['result', '结果']
    ];
    function text(s) {
      if (s == null || s === '') return '';
      var t = String(s);
      for (var i = 0; i < RULES.length; i++) {
        var r = RULES[i][0];
        t = typeof r === 'string' ? t.split(r).join(RULES[i][1]) : t.replace(r, RULES[i][1]);
      }
      return t;
    }
    function sym(k) {
      k = String(k == null ? '' : k);
      return NAMES[k] || CODE[k] || k;
    }
    function category(k) { return CATS[String(k == null ? '' : k)] || '其他'; }
    function reason(r) {
      return ({ TAKE_PROFIT: '止盈', STOP_LOSS: '止损', EXPIRY: '到期', MARKET: '市价/强平', '': '未平' })[r] || text(r || '') || '其他';
    }
    /* 幂等加载：所有组件共用一次 /api/symbols 请求 */
    function init() {
      if (loaded) return loaded;
      loaded = fetch('/api/symbols', { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          (j.symbols || []).forEach(function (s) {
            if (s.name) NAMES[s.key] = s.name;
            if (s.broker && s.name) NAMES[s.broker] = s.name;
            CATS[s.key] = s.categoryZh || (s.category === 'FX' ? '外汇' : s.category === 'INDICES' ? '指数' : s.category === 'COMMODITIES' ? '商品' : '其他');
          });
          return true;
        }).catch(function () { return false; });
      return loaded;
    }
    return { text: text, sym: sym, category: category, reason: reason, init: init,
      map: function (k) { return NAMES[k] || CODE[k]; } };
  })();

  /* ======================= 2. 格式化（共享） ======================= */
  function fnum(v) { var x = parseFloat(v); return isNaN(x) ? 0 : x; }
  function fx(v, d) { return fnum(v).toFixed(d == null ? 2 : d); }
  function col(v) { v = fnum(v); return v > 0 ? UP : (v < 0 ? DN : DIM); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  /* 长数值智能小数位：越大小数越少，完整值放 title，绝不撑破单元格 */
  function num(v, d, cls) {
    var x = fnum(v), ax = Math.abs(x), dec = d == null ? 2 : d;
    if (ax >= 10000) dec = Math.min(dec, 1);
    else if (ax >= 1000) dec = Math.min(dec, 2);
    return '<span' + (cls ? ' class="' + cls + '"' : '') + ' title="' + x.toFixed(Math.max(dec, 5)) + '">' +
      (x > 0 ? '+' : '') + x.toFixed(dec) + '</span>';
  }
  function symLink(k) {
    k = String(k == null ? '' : k);
    return '<a class="ui-sym" href="/?symbol=' + encodeURIComponent(k) + '" title="' + esc(k) + ' · ' + esc(i18n.sym(k)) + '">' + esc(i18n.sym(k)) + '</a>';
  }

  /* ======================= 3. Table 漂亮表格 + 分页（共享） ======================= */
  var Table = (function () {
    var ST = {};   /* key -> {page, rows, cfg} */
    function css() {
      if (document.getElementById('uiCss')) return;
      var s = document.createElement('style'); s.id = 'uiCss';
      s.textContent = [
        '@keyframes uiFlow{0%{background-position:0% 0}100%{background-position:200% 0}}',
        '.ui-wrap{background:#10141d;border:1px solid #2e3340;border-radius:8px;overflow:hidden;box-shadow:0 2px 14px rgba(0,0,0,.35)}',
        '.ui-bar{display:flex;align-items:center;gap:8px;padding:6px 10px;font-size:11px;color:#848e9c;background:#10141d;border-bottom:1px solid #232833;flex-wrap:wrap}',
        '.ui-bar b{color:#f0b90b}',
        '.ui-scroll{max-height:420px;overflow:auto}',
        '.ui-table{width:100%;border-collapse:collapse;font-size:11px;font-variant-numeric:tabular-nums;border:1px solid #2e3340;table-layout:fixed}',
        '.ui-table thead th{position:sticky;top:0;z-index:2;background:linear-gradient(90deg,#0c3d2e 0%,#12604a 50%,#0c3d2e 100%);background-size:200% 100%;animation:uiFlow 6s linear infinite;color:#5ce8b0;font-family:"Microsoft YaHei UI","SimHei",sans-serif;font-weight:800;letter-spacing:1px;text-align:center;padding:7px 6px;border:1px solid #155c44;border-bottom:1px solid #1c7a5c;white-space:nowrap;text-shadow:0 1px 3px rgba(0,0,0,.45)}',
        '.ui-table thead th:hover{color:#fff;filter:brightness(1.3)}',
        '.ui-table tbody td{padding:5px 6px;text-align:center;border:1px solid #232833;color:#d7dce3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:background .15s,color .15s;vertical-align:middle}',
        '.ui-table tbody tr:nth-child(even){background:rgba(255,255,255,.015)}',
        '.ui-table tbody tr{transition:background .15s,box-shadow .15s}',
        '.ui-table tbody tr:hover{background:rgba(14,203,129,.10);box-shadow:inset 3px 0 0 #0ecb81}',
        '.ui-table tbody tr:hover td{color:#fff}',
        '.ui-table td:hover{filter:brightness(1.18)}',
        '.ui-up{color:#f6465d}.ui-dn{color:#0ecb81}.ui-dim{color:#848e9c}.ui-open{color:#ffd166}',
        'a.ui-sym{color:#9fc0ff;font-weight:700;text-decoration:none;border-bottom:1px dashed rgba(159,192,255,.45);cursor:pointer;transition:.15s}',
        'a.ui-sym:hover{color:#fff;border-bottom-color:#9fc0ff;text-shadow:0 0 8px rgba(159,192,255,.8)}',
        '.ui-pager{display:flex;gap:5px;align-items:center;justify-content:flex-end;padding:7px 10px;background:#10141d;border-top:1px solid #2e3340}',
        '.ui-btn{background:#2a2e39;border:1px solid #3a3f4b;color:#d7dce3;border-radius:5px;padding:3px 10px;cursor:pointer;font-size:11px;transition:all .18s}',
        '.ui-btn:hover:not(:disabled){background:#363b48;border-color:#4a5164;color:#fff;transform:translateY(-1px);box-shadow:0 2px 8px rgba(0,0,0,.3)}',
        '.ui-btn:disabled{opacity:.35;cursor:default}',
        '.ui-info{color:#848e9c;font-size:11px;font-variant-numeric:tabular-nums}',
        '.ui-tabs{display:flex;gap:0;background:#151a26;border-bottom:1px solid #2e3340;flex-wrap:wrap}',
        '.ui-tab{padding:9px 20px;font-size:12px;font-weight:800;letter-spacing:1.5px;color:#9aa6b8;cursor:pointer;border-right:1px solid #2e3340;background:transparent;border-top:0;border-left:0;border-bottom:2px solid transparent;font-family:"Microsoft YaHei UI","SimHei",sans-serif;text-shadow:0 1px 3px rgba(0,0,0,.45);transition:.18s}',
        '.ui-tab:hover{color:#fff;background:#1d2430;filter:brightness(1.2)}',
        '.ui-tab.on{color:#5ce8b0;background:#16241e;border-bottom-color:#0ecb81}',
        '.ui-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(126px,1fr));gap:6px;padding:9px 12px}',
        '.ui-kpi{background:#1a1f2b;border:1px solid #2a2e39;border-radius:4px;padding:7px 9px}',
        '.ui-kpi .k{color:#848e9c;font-size:10px}',
        '.ui-kpi .v{font-size:17px;font-weight:800;font-variant-numeric:tabular-nums;margin-top:2px}',
        '.ui-kpi .s{color:#6b7686;font-size:9px;margin-top:1px}',
        '.ui-chip{background:#1e222d;border:1px solid #2a2e39;color:#9aa6b6;border-radius:3px;padding:2px 8px;font-size:10px;cursor:pointer;transition:.15s}',
        '.ui-chip:hover{color:#fff;border-color:#3a4453}',
        '.ui-chip.on{background:#0b6bcb;color:#fff;border-color:#0b6bcb}'
      ].join('\n');
      document.head.appendChild(s);
    }
    function build(key) {
      var st = ST[key]; if (!st) return '';
      var cfg = st.cfg, rows = st.rows || [], size = cfg.perPage || 10;
      var pages = Math.max(1, Math.ceil(rows.length / size));
      if (st.page > pages) st.page = pages;
      var view = rows.slice((st.page - 1) * size, st.page * size);
      var cg = (cfg.cols || []).map(function (c) { return '<col style="width:' + (c.w || '') + '">'; }).join('');
      var th = (cfg.cols || []).map(function (c) { return '<th>' + c.t + '</th>'; }).join('');
      var tb = view.map(function (r) {
        return '<tr>' + r.map(function (c) {
          c = c || {};
          return '<td' + (c.c ? ' class="' + c.c + '"' : '') + (c.t ? ' title="' + esc(c.t) + '"' : '') + '>' + (c.v != null ? c.v : '') + '</td>';
        }).join('') + '</tr>';
      }).join('');
      if (!tb) tb = '<tr><td colspan="' + (cfg.cols || []).length + '" class="ui-dim" style="padding:18px">暂无记录</td></tr>';
      var pager = '';
      if (cfg.pager !== false) {
        pager = '<div class="ui-pager">' +
          '<button class="ui-btn" data-uk="' + key + '" data-go="first"' + (st.page <= 1 ? ' disabled' : '') + '>«</button>' +
          '<button class="ui-btn" data-uk="' + key + '" data-go="prev"' + (st.page <= 1 ? ' disabled' : '') + '>‹</button>' +
          '<span class="ui-info">' + st.page + '/' + pages + '　共 ' + rows.length + ' 条 · 每页 ' + size + ' 行</span>' +
          '<button class="ui-btn" data-uk="' + key + '" data-go="next"' + (st.page >= pages ? ' disabled' : '') + '>›</button>' +
          '<button class="ui-btn" data-uk="' + key + '" data-go="last"' + (st.page >= pages ? ' disabled' : '') + '>»</button>' +
          '</div>';
      }
      return '<div class="ui-wrap">' + (cfg.bar ? '<div class="ui-bar">' + cfg.bar + '</div>' : '') +
        '<div class="ui-scroll"' + (cfg.maxHeight ? ' style="max-height:' + cfg.maxHeight + '"' : '') + '>' +
        '<table class="ui-table"><colgroup>' + cg + '</colgroup><thead><tr>' + th + '</tr></thead><tbody>' + tb + '</tbody></table></div>' + pager + '</div>';
    }
    function bind() {
      if (document.__uiTableBound) return;
      document.__uiTableBound = true;
      document.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('.ui-btn[data-uk]') : null;
        if (!b) return;
        var key = b.getAttribute('data-uk'), go = b.getAttribute('data-go'), st = ST[key];
        if (!st) return;
        var pages = Math.max(1, Math.ceil((st.rows || []).length / (st.cfg.perPage || 10)));
        if (go === 'first') st.page = 1;
        else if (go === 'prev') st.page = Math.max(1, st.page - 1);
        else if (go === 'next') st.page = Math.min(pages, st.page + 1);
        else if (go === 'last') st.page = pages;
        var host = document.querySelector('[data-ui-table="' + key + '"]');
        if (host) host.innerHTML = build(key);
      });
    }
    function render(host, cfg) {
      css(); bind();
      if (!host) return;
      var key = cfg.key || ('t' + Math.random().toString(36).slice(2));
      var st = ST[key] || (ST[key] = { page: 1 });
      st.cfg = cfg; st.rows = cfg.rows || [];
      host.setAttribute('data-ui-table', key);
      host.innerHTML = build(key);
    }
    function update(key, rows) {
      var st = ST[key]; if (!st) return;
      st.rows = rows || [];
      var host = document.querySelector('[data-ui-table="' + key + '"]');
      if (host) host.innerHTML = build(key);
    }
    return { render: render, update: update, css: css, build: build, num: num, symLink: symLink };
  })();

  /* ======================= 4. Tabs 选项卡（共享） ======================= */
  function tabsHTML(items, active, attrName) {
    attrName = attrName || 'data-k';
    return items.map(function (it) {
      var v = typeof it === 'string' ? it : it.k;
      var label = typeof it === 'string' ? it : it.t;
      return '<button class="ui-tab' + (v === active ? ' on' : '') + '" ' + attrName + '="' + esc(v) + '">' + esc(label) + '</button>';
    }).join('');
  }
  function bindTabs(root, selector, onChange) {
    Array.prototype.forEach.call(root.querySelectorAll(selector), function (b) {
      b.onclick = function () {
        Array.prototype.forEach.call(root.querySelectorAll(selector), function (x) { x.classList.remove('on'); });
        b.classList.add('on');
        onChange(b);
      };
    });
  }

  /* ======================= 5. KPI 卡片（共享） ======================= */
  function kpiGrid(items) {
    return '<div class="ui-kpis">' + items.map(function (it) {
      return '<div class="ui-kpi"><div class="k">' + it.k + '</div><div class="v" style="color:' + (it.c || '#eaecef') + '">' + it.v + '</div><div class="s">' + (it.s || '') + '</div></div>';
    }).join('') + '</div>';
  }

  /* ======================= 6. Category 分类（共享） ======================= */
  function groupBy(items, keyFn) {
    var out = {};
    (items || []).forEach(function (it) { var k = keyFn(it) || '其他'; (out[k] || (out[k] = [])).push(it); });
    return out;
  }
  function chips(items, active, attr) {
    return items.map(function (it) {
      return '<button class="ui-chip' + (it.k === active ? ' on' : '') + '" ' + (attr || 'data-k') + '="' + esc(it.k) + '">' + esc(it.t) + '</button>';
    }).join('');
  }

  /* ======================= 7. Charts 图表（共享） ======================= */
  function hbars(items, opt) {
    opt = opt || {};
    var W = opt.w || 520, rowH = opt.rowH || 20, pad = opt.pad || 96, rpad = 82;
    var H = Math.max(40, items.length * rowH + 16);
    var max = 0; items.forEach(function (it) { max = Math.max(max, Math.abs(it.v)); });
    if (!max) max = 1;
    /* 左对齐：零点固定在绘图区左边缘，柱子从左向右填充，最大值正好到数值列左侧 */
    var plot = W - pad - rpad, scale = plot / max, x0 = pad;
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">';
    items.forEach(function (it, i) {
      var y = 6 + i * rowH, w = Math.abs(it.v) * scale;
      s += '<text x="' + (pad - 6) + '" y="' + (y + 10) + '" text-anchor="end" fill="#9aa6b6" font-size="9">' + esc(i18n.sym(it.k)).slice(0, 14) + '</text>';
      s += '<rect x="' + x0 + '" y="' + y + '" width="' + plot + '" height="13" fill="#1c2230" rx="2"/>';
      if (w > 0) s += '<rect x="' + x0 + '" y="' + y + '" width="' + Math.max(1, Math.min(plot, w)) + '" height="13" fill="' + (it.c || col(it.v)) + '" rx="2" opacity=".9"/>';
      s += '<text x="' + (W - 4) + '" y="' + (y + 10) + '" text-anchor="end" fill="' + col(it.v) + '" font-size="9" font-weight="700">' + (it.txt != null ? it.txt : (it.v > 0 ? '+' : '') + fx(it.v, 2)) + '</text>';
    });
    return s + '</svg>';
  }
  function groupedBars(groups, opt) {
    var W = opt && opt.w || 520, H = 210, L = 40, R = 12, T = 12, B = 42;
    var all = []; groups.forEach(function (g) { g.items.forEach(function (it) { all.push(it); }); });
    var mx = 0; all.forEach(function (it) { mx = Math.max(mx, Math.abs(it.v)); }); if (!mx) mx = 1;
    var base = H - B, zeroY = base - (base - T) * 0.5, half = (base - T) / 2;
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">';
    s += '<line x1="' + L + '" y1="' + zeroY + '" x2="' + (W - R) + '" y2="' + zeroY + '" stroke="#5a6474"/>';
    var gN = groups.length || 1, gw = (W - L - R) / gN;
    groups.forEach(function (g, gi) {
      var gx = L + gi * gw, n = g.items.length || 1, slot = gw / (n + 1);
      s += '<line x1="' + gx + '" y1="' + T + '" x2="' + gx + '" y2="' + base + '" stroke="' + GRID + '"/>';
      g.items.forEach(function (it, ii) {
        var x = gx + slot * (ii + 1), h = Math.abs(it.v) / mx * half, pos = it.v >= 0;
        var y = pos ? zeroY - h : zeroY;
        s += '<rect x="' + (x - Math.min(13, slot * .35)) + '" y="' + y + '" width="' + Math.min(26, slot * .7) + '" height="' + Math.max(1, h) + '" fill="' + col(it.v) + '" rx="1.5" opacity=".85"><title>' + esc(i18n.sym(it.k)) + ' ' + (it.v > 0 ? '+' : '') + fx(it.v, 2) + '</title></rect>';
        /* noNames: hide the per-bar symbol labels (hover title still keeps detail) */
        if (!(opt && opt.noNames)) s += '<text x="' + x + '" y="' + (base + 11) + '" text-anchor="middle" fill="#7b8696" font-size="7.5" transform="rotate(35 ' + x + ',' + (base + 11) + ')">' + esc(i18n.sym(it.k)).slice(0, 8) + '</text>';
      });
      s += '<text x="' + (gx + gw / 2) + '" y="' + (H - 3) + '" text-anchor="middle" fill="#c7d0dc" font-size="10" font-weight="700">' + esc(g.g) + '(' + g.items.length + ')</text>';
    });
    return s + '</svg>';
  }
  function vbars(items, opt) {
    var W = opt && opt.w || 520, H = 150, base = H - 26, top = 12;
    var max = 1; items.forEach(function (it) { max = Math.max(max, Math.abs(it.v)); });
    var n = items.length || 1, slot = (W - 20) / n, bw = Math.min(46, slot * .62);
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">';
    s += '<line x1="8" y1="' + base + '" x2="' + (W - 8) + '" y2="' + base + '" stroke="' + GRID + '"/>';
    items.forEach(function (it, i) {
      var cx = 10 + slot * i + slot / 2, h = Math.abs(it.v) / max * (base - top);
      s += '<rect x="' + (cx - bw / 2) + '" y="' + (base - h) + '" width="' + bw + '" height="' + h + '" fill="' + (it.c || col(it.v)) + '" rx="2" opacity=".88"/>';
      s += '<text x="' + cx + '" y="' + (base - h - 3) + '" text-anchor="middle" fill="' + col(it.v) + '" font-size="9" font-weight="700">' + fx(it.v, 1) + '</text>';
      s += '<text x="' + cx + '" y="' + (H - 8) + '" text-anchor="middle" fill="#9aa6b6" font-size="9">' + esc(it.k) + '</text>';
      if (it.sub) s += '<text x="' + cx + '" y="' + (H - 18) + '" text-anchor="middle" fill="#6b7686" font-size="8">' + it.sub + '</text>';
    });
    return s + '</svg>';
  }
  function lineChart(pts, opt) {
    var W = opt && opt.w || 520, H = 150, L = 44, R = 10, T = 12, B = 22;
    if (!pts.length) return '<div class="ui-dim" style="padding:10px">暂无已平仓数据</div>';
    var vals = pts.map(function (p) { return p.v; }), cum = 0, cv = pts.map(function (p) { cum += p.v; return cum; });
    var mx = Math.max.apply(null, cv.concat([0])), mn = Math.min.apply(null, cv.concat([0]));
    if (mx === mn) { mx += 1; mn -= 1; }
    var sx = function (i) { return L + (pts.length === 1 ? 0 : i / (pts.length - 1) * (W - L - R)); };
    var sy = function (v) { return T + (mx - v) / (mx - mn) * (H - T - B); };
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">';
    [mx, (mx + mn) / 2, mn].forEach(function (v) {
      var y = sy(v);
      s += '<line x1="' + L + '" y1="' + y + '" x2="' + (W - R) + '" y2="' + y + '" stroke="' + GRID + '" stroke-dasharray="2 3"/>';
      s += '<text x="' + (L - 4) + '" y="' + (y + 3) + '" text-anchor="end" fill="#6b7686" font-size="8">' + fx(v, 0) + '</text>';
    });
    var d = cv.map(function (v, i) { return (i ? 'L' : 'M') + sx(i).toFixed(1) + ',' + sy(v).toFixed(1); }).join(' ');
    var area = d + ' L' + sx(cv.length - 1) + ',' + sy(0) + ' L' + sx(0) + ',' + sy(0) + ' Z';
    s += '<path d="' + area + '" fill="' + (cum >= 0 ? UP : DN) + '" opacity=".10"/>';
    s += '<path d="' + d + '" fill="none" stroke="' + (cum >= 0 ? UP : DN) + '" stroke-width="1.8"/>';
    pts.forEach(function (p, i) {
      s += '<circle cx="' + sx(i) + '" cy="' + sy(cv[i]) + '" r="2.2" fill="' + col(p.v) + '"/>';
      s += '<text x="' + sx(i) + '" y="' + (H - 6) + '" text-anchor="middle" fill="#6b7686" font-size="8">' + esc(p.k) + '</text>';
    });
    return s + '</svg>';
  }
  function klineWithMarks(bars, marks, period) {
    if (!bars || !bars.length) return '<div class="ui-dim" style="padding:10px">该品种暂无K线数据</div>';
    var W = 1000, H = 200, L = 8, R = 54, T = 8, B = 18;
    var hi = -Infinity, lo = Infinity;
    bars.forEach(function (b) { hi = Math.max(hi, fnum(b.h || b.high)); lo = Math.min(lo, fnum(b.l || b.low)); });
    if (hi <= lo) hi = lo + 1;
    var sy = function (v) { return T + (hi - v) / (hi - lo) * (H - T - B); };
    var slot = (W - L - R) / bars.length, bw = Math.max(1.2, slot * .62);
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">';
    for (var g = 0; g <= 3; g++) {
      var pv = lo + (hi - lo) * g / 3, gy = sy(pv);
      s += '<line x1="' + L + '" y1="' + gy + '" x2="' + (W - R) + '" y2="' + gy + '" stroke="' + GRID + '" stroke-dasharray="2 4"/>';
      s += '<text x="' + (W - R + 4) + '" y="' + (gy + 3) + '" fill="#6b7686" font-size="9">' + fx(pv, pv > 100 ? 1 : 4) + '</text>';
    }
    bars.forEach(function (b, i) {
      var x = L + slot * i + slot / 2, o = fnum(b.o || b.open), c = fnum(b.c || b.close);
      var up = c >= o, cc = up ? UP : DN;
      s += '<line x1="' + x + '" y1="' + sy(fnum(b.h || b.high)) + '" x2="' + x + '" y2="' + sy(fnum(b.l || b.low)) + '" stroke="' + cc + '" stroke-width="1"/>';
      var yt = sy(Math.max(o, c)), yb = sy(Math.min(o, c));
      s += '<rect x="' + (x - bw / 2) + '" y="' + yt + '" width="' + bw + '" height="' + Math.max(1, yb - yt) + '" fill="' + cc + '" opacity="' + (up ? .9 : .75) + '"/>';
    });
    var tsArr = bars.map(function (b) { return fnum(b.t != null ? b.t : b.ts); });
    (marks || []).forEach(function (m) {
      var idx = -1, best = Infinity;
      for (var i = 0; i < tsArr.length; i++) { var d = Math.abs(tsArr[i] - m.ts); if (d < best) { best = d; idx = i; } }
      if (idx < 0 || best > (period === '5m' ? 300000 : 900000)) return;
      var x = L + slot * idx + slot / 2, buy = m.buy;
      s += '<path d="M' + x + ',' + (buy ? H - 12 : 12) + ' l-4,' + (buy ? 8 : -8) + ' l8,0 Z" fill="' + (buy ? '#ffd166' : '#5ce8b0') + '"/>';
      s += '<text x="' + x + '" y="' + (buy ? H - 15 : 10) + '" text-anchor="middle" fill="' + (buy ? '#ffd166' : '#5ce8b0') + '" font-size="9">' + (buy ? '买' : '平') + '</text>';
    });
    return s + '</svg>';
  }

  /* ======================= 8. ProfitCurve 盈利曲线（共享） ======================= */
  var ProfitCurve = (function () {
    var view = { end: null, dragging: false, dragX: 0, dragEnd: 0, N: 40 };
    function css() {
      if (document.getElementById('uiPcCss')) return;
      var s = document.createElement('style'); s.id = 'uiPcCss';
      s.textContent = [
        '.ui-pc{border-top:1px solid #2e3340;background:#10141d;padding:10px 12px 6px}',
        '.ui-pc-head{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:4px}',
        '.ui-pc-head b{color:#5ce8b0;font-family:"Microsoft YaHei UI","SimHei",sans-serif;font-weight:800;letter-spacing:1.5px;font-size:12px}',
        '.ui-pc-stat{color:#848e9c;font-size:11px;font-variant-numeric:tabular-nums}',
        '.ui-pc-stat b{font-size:13px}',
        '.ui-chart{position:relative}',
        '.ui-chart svg{display:block;width:100%;height:auto}',
        '.ui-tip{position:absolute;pointer-events:none;background:rgba(16,22,32,.96);border:1px solid #3a6b58;border-radius:6px;padding:7px 10px;font-size:11px;color:#d7dce3;white-space:nowrap;box-shadow:0 4px 16px rgba(0,0,0,.5);opacity:0;transition:opacity .12s;z-index:5;line-height:1.7}',
        '.ui-tip.show{opacity:1}',
        '.ui-tip .t{color:#848e9c}',
        '.ui-tip .sym{color:#9fc0ff;font-weight:700}',
        '.ui-pc-hint{color:#6b7686;font-size:10px;padding:2px 2px 6px;text-align:center;user-select:none}'
      ].join('\n');
      document.head.appendChild(s);
    }
    function mount(box, rows) {
      css(); if (!box) return;
      var now = Date.now(), D30 = 30 * 86400000;
      var t0 = now - D30, t1 = now;   /* 严格最近30天真实时间轴 */
      var pts = rows.filter(function (r) { return r.status === '已平' && typeof r.value === 'number' && isFinite(r.value) && r.ts >= t0; })
        .sort(function (a, b) { return a.ts - b.ts; });
      var totalProfit = 0, totalBuy = 0, win = 0, lose = 0, i;
      for (i = 0; i < pts.length; i++) {
        totalProfit += pts[i].value; totalBuy += parseFloat(pts[i].amount) || 0;
        if (pts[i].value > 0) win++; else if (pts[i].value < 0) lose++;
      }
      var cum = 0, series = pts.map(function (p) { cum += p.value; return { ts: p.ts, cum: cum, p: p }; });
      var last = series.length ? series[series.length - 1].cum : 0;
      var stats = '<div class="ui-pc-head"><b>📈 盈利曲线 · 最近 30 天</b>' +
        '<span class="ui-pc-stat">累计收益 <b class="' + (last > 0 ? 'ui-up' : (last < 0 ? 'ui-dn' : '')) + '">' + (last > 0 ? '+' : '') + last.toFixed(2) + '</b></span>' +
        '<span class="ui-pc-stat">总买入金额 <b>' + totalBuy.toFixed(2) + '</b></span>' +
        '<span class="ui-pc-stat">平仓 <b>' + pts.length + '</b> 笔</span>' +
        '<span class="ui-pc-stat">盈利 <b class="ui-up">' + win + '</b> · 亏损 <b class="ui-dn">' + lose + '</b></span></div>';
      if (!series.length) { box.innerHTML = stats + '<div class="ui-dim" style="padding:16px;text-align:center;font-size:11px">最近 30 天暂无平仓收益记录</div>'; return; }
      var H = 240, PL = 56, PR = 16, PT = 14, PB = 26;
      var W = Math.max(640, Math.min(1680, Math.round(box.clientWidth || 960)));
      var iw = W - PL - PR, ih = H - PT - PB, VIEW_N = series.length; /* 完整30天全部点，不再只显示末40笔 */
      if (view.end == null || view.end >= series.length || view.end < VIEW_N - 1) view.end = series.length - 1;
      function winRange() { var end = view.end; return { start: Math.max(0, end - VIEW_N + 1), end: end }; }
      function p2f(n) { return (n < 10 ? '0' : '') + n; }
      function dstr(ts) { var d = new Date(ts); return (d.getMonth() + 1) + '-' + p2f(d.getDate()) + ' ' + p2f(d.getHours()) + ':' + p2f(d.getMinutes()); }
      function dfull(ts) { var d = new Date(ts); return d.getFullYear() + '-' + p2f(d.getMonth() + 1) + '-' + p2f(d.getDate()) + ' ' + p2f(d.getHours()) + ':' + p2f(d.getMinutes()) + ':' + p2f(d.getSeconds()); }
      var scale = null;
      function renderCurve() {
        var rg = winRange(), win2 = series.slice(rg.start, rg.end + 1), k;
        var vals = win2.map(function (s) { return s.cum; }); vals.push(0);
        var vmin = Math.min.apply(null, vals), vmax = Math.max.apply(null, vals);
        if (vmax - vmin < 1e-9) { vmax += 1; vmin -= 1; }
        var pad = (vmax - vmin) * 0.12; vmax += pad; vmin -= pad;
        /* X 轴按真实时间戳映射（不再按点索引均分，避免点分布不均导致时间轴塌缩） */
        var ar = { a0: win2.length ? win2[0].ts : t0, a1: win2.length ? win2[win2.length - 1].ts : t1 };
        if (ar.a1 - ar.a0 < 1000) ar.a1 = ar.a0 + 1000;
        function X(k2) { var r = (win2[k2].ts - ar.a0) / (ar.a1 - ar.a0); return PL + Math.max(0, Math.min(1, r)) * iw; }
        function Y(v) { return PT + ih - ((v - vmin) / (vmax - vmin)) * ih; }
        scale = { X: X, Y: Y, start: rg.start, end: rg.end, ar: ar };
        var grid = '', gv, gstep = (vmax - vmin) / 4;
        for (gv = 0; gv <= 4; gv++) {
          var gy = Y(vmin + gstep * gv);
          grid += '<line x1="' + PL + '" y1="' + gy + '" x2="' + (W - PR) + '" y2="' + gy + '" stroke="#232833" stroke-width="1"/>' +
            '<text x="' + (PL - 6) + '" y="' + (gy + 3) + '" text-anchor="end" font-size="9" fill="#848e9c">' + (vmin + gstep * gv).toFixed(1) + '</text>';
        }
        if (0 > vmin && 0 < vmax) {
          var zy = Y(0);
          grid += '<line x1="' + PL + '" y1="' + zy + '" x2="' + (W - PR) + '" y2="' + zy + '" stroke="#3a4453" stroke-width="1" stroke-dasharray="4 3"/>' +
            '<text x="' + (PL - 6) + '" y="' + (zy + 3) + '" text-anchor="end" font-size="9" fill="#6b7686">0</text>';
        }
        var line = '', area = 'M ' + X(0).toFixed(1) + ' ' + (PT + ih) + ' ';
        for (k = 0; k < win2.length; k++) {
          line += (k === 0 ? 'M ' : ' L ') + X(k).toFixed(1) + ' ' + Y(win2[k].cum).toFixed(1);
          area += ' L ' + X(k).toFixed(1) + ' ' + Y(win2[k].cum).toFixed(1);
        }
        area += ' L ' + X(win2.length - 1).toFixed(1) + ' ' + (PT + ih) + ' Z';
        var dots = '';
        for (k = 0; k < win2.length; k++) {
          var s2 = win2[k], c2 = s2.p.value > 0 ? '#f6465d' : (s2.p.value < 0 ? '#0ecb81' : '#848e9c');
          dots += '<circle data-gi="' + (rg.start + k) + '" cx="' + X(k).toFixed(1) + '" cy="' + Y(s2.cum).toFixed(1) + '" r="3.5" fill="' + c2 + '" stroke="#10141d" stroke-width="1"/>';
        }
        /* X标签：按真实时间等距5刻度（含首尾），展示完整跨度 */
        function dshort(ts) { var d = new Date(ts); return (d.getMonth() + 1) + '-' + p2f(d.getDate()); }
        var xlab = '', seenT = {};
        for (var li = 0; li <= 4; li++) {
          var tt = ar.a0 + (ar.a1 - ar.a0) * li / 4;
          var lb = (li === 0 || li === 4) ? dstr(tt) : dshort(tt);
          if (seenT[lb]) continue; seenT[lb] = 1;
          var lx = PL + iw * li / 4;
          var anc = li === 0 ? 'start' : (li === 4 ? 'end' : 'middle');
          xlab += '<text x="' + lx.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="' + anc + '" font-size="9" fill="#848e9c">' + lb + '</text>';
        }
        var lineCol = last >= 0 ? '#f6465d' : '#0ecb81';
        box.innerHTML = stats + '<div class="ui-chart">' +
          '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" style="height:240px;cursor:default">' +
            '<defs><linearGradient id="uiArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="' + lineCol + '" stop-opacity=".22"/><stop offset="100%" stop-color="#10141d" stop-opacity="0"/></linearGradient></defs>' +
            grid + '<path d="' + area + '" fill="url(#uiArea)"/><path d="' + line + '" fill="none" stroke="' + lineCol + '" stroke-width="2" stroke-linejoin="round"/>' + dots +
            '<line id="uiCross" x1="' + PL + '" x2="' + PL + '" y1="' + PT + '" y2="' + (PT + ih) + '" stroke="#5ce8b0" stroke-width="1" stroke-dasharray="3 3" style="display:none"/>' +
            '<circle id="uiHi" r="5" fill="#f0b90b" stroke="#10141d" stroke-width="1.5" style="display:none"/>' + xlab +
          '</svg><div class="ui-tip" id="uiTip"></div></div>' +
          '<div class="ui-pc-hint">严格最近 30 天 · ' + dshort(ar.a0) + ' ~ ' + dshort(ar.a1) + ' · 共 ' + series.length + ' 笔平仓 · 已实现累计 ' + (last >= 0 ? '+' : '') + last.toFixed(2) + ' USDT · 光标悬停显示详情</div>';
        bindCurve();
      }
      function bindCurve() {
        var svg = box.querySelector('svg'); if (!svg) return;
        var tip = document.getElementById('uiTip');
        function toVX(ev) { var r = svg.getBoundingClientRect(); return (ev.clientX - r.left) / r.width * W; }
        function nearest(vx) {
          var rg = winRange(), r = (vx - PL) / iw, target = scale.ar.a0 + r * (scale.ar.a1 - scale.ar.a0);
          var best = rg.start, bd = Infinity;
          for (var i = rg.start; i <= rg.end; i++) {
            var d = Math.abs(series[i].ts - target);
            if (d < bd) { bd = d; best = i; }
          }
          return best;
        }
        function clearCross() {
          var ln = document.getElementById('uiCross'), hi = document.getElementById('uiHi');
          if (ln) ln.style.display = 'none'; if (hi) hi.style.display = 'none'; if (tip) tip.classList.remove('show');
        }
        function cross(gi) {
          if (!scale || !tip) return;
          var s = series[gi], p = s.p;
          var cx = scale.X(gi - scale.start), cy = scale.Y(s.cum);
          var ln = document.getElementById('uiCross'), hi = document.getElementById('uiHi');
          if (ln) { ln.setAttribute('x1', cx); ln.setAttribute('x2', cx); ln.style.display = 'block'; }
          if (hi) { hi.setAttribute('cx', cx); hi.setAttribute('cy', cy); hi.style.display = 'block'; }
          var pc = p.value > 0 ? 'ui-up' : (p.value < 0 ? 'ui-dn' : '');
          tip.innerHTML = '<div class="t">买入时间：' + dfull(s.ts) + '</div>' +
            '<div>品种：<span class="sym">' + esc(i18n.sym(p.symbol || p.symbolKey)) + '</span>' + (p.symbolKey ? '　<a href="/?symbol=' + encodeURIComponent(p.symbolKey) + '" style="color:#9fc0ff;font-size:10px">看K线 →</a>' : '') + '</div>' +
            '<div>持仓金额：<b>' + (p.amount != null && !isNaN(parseFloat(p.amount)) ? parseFloat(p.amount).toFixed(2) : '--') + '</b>（该仓占用的保证金）</div>' +
            '<div>盈亏：<b class="' + pc + '">' + (p.value > 0 ? '+' : '') + p.value.toFixed(2) + '</b>　到该笔累计：<b>' + (s.cum > 0 ? '+' : '') + s.cum.toFixed(2) + '</b></div>' +
            '<div class="t" style="font-size:10px">' + esc(i18n.text(p.detail || '')) + '</div>';
          var rect = svg.getBoundingClientRect();
          var px = cx / W * rect.width, py = cy / H * rect.height;
          tip.style.left = Math.min(px + 14, Math.max(4, rect.width - 215)) + 'px';
          tip.style.top = Math.max(py - 14, 4) + 'px';
          tip.classList.add('show');
        }
        svg.onmousemove = function (ev) {
          if (view.dragging) { if (tip) tip.classList.remove('show'); return; } /* 完整30天已全显示，无窗口可平移 */
          cross(nearest(toVX(ev)));
        };
        svg.onmousedown = function (ev) { view.dragging = true; view.dragX = toVX(ev); view.dragEnd = view.end; svg.style.cursor = 'grabbing'; ev.preventDefault(); };
        svg.onmouseleave = function () { view.dragging = false; clearCross(); svg.style.cursor = 'default'; };
        svg.onmouseenter = function () { if (!view.dragging) svg.style.cursor = 'default'; };
        svg.ontouchstart = function (ev) { view.dragging = true; view.dragX = toVX(ev.touches[0]); view.dragEnd = view.end; };
        svg.ontouchmove = function (ev) { ev.preventDefault(); svg.onmousemove(ev.touches[0]); };
        svg.ontouchend = function () { view.dragging = false; clearCross(); svg.style.cursor = 'default'; };
      }
      if (!document.__uiPcBound) {
        document.__uiPcBound = true;
        document.addEventListener('mouseup', function () {
          view.dragging = false;
          var sv = document.querySelector('.ui-pc svg'); if (sv) sv.style.cursor = 'default';
        });
      }
      renderCurve();
    }
    return { mount: mount, css: css };
  })();

  /* ======================= 8.5 TimeCurve 时间曲线（通用 · 支持1-2条线/双轴 · 复用盈利曲线模板） =======================
   * UI.TimeCurve.mount(box, cfg)
   * cfg = {
   *   title: '标题', statsHtml: '头部统计HTML', emptyText: '空提示',
   *   samples: [{ts, key1, key2...}],          // 时间轴数据点
   *   series: [ {name,color,key,axis('left'|'right'),area,fillOp} ],  // 1~2条线
   *   tipExtra: function(sample){return 'html'} // 悬停补充行
   * }
   * 拖拽平移 / 悬停十字线 / 双轴刻度，全部实例隔离（可同页多个曲线） */
  var TimeCurve = (function () {
    var _seq = 0;
    function p2f(n) { return (n < 10 ? '0' : '') + n; }
    function dstr(ts) { var d = new Date(ts); return (d.getMonth() + 1) + '-' + p2f(d.getDate()) + ' ' + p2f(d.getHours()) + ':' + p2f(d.getMinutes()); }
    function dfull(ts) { var d = new Date(ts); return d.getFullYear() + '-' + p2f(d.getMonth() + 1) + '-' + p2f(d.getDate()) + ' ' + p2f(d.getHours()) + ':' + p2f(d.getMinutes()) + ':' + p2f(d.getSeconds()); }
    function mount(box, cfg) {
      ProfitCurve.css(); if (!box) return;
      cfg = cfg || {};
      var samples = cfg.samples || [], series = cfg.series || [];
      var head = '<div class="ui-pc-head"><b>' + esc(cfg.title || '曲线') + '</b>' + (cfg.statsHtml || '') + '</div>';
      if (!samples.length || !series.length) {
        box.innerHTML = head + '<div class="ui-dim" style="padding:16px;text-align:center;font-size:11px">' + esc(cfg.emptyText || '暂无采样数据') + '</div>';
        return;
      }
      var uid = 'tc' + (++_seq);
      var N = samples.length, H = 240, PL = 56, PR2 = 52, PT = 14, PB = 26; /* 完整显示所有采样点 */
      var W = Math.max(640, Math.min(1680, Math.round(box.clientWidth || 960)));
      var iw = W - PL - PR2, ih = H - PT - PB;
      var hasRight = series.some(function (s) { return s.axis === 'right'; });
      var view = { end: null, dragging: false, dragX: 0, dragEnd: 0 };
      if (view.end == null || view.end >= samples.length || view.end < N - 1) view.end = samples.length - 1;
      function winRange() { var e = view.end; return { start: Math.max(0, e - N + 1), end: e }; }
      function scaleFor(axis) {
        var vals = [];
        for (var i = 0; i < series.length; i++) {
          if ((series[i].axis || 'left') !== axis) continue;
          for (var k = 0; k < samples.length; k++) { var v = +samples[k][series[i].key]; if (isFinite(v)) vals.push(v); }
        }
        if (cfg.zeroLine && axis === 'left') vals.push(0);
        if (!vals.length) vals = [0, 1];
        var vmin = Math.min.apply(null, vals), vmax = Math.max.apply(null, vals);
        if (vmax - vmin < 1e-9) { vmax += 1; vmin -= 1; }
        var pad = (vmax - vmin) * 0.12; vmax += pad; vmin -= pad;
        return { vmin: vmin, vmax: vmax };
      }
      var scL = scaleFor('left'), scR = hasRight ? scaleFor('right') : null;
      function yOf(v, sc) { return PT + ih - ((v - sc.vmin) / (sc.vmax - sc.vmin)) * ih; }
      function renderCurve() {
        var rg = winRange(), win = samples.slice(rg.start, rg.end + 1), k, s;
        /* X轴按真实时间戳映射：采样点时间不均也不塌缩 */
        var ar = { a0: win.length ? +win[0].ts : 0, a1: win.length ? +win[win.length - 1].ts : 1 };
        if (ar.a1 - ar.a0 < 1000) ar.a1 = ar.a0 + 1000;
        function X(i2) { var r = (+win[i2].ts - ar.a0) / (ar.a1 - ar.a0); return PL + Math.max(0, Math.min(1, r)) * iw; }
        var grid = '', gv, gstep;
        for (gv = 0; gv <= 4; gv++) {
          var lv = scL.vmin + (scL.vmax - scL.vmin) / 4 * gv;
          var gy = yOf(lv, scL);
          grid += '<line x1="' + PL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - PR2) + '" y2="' + gy.toFixed(1) + '" stroke="#232833" stroke-width="1"/>' +
            '<text x="' + (PL - 6) + '" y="' + (gy + 3).toFixed(1) + '" text-anchor="end" font-size="9" fill="#848e9c">' + lv.toFixed(2) + '</text>';
          if (scR) {
            var rv = scR.vmin + (scR.vmax - scR.vmin) / 4 * gv;
            grid += '<text x="' + (W - PR2 + 6) + '" y="' + (gy + 3).toFixed(1) + '" text-anchor="start" font-size="9" fill="#5a6473">' + rv.toFixed(2) + '</text>';
          }
        }
        if (scL.vmin < 0 && scL.vmax > 0) {
          var zy = yOf(0, scL);
          grid += '<line x1="' + PL + '" y1="' + zy.toFixed(1) + '" x2="' + (W - PR2) + '" y2="' + zy.toFixed(1) + '" stroke="#3a4453" stroke-width="1" stroke-dasharray="4 3"/>';
        }
        var lines = '', areas = '', dots = '', legend = '';
        for (s = 0; s < series.length; s++) {
          var se = series[s], sc = (se.axis || 'left') === 'right' ? scR : scL;
          var path = '', area = 'M ' + X(0).toFixed(1) + ' ' + (PT + ih) + ' ';
          for (k = 0; k < win.length; k++) {
            var v = +win[k][se.key]; if (!isFinite(v)) v = 0;
            path += (k === 0 ? 'M ' : ' L ') + X(k).toFixed(1) + ' ' + yOf(v, sc).toFixed(1);
            area += ' L ' + X(k).toFixed(1) + ' ' + yOf(v, sc).toFixed(1);
          }
          area += ' L ' + X(win.length - 1).toFixed(1) + ' ' + (PT + ih) + ' Z';
          if (se.area !== false) areas += '<path d="' + area + '" fill="url(#' + uid + 'g' + s + ')"/>';
          lines += '<path d="' + path + '" fill="none" stroke="' + se.color + '" stroke-width="2" stroke-linejoin="round"/>';
          for (k = 0; k < win.length; k++) {
            var v2 = +win[k][se.key]; if (!isFinite(v2)) v2 = 0;
            dots += '<circle data-si="' + s + '" data-gi="' + (rg.start + k) + '" cx="' + X(k).toFixed(1) + '" cy="' + yOf(v2, sc).toFixed(1) + '" r="3" fill="' + se.color + '" stroke="#10141d" stroke-width="1"/>';
          }
          legend += '<span class="ui-pc-stat"><i style="display:inline-block;width:9px;height:9px;border-radius:2px;background:' + se.color + ';margin-right:4px;vertical-align:-1px"></i>' + esc(se.name) + '</span>';
        }
        /* 时间轴：按真实时间等距 5 刻度（X 已是时间映射，标签落在等距时间位置） */
        var spanMs = ar.a1 - ar.a0;
        function xlabFmt(ts) {
          if (spanMs > 0 && spanMs < 36 * 3600 * 1000) { var dd = new Date(ts); return dstr(ts) + ':' + p2f(dd.getSeconds()); }
          return dstr(ts);
        }
        var xlab = '', seenLab = {};
        for (var li = 0; li <= 4; li++) {
          var tt = ar.a0 + spanMs * li / 4;
          var lb = spanMs > 36 * 3600 * 1000 && li > 0 && li < 4
            ? ((new Date(tt).getMonth() + 1) + '-' + p2f(new Date(tt).getDate()))
            : xlabFmt(tt);
          if (seenLab[lb]) continue;
          seenLab[lb] = 1;
          var lxp = PL + iw * li / 4;
          var anc = li === 0 ? 'start' : (li === 4 ? 'end' : 'middle');
          xlab += '<text x="' + lxp.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="' + anc + '" font-size="9" fill="#848e9c">' + lb + '</text>';
        }
        var defs = '';
        for (s = 0; s < series.length; s++) {
          defs += '<linearGradient id="' + uid + 'g' + s + '" x1="0" y1="0" x2="0" y2="1">' +
            '<stop offset="0%" stop-color="' + series[s].color + '" stop-opacity="' + (series[s].fillOp != null ? series[s].fillOp : .18) + '"/>' +
            '<stop offset="100%" stop-color="#10141d" stop-opacity="0"/></linearGradient>';
        }
        box.innerHTML = head + '<div class="ui-chart">' +
          '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" style="height:240px;cursor:default">' +
            '<defs>' + defs + '</defs>' + grid + areas + lines + dots +
            '<line class="' + uid + '-cross" x1="' + PL + '" x2="' + PL + '" y1="' + PT + '" y2="' + (PT + ih) + '" stroke="#5ce8b0" stroke-width="1" stroke-dasharray="3 3" style="display:none"/>' +
            '<circle class="' + uid + '-hi" r="5" fill="#f0b90b" stroke="#10141d" stroke-width="1.5" style="display:none"/>' + xlab +
          '</svg><div class="ui-tip ' + uid + '-tip"></div></div>' +
          '<div class="ui-pc-hint">' + legend + ' · 完整最近30天 · ' + dstr(ar.a0) + ' ~ ' + dstr(ar.a1) + ' · 共 ' + samples.length + ' 个采样点（每2小时） · 悬停看详情</div>';
        bindCurve();
      }
      function bindCurve() {
        var svg = box.querySelector('svg'); if (!svg) return;
        var tip = box.querySelector('.' + uid + '-tip');
        var cross = box.querySelector('.' + uid + '-cross'), hi = box.querySelector('.' + uid + '-hi');
        function toVX(ev) { var r = svg.getBoundingClientRect(); return (ev.clientX - r.left) / r.width * W; }
        function nearest(vx) {
          var rg = winRange(), r = (vx - PL) / iw;
          var a0 = +samples[rg.start].ts, a1 = +samples[rg.end].ts; if (a1 - a0 < 1000) a1 = a0 + 1000;
          var target = a0 + r * (a1 - a0), best = rg.start, bd = Infinity;
          for (var i = rg.start; i <= rg.end; i++) {
            var d = Math.abs(+samples[i].ts - target);
            if (d < bd) { bd = d; best = i; }
          }
          return best;
        }
        function clearCross() { if (cross) cross.style.display = 'none'; if (hi) hi.style.display = 'none'; if (tip) tip.classList.remove('show'); }
        function crossAt(gi) {
          if (!tip) return;
          var sm = samples[gi];
          var rg0 = winRange(), a0 = +samples[rg0.start].ts, a1 = +samples[rg0.end].ts; if (a1 - a0 < 1000) a1 = a0 + 1000;
          var vx = PL + ((+sm.ts - a0) / (a1 - a0)) * iw;
          /* 十字线与高亮：取第一条线的 y */
          var y0 = null;
          var c0 = box.querySelector('circle[data-gi="' + gi + '"]');
          if (c0) { y0 = +c0.getAttribute('cy'); }
          if (cross) { cross.setAttribute('x1', vx); cross.setAttribute('x2', vx); cross.style.display = 'block'; }
          if (hi && c0) { hi.setAttribute('cx', vx); hi.setAttribute('cy', y0); hi.style.display = 'block'; }
          var html = '<div class="t">时间：' + dfull(sm.ts) + '</div>';
          for (var i = 0; i < series.length; i++) {
            var v = +sm[series[i].key]; if (!isFinite(v)) v = 0;
            html += '<div>' + esc(series[i].name) + '：<b style="color:' + series[i].color + '">' + (v > 0 && series[i].signed ? '+' : '') + v.toFixed(4) + '</b></div>';
          }
          if (cfg.tipExtra) html += cfg.tipExtra(sm);
          var rect = svg.getBoundingClientRect();
          var px = vx / W * rect.width;
          tip.style.left = Math.min(px + 14, Math.max(4, rect.width - 230)) + 'px';
          tip.style.top = '10px';
          tip.innerHTML = html;
          tip.classList.add('show');
        }
        svg.onmousemove = function (ev) {
          if (view.dragging) { if (tip) tip.classList.remove('show'); return; } /* 全量采样已显示，无窗口可平移 */
          crossAt(nearest(toVX(ev)));
        };
        svg.onmousedown = function (ev) { view.dragging = true; view.dragX = toVX(ev); view.dragEnd = view.end; svg.style.cursor = 'grabbing'; ev.preventDefault(); };
        svg.onmouseleave = function () { view.dragging = false; clearCross(); svg.style.cursor = 'default'; };
        svg.ontouchstart = function (ev) { view.dragging = true; view.dragX = toVX(ev.touches[0]); view.dragEnd = view.end; };
        svg.ontouchmove = function (ev) { ev.preventDefault(); svg.onmousemove(ev.touches[0]); };
        svg.ontouchend = function () { view.dragging = false; clearCross(); svg.style.cursor = 'default'; };
        box.__tcDragBound = true;
      }
      if (!document.__uiTcDragBound) {
        document.__uiTcDragBound = true;
        document.addEventListener('mouseup', function () {
          var els = document.querySelectorAll('.ui-pc svg, .ui-tcbox svg');
          for (var i = 0; i < els.length; i++) els[i].style.cursor = 'default';
          /* 全局拖拽结束：各实例 view.dragging 由各自 mouseleave/mouseup 兜底 */
        });
      }
      renderCurve();
    }
    return { mount: mount };
  })();

  /* ======================= 统一 CSS 注入（所有组件样式一次可调用） ======================= */
  function css() {
    Table.css();
    ProfitCurve.css && ProfitCurve.css();
    if (!document.getElementById('uiMiscCss')) {
      var s = document.createElement('style'); s.id = 'uiMiscCss';
      s.textContent = [
        '.ui-card{background:#161b26;border:1px solid #2a2e39;border-radius:5px;padding:8px 10px;min-width:0}',
        '.ui-card h4{margin:0 0 6px;font-size:11px;color:#c7d0dc;font-weight:700;display:flex;align-items:center;gap:6px}',
        '.ui-card h4 em{font-style:normal;color:#6b7686;font-size:9px;font-weight:400}',
        '.ui-note{color:#9aa6b6;font-size:10px;line-height:1.75;padding:6px 2px 0;border-top:1px dashed #2a2e39;margin-top:6px}',
        '.ui-note b{color:#eaecef}',
        '.ui-legend{display:flex;gap:12px;flex-wrap:wrap;color:#848e9c;font-size:9px;margin-top:4px}',
        '.ui-legend i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:3px;vertical-align:-1px}',
        '.ui-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:0 12px 10px}',
        '@media(max-width:1000px){.ui-grid{grid-template-columns:1fr}}',
        '.ui-full{grid-column:1/-1}',
        '.ui-card svg{display:block;width:100%;height:auto;overflow:visible}'
      ].join('\n');
      document.head.appendChild(s);
    }
  }
  function card(t, sub, body, cls) {
    css();
    return '<div class="ui-card' + (cls ? ' ' + cls : '') + '"><h4>' + t + ' <em>' + sub + '</em></h4>' + body + '</div>';
  }

  /* ======================= 导出：全部为可调用接口 ======================= */
  UI.i18n = i18n;
  UI.Table = Table;                                  /* .render(host,cfg) .update(key,rows) .css() .num() .symLink() */
  UI.tabs = tabsHTML; UI.bindTabs = bindTabs;        /* .tabs(items,active,attr) .bindTabs(root,sel,fn) */
  UI.kpi = kpiGrid;                                  /* .kpi(items) -> HTML */
  UI.Category = { groupBy: groupBy, chips: chips };  /* .groupBy() .chips() */
  UI.Chart = { hbars: hbars, groupedBars: groupedBars, vbars: vbars, lineChart: lineChart, klineWithMarks: klineWithMarks };
  UI.ProfitCurve = ProfitCurve;                      /* .mount(box,rows) */
  UI.TimeCurve = TimeCurve;                          /* .mount(box,cfg) 通用时间曲线：支持1-2条线/双轴/拖拽/悬停 */
  UI.css = css;                                      /* ★一次注入所有组件 CSS */
  UI.card = card;                                    /* ★统一卡片接口 */
  UI.util = { fnum: fnum, fx: fx, col: col, esc: esc, num: num, symLink: symLink, UP: UP, DN: DN, DIM: DIM, GRID: GRID };
  /* ★接口清单：便于任何页面/脚本按需调用 */
  UI.api = function () {
    return {
      css: UI.css, card: UI.card,
      i18n: { text: i18n.text, sym: i18n.sym, category: i18n.category, reason: i18n.reason, init: i18n.init },
      table: { render: Table.render, update: Table.update, num: Table.num, symLink: Table.symLink, css: Table.css },
      tabs: { html: tabsHTML, bind: bindTabs },
      kpi: kpiGrid,
      category: { groupBy: groupBy, chips: chips },
      chart: UI.Chart,
      profitCurve: { mount: ProfitCurve.mount, css: ProfitCurve.css },
      util: UI.util
    };
  };
  global.UI = UI;
  /* 兼容旧名：任何脚本可用 window.uiKit() 拿到全部接口 */
  global.uiKit = UI.api;
})(window);
