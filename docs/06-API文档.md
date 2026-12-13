# 06 · API 文档

面板服务 `panel-server.js` 监听 80 端口（可通过 `PORT` 环境变量覆盖）。所有接口返回 JSON。

## 基础约定

- 请求方法：GET
- 返回格式：`application/json`
- 错误返回：`{ "ok": false, "err": "..." }`，HTTP 404 或其他状态码
- 品种参数：`symbol=SYMBOL`（如 `BTC-USDT-SWAP`）
- 周期参数：`period=15m` / `5m`

## 接口清单

### 系统状态

#### GET /api/status
返回系统运行状态。

```bash
curl localhost:80/api/status
```

### K 线与行情

#### GET /api/kline
获取 K 线数据。

| 参数 | 说明 |
|---|---|
| symbol | 品种名 |
| period | 周期（15m/5m） |
| limit | 返回根数（可选） |

```bash
curl 'localhost:80/api/kline?symbol=BTC-USDT-SWAP&period=15m&limit=200'
```

#### GET /api/taker
获取 taker 买卖数据（主动买入/卖出成交量）。

### 概率标记（核心）

#### GET /api/surge/marks
获取每根 K 线的暴涨概率标记，用于前端画火箭图标。

| 参数 | 说明 |
|---|---|
| symbol | 品种名 |
| period | 周期 |

返回：
```json
{
  "marks": [
    { "ts": 1765555200000, "prob": 0.24, "hit": 1 },
    { "ts": 1765556100000, "prob": 0.35, "hit": 0 }
  ]
}
```

- `prob`：暴涨概率（0–1），warmup 期为 0.5
- `hit`：该 K 线之后是否真的暴涨（1/0），用于验证校准

```bash
curl 'localhost:80/api/surge/marks?symbol=BTC-USDT-SWAP&period=15m'
```

#### GET /api/surge/eval
全局概率模型评估统计（校准命中率等）。

### OKX 账户与交易

#### GET /api/okx/account?mode=sim
模拟账户信息（余额、权益、保证金）。

#### GET /api/okx/positions
当前持仓。

#### GET /api/okx/trades
成交记录。

#### GET /api/okx/today-pnl
今日盈亏。

#### GET /api/okx/equity-curve
权益曲线数据。

#### GET /api/okx/curve?mode=sim
收益曲线数据（供前端 TimeCurve 组件），含保证金占用、实时盈亏。

#### GET /api/okx/stats
统计汇总。

### 信号

#### GET /api/signals
买入信号列表。

| 参数 | 说明 |
|---|---|
| symbol | 品种（可选） |
| period | 周期（可选） |

#### GET /api/signal-map
信号分布图数据。

#### GET /api/signal-days
按日期统计信号。

#### GET /api/signal-csv
信号导出为 CSV。

### 统一视图

#### GET /api/unified
统一交易/信号视图（前端表格数据源）。

| 参数 | 说明 |
|---|---|
| kind | `trade` = 交易明细；缺省 = 综合 |

### 实时与同步

#### GET /api/live
实时行情推送数据。

#### GET /api/sync
数据同步接口。

#### GET /api/signal-run
手动触发一次信号扫描（调试用）。

#### GET /api/db-stats
数据库统计（各表行数、模型数等）。

## 完整接口速查表

| 接口 | 用途 |
|---|---|
| `/api/status` | 系统状态 |
| `/api/kline` | K 线数据 |
| `/api/taker` | taker 数据 |
| `/api/surge/marks` | ★概率标记 |
| `/api/surge/eval` | 模型评估 |
| `/api/okx/account` | 账户信息 |
| `/api/okx/positions` | 持仓 |
| `/api/okx/trades` | 成交 |
| `/api/okx/today-pnl` | 今日盈亏 |
| `/api/okx/equity-curve` | 权益曲线 |
| `/api/okx/curve` | ★收益曲线 |
| `/api/okx/stats` | 统计 |
| `/api/signals` | 买入信号 |
| `/api/signal-map` | 信号分布 |
| `/api/signal-days` | 信号日历 |
| `/api/signal-csv` | 信号导出 |
| `/api/unified` | 统一视图 |
| `/api/live` | 实时数据 |
| `/api/sync` | 同步 |
| `/api/signal-run` | 触发扫描 |
| `/api/db-stats` | 数据库统计 |

## 前端调用示例

`surge-mark.js` 调用概率标记接口：

```javascript
async function getMarks(symbol, period) {
  const r = await fetch(`/api/surge/marks?symbol=${symbol}&period=${period}`);
  const d = await r.json();
  return d.marks.filter(m => m.prob !== 0.5); // 过滤 warmup
}
```

`index.html` 内联脚本调用收益曲线：

```javascript
async function loadCurve() {
  const [curve, account] = await Promise.all([
    fetch('/api/okx/curve?mode=sim').then(r => r.json()),
    fetch('/api/okx/account?mode=sim').then(r => r.json())
  ]);
  UI.TimeCurve('curveMarginBox', curve, account);
}
```
