#!/bin/bash
# 读牌网络训练数据:种子 300000000 起、NG 局、每文件 CH 局,P 个并行;可续跑(已有的文件跳过)。
# 用法:NG=40000 P=7 bash ai3/rl/run-bel-gen.sh   → ai3/out/bel/data/g{种子}.bin
cd "$(dirname "$0")/../.."
S0=${S0:-300000000}; NG=${NG:-40000}; CH=${CH:-250}; P=${P:-7}; D=${D:-ai3/out/bel/data}; mkdir -p $D
for ((s=0;s<NG;s+=CH)); do m=$CH; (( s+m>NG )) && m=$((NG-s)); echo "$((S0+s)) $m"; done |
caffeinate -i xargs -P $P -L 1 bash -c 'node ai3/rl/bel-gen.js --seed0=$0 --n=$1 --out='"$D"' '"$EXTRA"' 2>&1 | tail -1'
echo "$(date '+%F %T') 全部完成"
