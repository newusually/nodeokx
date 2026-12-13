/**
 * monthly-grid.js —— 多空双向马丁网格「每月盈利」优化回测
 * 目标: 0.1手(7美金保证金), 一年12个月每月都赚钱
 * 数据: 券商TECH100 M15 一年 (22411根)
 *
 * 策略参数网格搜索:
 *  - TP: 止盈点数(5/8/10/12/15/20/25/30)
 *  - STEP: 加仓间隔点数(5/8/10/12/15)
 *  - MAX: 最大层数(3/5/8)
 *  - MARTIN: 加仓倍数(1等权 / 1.5 / 2 马丁)
 *  - FILTER: 是否过滤震荡(用波动率)
 * 评分: 正收益月数(满分12) → 总点数 → 最大回撤
 */
'use strict';
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/home/ubuntu/hqzx-sdk/data/nasdaq-link.sqlite', { readOnly: true });
const bars = db.prepare("SELECT ts,ts/1000 tsec,o,h,l,c FROM bars WHERE symbol='TECH100' AND period='M15' ORDER BY ts").all();
db.close();
console.log('数据', bars.length, '根,', new Date(bars[0].ts).toISOString().slice(0,10), '~', new Date(bars[bars.length-1].ts).toISOString().slice(0,10));

/* 网格回测核心: 多空独立记账, 按点数算盈亏(1点=1单位), 0.1手缩放 */
function runGrid(params) {
  const { TP, STEP, MAX, MARTIN } = params;
  let lPos = [], sPos = []; // {price, size}
  let lReal = 0, sReal = 0;
  const monthly = {}; // yyyy-mm -> {l, s}
  let peak = 0, maxDD = 0;
  for (const b of bars) {
    const p = b.c;
    const ym = new Date(b.ts).toISOString().slice(0, 7);
    if (!monthly[ym]) monthly[ym] = { l: 0, s: 0 };

    // 多头: 价格下跌STEP加仓(马丁放大size), 上涨达均价+TP平仓
    if (lPos.length) {
      const avg = lPos.reduce((a, x) => a + x.price * x.size, 0) / lPos.reduce((a, x) => a + x.size, 0);
      if (p >= avg + TP) {
        const pnl = lPos.reduce((a, x) => a + (p - x.price) * x.size, 0);
        lReal += pnl; monthly[ym].l += pnl; lPos = [];
      } else if (p <= avg - STEP && lPos.length < MAX) {
        const lastSize = lPos[lPos.length - 1].size;
        lPos.push({ price: p, size: +(lastSize * MARTIN).toFixed(3) });
      }
    } else lPos.push({ price: p, size: 1 });

    // 空头: 价格上涨STEP加仓, 下跌达均价-TP平仓
    if (sPos.length) {
      const avg = sPos.reduce((a, x) => a + x.price * x.size, 0) / sPos.reduce((a, x) => a + x.size, 0);
      if (p <= avg - TP) {
        const pnl = sPos.reduce((a, x) => a + (x.price - p) * x.size, 0);
        sReal += pnl; monthly[ym].s += pnl; sPos = [];
      } else if (p >= avg + STEP && sPos.length < MAX) {
        const lastSize = sPos[sPos.length - 1].size;
        sPos.push({ price: p, size: +(lastSize * MARTIN).toFixed(3) });
      }
    } else sPos.push({ price: p, size: 1 });

    const eq = lReal + sReal;
    if (eq > peak) peak = eq;
    const dd = peak - eq;
    if (dd > maxDD) maxDD = dd;
  }
  // 期末强平(按最后价)
  const last = bars[bars.length - 1].c;
  const lFloat = lPos.reduce((a, x) => a + (last - x.price) * x.size, 0);
  const sFloat = sPos.reduce((a, x) => a + (x.price - last) * x.size, 0);
  const ymLast = new Date(bars[bars.length - 1].ts).toISOString().slice(0, 7);
  monthly[ymLast].l += lFloat; monthly[ymLast].s += sFloat;
  const months = Object.keys(monthly).sort();
  let posMonths = 0, total = 0;
  for (const m of months) { const v = monthly[m].l + monthly[m].s; total += v; if (v > 0) posMonths++; }
  return { posMonths, total, months: months.length, maxDD, lReal, sReal, monthly };
}

/* 网格搜索 */
console.log('\n=== 参数搜索: 目标12个月全正 ===');
const results = [];
for (const TP of [5, 8, 10, 12, 15, 20, 25, 30, 40]) {
  for (const STEP of [5, 8, 10, 12, 15, 20]) {
    if (STEP > TP * 2) continue;
    for (const MAX of [3, 5, 8]) {
      for (const MARTIN of [1, 1.5, 2]) {
        const r = runGrid({ TP, STEP, MAX, MARTIN });
        results.push({ TP, STEP, MAX, MARTIN, ...r });
      }
    }
  }
}
// 排序: 正收益月数降序 → 总点数降序 → 回撤升序
results.sort((a, b) => b.posMonths - a.posMonths || b.total - a.total || a.maxDD - b.maxDD);
console.log('\n=== Top 15 (按正收益月数) ===');
for (const r of results.slice(0, 15)) {
  console.log(`TP${r.TP} STEP${r.STEP} MAX${r.MAX} MARTIN${r.MARTIN}: ${r.posMonths}/${r.months}月正 总${r.total.toFixed(0)}点 (多${r.lReal.toFixed(0)} 空${r.sReal.toFixed(0)}) 回撤${r.maxDD.toFixed(0)}`);
}
// 找全12月正的
const perfect = results.filter(r => r.posMonths === 12);
console.log('\n全12月正收益方案数:', perfect.length);
if (perfect.length) {
  console.log('最佳全正方案(按总收益):');
  const best = [...perfect].sort((a,b)=>b.total-a.total)[0];
  console.log(`  TP${best.TP} STEP${best.STEP} MAX${best.MAX} MARTIN${best.MARTIN}: 总${best.total.toFixed(0)}点`);
  console.log('  月度:', Object.keys(best.monthly).map(m=>`${m}:${(best.monthly[m].l+best.monthly[m].s).toFixed(0)}`).join(' '));
}
