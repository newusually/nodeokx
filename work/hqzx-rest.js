/**
 * hqzx-rest.js —— 环球智选券商 REST 精简客户端（不依赖 protobuf）
 * 只做：登录 / 品种清单 / 报价 / K线bars / deals明细
 */
'use strict';
const https = require('https');
const crypto = require('crypto');

const CFG = {
  api: 'https://api-x.globalsmartchoose.com',
  appId: 'com.globalsmartchoose.pro',
  appVersion: '1.0.69',
  passwordSecret: 'MEgCQQDJw3rgyWSkImlP0aPOKTNmSZQOzQhT1ihQzeXGH7VH8IfP0aOvGEThF6XoXkCm4rxrLQUAX4TxdbI3K+lG1LFlAgMBAAE=',
};
const UID = process.env.HQZX_UID || '90032583';
const PWD = process.env.HQZX_PWD || 'USUA51tomato58';

function hashPassword(pwd) {
  return crypto.createHmac('sha256', CFG.passwordSecret).update(String(pwd), 'utf8').digest('hex');
}
function httpJson(method, path, { token, body, deviceId } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(CFG.api + path);
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const headers = {
      accept: 'application/json, application/problem+json',
      'accept-language': 'zh-CN',
      'x-app-id': CFG.appId, 'x-app-version': CFG.appVersion,
      'x-client-platform': 'web', 'x-time-zone': 'Asia/Shanghai',
      'x-device-id': deviceId || crypto.randomUUID(),
      'x-request-id': crypto.randomUUID(),
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
    };
    const r = https.request({ hostname: u.hostname, path: u.pathname + u.search, method, headers, timeout: 25000 }, (res) => {
      const ch = [];
      res.on('data', c => ch.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(ch).toString('utf8');
        let j = null; try { j = JSON.parse(txt); } catch (e) {}
        if (res.statusCode >= 400) {
          const e = new Error('HTTP ' + res.statusCode + ' ' + ((j && (j.title || j.code)) || txt.slice(0, 200)));
          e.status = res.statusCode; e.body = j || txt; return reject(e);
        }
        resolve(j !== null ? j : txt);
      });
    });
    r.on('error', reject);
    r.on('timeout', () => r.destroy(new Error('timeout')));
    if (data) r.write(data);
    r.end();
  });
}

async function login(deviceId) {
  const body = {
    method: 'PASSWORD', identifier: String(UID),
    password: hashPassword(PWD), identifierType: 'CUSTOMER_NUMBER',
  };
  const r = await httpJson('POST', '/capi/v2/auth/sessions', { body, deviceId });
  if (!r || !r.tokens || !r.tokens.accessToken) throw new Error('登录失败: ' + JSON.stringify(r).slice(0, 300));
  const token = r.tokens.accessToken;
  const acc = await httpJson('GET', '/capi/v2/accounts', { token, deviceId });
  const accounts = (acc.items || acc.accounts || []).map(a => ({ id: a.id, number: a.number, kind: a.kind, currency: a.currency }));
  return { token, deviceId, accounts, accountId: accounts.length ? accounts[0].id : null };
}

async function req(sess, method, path, body) {
  return httpJson(method, path, { token: sess.token, deviceId: sess.deviceId, body });
}

module.exports = { CFG, httpJson, login, req, UID, PWD };

/* ---------- 自测 ---------- */
if (require.main === module) {
  (async () => {
    const deviceId = crypto.randomUUID();
    console.log('登录中...', UID);
    const sess = await login(deviceId);
    console.log('登录成功, accounts:', JSON.stringify(sess.accounts));
    // 品种清单
    for (const p of [
      '/capi/v2/market/instruments',
      '/capi/v2/market/instruments?limit=500',
      '/capi/v2/market/symbols',
    ]) {
      try {
        const r = await req(sess, 'GET', p);
        const items = r.items || r.instruments || r.symbols || [];
        console.log(p, '-> keys:', Object.keys(r).slice(0, 8).join(','), 'n:', items.length);
        const nas = items.filter(x => /TECH|NAS|NDX|NQ|100/i.test(JSON.stringify(x)));
        if (nas.length) console.log('  纳指相关:', JSON.stringify(nas.slice(0, 6)).slice(0, 800));
      } catch (e) { console.log(p, 'ERR', e.status, e.message.slice(0, 120)); }
    }
    // 报价 TECH100
    for (const sym of ['TECH100', 'NAS100', 'NDX', 'US100']) {
      try {
        const q = await req(sess, 'GET', '/capi/v2/market/quotes?symbols=' + encodeURIComponent(sym) + '&accountId=' + sess.accountId);
        console.log('quote', sym, '->', JSON.stringify(q).slice(0, 300));
      } catch (e) { console.log('quote', sym, 'ERR', e.status, e.message.slice(0, 100)); }
    }
    // bars TECH100 M15
    for (const period of ['M15', 'M5', 'M1']) {
      try {
        const b = await req(sess, 'GET', '/capi/v2/market/instruments/TECH100/bars?period=' + period + '&limit=300&accountId=' + sess.accountId);
        const items = b.items || b.bars || [];
        console.log('bars', period, '-> keys:', Object.keys(b).slice(0, 6).join(','), 'n:', items.length);
        if (items.length) console.log('  sample:', JSON.stringify(items[0]).slice(0, 250), '... last:', JSON.stringify(items[items.length - 1]).slice(0, 250));
      } catch (e) { console.log('bars', period, 'ERR', e.status, e.message.slice(0, 120)); }
    }
  })().catch(e => console.error('FAIL', e.message, e.body ? JSON.stringify(e.body).slice(0, 300) : ''));
}
