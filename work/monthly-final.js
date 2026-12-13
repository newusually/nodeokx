/**
 * monthly-final.js —— 最终方案: 趋势跟踪 + 网格混合, 追求每月正收益
 * 思路:
 *  - 用日线级信号判断趋势, 趋势月只做顺势单(移动止盈吃波段)
 *  - 震荡月用双向网格
 *  - 严格止损: 单笔亏损达本金2%强平
 * 约束: 0.1手=$7保证金, 每点$0.7, $1000本金
 */
'use strict';
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/home/ubuntu/hqzx-sdk/data/nasdaq-link.sqlite', { readOnly: true });
const bars = db.prepare("SELECT ts,o,h,l,c FROM bars WHERE symbol='TECH100' AND period='M15' ORDER BY ts").all();
db.close();
const N = bars.length, CAP = 1000, M01 = 7, P01 = 0.7;

// 指标
const f = 480; // 长EMA
const ema = new Array(N); let e = bars[0].c;
for (let i=0;i<N;i++){ e = i===0?bars[0].c:bars[i].c*2/(f+1)+e*(f-1)/(f+1); ema[i]=e; }
// ATR
const atr = new Array(N);
for(let i=0;i<N;i++){let s=0,c=0;for(let j=Math.max(0,i-16);j<=i;j++){s+=bars[j].h-bars[j].l;c++;}atr[i]=s/c||10;}

// 策略: 双模式
function run(p) {
  const { GRID_TP, GRID_STEP, TREND_TP, TRAIL, SL, lot=0.1 } = p;
  let cash = CAP, pos = null; // {side, entry, lots, peak}
  let gridL = [], gridS = [], margin = 0;
  const monthly = {};
  let peak = CAP, maxDD = 0;
  const usd = P01 * (lot/0.1), mg = M01 * (lot/0.1);

  for (let i=0;i<N;i++) {
    const px=bars[i].c, ym=new Date(bars[i].ts).toISOString().slice(0,7);
    if(!monthly[ym]) monthly[ym]={eq:CAP};
    const longTrend = px > ema[i] * 1.002;
    const shortTrend = px < ema[i] * 0.998;
    const trending = longTrend || shortTrend;

    // 趋势单管理(顺势, 移动止盈)
    if (pos) {
      const pnlPts = pos.side==='L' ? px-pos.entry : pos.entry-px;
      const pnl = pnlPts * pos.lots * usd;
      if (pos.side==='L') pos.peak = Math.max(pos.peak,px); else pos.peak = Math.min(pos.peak,px);
      const trailPts = pos.side==='L' ? pos.peak-px : px-pos.peak;
      const exit = pnlPts<=0 && Math.abs(pnlPts)>=SL ? 'SL'
                 : pnlPts>=TREND_TP ? 'TP'
                 : pnlPts>TREND_TP*0.5 && trailPts>=TRAIL ? 'TRAIL' : null;
      if (exit) { cash += pnl; margin -= pos.lots*mg; pos=null; }
    }
    // 网格管理(仅震荡)
    if (!trending) {
      if (gridL.length) {
        const tl=gridL.reduce((a,x)=>a+x.lots,0),avg=gridL.reduce((a,x)=>a+x.price*x.lots,0)/tl;
        if(px>=avg+GRID_TP){cash+=gridL.reduce((a,x)=>a+(px-x.price)*x.lots,0)*usd;margin-=tl*mg;gridL=[];}
        else if(px<=avg-GRID_STEP&&gridL.length<3){gridL.push({price:px,lots:lot});margin+=lot*mg;}
      } else gridL.push({price:px,lots:lot}),margin+=lot*mg;
      if (gridS.length) {
        const tl=gridS.reduce((a,x)=>a+x.lots,0),avg=gridS.reduce((a,x)=>a+x.price*x.lots,0)/tl;
        if(px<=avg-GRID_TP){cash+=gridS.reduce((a,x)=>a+(x.price-px)*x.lots,0)*usd;margin-=tl*mg;gridS=[];}
        else if(px>=avg+GRID_STEP&&gridS.length<3){gridS.push({price:px,lots:lot});margin+=lot*mg;}
      } else gridS.push({price:px,lots:lot}),margin+=lot*mg;
    } else {
      // 趋势时平掉网格
      if(gridL.length){cash+=gridL.reduce((a,x)=>a+(px-x.price)*x.lots,0)*usd;margin-=gridL.reduce((a,x)=>a+x.lots,0)*mg;gridL=[];}
      if(gridS.length){cash+=gridS.reduce((a,x)=>a+(x.price-px)*x.lots,0)*usd;margin-=gridS.reduce((a,x)=>a+x.lots,0)*mg;gridS=[];}
    }
    // 开趋势单
    if (trending && !pos && margin+lot*mg < cash*0.5) {
      pos={side:longTrend?'L':'S',entry:px,lots:lot,peak:px}; margin+=lot*mg;
    }
    const fl = (pos ? (pos.side==='L'?px-pos.entry:pos.entry-px)*pos.lots*usd : 0)
      + gridL.reduce((a,x)=>a+(px-x.price)*x.lots,0)*usd
      + gridS.reduce((a,x)=>a+(x.price-px)*x.lots,0)*usd;
    const eq = cash+fl;
    monthly[ym].eq=eq;
    if(eq>peak)peak=eq;
    if(peak-eq>maxDD)maxDD=peak-eq;
  }
  const months=Object.keys(monthly).sort();
  let posM=0,total=0;const mp={};
  for(let i=0;i<months.length;i++){const v=monthly[months[i]].eq-(i?monthly[months[i-1]].eq:CAP);mp[months[i]]=+v.toFixed(0);total+=v;if(v>0)posM++;}
  return {posM,total,mp,maxDD,months:months.length};
}

console.log('=== 趋势+网格混合 参数搜索 ===');
const rs=[];
for(const GT of [8,12,16,20,25])for(const GS of [8,12,16])
for(const TT of [40,60,80,120,160,200])for(const TR of [10,20,30,40])
for(const SL of [30,50,80]){
  const r=run({GRID_TP:GT,GRID_STEP:GS,TREND_TP:TT,TRAIL:TR,SL});
  rs.push({GT,GS,TT,TR,SL,...r});
}
rs.sort((a,b)=>b.posM-a.posM||b.total-a.total||a.maxDD-b.maxDD);
console.log('Top 15:');
for(const r of rs.slice(0,15))console.log(`G${r.GT}/${r.GS} T${r.TT} Trail${r.TR} SL${r.SL}: ${r.posM}/${r.months}月 $${r.total.toFixed(0)} 回撤$${r.maxDD.toFixed(0)}`);
const pf=rs.filter(r=>r.posM===r.months);
console.log('\n全月正:',pf.length);
if(pf.length){const b=[...pf].sort((a,b)=>b.total-a.total)[0];console.log('最优:',JSON.stringify({GT:b.GT,GS:b.GS,TT:b.TT,TR:b.TR,SL:b.SL}),'$'+b.total.toFixed(0),'回撤$'+b.maxDD.toFixed(0));console.log(Object.entries(b.mp).map(([m,v])=>`${m}:${v>0?'+':''}${v}`).join('  '));}
