#!/bin/bash
# 团队评测对照矩阵：同一道题、同一个模型，四组各跑几趟（单 AI / 单 AI + 自检 / 团队 / 团队不带验收卡关），
# 每趟跑完立刻用真浏览器试玩一遍留检查记录（check.json + 截图），判分另跑 team-bench-judge。
#
#   scripts/bench/run-matrix.sh <模型> <标签前缀> <端口> [趟数=3] [题目=vangogh-town] [从第几趟起=1]
#   例：scripts/bench/run-matrix.sh gpt-6.1-terra terra-1113 3139
#   只补试玩检查（不跑模型）：BENCH_CHECK_ONLY=1 scripts/bench/run-matrix.sh <模型> <标签前缀> <端口> 1
#
# 要在钉住的构建副本里跑（见 pin-build.sh）：评测跑几个小时，期间主仓库重新构建会让前后几趟测的不是同一版。
# 预算用 BENCH_BUDGET（累计花费上限，美元）从外面传；到线后面的格子自动跳过。
# 注意：变量后面紧跟中文标点时一律写成 ${名字}——bash 会把全角标点的字节并进变量名（2026-11-13 第一趟跑完就死在这上面）。
set -u
cd "$(dirname "$0")/../.."
MODEL=$1; PREFIX=$2; PORT=$3; ROUNDS=${4:-3}; TASK=${5:-vangogh-town}; START=${6:-1}
ROOT=tests/artifacts/team-bench
# 只跑其中几组：BENCH_MATRIX_CONFIGS=team（逗号分隔）
CONFIGS=${BENCH_MATRIX_CONFIGS:-solo,solo-check,team,team-nogate}
for round in $(seq "$START" "$ROUNDS"); do
  TAG="${PREFIX}-r${round}"
  if [ -z "${BENCH_CHECK_ONLY:-}" ]; then
    echo "== $(date '+%H:%M:%S') ${TAG} 开跑"
    OPENPIPAL_BENCH=1 BENCH_MODEL="$MODEL" BENCH_TAG="$TAG" BENCH_PORT="$PORT" BENCH_TASKS="$TASK" \
      BENCH_CONFIGS="$CONFIGS" \
      npx playwright test team-bench-live --workers=1 --reporter=list --output="test-results-${TAG}" > "${ROOT}/bench-${TASK}-${TAG}.log" 2>&1
    echo "== $(date '+%H:%M:%S') ${TAG} 跑完，退出码 $?"
  fi
  for config in ${CONFIGS//,/ }; do
    run="${ROOT}/${TAG}/${TASK}/${config}"
    [ -d "${run}/deliverable" ] || { echo "   ${config} 没有产物"; continue; }
    entry=$(find "${run}/deliverable" -maxdepth 2 -name index.html -not -path '*/node_modules/*' | head -1)
    [ -n "$entry" ] || { echo "   ${config} 没有 index.html"; continue; }
    node scripts/bench/play-web-game.mjs "$(dirname "$entry")" "${run}/check-play" > "${run}/check.json" 2>&1
    echo "   ${config} 试玩完：开始点击 $(grep -c "点了开始类按钮" "${run}/check.json") 次；$(grep '^报错' "${run}/check.json" | cut -c1-120)"
  done
done
echo "== $(date '+%H:%M:%S') ${PREFIX} 全部结束"
