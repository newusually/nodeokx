'use strict';
/** 导出每个品种/周期最近 N 根K线样本 CSV，用于 GitHub 数据样本（不传全库7G） */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const OUT = '/home/github-export/kline-samples';
const N = 50;
fs.mkdirSync(OUT, { recursive: true });

function csvCell(v) { return v === null || v === undefined ? '' : /[",\n\r]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v); }

let files = 0, rows = 0;
for (const period of ['15m', '5m']) {
  const dir = path.join(OUT, period);
  fs.mkdirSync(dir, { recursive: true });
  const dbs = fs.readdirSync(KDIR).filter(f => f.endsWith('-' + period + '.sqlite'));
  for (const f of dbs) {
    const sym = f.slice(0, -('-' + period + '.sqlite').length);
    try {
      const c = new DatabaseSync(path.join(KDIR, f), { readOnly: true });
      const r = c.prepare('SELECT ts,o,h,l,c,v,volCcy,volQuote,confirm,src FROM kline ORDER BY ts DESC LIMIT ?').all(N).reverse();
      c.close();
      if (!r.length) continue;
      const cols = ['ts', 'o', 'h', 'l', 'c', 'v', 'volCcy', 'volQuote', 'confirm', 'src'];
      const lines = [cols.join(',')];
      for (const row of r) lines.push(cols.map(k => csvCell(row[k])).join(','));
      fs.writeFileSync(path.join(dir, sym + '.csv'), lines.join('\n') + '\n');
      files++; rows += r.length;
    } catch (e) {}
  }
}
console.log('导出', files, '个样本文件,', rows, '行K线');
