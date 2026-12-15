#!/bin/bash
# 收官猜牌的逐决策尺子(eval-guess)对 c0773:种子 170000000 起(与整局量的 160000000 分开),切 P 段并行;可续跑。
# 用法:NAME=… V=base,np,kw,npkw NS=1000 P=7 bash ai3/rl/run-guess.sh;结果 ai3/out/guess/{NAME}-{k}.jsonl;汇总 node ai3/rl/guess-sum.js(逗号连各段)。
cd "$(dirname "$0")/../.."
C7=ai3/out/rl4p/ckpt/c0807; C3=ai3/out/rl3/ckpt/c0773; D=ai3/out/guess; mkdir -p $D
S0=${S0:-170000000}; P=${P:-7}; NS=${NS:-1000}; NAME=${NAME:-g4}; V=${V:-base,np,kw,npkw}; EXTRA=${EXTRA:-}
CH=$(( (NS+P-1)/P ))
for ((i=0;i<P;i++)); do s=$((S0+i*CH)); m=$CH; (( i*CH+m>NS )) && m=$((NS-i*CH)); echo "$s $m $i"; done |
caffeinate -i xargs -P $P -L 1 bash -c '
  s=$0; m=$1; i=$2
  node ai3/rl/eval-guess.js --new='"$C7"' --old='"$C3"' --seed0=$s --n=$m --V='"$V"' '"$EXTRA"' --out='"$D"'/'"$NAME"'-$i.jsonl > '"$D"'/'"$NAME"'-$i.log 2>&1
  echo "$(date +%H:%M:%S) '"$NAME"' $i $(tail -1 '"$D"'/'"$NAME"'-$i.log)"'
echo "$(date '+%F %T') 全部完成"
