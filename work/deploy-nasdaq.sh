#!/bin/bash
# 部署纳指联动预判面板：上传API/前端/分析脚本 → 跑分析 → 重启服务 → 验证
set -e
WORK="C:/Users/49307/WorkBuddy/2026-12-12-16-14-21/work"
REMOTE="ubuntu@43.164.191.137"
PANEL="/home/ubuntu/okx-bridge/panel"

echo "=== 1. 备份服务端文件 ==="
ssh $REMOTE "cd $PANEL && TS=\$(date +%Y%m%d-%H%M%S); sudo cp panel-server.js panel-server.js.bak-nl-\$TS; sudo cp public/index.html public/index.html.bak-nl-\$TS; echo backed-\$TS"

echo "=== 2. 上传文件 ==="
scp "$WORK/nasdaq-link-analysis.js" "$REMOTE:/home/ubuntu/nasdaq-link-analysis.js"
scp "$WORK/panel-server.js" "$REMOTE:$PANEL/panel-server.js"
scp "$WORK/nasdaq-link-panel.js" "$REMOTE:$PANEL/public/js/nasdaq-link-panel.js"
scp "$WORK/index.html" "$REMOTE:$PANEL/public/index.html"

echo "=== 3. 语法检查 ==="
ssh $REMOTE "node --check $PANEL/panel-server.js && node --check $PANEL/public/js/nasdaq-link-panel.js && echo syntax-OK"

echo "=== 4. 运行联动分析引擎 ==="
ssh $REMOTE "cd /home/ubuntu && sudo node nasdaq-link-analysis.js"

echo "=== 5. 重启服务 ==="
ssh $REMOTE "sudo systemctl restart okx-bridge && sleep 3 && systemctl is-active okx-bridge"

echo "=== 6. 验证API ==="
ssh $REMOTE "echo '--- stats ---'; curl -s 'http://127.0.0.1/api/nasdaq/stats' | head -c 600; echo; echo '--- curve n ---'; curl -s 'http://127.0.0.1/api/nasdaq/curve' | node -e 'let d=\"\";process.stdin.on(\"data\",c=>d+=c).on(\"end\",()=>{const j=JSON.parse(d);console.log(\"rows\",(j.rows||[]).length)})'; echo '--- signals ---'; curl -s 'http://127.0.0.1/api/nasdaq/signals?limit=5' | node -e 'let d=\"\";process.stdin.on(\"data\",c=>d+=c).on(\"end\",()=>{const j=JSON.parse(d);console.log(\"n\",(j.rows||[]).length, j.rows&&j.rows[0]?JSON.stringify(j.rows[0]).slice(0,200):\"\")}')'"

echo "=== 完成 ==="
