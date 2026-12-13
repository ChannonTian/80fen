#!/bin/bash
# 收官搜索的便宜测试:c0807 三件套(= 测试版 nn-rl3),手里 ≤ N 张时出牌交还页面里的引擎(带收官搜索)。
# 真实开局,旧方 v0.7.67(种子 1600000 / 1700000 各 4 × 350,= v0.8.7 验收的种子)+ 4 个历史测试版(1900000 起 2 × 350)。
# 每种配置都带 DUMP,用 ai3/rl/h2h-diff.js 逐种子配对:P = 纯网络,E12 = ≤12 张交还,E8 = ≤8 张交还。
# 断点续跑:日志里已有「级/局」的任务跳过。并行 7。
cd "$(dirname "$0")/../.."
caffeinate -i -w $$ &
OUT=ai3/out/eg-h2h; mkdir -p $OUT
jobs=()
for base in 1600000 1700000; do for k in 0 1 2 3; do s=$((base+k*350))
  for cfg in P E12 E8; do jobs+=("$cfg $s v0.7.67"); done; done; done
for o in v0.7.10 v0.7.19 v0.7.26 v0.7.30; do for s in 1900000 1900350; do
  for cfg in P E12; do jobs+=("$cfg $s $o"); done; done; done
run1(){ cfg=$1; s=$2; o=$3; C=ai3/out/rl4p/ckpt/c0807; OUT=ai3/out/eg-h2h
  log=$OUT/$cfg-$o-$s.log; dump=$OUT/$cfg-$o-$s.jsonl
  grep -q "级/局" $log 2>/dev/null && return
  rm -f $dump
  case $cfg in P) fl="";; E12) fl=":early";; E8) fl=":early=8";; esac
  if [ $o = v0.7.67 ]; then old=ai3/out/old-v0767.html; else old=ai3/out/pool/$o.html; fi
  OPEN=real SEED0=$s DUMP=$dump PNET=$C/play$fl PBID=$C/bid PBURY=$C/bury node test/ai-h2h.js 80fen-test.html $old 350 > $log 2>&1
  echo "$(date '+%T') $cfg $o $s done"
}
export -f run1
printf '%s\n' "${jobs[@]}" | xargs -P 7 -L 1 bash -c 'run1 $0 $1 $2'
echo "$(date '+%F %T') 全部完成"
