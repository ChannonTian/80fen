#!/bin/bash
# 12-24 人机尺重量:真人位分别放 v0.8.10(c0807 + 收官搜索 5 档)、nn-rl3 不带搜索、nn-rl2(c0773);另三家按牌谱 engines 还原。
# 断了重跑本脚本即可:已有 .json 的组跳过。8 个进程,一组接一组。
cd "$(dirname "$0")/../.." || exit 1
REC=${REC:-ai3/out/records-1224.jsonl}; O=ai3/out/ruler-1224; mkdir -p $O
for cfg in "v0810:ai3/out/rl4p/ckpt/c0807/play:eg=5" "rl3:ai3/out/rl4p/ckpt/c0807/play" "rl2:ai3/out/rl3/ckpt/c0773/play"; do
  n=${cfg%%:*}; p=${cfg#*:}
  [ -s $O/$n.json ] && { echo "跳过 $n"; continue; }
  echo "== $n PNET=$p $(date +%H:%M)"
  PNET=$p caffeinate -is node test/records-seat-swap.js $REC --nnrec --newonly --workers=8 --out=$O/$n.json > $O/$n.log 2>&1 || echo "失败 $n"
done
node test/records-seat-swap.js --cmp=$O/rl3.json,$O/v0810.json > $O/cmp-v0810-rl3.log 2>&1
node test/records-seat-swap.js --cmp=$O/rl2.json,$O/v0810.json > $O/cmp-v0810-rl2.log 2>&1
echo "全部完成 $(date +%H:%M)"
