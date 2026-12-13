process.env.ONLY_PERIOD='15m';
process.env.GLOBAL_MIN_SYMBOLS='2';
const path = require('path');
const fs = require('fs');
// 手动复刻loadBars带错误输出
const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
async function test() {
  const f = path.join(KDIR, 'BTC-USDT-SWAP-15m.sqlite');
  try {
    const { DatabaseSync } = require('node:sqlite');
    const c = new DatabaseSync(f, { readOnly: true });
    const r = c.prepare('SELECT COUNT(*) n, MIN(ts) t0 FROM kline WHERE confirm=1').get();
    console.log('BTC n=', r.n, 'skip?', !r.n || r.t0 > Date.now() - 60 * 86400000);
  } catch (e) { console.log('BTC loadBars ERR:', e.message); }
}
test();
