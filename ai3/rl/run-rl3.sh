#!/bin/bash
# 阶段 3 · 亮主 + 扣底 + 打牌 联合 PPO(24 小时)。续跑 = 同一条命令(state.pt / actor-*.json / curve.tsv 都在 ai3/out/rl3/,开始时刻记在 started_at)。
#   全新开始(准备一次):  ai3/rl/prep-rl3.sh        (软化初始三件套 init3 + 亮主 / 扣底评论家预训练 critic0,约 20~30 分钟)
#   跑:  nohup ai3/rl/run-rl3.sh > ai3/out/logs/rl3.log 2>&1 &
#   停:  touch ai3/out/rl3/STOP(learner 退出前存最终检查点,curve-runner 量完剩下的检查点后退出)。续跑:同一条命令。
# 进程:actor3 ×5(self / 历史三件套 / 参考三件套)、engine-actor3 ×1、learner ×1(mps)、curve-runner3 ×1;总共最多 8 核。
cd "$(dirname "$0")/../.."
caffeinate -i -w $$ &          # 只盯本脚本的 pid;脚本里绝不对 caffeinate 用不带 pid 的 wait
ROOT=${ROOT:-ai3/out/rl3}; HOURS=${HOURS:-24}; NA=${NA:-5}; MIX=${MIX:-default}; ENGINE=${ENGINE:-1}; MD=${MD:-ai3/out/stage3-status.md}
mkdir -p $ROOT $ROOT/logs ai3/out/logs
[ -d $ROOT/init3 ] || { echo "没有 $ROOT/init3:先跑 ai3/rl/prep-rl3.sh"; exit 1; }
[ -f $ROOT/started_at ] || date +%s > $ROOT/started_at
T0=$(cat $ROOT/started_at); MINUTES=${MINUTES:-$((HOURS*60))}; DEADLINE=$((T0 + MINUTES*60))
PY=ai3/.venv/bin/python
LOG=${LOG:-ai3/out/logs}; SUF=${SUF:-}
echo "$(date '+%F %T') 启动 deadline=$(date -r $DEADLINE '+%F %T')"
rm -f $ROOT/STOP.stale; [ -f $ROOT/STOP ] && mv $ROOT/STOP $ROOT/STOP.stale
PIDS=""
# learner 每 IPR 轮退出一次再起(进程内存会越跑越大);非 0 退出(崩了)就不再起,下面的循环看到 learner 没了就写 STOP
( while [ ! -f $ROOT/STOP ] && [ $(date +%s) -lt $DEADLINE ]; do
    $PY ai3/rl/rlcore3.py ppo --root $ROOT --init $ROOT/init3 --critic $ROOT/critic0 --play_critic ${PLAY_CRITIC:-ai3/out/rl/state.pt} \
      --gpi ${GPI:-4000} --lr_play ${LR_PLAY:-3e-5} --lr_bid ${LR_BID:-5e-5} --lr_bury ${LR_BURY:-5e-5} \
      --beta0_play ${BETA0_PLAY:-0.02} --beta0_bid ${BETA0_BID:-0.1} --beta0_bury ${BETA0_BURY:-0.1} --beta_half ${BETA_HALF:-150} \
      --ent_play ${ENT_PLAY:-0.001} --ent_bid ${ENT_BID:-0.002} --ent_bury ${ENT_BURY:-0.001} --lam_open ${LAM_OPEN:-0.99} \
      --curve_every ${CURVE_EVERY:-300000} --pool_every ${POOL_EVERY:-20} --iters_per_run ${IPR:-30} >> $LOG/rl3-learner$SUF.log 2>&1 || break
  done ) &
LPID=$!; PIDS="$PIDS $LPID"
for i in $(seq 1 60); do [ -f $ROOT/cur.json ] && break; sleep 2; done      # 等 learner 写出 cur.json
for w in $(seq 0 $((NA-1))); do
  node ai3/rl/actor3.js --root=$ROOT --tag=a$w --w=$w --mix=$MIX --gpb=${GPB:-100} >> $LOG/rl3-actor-$w$SUF.log 2>&1 & PIDS="$PIDS $!"
done
[ "$ENGINE" = 1 ] && { node ai3/rl/engine-actor3.js --root=$ROOT --tag=e0 --gpb=${EGPB:-10} >> $LOG/rl3-engine$SUF.log 2>&1 & PIDS="$PIDS $!"; }
node ai3/rl/curve-runner3.js --root=$ROOT --md=$MD --n=${EVAL_N:-3000} --eng=${ENG_N:-350} --noeng=${NOENG:-0} >> $LOG/rl3-curve$SUF.log 2>&1 & CPID=$!
# 到点停(或 learner / 保护触发 STOP)
while [ $(date +%s) -lt $DEADLINE ] && [ ! -f $ROOT/STOP ] && kill -0 $LPID 2>/dev/null; do sleep 30; done
[ -f $ROOT/STOP ] || echo "$(date '+%F %T') 到点,写 STOP" | tee $ROOT/STOP
wait $PIDS $CPID
echo "$(date '+%F %T') 全部退出"
