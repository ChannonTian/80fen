#!/bin/bash
# 「收官搜索练回打牌网络」的数据(ai3/rl/distill-gen.js):先留出集(TEST 份 × 200 局,带现测试版搜索当老师),再训练集(每份 500 局,到 HOURS 小时为止)。7 并行。
#   跑:HOURS=8 bash ai3/rl/run-distill-gen.sh > ai3/out/distill/gen.log 2>&1      停:touch ai3/out/distill/STOP(手上的份做完再退)。重跑同一条命令 = 续跑(已有的份跳过,HOURS 从现在重新算)。
# 种子:训练 6.1e8 起(每份 +500);留出 6.9e8 起(每份 +200)。
cd "$(dirname "$0")/../.."; D=ai3/out/distill; mkdir -p $D/train $D/test; rm -f $D/STOP
P=${P:-7}; HOURS=${HOURS:-8}; TEST=${TEST:-7}; MAXS=${MAXS:-2000}; export DEADLINE=$(( $(date +%s) + HOURS*3600 )) D
seq 0 $((TEST-1)) | caffeinate -i xargs -P $P -I{} bash -c 'i={}; node ai3/rl/distill-gen.js --seed0=$((690000000+i*200)) --n=200 --out=$D/test --teach=1 || echo "FAIL test $i"'
echo "$(date '+%F %T') 留出集完成"
seq 0 $((MAXS-1)) | caffeinate -i xargs -P $P -I{} bash -c 'i={}; [ -f $D/STOP ] && exit 0; [ $(date +%s) -ge $DEADLINE ] && exit 0; node ai3/rl/distill-gen.js --seed0=$((610000000+i*500)) --n=500 --out=$D/train || echo "FAIL train $i"'
echo "$(date '+%F %T') 全部完成"
