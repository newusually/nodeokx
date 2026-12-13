'use strict';
/** 导出 trades.sqlite 各表为 CSV，用于 GitHub 数据样本发布 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const SRC = '/home/ubuntu/hqzx-sdk/data/trades.sqlite';
const OUT = '/home/github-export';
const c = new DatabaseSync(SRC, { readOnly: true });

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

for (const t of ['surge_model', 'trades', 'sim_curve', 'sim_account', 'sim_signal', 'okx_symbols']) {
  try {
    const info = c.prepare(`PRAGMA table_info(${t})`).all();
    const cols = info.map(x => x.name);
    const rows = c.prepare(`SELECT * FROM ${t}`).all();
    const lines = [cols.join(',')];
    for (const r of rows) lines.push(cols.map(k => csvCell(r[k])).join(','));
    const f = path.join(OUT, t + '.csv');
    fs.writeFileSync(f, lines.join('\n') + '\n');
    console.log(t, rows.length, '行 ->', t + '.csv', (fs.statSync(f).size / 1024).toFixed(1) + 'KB');
  } catch (e) { console.error(t, 'FAIL', e.message); }
}
c.close();
