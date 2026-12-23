#!/bin/bash
# v0.8.8 验收:c0807 三件套(= 测试版 nn-rl3)+ 收官搜索(ai3/eg-search.js,PNET …:eg=档位),种子与 v0.8.7 验收 / run-eg-h2h.sh 的 P 相同,
# 用 ai3/rl/h2h-diff.js 与 ai3/out/eg-h2h/P-*.jsonl 逐种子配对(P = 不搜索)。
#   档 1(npkw):对 v0.7.67 1600000 / 1700000 各 4 × 350 + 4 个历史测试版 1900000 起 2 × 350;
#   档 2(npkw + 出牌似然 β0.1):只对 v0.7.67(贵 3 倍多),排在档 1 后面。
# 断点续跑:日志里已有「级/局」的任务跳过。并行 7(产品方:最多 8 核)。
cd "$(dirname "$0")/../.."
caffeinate -i -w $$ &
OUT=ai3/out/eg-h2h; mkdir -p $OUT
jobs=()
# ACC=档位列表(默认 "1 2" = v0.8.8 验收原样);档 2 只对 v0.7.67,其余档对 v0.7.67 + 4 个历史测试版。档 3 / 4 / 5 = 读牌网络(BELNET,默认 ai3/out/bel/bel-v1.json;v0.8.10 验收:ACC=5 BELNET=ai3/out/bel2/bel-v2.json)。
for g in ${ACC:-1 2}; do
  for base in 1600000 1700000; do for k in 0 1 2 3; do jobs+=("EG$g $((base+k*350)) v0.7.67"); done; done
  [ $g = 2 ] && continue
  for o in v0.7.10 v0.7.19 v0.7.26 v0.7.30; do for s in 1900000 1900350; do jobs+=("EG$g $s $o"); done; done
done
run1(){ cfg=$1; s=$2; o=$3; C=ai3/out/rl4p/ckpt/c0807; OUT=ai3/out/eg-h2h
  log=$OUT/$cfg-$o-$s.log; dump=$OUT/$cfg-$o-$s.jsonl
  grep -q "级/局" $log 2>/dev/null && return
  rm -f $dump
  fl=":eg=${cfg#EG}"
  if [ $o = v0.7.67 ]; then old=ai3/out/old-v0767.html; else old=ai3/out/pool/$o.html; fi
  OPEN=real SEED0=$s DUMP=$dump PNET=$C/play$fl PBID=$C/bid PBURY=$C/bury node test/ai-h2h.js 80fen-test.html $old 350 > $log 2>&1
  echo "$(date '+%T') $cfg $o $s done"
}
export -f run1
printf '%s\n' "${jobs[@]}" | xargs -P 7 -L 1 bash -c 'run1 $0 $1 $2'
echo "$(date '+%F %T') 全部完成"
