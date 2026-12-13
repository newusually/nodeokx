'use strict';
/**
 * train-all-symbols.js —— 全合约逐个训练暴涨概率专属模型（低内存·断点续训·低功耗 2026-12-13）
 * 一次只装一个品种的K线（整段连续、按时间截尾），SM.train 完成后立即释放内存。
 * 专属模型存 surge_model(symbol=品种)，loadModel 品种优先、无则回退全局模型 → 品种概率校准更准。
 * ★绝不步长抽样（会放大训练视界导致校准错位）；★绝不跨品种拼接。
 * 断点：train-all-done.json；全部完成写 train-all-symbols-done.flag
 */
const fs = require('fs');
const path = require('path');
const SM = require('./surge-model');
const { DatabaseSync } = require('node:sqlite');

const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const HORIZON = { '15m': 4, '5m': 4 };
const PERIOD_MS = { '15m': 900000, '5m': 300000 };
const MIN_BARS = { '15m': 6000, '5m': 6000 };
const MIN_DAYS = 60;
const MAXBARS = 300000;   // 单品种时间截尾上限（1m 若有全年525k → 截到最近~208天，保持连续）
const SLEEP_MS = 0;       // 品种间隔（并行分片后不再需要；2核机器不留空转）
const TRAIN_WORKERS = +(process.env.TRAIN_WORKERS || 1);
const TRAIN_ID = +(process.env.TRAIN_ID || 0);
const DONE_FILE = TRAIN_WORKERS > 1 ? '/home/ubuntu/train-all-done-' + TRAIN_ID + '.json' : '/home/ubuntu/train-all-done.json';

function loadBars(sym, period) {
  const f = path.join(KDIR, sym + '-' + period + '.sqlite');
  if (!fs.existsSync(f)) return null;
  let rows = null;
  for (let attempt = 0; attempt < 3 && !rows; attempt++) {   // 库锁瞬态重试
    let c;
    try { c = new DatabaseSync(f, { readOnly: true }); }
    catch (e) { return null; }
    try {
      const st = c.prepare('SELECT COUNT(*) n, MIN(ts) t0, MAX(ts) t1 FROM kline WHERE confirm=1').get();
      if (!st.n || st.t0 > Date.now() - MIN_DAYS * 86400000) { c.close(); return null; }
      const cut = st.t1 - MAXBARS * PERIOD_MS[period];
      rows = c.prepare('SELECT ts,o,h,l,c FROM kline WHERE confirm=1 AND ts >= ? ORDER BY ts ASC').all(cut);
      c.close();
    } catch (e) {
      try { c.close(); } catch (e2) {}
      rows = null;
      if (attempt < 2) { const t0 = Date.now(); while (Date.now() - t0 < 1500) {} }
    }
  }
  return rows;
}

// 边下载边训练：循环扫描，数据不足/失败的品种不写done，下一轮重试。
// 只有成功训练才写 done（永久完成）。每轮结束睡 SCAN_INTERVAL 再扫，抓新下载的数据。
const SCAN_INTERVAL = +(process.env.SCAN_INTERVAL || 60) * 1000; // 默认60秒
const MAX_IDLE_ROUNDS = +(process.env.MAX_IDLE_ROUNDS || 0);      // 0=无限循环(常驻)

(async () => {
  let done = {};
  try { done = JSON.parse(fs.readFileSync(DONE_FILE, 'utf8')); } catch (e) {}
  const periods = ['15m', '5m'];
  let idleRounds = 0;
  while (true) {
    let roundTrained = 0, roundSkip = 0, roundFail = 0;
    for (const period of periods) {
      const allSyms = fs.readdirSync(KDIR)
        .filter(f => f.endsWith('-' + period + '.sqlite'))
        .map(f => f.slice(0, -('.' + period + '.sqlite').length));
      const syms = allSyms.filter((_, i) => i % TRAIN_WORKERS === TRAIN_ID);
      for (const sym of syms) {
        const key = sym + '|' + period;
        if (done[key] && done[key].th !== undefined) { roundSkip++; continue; }
        const bars = loadBars(sym, period);
        // 数据不足：不写done，下轮重试（下载进程可能正在补这个品种）
        if (!bars || bars.length < (MIN_BARS[period] || 4000)) { roundFail++; continue; }
        try {
          const m = SM.train(bars, HORIZON[period] || 4, sym, period);
          done[key] = { th: m.th, base: m.base, acc: m.acc, n: m.n };
          roundTrained++;
          fs.writeFileSync(DONE_FILE, JSON.stringify(done)); // 训一个存一个，断点精确
          if (roundTrained % 10 === 0 || roundTrained === 1)
            console.log('[' + period + '] 累计新训 ' + roundTrained + ' (最近 ' + sym + ' th=' + (m.th * 100).toFixed(2) + '% acc=' + m.acc + '%)');
        } catch (e) {
          roundFail++; // 库锁等瞬态失败：不写done，下轮重试
          if (roundFail % 20 === 0) console.error('重试中 ' + sym + ' ' + period + ': ' + e.message);
        }
        await new Promise(r => setTimeout(r, SLEEP_MS));
      }
    }
    const okCount = Object.values(done).filter(v => v.th !== undefined).length;
    console.log('== 轮次完成: 本轮训 ' + roundTrained + ' / 待数据或重试 ' + roundFail + ' / 累计成功 ' + okCount + ' ==');
    if (roundTrained === 0) idleRounds++; else idleRounds = 0;
    if (MAX_IDLE_ROUNDS > 0 && idleRounds >= MAX_IDLE_ROUNDS) break;
    await new Promise(r => setTimeout(r, SCAN_INTERVAL));
  }
  fs.writeFileSync('/home/ubuntu/train-all-symbols-done-' + TRAIN_ID + '.flag', String(Date.now()));
  console.log('== worker ' + TRAIN_ID + ' 退出 ==');
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
