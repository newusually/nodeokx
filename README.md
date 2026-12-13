# OKX Quant Surge —— 加密货币暴涨概率量化交易系统

> 基于机器学习的 OKX 永续合约暴涨概率预测 + 自动交易信号 + Web 实时监控面板。
> 全链路服务器自治运行，笔记本关机不影响。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-green.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-Ubuntu%20Server-blue.svg)](https://ubuntu.com/)

---

## 目录

- [系统简介](#系统简介)
- [核心特性](#核心特性)
- [快速开始](#快速开始)
- [系统架构图](#系统架构图)
- [业务流程图](#业务流程图)
- [思维导图](#思维导图)
- [买入信号规则](#买入信号规则)
- [数据说明](#数据说明)
- [文档索引](#文档索引)
- [项目结构](#项目结构)
- [免责声明](#免责声明)

---

## 系统简介

本系统对 OKX 交易所全部 USDT 永续合约的 5 分钟 / 15 分钟 K 线计算「未来若干根 K 线内出现暴涨」的概率，在 K 线图上标注百分比，并按严格的双周期概率组合规则产生买入信号，驱动模拟盘自动交易。

**核心理念**：方向不可预测，只做波动率（暴涨概率）预判。概率模型经过校准验证——输出 20% 的档位，实测命中率接近 20%，不是拍脑袋的数字。

### 关键数字

| 指标 | 数值 |
|---|---|
| 覆盖合约 | 564 个 OKX USDT 永续 |
| 专属模型 | 525 个（15m 263 + 5m 262） |
| 全局模型 | 2 个（15m / 5m，未训练品种回退） |
| K 线深度 | 1 年（15m 约 3.6 万根 / 品种，5m 约 10.6 万根 / 品种） |
| 模型准确率 | 15m 86% / 5m 87.6% |
| 概率标记 | 面板每品种实时渲染全量标记 |
| 运行方式 | systemd 服务，服务器全自动 |

---

## 界面预览

![OKX 量化面板主界面](screenshots/okx-panel-main.png)

> 顶部：564 个合约分类列表；主区：15m K 线 + 均线 + 概率标记。完整长图见 [screenshots/](screenshots/)。

## 核心特性

1. **暴涨概率模型** — 逻辑回归，7 个特征（波动率分位、单根涨跌、4根动量、大K线标记、高波动标记、高波动×大K线交互、突破标记），概率经校准统计验证。
2. **全品种覆盖** — 564 个合约 × 2 个周期，动态枚举，无专属模型自动回退全局模型。
3. **严格买入规则** — 前一根 K 线概率 20–30% 且当前 K 线 30–40%，其余旧信号全部废除。
4. **服务器自治** — systemd 编排数据拉取 → 训练 → 全局重训全链条，断点续跑、重启自恢复，笔记本可关机。
5. **低内存训练** — 一次只载入一个品种，SQL 内抽样，池化流式训练，2GB 内存机器稳定运行。
6. **边下载边训练** — 训练 worker 常驻循环，新数据到位立即补训，不等待全量下载完成。
7. **Web 实时面板** — K 线 + 概率火箭标记 + 买卖信号 + 双曲线收益图 + 毫秒级切换品种周期。
8. **模拟盘交易** — 100 万虚拟资金，20 倍杠杆，OKX 真实 ticker 撮合，马丁加仓 / 盈利平仓。

---

## 快速开始

### 环境要求

- Node.js 22+（使用内置 `node:sqlite`，无需 npm 安装数据库驱动）
- Ubuntu Server（2GB 内存即可）
- OKX API（只读行情，无需交易权限）

### 本地运行面板（开发模式）

```bash
# 1. 克隆仓库
git clone git@github.com:newusually/nodeokx.git
cd nodeokx

# 2. 确认 Node 版本
node -v   # 需要 v22+

# 3. 启动面板（需先有数据目录）
node work/panel-server.js
```

> 完整服务器部署见 [docs/04-部署运维.md](docs/04-部署运维.md)。

### 服务器一键部署

```bash
sudo cp work/surge-chain.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now surge-chain
sudo systemctl enable --now okx-bridge
```

---

## 系统架构图

```mermaid
graph TB
    subgraph 数据源["数据源层"]
        OKX["OKX 交易所 API<br/>实时 K 线 + ticker"]
        BINANCE["币安期货 API<br/>历史 K 线补充"]
    end

    subgraph 存储层["存储层 (SQLite)"]
        KLINE["K 线库目录<br/>{SYMBOL}-{period}.sqlite<br/>564 品种 × 2 周期"]
        TRADES["trades.sqlite<br/>模型权重 / 交易 / 曲线"]
    end

    subgraph 计算层["计算层"]
        FETCH["fetch-all-symbols.js<br/>历史数据拉取"]
        SIG["surge-signal.js<br/>实时信号引擎"]
        MODEL["surge-model.js<br/>逻辑回归 + 校准"]
        TRAIN["train-all-symbols.js<br/>逐品种专属训练"]
        GLOBAL["train-global.js<br/>全局模型流式训练"]
    end

    subgraph 编排层["编排层"]
        CHAIN["surge-chain.service<br/>systemd 自治编排"]
    end

    subgraph 应用层["应用层"]
        PANEL["panel-server.js<br/>Web API + 面板"]
        UI["前端 K 线图<br/>概率标记 / 信号 / 曲线"]
        SIM["sim-trade.js<br/>模拟盘交易"]
    end

    OKX --> KLINE
    BINANCE --> FETCH
    FETCH --> KLINE
    KLINE --> SIG
    KLINE --> TRAIN
    KLINE --> GLOBAL
    SIG -->|写入买入信号| KLINE
    SIG --> SIM
    MODEL <-->|读写权重| TRADES
    TRAIN --> MODEL
    GLOBAL --> MODEL
    CHAIN --> FETCH
    CHAIN --> TRAIN
    CHAIN --> GLOBAL
    KLINE --> PANEL
    TRADES --> PANEL
    PANEL --> UI
    SIM --> TRADES

    style 数据源层 fill:#e1f5fe
    style 存储层 fill:#fff3e0
    style 计算层 fill:#f3e5f5
    style 编排层 fill:#e8f5e9
    style 应用层 fill:#fce4ec
```

---

## 业务流程图

### 1. 全链路自动化流程

```mermaid
flowchart LR
    A[systemd<br/>启动链条] --> B{Stage1<br/>数据下载}
    B -->|后台并行| C[Stage3<br/>逐品种训练]
    B -->|完成 flag| D[等待]
    C -->|每60s扫描新数据| C
    C -->|2轮无新样本| E[Stage4<br/>全局模型重训]
    D --> E
    E --> F[全链完成<br/>服务自动退出]

    B -.->|fetch-all-symbols.js<br/>15m/5m 一年数据| G[(K线库)]
    C -.->|525 个专属模型| H[(trades.sqlite)]
    E -.->|2 个全局模型| H
```

### 2. 买入信号判定流程

```mermaid
flowchart TD
    A[K线收盘 confirm=1] --> B[计算当前K线<br/>暴涨概率 P_now]
    B --> C[计算前一根K线<br/>暴涨概率 P_prev]
    C --> D{P_prev ∈ 20%~30%<br/>且 P_now ∈ 30%~40%?}
    D -->|是| E[写入买入信号<br/>strategy=SurgeProb]
    D -->|否| F[不产生信号]
    E --> G[sim-trade 监听新信号]
    G --> H[开仓 0.1U 保证金<br/>20X 杠杆]
    H --> I{15m 周期管理}
    I -->|亏损| J[马丁加仓]
    I -->|盈利| K[平仓落袋]
    J --> I
```

### 3. 模型训练流程

```mermaid
flowchart TD
    A[读取品种K线<br/>confirm=1] --> B[时间截尾<br/>最近 MAXBARS 根连续K线]
    B --> C[计算前向涨幅 fwd<br/>未来 H 根最高价 / 收盘 - 1]
    C --> D[确定暴涨阈值 th<br/>80分位 + 基准率校准≈20%]
    D --> E[构建 7 维特征矩阵<br/>波动率/涨跌/动量/Z-score/交互]
    E --> F[标准化 μ/σ]
    F --> G[逻辑回归训练<br/>EPOCH≤90 + 验证集早停]
    G --> H[校准统计<br/>P>20% / P>30% / P>40% 实测命中]
    H --> I[保存模型到 surge_model 表]
```

---

## 思维导图

```mermaid
mindmap
  root((OKX Quant Surge))
    数据层
      OKX 实时行情
        15m K线
        5m K线
        ticker 撮合
      币安历史补充
        1年深度
        564 品种
      SQLite 存储
        K线库 7GB
        trades.sqlite 4MB
    模型层
      逻辑回归
        7 维特征
        暴涨阈值校准
        验证集早停
      专属模型 525个
      全局模型 2个
      概率标记
        20% 阈值
        30% 阈值
        40% 阈值
    信号层
      双周期规则
        前根 20~30%
        当前 30~40%
      SurgeProb 唯一入口
      全品种动态枚举
    交易层
      模拟盘
        100万虚拟资金
        20X 杠杆
        0.1U/笔
      风控
        亏损加仓
        盈利平仓
      15m 管理
    编排层
      systemd 自治
        断点续跑
        重启自恢复
      边下载边训练
      低内存设计
      并行分片
    展示层
      Web 面板
        K线图 + 概率火箭
        买卖信号标注
        双层收益曲线
        品种/周期切换
```

---

## 买入信号规则

这是系统的核心逻辑，**其余所有旧买入信号（如 6 共振）已全部废除**。

> **前一根已收盘 K 线的暴涨概率 ∈ [20%, 30%)，且当前已收盘 K 线的暴涨概率 ∈ [30%, 40%)，才构成买入信号。**

规则由 `surge-signal.js` 实现，每 60 秒扫描全品种最新两根已收盘 K 线，满足条件写入对应周期数据库的 `signal` 表，`strategy=SurgeProb`。模拟盘只监听这一种信号开仓。

### 为什么是概率区间而不是单一阈值？

- 20–30% 表示「有异动苗头但还没确认」
- 30–40% 表示「概率显著抬升，进入行动区」
- 两段组合捕捉的是**概率跃迁**——从温和处理到高度关注的变化过程，比静态阈值更能过滤噪音。

---

## 数据说明

仓库 `data/` 目录包含可公开的数据样本，**不含 7GB 全量 K 线库**（GitHub 单文件上限 100MB，仓库建议 < 1GB）。

| 文件 | 内容 | 大小 |
|---|---|---|
| `trades.sqlite` | 完整交易数据库（525 模型 + 663 交易 + 358 曲线点 + 账户） | 4.1 MB |
| `surge_model.csv` | 全部模型权重、阈值、校准统计（从 sqlite 导出） | 242 KB |
| `trades.csv` | 663 条历史交易明细 | 138 KB |
| `sim_curve.csv` | 358 个模拟账户收益曲线采样点 | 15 KB |
| `sim_signal.csv` | 192 条模拟交易信号 | 11 KB |
| `okx_symbols.csv` | 564 个 OKX USDT 永续合约清单 | 53 KB |
| `kline-samples.tar.gz` | 1128 个品种/周期样本文件，每品种最近 50 根 K 线（56,400 行） | 642 KB |
| `btc-15m-sample.csv` | BTC 15m 最近 50 根 K 线（可直接查看结构） | 3 KB |

K 线表字段：`ts`（时间戳）、`o/h/l/c`（开高低收）、`v`（成交量）、`volCcy`、`volQuote`、`confirm`（是否收盘）、`src`（数据源）。

详见 [docs/05-数据字典.md](docs/05-数据字典.md)。

### 关于数据源的说明

OKX 公开 API 的 5m/15m 历史只回溯几个月，拿不到一年深度。因此历史数据用**币安期货 USDT 永续合约**补充——两者是同一个加密永续市场，价格序列相关性 > 0.99。实时行情和交易撮合仍全部走 OKX。K 线表的 `src` 字段记录了每条数据的来源（`binance-fapi` / `okx`）。

---

## 文档索引

| 文档 | 内容 |
|---|---|
| [01-产品说明](docs/01-产品说明.md) | 产品定位、用户场景、功能清单、业务流程 |
| [02-系统架构](docs/02-系统架构.md) | 模块划分、数据流、技术选型、设计决策与踩坑记录 |
| [03-模型与策略](docs/03-模型与策略.md) | 特征工程、逻辑回归原理、校准方法、信号规则、统计结论 |
| [04-部署运维](docs/04-部署运维.md) | 服务器配置、systemd 服务、操作步骤、监控、备份、故障排查 |
| [05-数据字典](docs/05-数据字典.md) | 所有数据表字段说明、CSV 样本格式 |
| [06-API文档](docs/06-API文档.md) | Web 面板 API 接口清单与示例 |
| [07-开发指南](docs/07-开发指南.md) | 代码结构、新增功能、调试方法、贡献规范 |
| [08-界面说明](docs/08-界面说明.md) | 面板布局、交互操作、组件接口、已移除功能 |

---

## 项目结构

```
nodeokx/
├── README.md                      # 本文档
├── docs/                          # 产品与技术文档
│   ├── 01-产品说明.md
│   ├── 02-系统架构.md
│   ├── 03-模型与策略.md
│   ├── 04-部署运维.md
│   ├── 05-数据字典.md
│   ├── 06-API文档.md
│   ├── 07-开发指南.md
│   └── 08-界面说明.md
├── data/                          # 可公开数据样本
│   ├── trades.sqlite              # 完整交易数据库
│   ├── *.csv                      # 各表导出
│   └── kline-samples.tar.gz       # K线样本压缩包
├── work/                          # 全部源代码
│   ├── surge-model.js             # 概率模型核心（训练/推理共用）
│   ├── surge-signal.js            # 实时买入信号引擎
│   ├── train-all-symbols.js       # 逐品种专属模型训练
│   ├── train-global.js            # 全局模型流式训练
│   ├── surge-chain.sh             # 全链条编排脚本
│   ├── surge-chain.service        # systemd 服务定义
│   ├── fetch-all-symbols.js       # 历史数据拉取
│   ├── panel-server.js            # Web API 服务
│   ├── sim-trade.js               # 模拟盘交易
│   ├── index.html / app.js        # 前端面板
│   ├── kchart.js / ui-kit.js      # K线与图表组件
│   ├── surge-mark.js              # 概率标记独立组件
│   └── ...                        # 回测/验证/分析脚本
└── .gitignore
```

---

## 免责声明

本项目仅用于技术研究和模拟交易演示。**不构成任何投资建议**。加密货币交易具有极高风险，实盘交易可能导致全部本金损失。作者不对任何使用本系统产生的损失负责。

数据中 `trades.sqlite` 及所有交易记录均为**模拟盘**（虚拟资金），不涉及真实资金。

---

## License

MIT © newusually
