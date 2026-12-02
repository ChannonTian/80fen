#!/bin/bash
# 评论家预训练数据:net-r3b 四家采样自对弈,每个决策以 0.3 的概率记 (演员特征, 全知特征, 本队奖励)。可续跑(各 worker 有 state 文件)。
cd "$(dirname "$0")/../.."
caffeinate -i -w $$ &          # 只盯本脚本的 pid;绝不对 caffeinate 用不带 pid 的 wait
OUT=ai3/out/rl/critic-data; NW=${NW:-6}; PER=${PER:-35000}
mkdir -p $OUT
PIDS=""
for w in $(seq 0 $((NW-1))); do
  node ai3/rl/actor.js --mode=critic --root=ai3/out/rl --out=$OUT --tag=c$w --w=$w --games=$PER --keep=0.3 > ai3/out/logs/critic-gen-$w.log 2>&1 &
  PIDS="$PIDS $!"
done
wait $PIDS
echo done
