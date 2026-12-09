#!/bin/bash
# 门检:搜索(7 分片)→ 之后 c0758 扣底网络(7 分片)。可续跑:重跑同一条命令。
cd "$(dirname "$0")/../.."
mkdir -p ai3/out/logs ai3/out/bury-search
for i in 0 1 2 3 4 5 6; do
  caffeinate -i node ai3/rl/eval-bury-search.js --mode=search --seed0=130000000 --n=2000 --shard=$i --nshard=7 --out=ai3/out/bury-search/gate-search >> ai3/out/logs/bury-gate-search-$i.log 2>&1 &
done
wait
for i in 0 1 2 3 4 5 6; do
  caffeinate -i node ai3/rl/eval-bury-search.js --mode=net --bury=ai3/out/rl4p/ckpt/c0758/bury --seed0=130000000 --n=2000 --shard=$i --nshard=7 --out=ai3/out/bury-search/gate-c0758 >> ai3/out/logs/bury-gate-c0758-$i.log 2>&1 &
done
wait
