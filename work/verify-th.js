const { chromium } = require('playwright');
(async()=>{
  const b=await chromium.launch({headless:true});
  const p=await b.newPage({viewport:{width:1500,height:1000}});
  const errs=[]; p.on('pageerror',e=>errs.push(e.message));
  await p.goto('http://43.164.191.137/',{waitUntil:'domcontentloaded',timeout:60000});
  await p.waitForTimeout(9000);
  const read=async()=>p.evaluate(()=>({stat:document.getElementById('nlKlineStat').textContent,canvas:document.querySelectorAll('#nlKlineHost canvas').length}));
  console.log('默认20%:',JSON.stringify(await read()));
  await p.click('.nlKTh[data-th="0.40"]'); await p.waitForTimeout(5000);
  console.log('切40%:',JSON.stringify(await read()));
  await p.click('.nlKPer[data-p="M5"]'); await p.waitForTimeout(6000);
  console.log('M5+40%:',JSON.stringify(await read()));
  await p.locator('#nlKlineHost').scrollIntoViewIfNeeded(); await p.waitForTimeout(500);
  await p.screenshot({path:'verify-kline-final.png'});
  console.log('errors:',errs.slice(0,3));
  await b.close();
})().catch(e=>{console.error(e.message);process.exit(1)});
