const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
  const errs = [];
  page.on('pageerror', e => errs.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errs.push('console:' + m.text()); });
  await page.goto('http://43.164.191.137/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(6000);

  const r = await page.evaluate(() => {
    const out = {};
    const txt = id => { const e = document.getElementById(id); return e ? e.innerText : '(missing)'; };
    // 盈利曲线
    const pc = document.getElementById('utProfit');
    out.profit = pc ? {
      head: (pc.querySelector('.ui-pc-head') || {}).innerText,
      hint: (pc.querySelector('.ui-pc-hint') || {}).innerText,
      dots: pc.querySelectorAll('circle').length,
      xlabels: [...pc.querySelectorAll('svg text')].slice(-5).map(t => t.textContent)
    } : '(missing)';
    // 两个时间曲线
    for (const id of ['curveMarginBox', 'curveDualBox']) {
      const b = document.getElementById(id);
      out[id] = b ? {
        head: (b.querySelector('.ui-pc-head') || {}).innerText,
        hint: (b.querySelector('.ui-pc-hint') || {}).innerText,
        dots: b.querySelectorAll('circle').length,
        xlabels: [...b.querySelectorAll('svg text')].slice(-5).map(t => t.textContent)
      } : '(missing)';
    }
    out.errors = window.__errs || [];
    return out;
  });
  console.log(JSON.stringify(r, null, 2));
  console.log('PAGE ERRORS:', errs.length, errs.slice(0, 5));
  await page.screenshot({ path: 'C:/Users/49307/WorkBuddy/2026-12-12-16-14-21/work/verify-30d.png', fullPage: true });
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
