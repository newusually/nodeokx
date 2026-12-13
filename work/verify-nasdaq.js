const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errs = [];
  page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  page.on('pageerror', e => errs.push('PAGEERR ' + e.message));
  await page.goto('http://43.164.191.137/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(4000);
  const r = await page.evaluate(() => {
    const host = document.getElementById('nasdaqLinkHost');
    if (!host) return { mounted: false };
    return {
      mounted: true,
      stats: document.getElementById('nlStats')?.innerText.slice(0, 400),
      curveSvg: document.getElementById('nlCurve')?.querySelectorAll('svg').length,
      zSvg: document.getElementById('nlZ')?.querySelectorAll('svg').length,
      btSvg: document.getElementById('nlBt')?.querySelectorAll('svg').length,
      monthSvg: document.getElementById('nlMonth')?.querySelectorAll('svg').length,
      sigRows: document.getElementById('nlSigBody')?.querySelectorAll('tr').length,
      sigStat: document.getElementById('nlSigStat')?.innerText,
      monthStat: document.getElementById('nlMonthStat')?.innerText,
      height: host.offsetHeight
    };
  });
  console.log(JSON.stringify(r, null, 2));
  console.log('ERRORS:', errs.slice(0, 10).join(' | ') || 'none');
  await page.locator('#nasdaqLinkHost').scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'C:/Users/49307/WorkBuddy/2026-12-12-16-14-21/work/verify-nasdaq.png', fullPage: false });
  await browser.close();
})();
