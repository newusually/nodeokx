'use strict';
/**
 * 验证: 三线(TECH100/SP500/DJ30)同时上涨时, TECH100 未来1h暴涨概率是否提升
 * 暴涨定义: 未来4根M15内最高价相对当前收盘涨幅 >= 0.3% (~80点) / 0.15% (~40点)
 * 对比基准 + 各条件组
 */
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/home/ubuntu/hqzx-sdk/data/nasdaq-link.sqlite', { readOnly: true });
function load(sym) { return db.prepare("SELECT ts,o,h,l,c FROM bars WHERE symbol=? AND period='M15' ORDER BY ts").all(sym); }
const tech = load('TECH100'), sp = load('SP500'), dj = load('DJ30');
db.close();
console.log('bars TECH100/SP500/DJ30 =', tech.length, sp.length, dj.length);

const ms = new Map(sp.map(b => [b.ts, b])), md = new Map(dj.map(b => [b.ts, b]));
const R = [];
for (const t of tech) {
  const s = ms.get(t.ts), d = md.get(t.ts);
  if (!s || !d) continue;
  R.push({ ts: t.ts, t: { o: t.o, c: t.c, h: t.h, l: t.l }, s: { o: s.o, c: s.c }, d: { o: d.o, c: d.c } });
}
console.log('时间戳对齐后', R.length, '根');

const H = 4; // 未来1小时
for (let i = 0; i < R.length; i++) {
  let mx = -Infinity;
  for (let k = 1; k <= H && i + k < R.length; k++) mx = Math.max(mx, R[i + k].t.h);
  R[i].fwd = mx > 0 ? (mx / R[i].t.c - 1) : 0;
  R[i].surg03 = R[i].fwd >= 0.003 ? 1 : 0;
  R[i].surg015 = R[i].fwd >= 0.0015 ? 1 : 0;
  R[i].tb = R[i].t.c / R[i].t.o - 1;
  R[i].sb = R[i].s.c / R[i].s.o - 1;
  R[i].db = R[i].d.c / R[i].d.o - 1;
  let vol = 0, cnt = 0;
  for (let j = Math.max(1, i - 8); j < i; j++) { vol += Math.abs(R[j].t.c / R[j - 1].t.c - 1); cnt++; }
  R[i].vol = cnt ? vol / cnt : 0;
}
const vs = R.map(r => r.vol).filter(v => v > 0).sort((a, b) => a - b);
const vhi = vs[Math.floor(vs.length * 0.8)] || 0.00131;
for (let i = 4; i < R.length; i++) {
  R[i].tmom = R[i].t.c / R[i - 4].t.c - 1;
  R[i].smom = R[i].s.c / R[i - 4].s.c - 1;
  R[i].dmom = R[i].d.c / R[i - 4].d.c - 1;
}

function stat(name, arr, base) {
  if (!arr.length) { console.log(name.padEnd(32), '样本0'); return; }
  const s3 = arr.reduce((a, r) => a + r.surg03, 0), s15 = arr.reduce((a, r) => a + r.surg015, 0);
  const p3 = s3 / arr.length * 100, p15 = s15 / arr.length * 100;
  const lift = base ? (p3 / base * 100 - 100) : 0;
  console.log(name.padEnd(32),
    'n=' + String(arr.length).padStart(5),
    '暴涨0.3%=' + p3.toFixed(1).padStart(5) + '%',
    '0.15%=' + p15.toFixed(1).padStart(5) + '%',
    base ? ('提升' + (lift >= 0 ? '+' : '') + lift.toFixed(0) + '%') : '');
}

const V = R.slice(8);
const b3 = V.reduce((a, r) => a + r.surg03, 0) / V.length * 100;
console.log('\n基准暴涨率(0.3%) =', b3.toFixed(2) + '%', ' VOL_HI(80分位) =', vhi.toFixed(6));
console.log('\n=== 单线 vs 三线同时 ===');
stat('全样本基准', V, b3);
stat('TECH100单线收阳', V.filter(r => r.tb > 0), b3);
stat('三线同时收阳', V.filter(r => r.tb > 0 && r.sb > 0 && r.db > 0), b3);
stat('三线同时收阴', V.filter(r => r.tb < 0 && r.sb < 0 && r.db < 0), b3);
stat('三线4根动量同向上', V.filter(r => r.tmom > 0 && r.smom > 0 && r.dmom > 0), b3);
stat('三线4根动量同向下', V.filter(r => r.tmom < 0 && r.smom < 0 && r.dmom < 0), b3);
console.log('\n=== 叠加高波动 ===');
stat('高波动(vol>80分位)', V.filter(r => r.vol >= vhi), b3);
stat('高波动+三线同时收阳', V.filter(r => r.vol >= vhi && r.tb > 0 && r.sb > 0 && r.db > 0), b3);
stat('高波动+单线收阳', V.filter(r => r.vol >= vhi && r.tb > 0), b3);
stat('高波动+动量三线上', V.filter(r => r.vol >= vhi && r.tmom > 0 && r.smom > 0 && r.dmom > 0), b3);
console.log('\n=== 大阳线叠加 ===');
stat('TECH100大阳>0.15%', V.filter(r => r.tb > 0.0015), b3);
stat('三线收阳+TECH大阳', V.filter(r => r.tb > 0 && r.sb > 0 && r.db > 0 && r.tb > 0.0015), b3);
stat('高波动+三线收阳+大阳', V.filter(r => r.vol >= vhi && r.tb > 0 && r.sb > 0 && r.db > 0 && r.tb > 0.0015), b3);

// 统计显著性: 三线同时收阳 vs 其余, 两比例z检验
function ztest(a, b) {
  const n1 = a.length, n2 = b.length;
  const p1 = a.reduce((x, r) => x + r.surg03, 0) / n1;
  const p2 = b.reduce((x, r) => x + r.surg03, 0) / n2;
  const pp = (a.reduce((x, r) => x + r.surg03, 0) + b.reduce((x, r) => x + r.surg03, 0)) / (n1 + n2);
  const z = (p1 - p2) / Math.sqrt(pp * (1 - pp) * (1 / n1 + 1 / n2));
  return { p1: p1 * 100, p2: p2 * 100, z: z };
}
const triUp = V.filter(r => r.tb > 0 && r.sb > 0 && r.db > 0);
const triOther = V.filter(r => !(r.tb > 0 && r.sb > 0 && r.db > 0));
const zr = ztest(triUp, triOther);
console.log('\n=== 显著性(三线收阳 vs 其他) ===');
console.log('三线收阳暴涨率', zr.p1.toFixed(2) + '%', '其他', zr.p2.toFixed(2) + '%', 'z =', zr.z.toFixed(2), '(|z|>1.96 为95%显著)');
