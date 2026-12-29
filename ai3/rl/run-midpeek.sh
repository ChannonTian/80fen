#!/bin/bash
# 中盘搜索天花板(偷看真牌 + c0807 推演):手里 ≤ 16 / 20 / 25 张起搜,3000 种子(与 N12K4 同种子),7 并行;可续跑。
cd "$(dirname "$0")/../.." || exit 1
C7=ai3/out/rl4p/ckpt/c0807; C3=ai3/out/rl3/ckpt/c0773; D=ai3/out/egsearch; P=7; NS=3000; CH=429
for n in ${NSET:-16 20 25}; do for ((i=0;i<P;i++)); do m=$CH; (( i*CH+m>NS )) && m=$((NS-i*CH)); echo "N${n}K4 $n $((160000000+i*CH)) $m $i"; done; done |
caffeinate -i xargs -P $P -L 1 bash -c '
  node ai3/rl/eval-egsearch.js --new='$C7' --old='$C3' --seed0=$2 --n=$3 --N=$1 --K=4 --out='$D'/$0-$4.jsonl > '$D'/$0-$4.log 2>&1
  echo "$(date +%H:%M:%S) $0 $4 $(tail -1 '$D'/$0-$4.log)"'
echo "$(date "+%F %T") 全部完成"
