#!/bin/bash
# 收官搜索天花板(偷看真牌 + 网络推演):eval-egsearch 4 个配置 × 3000 种子(种子 160000000 起),每个配置切 7 段,7 并行;可续跑(jsonl 逐种子,已有的跳过)。
# 结果 ai3/out/egsearch/{cfg}-{k}.jsonl;汇总 node ai3/rl/egsearch-sum.js "ai3/out/egsearch/{cfg}-*.jsonl"(逗号连)。
cd "$(dirname "$0")/../.."
C7=ai3/out/rl4p/ckpt/c0807; C3=ai3/out/rl3/ckpt/c0773; D=ai3/out/egsearch; mkdir -p $D
S0=160000000; NS=3000; P=7; CH=$(( (NS+P-1)/P ))
jobs=()
for cfg in "N8K4:8:4:$C3" "N12K4:12:4:$C3" "N12K8:12:8:$C3" "N8K4self:8:4:$C7"; do
  IFS=: read name n k old <<<"$cfg"
  for ((i=0;i<P;i++)); do s=$((S0+i*CH)); m=$CH; (( i*CH+m>NS )) && m=$((NS-i*CH)); jobs+=("$name $n $k $old $s $m $i"); done
done
printf '%s\n' "${jobs[@]}" | caffeinate -i xargs -P $P -L 1 bash -c '
  name=$0; n=$1; k=$2; old=$3; s=$4; m=$5; i=$6
  node ai3/rl/eval-egsearch.js --new='"$C7"' --old=$old --seed0=$s --n=$m --N=$n --K=$k --out='"$D"'/$name-$i.jsonl > '"$D"'/$name-$i.log 2>&1
  echo "$(date +%H:%M:%S) $name $i $(tail -1 '"$D"'/$name-$i.log)"'
echo "$(date '+%F %T') 全部完成"
