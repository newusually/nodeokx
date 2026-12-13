/**
 * monthly-grid-v2.js —— 实盘可行的每月盈利网格回测
 * 约束: 0.1手=7美金保证金, 账户起始$1000(可配), 每点价值按0.1手=$0.7(10点=$7)
 * 修正: 权益含浮动盈亏, 回撤算真实权益, 马丁倍数受限, 趋势过滤
 * 目标: 12个月每月都赚钱
 */
'use strict';
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/home/ubuntu/hqzx-sdk/data/nasdaq-link.sqlite', { readOnly: true });
const bars = db.prepare("SELECT ts,o,h,l,c FROM bars WHERE symbol='TECH100' AND period='M15' ORDER BY ts").all();
db.close();
const N = bars.length;
const CAPITAL = +(process.env.CAPITAL || 1000);
const MARGIN_PER_01 = 7;        // 0.1手保证金7美金
const USD_PER_POINT_01 = 0.7;   // 0.1手每点0.7美金
console.log('数据', N, '根, 起始资金', CAPITAL, '美金');

// 预计算: 每根的EMA趋势(判断大方向) + ATR
const EMA_F = 96, ATR_P = 16;
const ema = new Array(N), atr = new Array(N);
let e = bars[0].c;
for (let i = 0; i < N; i++) { e = i === 0 ? bars[0].c : bars[i].c * 2 / (EMA_F + 1) + e * (EMA_F - 1) / (EMA_F + 1); ema[i] = e; }
for (let i = 0; i < N; i++) {
  const from = Math.max(0, i - ATR_P);
  let s = 0, c = 0;
  for (let j = from; j <= i; j++) { s += bars[j].h - bars[j].l; c++; }
  atr[i] = c ? s / c : 10;
}

function run(p) {
  const { TP, STEP, MAX, MARTIN, TREND_FILTER, lot } = p;
  // lot=基础手数(0.1的倍数), 保证金 = lot/0.1*7
  const marginPerLot = MARGIN_PER_01 * (lot / 0.1);
  const usdPerPointPerLot = USD_PER_POINT_01 * (lot / 0.1);
  let cash = CAPITAL;           // 已实现现金
  let lPos = [], sPos = [];     // {price, lots}
  const monthly = {};           // ym -> {l,s,equity}
  let peak = CAPITAL, maxDD = 0;
  let marginUsed = 0;
  for (let i = 0; i < N; i++) {
    const b = bars[i], px = b.c;
    const ym = new Date(b.ts).toISOString().slice(0, 7);
    if (!monthly[ym]) monthly[ym] = { l: 0, s: 0, open: cash, peak: cash };
    const trendUp = px > ema[i], trendDn = px < ema[i];

    // ---- 多头 ----
    if (lPos.length) {
      const totLot = lPos.reduce((a, x) => a + x.lots, 0);
      const avg = lPos.reduce((a, x) => a + x.price * x.lots, 0) / totLot;
      if (px >= avg + TP) {
        const pnl = lPos.reduce((a, x) => a + (px - x.price) * x.lots, 0) * usdPerPointPerLot;
        cash += pnl; monthly[ym].l += pnl;
        marginUsed -= totLot * marginPerLot; lPos = [];
      } else if (px <= avg - STEP && lPos.length < MAX) {
        const newLot = +(lPos[lPos.length - 1].lots * MARTIN).toFixed(3);
        if (marginUsed + newLot * marginPerLot <= cash * 0.9) { // 保证金约束
          lPos.push({ price: px, lots: newLot }); marginUsed += newLot * marginPerLot;
        }
      }
    } else if (!TREND_FILTER || !trendDn || atr[i] < STEP) {
      lPos.push({ price: px, lots: lot }); marginUsed += lot * marginPerLot;
    }
    // ---- 空头 ----
    if (sPos.length) {
      const totLot = sPos.reduce((a, x) => a + x.lots, 0);
      const avg = sPos.reduce((a, x) => a + x.price * x.lots, 0) / totLot;
      if (px <= avg - TP) {
        const pnl = sPos.reduce((a, x) => a + (x.price - px) * x.lots, 0) * usdPerPointPerLot;
        cash += pnl; monthly[ym].s += pnl;
        marginUsed -= totLot * marginPerLot; sPos = [];
      } else if (px >= avg + STEP && sPos.length < MAX) {
        const newLot = +(sPos[sPos.length - 1].lots * MARTIN).toFixed(3);
        if (marginUsed + newLot * marginPerLot <= cash * 0.9) {
          sPos.push({ price: px, lots: newLot }); marginUsed += newLot * marginPerLot;
        }
      }
    } else if (!TREND_FILTER || !trendUp || atr[i] < STEP) {
      sPos.push({ price: px, lots: lot }); marginUsed += lot * marginPerLot;
    }
    // 权益 = 已实现 + 浮动
    const floatL = lPos.reduce((a, x) => a + (px - x.price) * x.lots, 0) * usdPerPointPerLot;
    const floatS = sPos.reduce((a, x) => a + (x.price - px) * x.lots, 0) * usdPerPointPerLot;
    const eq = cash + floatL + floatS;
    if (eq > peak) peak = eq;
    if (peak - eq > maxDD) maxDD = peak - eq;
    monthly[ym].equity = eq;
    if (eq > monthly[ym].peak) monthly[ym].peak = eq;
  }
  // 月末: 用每月最后权益 - 上月最后权益 = 月度收益
  const months = Object.keys(monthly).sort();
  let posMonths = 0, total = 0;
  const monthPnl = {};
  for (let i = 0; i < months.length; i++) {
    const cur = monthly[months[i]].equity;
    const prev = i === 0 ? CAPITAL : monthly[months[i - 1]].equity;
    const pnl = cur - prev;
    monthPnl[months[i]] = +pnl.toFixed(1);
    total += pnl; if (pnl > 0) posMonths++;
  }
  return { posMonths, total, monthPnl, maxDD, finalEq: cash, months: months.length, lReal: Object.values(monthly).reduce((a,m)=>a+m.l,0), sReal: Object.values(monthly).reduce((a,m)=>a+m.s,0) };
}

console.log('\n=== 参数搜索(实盘约束: 0.1手, $1000本金, 保证金限制) ===');
const results = [];
for (const lot of [0.1, 0.2]) {
  for (const TP of [8, 10, 12, 15, 20, 25]) {
    for (const STEP of [8, 10, 12, 15, 20]) {
      if (STEP > TP * 1.5) continue;
      for (const MAX of [3, 5, 8]) {
        for (const MARTIN of [1, 1.3, 1.5]) {
          for (const TF of [false, true]) {
            const r = run({ TP, STEP, MAX, MARTIN, TREND_FILTER: TF, lot });
            results.push({ lot, TP, STEP, MAX, MARTIN, TF, ...r });
          }
        }
      }
    }
  }
}
results.sort((a, b) => b.posMonths - a.posMonths || b.total - a.total || a.maxDD - b.maxDD);
console.log('\n=== Top 20 ===');
for (const r of results.slice(0, 20)) {
  console.log(`lot${r.lot} TP${r.TP} S${r.STEP} MAX${r.MAX} M${r.MARTIN} ${r.TF?'滤波':'无滤波'}: ${r.posMonths}/${r.months}月正 $${r.total.toFixed(0)} (多$${r.lReal.toFixed(0)} 空$${r.sReal.toFixed(0)}) 回撤$${r.maxDD.toFixed(0)}`);
}
const perfect = results.filter(r => r.posMonths === r.months && r.maxDD < r.total * 0.5);
console.log('\n全月正收益且回撤合理的方案:', perfect.length);
if (perfect.length) {
  const best = [...perfect].sort((a,b)=>b.total-a.total)[0];
  console.log('最优方案:', JSON.stringify({lot:best.lot,TP:best.TP,STEP:best.STEP,MAX:best.MAX,MARTIN:best.MARTIN,TF:best.TF}));
  console.log('总收益 $'+best.total.toFixed(0), '回撤 $'+best.maxDD.toFixed(0));
  console.log('月度:', Object.entries(best.monthPnl).map(([m,v])=>`${m}:${v>0?'+':''}${v}`).join('  '));
}
