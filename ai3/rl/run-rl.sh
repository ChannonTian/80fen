#!/bin/bash
# 阶段 2 · 24 小时小试验。续跑 = 同一条命令(state.pt / actor-*.json / curve.tsv 都在 ai3/out/rl/,开始时刻记在 started_at)。
#   nohup ai3/rl/run-rl.sh > ai3/out/logs/rl.log 2>&1 &
# 进程:actor ×5(self / 历史检查点 / net-r3b)、engine-actor ×1、learner ×1(mps)、curve-runner ×1;总共最多 8 核。
# 停:touch ai3/out/rl/STOP(learner 退出前存最终检查点,curve-runner 量完剩下的检查点后退出)。
cd "$(dirname "$0")/../.."
caffeinate -i -w $$ &          # 只盯本脚本的 pid;脚本里绝不对 caffeinate 用不带 pid 的 wait
ROOT=${ROOT:-ai3/out/rl}; HOURS=${HOURS:-24}; NA=${NA:-5}; MIX=${MIX:-default}; ENGINE=${ENGINE:-1}; MD=${MD:-ai3/out/stage2-status.md}
mkdir -p $ROOT $ROOT/logs ai3/out/logs
[ -f $ROOT/started_at ] || date +%s > $ROOT/started_at
T0=$(cat $ROOT/started_at); MINUTES=${MINUTES:-$((HOURS*60))}; DEADLINE=$((T0 + MINUTES*60))
PY=ai3/.venv/bin/python
CRITIC=${CRITIC:-ai3/out/rl/critic0}
LOG=${LOG:-ai3/out/logs}; SUF=${SUF:-}
echo "$(date '+%F %T') 启动 deadline=$(date -r $DEADLINE '+%F %T')"
rm -f $ROOT/STOP.stale; [ -f $ROOT/STOP ] && mv $ROOT/STOP $ROOT/STOP.stale
PIDS=""
# learner 每 IPR 轮退出一次再起(进程内存会越跑越大);非 0 退出(崩了)就不再起,下面的循环看到 learner 没了就写 STOP
( while [ ! -f $ROOT/STOP ] && [ $(date +%s) -lt $DEADLINE ]; do
    $PY ai3/rl/rlcore.py ppo --root $ROOT --critic $CRITIC --gpi ${GPI:-4000} --lr_a ${LR_A:-3e-5} --beta0 ${BETA0:-0.1} --curve_every ${CURVE_EVERY:-300000} --pool_every ${POOL_EVERY:-20} --iters_per_run ${IPR:-30} >> $LOG/rl-learner$SUF.log 2>&1 || break
  done ) &
LPID=$!; PIDS="$PIDS $LPID"
sleep 20      # 等 learner 写出 cur.json
for w in $(seq 0 $((NA-1))); do
  node ai3/rl/actor.js --root=$ROOT --tag=a$w --w=$w --mix=$MIX >> $LOG/rl-actor-$w$SUF.log 2>&1 & PIDS="$PIDS $!"
done
[ "$ENGINE" = 1 ] && { node ai3/rl/engine-actor.js --root=$ROOT --tag=e0 >> $LOG/rl-engine$SUF.log 2>&1 & PIDS="$PIDS $!"; }
node ai3/rl/curve-runner.js --root=$ROOT --md=$MD --n=${EVAL_N:-3000} --noeng=${NOENG:-0} >> $LOG/rl-curve$SUF.log 2>&1 & CPID=$!
# 到点停(或 learner / 保护触发 STOP)
while [ $(date +%s) -lt $DEADLINE ] && [ ! -f $ROOT/STOP ] && kill -0 $LPID 2>/dev/null; do sleep 30; done
[ -f $ROOT/STOP ] || echo "$(date '+%F %T') 到点,写 STOP" | tee $ROOT/STOP
wait $PIDS $CPID
echo "$(date '+%F %T') 全部退出"
