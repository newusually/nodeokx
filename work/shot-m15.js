const { chromium } = require('playwright');
(async()=>{
  const b=await chromium.launch({headless:true});
  const p=await b.newPage({viewport:{width:1500,height:1100}});
  await p.goto('http://43.164.191.137/',{waitUntil:'domcontentloaded',timeout:60000});
  await p.waitForTimeout(10000);
  await p.locator('#nlKlineHost').scrollIntoViewIfNeeded();
  await p.waitForTimeout(800);
  await p.screenshot({path:'verify-m15-surge.png'});
  // 检查火箭标记数量(text label 在canvas里, 用API核对)
  const j=await p.evaluate(async()=>{const r=await fetch('/api/nasdaq/surge?period=M15&th=0.2');return r.json()});
  console.log('M15 marks',(j.marks||[]).length,'hit',j.marks&&j.marks.filter(m=>m.hit).length,'stats',j.stats);
  await b.close();
})().catch(e=>{console.error(e.message);process.exit(1)});
