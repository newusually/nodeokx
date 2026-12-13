/**
 * monthly-report.js —— 多空双向网格 月度盈亏报表 + 参数对比
 * 落库 link_monthly / link_params, 供面板展示
 * 注: 点数口径(1点=1单位), 0.1手的美元换算按用户锚点标注
 */
'use strict';
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/home/ubuntu/hqzx-sdk/data/nasdaq-link.sqlite');
db.exec(`CREATE TABLE IF NOT EXISTS link_monthly (ym TEXT PRIMARY KEY, longPnl REAL, shortPnl REAL, total REAL, tradeCnt INTEGER, trend TEXT);
CREATE TABLE IF NOT EXISTS link_params (k TEXT PRIMARY KEY, v TEXT);`);
const bars = db.prepare("SELECT ts,o,h,l,c FROM bars WHERE symbol='TECH100' AND period='M15' ORDER BY ts").all();
db.close();
const N = bars.length;

// 用分析引擎同款网格(止盈10点,浮亏10点加仓,5层,等权), 按月记账
function runGrid(TP, STEP, MAX) {
  let lp = [], sp = [], lReal = 0, sReal = 0;
  const monthly = {};
  let prevFloat = 0;
  for (const b of bars) {
    const p = b.c, ym = new Date(b.ts).toISOString().slice(0,7);
    if (!monthly[ym]) monthly[ym] = {l:0,s:0,cnt:0};
    if (lp.length) {
      const avg = lp.reduce((a,x)=>a+x,0)/lp.length;
      if (p>=avg+TP) {const v=(p-avg)*lp.length;lReal+=v;monthly[ym].l+=v;monthly[ym].cnt+=lp.length;lp=[];}
      else if(p<=avg-STEP&&lp.length<MAX) lp.push(p);
    } else lp.push(p);
    if (sp.length) {
      const avg = sp.reduce((a,x)=>a+x,0)/sp.length;
      if (p<=avg-TP) {const v=(avg-p)*sp.length;sReal+=v;monthly[ym].s+=v;monthly[ym].cnt+=sp.length;sp=[];}
      else if(p>=avg+STEP&&sp.length<MAX) sp.push(p);
    } else sp.push(p);
    // 月末mark-to-market: 每月最后一根时把浮动变动计入当月
    const nextYm = bars[bars.indexOf(b)+1] ? new Date(bars[bars.indexOf(b)+1].ts).toISOString().slice(0,7) : null;
    if (nextYm !== ym) {
      const fl = (lp.length?(p-lp.reduce((a,x)=>a+x,0)/lp.length)*lp.length:0) + (sp.length?(sp.reduce((a,x)=>a+x,0)/sp.length-p)*sp.length:0);
      const delta = fl - prevFloat;
      // 浮动按多空占比分摊
      const lr = lp.length?Math.abs(fl):0, sr = sp.length?Math.abs(fl):0, tot=lr+sr||1;
      monthly[ym].l += delta*lr/tot; monthly[ym].s += delta*sr/tot;
      prevFloat = fl;
    }
  }
  return { m: monthly, lReal, sReal };
}

// 主方案: TP10 STEP10 MAX5
const { m, lReal, sReal } = runGrid(10, 10, 5);
// 趋势标签
const trendMap = {};
for (const b of bars) { const ym=new Date(b.ts).toISOString().slice(0,7); if(!trendMap[ym])trendMap[ym]={o:b.c,c:b.c}; trendMap[ym].c=b.c; }

const db2 = new DatabaseSync('/home/ubuntu/hqzx-sdk/data/nasdaq-link.sqlite');
db2.exec('DELETE FROM link_monthly;');
const ins = db2.prepare('INSERT INTO link_monthly(ym,longPnl,shortPnl,total,tradeCnt,trend) VALUES(?,?,?,?,?,?)');
for (const [ym, v] of Object.entries(m)) {
  const t = trendMap[ym] ? ((trendMap[ym].c/trendMap[ym].o-1)*100) : 0;
  const trend = t > 2 ? '单边上涨' : (t < -2 ? '单边下跌' : '震荡');
  ins.run(ym, +v.l.toFixed(1), +v.s.toFixed(1), +(v.l+v.s).toFixed(1), v.cnt, trend + '(' + t.toFixed(1) + '%)');
}
// 参数对比(几个代表方案)
db2.exec('DELETE FROM link_params;');
const ip = db2.prepare('INSERT INTO link_params(k,v) VALUES(?,?)');
for (const [TP, STEP, MAX] of [[10,10,5],[12,12,8],[8,10,5],[15,15,5],[20,20,8],[5,5,8],[25,15,8]]) {
  const r = runGrid(TP, STEP, MAX);
  const months = Object.values(r.m);
  const pos = months.filter(x => x.l+x.s > 0).length;
  const both = months.filter(x => x.l>0 && x.s>0).length;
  ip.run(`TP${TP}_S${STEP}_M${MAX}`, JSON.stringify({TP,STEP,MAX,posMonths:pos,bothMonths:both,total:+(r.lReal+r.sReal).toFixed(0),l:+r.lReal.toFixed(0),s:+r.sReal.toFixed(0)}));
}
ip.run('note','0.1手=7美金保证金锚点; 点数为策略口径未乘合约乘数');
ip.run('updatedAt', String(Date.now()));
db2.close();
console.log('月度报表:');
for (const [ym,v] of Object.entries(m)) console.log(ym, '多'+v.l.toFixed(0), '空'+v.s.toFixed(0), '总'+(v.l+v.s).toFixed(0), trendMap[ym]?((trendMap[ym].c/trendMap[ym].o-1)*100).toFixed(1)+'%':'');
console.log('总: 多'+lReal.toFixed(0), '空'+sReal.toFixed(0), '= '+(lReal+sReal).toFixed(0)+'点');
