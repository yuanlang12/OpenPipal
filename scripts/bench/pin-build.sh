#!/bin/bash
# 把当前构建钉成一份副本（.bench-pin/），评测从副本里跑：跑几个小时的评测期间，主仓库照常改代码、重新构建，
# 不会让前后几趟测到不同的版本。副本里只有跑评测要的东西；node_modules 和评测产物目录是指回主仓库的链接。
#
#   npx electron-vite build && scripts/bench/pin-build.sh
set -eu
cd "$(dirname "$0")/../.."
PIN=.bench-pin
rm -rf "$PIN"
mkdir -p "$PIN/tests"
# tailwind / postcss 配置也要带上：playwright 每次先用 vite 现打一份界面静态包（2026-11-29 起），少了它们这一步直接失败、一条用例都不跑
rsync -a out resources config src scripts package.json playwright.config.ts tsconfig.json tsconfig.node.json tsconfig.web.json mcp-servers.json tailwind.config.js postcss.config.js electron.vite.config.ts "$PIN/"
rsync -a tests/e2e "$PIN/tests/"
ln -s ../node_modules "$PIN/node_modules"
ln -s ../../tests/artifacts "$PIN/tests/artifacts"
git rev-parse HEAD > "$PIN/PINNED_AT"
date '+%Y-%m-%d %H:%M:%S' >> "$PIN/PINNED_AT"
git status --short | wc -l | xargs echo "未提交改动的文件数：" >> "$PIN/PINNED_AT"
echo "已钉在 ${PIN}：$(head -1 "$PIN/PINNED_AT" | cut -c1-8) + 未提交改动"
