/**
 * monthly-adaptive.js —— 趋势自适应网格: 目标每月都赚钱
 * 核心: 用更长周期EMA(日线级)判断主趋势, 上涨月只做多网格, 下跌月只做空网格, 震荡月双向
 * 约束: 0.1手=7美金保证金, $1000本金, 每点$0.7/0.1手
 */
'use strict';
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/home/ubuntu/hqzx-sdk/data/nasdaq-link.sqlite', { readOnly: true });
const bars = db.prepare("SELECT ts,o,h,l,c FROM bars WHERE symbol='TECH100' AND period='M15' ORDER BY ts").all();
db.close();
const N = bars.length, CAP = 1000;
const M01 = 7, P01 = 0.7;

// 长周期趋势: EMA 480根(约8天) vs EMA 96根(1.5天); 斜率判断
const EMA_L = 480, EMA_S = 96;
const el = new Array(N), es = new Array(N);
let l = bars[0].c, s = bars[0].c;
for (let i = 0; i < N; i++) {
  l = i === 0 ? bars[0].c : bars[i].c * 2 / (EMA_L + 1) + l * (EMA_L - 1) / (EMA_L + 1); el[i] = l;
  s = i === 0 ? bars[0].c : bars[i].c * 2 / (EMA_S + 1) + s * (EMA_S - 1) / (EMA_S + 1); es[i] = s;
}
// 趋势状态: 1多头趋势 -1空头趋势 0震荡
function trend(i) {
  const slope = (es[i] - es[Math.max(0, i - 48)]) / es[Math.max(0, i - 48)]; // 半天斜率
  const sep = (es[i] - el[i]) / el[i];
  if (sep > 0.004 && slope > 0.0005) return 1;
  if (sep < -0.004 && slope < -0.0005) return -1;
  return 0;
}

function run(p) {
  const { TP, STEP, MAX, MARTIN, TREND_MODE, lot = 0.1 } = p;
  const marginLot = M01 * (lot / 0.1), usdPt = P01 * (lot / 0.1);
  let cash = CAP, lPos = [], sPos = [], marginUsed = 0;
  const monthly = {};
  let peak = CAP, maxDD = 0;
  for (let i = 0; i < N; i++) {
    const px = bars[i].c, ym = new Date(bars[i].ts).toISOString().slice(0, 7);
    if (!monthly[ym]) monthly[ym] = { eq: CAP };
    const tr = TREND_MODE ? trend(i) : 0;
    const allowLong = tr !== -1;  // 空头趋势不开多
    const allowShort = tr !== 1;  // 多头趋势不开空

    if (lPos.length) {
      const tl = lPos.reduce((a,x)=>a+x.lots,0), avg = lPos.reduce((a,x)=>a+x.price*x.lots,0)/tl;
      if (px >= avg + TP || (tr === -1 && px <= avg - TP * 2)) {
        const pnl = lPos.reduce((a,x)=>a+(px-x.price)*x.lots,0)*usdPt;
        cash += pnl; marginUsed -= tl * marginLot; lPos = [];
      } else if (px <= avg - STEP && lPos.length < MAX && cash - marginUsed > 50) {
        const nl = +(lPos[lPos.length-1].lots * MARTIN).toFixed(3);
        if (marginUsed + nl*marginLot <= cash*0.85) { lPos.push({price:px,lots:nl}); marginUsed += nl*marginLot; }
      }
    } else if (allowLong) { lPos.push({price:px,lots:lot}); marginUsed += lot*marginLot; }

    if (sPos.length) {
      const tl = sPos.reduce((a,x)=>a+x.lots,0), avg = sPos.reduce((a,x)=>a+x.price*x.lots,0)/tl;
      if (px <= avg - TP || (tr === 1 && px >= avg + TP * 2)) {
        const pnl = sPos.reduce((a,x)=>a+(x.price-px)*x.lots,0)*usdPt;
        cash += pnl; marginUsed -= tl * marginLot; sPos = [];
      } else if (px >= avg + STEP && sPos.length < MAX && cash - marginUsed > 50) {
        const nl = +(sPos[sPos.length-1].lots * MARTIN).toFixed(3);
        if (marginUsed + nl*marginLot <= cash*0.85) { sPos.push({price:px,lots:nl}); marginUsed += nl*marginLot; }
      }
    } else if (allowShort) { sPos.push({price:px,lots:lot}); marginUsed += lot*marginLot; }

    const fl = lPos.reduce((a,x)=>a+(px-x.price)*x.lots,0)*usdPt;
    const fs = sPos.reduce((a,x)=>a+(x.price-px)*x.lots,0)*usdPt;
    const eq = cash + fl + fs;
    monthly[ym].eq = eq;
    if (eq > peak) peak = eq;
    if (peak - eq > maxDD) maxDD = peak - eq;
  }
  const months = Object.keys(monthly).sort();
  let pos = 0, total = 0; const mp = {};
  for (let i = 0; i < months.length; i++) {
    const pnl = monthly[months[i]].eq - (i ? monthly[months[i-1]].eq : CAP);
    mp[months[i]] = +pnl.toFixed(0); total += pnl; if (pnl > 0) pos++;
  }
  return { pos, total, mp, maxDD, months: months.length };
}

console.log('=== 趋势自适应网格参数搜索 ===');
const results = [];
for (const TP of [8,10,12,15,20,25]) for (const STEP of [8,10,12,15,20]) {
  if (STEP > TP*1.5) continue;
  for (const MAX of [3,5,8]) for (const MARTIN of [1,1.3,1.5]) {
    const r = run({TP,STEP,MAX,MARTIN,TREND_MODE:true});
    results.push({TP,STEP,MAX,MARTIN,...r});
  }
}
results.sort((a,b)=>b.pos-a.pos||b.total-a.total||a.maxDD-b.maxDD);
console.log('\nTop 15:');
for (const r of results.slice(0,15)) console.log(`TP${r.TP} S${r.STEP} MAX${r.MAX} M${r.MARTIN}: ${r.pos}/${r.months}月正 $${r.total.toFixed(0)} 回撤$${r.maxDD.toFixed(0)}`);
const perfect = results.filter(r=>r.pos===r.months);
console.log('\n全月正方案:',perfect.length);
if(perfect.length){const b=[...perfect].sort((a,b)=>b.total-a.total)[0];console.log('最优:',JSON.stringify({TP:b.TP,STEP:b.STEP,MAX:b.MAX,MARTIN:b.MARTIN}),'总$'+b.total.toFixed(0),'回撤$'+b.maxDD.toFixed(0));console.log('月度:',Object.entries(b.mp).map(([m,v])=>`${m}:${v>0?'+':''}${v}`).join('  '));}
// 对比: 无趋势过滤最优
const noTr=[];for(const TP of [8,10,12,15,20,25])for(const STEP of [8,10,12,15,20]){if(STEP>TP*1.5)continue;for(const MAX of [3,5,8])for(const MARTIN of [1,1.3,1.5]){const r=run({TP,STEP,MAX,MARTIN,TREND_MODE:false});noTr.push({TP,STEP,MAX,MARTIN,...r});}}
noTr.sort((a,b)=>b.pos-a.pos||b.total-a.total);
console.log('\n无趋势过滤最优:',noTr[0].pos+'/'+noTr[0].months,'月正 $'+noTr[0].total.toFixed(0));
// 各方案月度明细(最佳无过滤)
console.log('  月度:',Object.entries(noTr[0].mp).map(([m,v])=>`${m}:${v>0?'+':''}${v}`).join('  '));
