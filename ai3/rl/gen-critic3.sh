#!/bin/bash
# 阶段 3 亮主 / 扣底评论家预训练数据:初始(软化)三件套四家采样自对弈,只记亮主 / 扣底步(带本队局末奖励)。可续跑(各 worker 有 state 文件)。
cd "$(dirname "$0")/../.."
caffeinate -i -w $$ &
ROOT=${ROOT:-ai3/out/rl3}; OUT=$ROOT/critic-data; NW=${NW:-6}; PER=${PER:-5000}
mkdir -p $OUT ai3/out/logs
PIDS=""
for w in $(seq 0 $((NW-1))); do
  node ai3/rl/actor3.js --mode=critic3 --root=$ROOT --init=$ROOT/init3 --out=$OUT --tag=c$w --w=$w --games=$PER > ai3/out/logs/critic3-gen-$w.log 2>&1 &
  PIDS="$PIDS $!"
done
wait $PIDS
echo done
