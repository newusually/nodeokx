/* verify-surge.js —— 验证: 顶部K线概率标记 / 右侧信号只剩SurgeProb / 交易系统 */
const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch({ headless: true });
  const p = await b.newPage({ viewport: { width: 1500, height: 1000 } });
  const errs = [];
  p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://43.164.191.137/?period=15m', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await p.waitForTimeout(12000);

  const api = async u => (await (await p.evaluate.fetch ? fetch : fetch)(u)).json ? await p.evaluate(async u2 => { const r = await fetch(u2); return r.json(); }, u) : null;

  // 1) 概率标记 API（页面内 fetch，同源）
  const marks15 = await p.evaluate(async () => {
    const r = await fetch('/api/surge/marks?symbol=BTC-USDT-SWAP&period=15m&th=0.2'); return r.json();
  });
  console.log('[1] 15m概率标记:', (marks15.marks || []).length, '处 · stats', JSON.stringify(marks15.stats));
  const marks5 = await p.evaluate(async () => {
    const r = await fetch('/api/surge/marks?symbol=BTC-USDT-SWAP&period=5m&th=0.2'); return r.json();
  });
  console.log('[2] 5m概率标记:', (marks5.marks || []).length, '处 · model存在:', marks5.model);

  // 2) 右侧买入信号（应为空或仅SurgeProb）
  const sigs = await p.evaluate(async () => {
    const r = await fetch('/api/signals?limit=1000&offset=0&mode=spike&dir=buy&asc=1'); return r.json();
  });
  const rows = sigs.rows || sigs.items || [];
  const strategies = {};
  rows.forEach(r => { strategies[r.strategy || '?'] = (strategies[r.strategy || '?'] || 0) + 1; });
  console.log('[3] 右侧买入信号:', rows.length, '条 · 策略分布', JSON.stringify(strategies));

  // 3) signal-map（K线火箭数据源）
  const sm = await p.evaluate(async () => {
    const r = await fetch('/api/signal-map?mode=spike'); return r.json();
  });
  console.log('[4] signal-map 行数:', (sm.rows || []).length);

  // 4) 统一表回测信号（sim_signal）
  const uni = await p.evaluate(async () => {
    const r = await fetch('/api/unified?kind=signal&period=15m&all=1'); return r.json();
  });
  const urows = (uni.rows || []).filter(r => (r.strategy || '').includes('SurgeProb') || (r.detail || '').includes('暴涨'));
  console.log('[5] 统一表 SurgeProb 信号:', urows.length, '条 · 样例', urows[0] ? urows[0].time + ' ' + urows[0].symbol + ' ' + urows[0].side + ' ' + (urows[0].detail || urows[0].strategy || '') : 'none');

  // 5) 顶部K线截图（概率火箭应出现在K线下方）
  await p.screenshot({ path: 'verify-top-kline.png' });
  console.log('[6] 页面JS错误:', errs.length ? errs.slice(0, 3) : '无');

  // 6) 交易系统状态
  const acc = await p.evaluate(async () => { const r = await fetch('/api/okx/account?mode=sim'); return r.json(); });
  console.log('[7] 模拟账户:', JSON.stringify(acc.j || acc).slice(0, 200));

  await b.close();
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
