#!/bin/bash
# 7 个分片并行(可续跑:重跑同一条命令会跳过已写的种子)
cd "$(dirname "$0")/../.."
mkdir -p ai3/out/logs ai3/out/bury-search
for i in 0 1 2 3 4 5 6; do
  caffeinate -i node ai3/rl/bury-pilot.js --shard=$i --nshard=7 "$@" >> ai3/out/logs/bury-pilot-$i.log 2>&1 &
done
wait
