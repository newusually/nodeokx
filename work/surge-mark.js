/* surge-mark.js —— 「暴涨概率百分比」K线标记独立组件
 * ============================================================
 * 从纳斯达克联动面板抽取的画百分比功能，做成独立组件：
 *   - 数据源：GET {api}?symbol=&period=&th= → {marks:[{t,prob,hit}], stats}
 *     （面板服务 /api/surge/marks 与纳指面板 /api/nasdaq/surge 均兼容）
 *   - 输出：KChart 的 marks 格式 [{t, dir, price, label}]，火箭+百分比
 *   - 命中暴涨的K线带 🚀 强调
 * 被顶部OKX K线图(app.js)与纳斯达克联动面板(nasdaq-link-panel.js)共用。
 * 无第三方依赖；60秒客户端缓存。
 */
(function (global) {
  'use strict';
  var _cache = {};   /* key: api|sym|per|th -> {ts, data} */
  var TTL = 60000;

  function fetchMarks(api, sym, period, th, force) {
    var key = [api, sym, period, th].join('|');
    var c = _cache[key];
    var now = Date.now();
    if (!force && c && now - c.ts < TTL) return Promise.resolve(c.data);
    var url = api + (api.indexOf('?') >= 0 ? '&' : '?') +
      'symbol=' + encodeURIComponent(sym) +
      '&period=' + encodeURIComponent(period) +
      '&th=' + th;
    return fetch(url).then(function (r) { return r.json(); }).then(function (j) {
      _cache[key] = { ts: now, data: j };
      return j;
    });
  }
  function clearCache() { _cache = {}; }

  /* marks:[{t,prob,hit}] → KChart marks（price 取该K线收盘，label=百分比）
   * tsOf(b): K线时间戳提取函数；opts.label(m) 可自定义标签 */
  function toKChart(marks, bars, tsOf, opts) {
    opts = opts || {};
    if (!marks || !marks.length || !bars || !bars.length) return [];
    var idx = new Map();
    for (var i = 0; i < bars.length; i++) idx.set(tsOf(bars[i]), i);
    var out = [];
    for (var k = 0; k < marks.length; k++) {
      var m = marks[k];
      var bi = idx.get(+m.t);
      if (bi == null) continue;
      var b = bars[bi];
      var pct = Math.round((m.prob || 0) * 100);
      out.push({
        t: +m.t,
        dir: 1,
        price: (+b.c || +b.h || 0),
        label: (m.hit ? '🚀' : '') + pct + '%'
      });
    }
    return out;
  }

  /* 便捷：拉数据并直接转 KChart marks */
  function build(api, sym, period, th, bars, tsOf, force) {
    return fetchMarks(api, sym, period, th, force).then(function (j) {
      return { marks: toKChart(j && j.marks, bars, tsOf), stats: j && j.stats, model: j && j.model };
    });
  }

  global.SurgeMark = { fetchMarks: fetchMarks, toKChart: toKChart, build: build, clearCache: clearCache };
})(window);
