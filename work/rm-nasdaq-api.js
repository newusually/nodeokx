const fs = require('fs');
const p = 'panel-server.js';
let s = fs.readFileSync(p, 'utf8');
const a = s.indexOf("  /* ===== 纳指联动预判面板 API");
const b = s.indexOf("  if (p.startsWith('/api/')) return sendJSON(res, { ok: false, err: 'unknown api' }, 404);");
if (a < 0 || b < 0 || b < a) throw new Error('anchor not found a=' + a + ' b=' + b);
s = s.slice(0, a) + '  /* ★2026-12-12 用户指令：纳斯达克联动面板(API/数据/交易/分析)已全部删除 */\n' + s.slice(b);
fs.writeFileSync(p, s);
console.log('removed', b - a, 'chars');
