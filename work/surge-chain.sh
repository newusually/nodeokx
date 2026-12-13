#!/bin/bash
# surge-chain.sh —— 数据拉取 + 逐品种训练 + 全局模型 全链（服务器自治 · 幂等 · 断点续跑）
# 由 systemd (surge-chain.service) 拉起；笔记本/终端关闭无影响；服务器重启后自动续跑。
# 并行版 2026-12-13：Stage2 4分片拉取 / Stage3 2worker训练（2核CPU），耗时砍半。
exec >> /home/ubuntu/chain.log 2>&1
echo "===== $(date '+%F %T') 链条启动（并行版: fetch=4 shard / train=2 worker） ====="
cd /home/ubuntu

# WAL 清理：把拉取进程遗留的 -wal 日志 checkpoint 回主库，释放磁盘（9G→<1G）
checkpoint_wal() {
  echo "$(date '+%F %T') 清理 WAL 日志..."
  /usr/bin/node -e '
    const fs=require("fs"),path=require("path");
    const {DatabaseSync}=require("node:sqlite");
    const D="/home/ubuntu/okx-bridge/panel/data/broker/panel";
    let n=0,bytes=0;
    for(const f of fs.readdirSync(D)){
      if(!f.endsWith(".sqlite")) continue;
      const w=f+"-wal", wp=path.join(D,w);
      if(!fs.existsSync(wp)) continue;
      try{ const sz=fs.statSync(wp).size;
        const c=new DatabaseSync(path.join(D,f));
        c.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        c.close(); n++; bytes+=sz;
      }catch(e){}
    }
    console.log("checkpoint",n,"库, 原WAL",(bytes/1073741824).toFixed(2),"GB");
  ' 2>&1 | tail -2
}
checkpoint_wal

# Stage 1: 15m/5m 一年数据（启动下载后不阻塞，与训练并行）
if [ ! -f /home/ubuntu/fetch-all-fully-done.flag ]; then
  if ! pgrep -f "node fetch-all-symbols.js" >/dev/null; then
    echo "$(date '+%F %T') Stage1 启动 fetch-all-symbols（与训练并行）"
    nohup /usr/bin/node fetch-all-symbols.js >> /home/ubuntu/fetchall.log 2>&1 &
  fi
  # 后台等待下载完成并打标记，主流程继续往下走训练
  ( while pgrep -f "node fetch-all-symbols.js" >/dev/null; do sleep 90; done
    touch /home/ubuntu/fetch-all-fully-done.flag
    echo "$(date '+%F %T') Stage1 15m/5m 数据完成(后台)" ) &
else
  echo "$(date '+%F %T') Stage1 已完成(flag)，跳过"
fi
checkpoint_wal

# Stage 2 已取消：用户要求只要 5m/15m，不下载/训练 1m/3m

# Stage 3: 边下载边训练 —— 2 worker 常驻循环，每60秒扫一遍新数据，
# 下载进程还在跑就无限循环；下载完成且连续2轮无新样本才退出。
if [ ! -f /home/ubuntu/train-all-symbols-done.flag ]; then
  echo "$(date '+%F %T') Stage3 启动 train-all-symbols (2 worker 边下边训)"
  for i in 0 1; do
    MAX_IDLE_ROUNDS=2 SCAN_INTERVAL=60 TRAIN_WORKERS=2 TRAIN_ID=$i \
      /usr/bin/node train-all-symbols.js >> /home/ubuntu/train-all-symbols-$i.log 2>&1 &
  done
  wait
  echo "$(date '+%F %T') Stage3 2 worker 全部退出"
  touch /home/ubuntu/train-all-symbols-done.flag
fi
echo "$(date '+%F %T') Stage3 逐品种训练完成"

# Stage 4: 全局模型重训（4周期·流式低内存）
if [ ! -f /home/ubuntu/train-global-final-done.flag ]; then
  echo "$(date '+%F %T') Stage4 启动 train-global"
  /usr/bin/node train-global.js >> /home/ubuntu/train-global-final.log 2>&1 && touch /home/ubuntu/train-global-final-done.flag
fi
echo "$(date '+%F %T') Stage4 全局模型完成 —— 全链完成"
