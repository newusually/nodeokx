'use strict';
const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  await page.goto('http://43.164.191.137/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(9000);

  const r = await page.evaluate(() => {
    const host = document.getElementById('nlKlineHost');
    const cv = host && host.querySelector('canvas');
    const stat = document.getElementById('nlKlineStat');
    const tools = host && host.querySelectorAll('.kchart-tools button');
    const info = host && host.querySelector('.kchart-info');
    return {
      hostExists: !!host,
      canvasCount: host ? host.querySelectorAll('canvas').length : 0,
      canvasSize: cv ? cv.width + 'x' + cv.height : null,
      tools: tools ? Array.from(tools).map(b => b.textContent.trim()) : [],
      info: info ? info.textContent : null,
      stat: stat ? stat.textContent : null
    };
  });
  console.log('=== 纳斯达克K线区块 ===');
  console.log(JSON.stringify(r, null, 2));

  // 周期切换测试
  await page.click('.nlKPer[data-p="M5"]');
  await page.waitForTimeout(7000);
  const r2 = await page.evaluate(() => {
    const host = document.getElementById('nlKlineHost');
    const info = host && host.querySelector('.kchart-info');
    const stat = document.getElementById('nlKlineStat');
    return { canvasCount: host ? host.querySelectorAll('canvas').length : 0, info: info ? info.textContent : null, stat: stat ? stat.textContent : null };
  });
  console.log('=== 切到M5 ===');
  console.log(JSON.stringify(r2, null, 2));

  // 缩放按钮测试
  const hostBox = await page.locator('#nlKlineHost').boundingBox();
  if (hostBox) {
    await page.locator('#nlKlineHost').scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
  }
  await page.screenshot({ path: 'verify-nasdaq-kline.png', fullPage: false });
  console.log('截图: verify-nasdaq-kline.png');
  console.log('=== 控制台错误 ===');
  console.log(errors.filter(e => !e.includes('at/trades')).slice(0, 8).join('\n') || '(无)');
  await browser.close();
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
