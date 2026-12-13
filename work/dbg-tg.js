const fs = require('fs');
const path = require('path');
const KDIR = '/home/ubuntu/okx-bridge/panel/data/broker/panel';
const period = '15m';
console.log('KDIR exists:', fs.existsSync(KDIR));
const f = path.join(KDIR, 'BTC-USDT-SWAP-15m.sqlite');
console.log('file exists:', fs.existsSync(f));
try {
  const { DatabaseSync } = require('node:sqlite');
  const c = new DatabaseSync(f, { readOnly: true });
  const r = c.prepare('SELECT COUNT(*) n, MIN(ts) t0 FROM kline WHERE confirm=1').get();
  console.log('n', r.n, 't0pass', r.t0 <= Date.now() - 60 * 86400000);
  const rows = c.prepare('SELECT ts,o,h,l,c FROM kline WHERE confirm=1 ORDER BY ts ASC').all();
  console.log('rows', rows.length);
} catch (e) { console.log('ERR:', e.message); }
// 复刻train-global的枚举与过滤
const syms = fs.readdirSync(KDIR).filter(x => x.endsWith('-' + period + '.sqlite')).map(x => x.replace(new RegExp('-' + period + '\\.sqlite$'), ''));
console.log('syms', syms.length, 'BTC in list:', syms.includes('BTC-USDT-SWAP'));
