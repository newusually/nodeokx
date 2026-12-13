'use strict';
/**
 * clear-old-signals.js —— 删除全部旧买入信号（用户 2026-12-12 指令）
 * 遍历所有品种 1m 库的 signal 表，清空旧趋势信号（含 isBuy/isSell 全部行）。
 * 新信号由 SurgeProb 引擎重新产生。备份每张表到 signal_bak_YYYYMMDD 表。
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const files = fs.readdirSync(KDIR).filter(f => /-(1m|3m|5m|15m)\.sqlite$/.test(f));
let cleaned = 0, totalRows = 0;
for (const f of files) {
  const full = path.join(KDIR, f);
  try {
    const c = new DatabaseSync(full);
    const t = c.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='signal'").get();
    if (!t) { c.close(); continue; }
    const n = c.prepare('SELECT COUNT(*) n FROM signal').get().n;
    if (!n) { c.close(); continue; }
    const bakName = 'signal_bak_' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    c.exec('ALTER TABLE signal RENAME TO ' + bakName);
    c.exec(`CREATE TABLE signal (
      ts INTEGER PRIMARY KEY, mode TEXT, buy REAL, sell REAL, buy1 REAL, sell1 REAL,
      isBuy INTEGER, isSell INTEGER, signalType TEXT, close REAL, notifiedAt INTEGER,
      createdAt INTEGER, msg TEXT, period TEXT, strategy TEXT)`);
    try { c.exec('ALTER TABLE signal ADD COLUMN notifiedDir TEXT'); } catch (e) {}
    c.close();
    cleaned++; totalRows += n;
    console.log(f, '旧信号', n, '行 → 备份表', bakName);
  } catch (e) { console.error(f, '清理失败:', e.message); }
}
console.log('完成: 清理', cleaned, '个品种, 共', totalRows, '行旧信号已备份');
