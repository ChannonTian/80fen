#!/bin/bash
# 收官真搜索(按公开信息抽世界 + c0807 推演)对 c0773:eval-egsearch --W=…,种子 160000000 起(与天花板同种子),每个配置切 7 段,7 并行;可续跑。
# 配置 名字:N:K:W:z:种子数[:猜牌办法(默认 base,见 ai3/eg-pimc.js)]。结果 ai3/out/egsearch/{名字}-{k}.jsonl;汇总 node ai3/rl/egsearch-sum.js(逗号连各段)。
cd "$(dirname "$0")/../.."
C7=ai3/out/rl4p/ckpt/c0807; C3=ai3/out/rl3/ckpt/c0773; D=ai3/out/egsearch; mkdir -p $D
S0=160000000; P=7; EXTRA=${EXTRA:-}   # EXTRA:额外参数,如 --bel=ai3/out/bel/bel-v1.json
CFGS=${CFGS:-"W16z1-N8:8:4:16:1:2000 W16z2-N8:8:4:16:2:2000 W16z1-N12:12:4:16:1:2000 W32z1-N8:8:4:32:1:1000"}
jobs=()
for cfg in $CFGS; do
  IFS=: read name n k w z ns v <<<"$cfg"; v=${v:-base}; CH=$(( (ns+P-1)/P ))
  for ((i=0;i<P;i++)); do s=$((S0+i*CH)); m=$CH; (( i*CH+m>ns )) && m=$((ns-i*CH)); jobs+=("$name $n $k $w $z $s $m $i $v"); done
done
printf '%s\n' "${jobs[@]}" | caffeinate -i xargs -P $P -L 1 bash -c '
  name=$0; n=$1; k=$2; w=$3; z=$4; s=$5; m=$6; i=$7; v=$8
  node ai3/rl/eval-egsearch.js --new='"$C7"' --old='"$C3"' --seed0=$s --n=$m --N=$n --K=$k --W=$w --z=$z --V=$v '"$EXTRA"' --out='"$D"'/$name-$i.jsonl > '"$D"'/$name-$i.log 2>&1
  echo "$(date +%H:%M:%S) $name $i $(tail -1 '"$D"'/$name-$i.log)"'
echo "$(date '+%F %T') 全部完成"
