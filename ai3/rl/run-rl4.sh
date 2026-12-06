#!/bin/bash
# 2b · 打牌网络加「读牌」辅助头(rlcore4.py --bel λ)后,从 c0773 三件套接着做联合 PPO;其余(对手配比 / 历史池 / 引擎 actor / 曲线)同 run-rl3.sh。续跑 = 同一条命令。
#   准备(只做一次,约 10 分钟):ai3/rl/probe-belief4.py → ai3/out/rl4-probe/{belhead.pt(读牌头初值), heldout.npz(每轮量读牌的固定局面)}
#   跑:  HOURS=24 nohup ai3/rl/run-rl4.sh > ai3/out/logs/rl4.log 2>&1 &
#   停:  touch ai3/out/rl4/STOP(learner 存最终检查点后退出,curve-runner 量完剩下的检查点后退出)。续跑:同一条命令(started_at 沿用)。
# 起点:演员 = c0773 三件套;评论家 + 三类 Adam 状态 = rl3 的 state.pt(= c0773 那一刻);KL 锚 = c0773 三件套(打牌锚 c0773/play);计数 / β 衰减从 0 起。
# 种子:actor 7.0e8 + w×1e7、引擎 actor 7.8e8(探针数据 7.95e8 起;评测仍是 1e8 / 1000000 段)。
# 进程:actor3 ×NA、engine-actor3 ×1、learner ×1(mps)、curve-runner3 ×1(CURVE=0 不起);NA=5 时共 8 核。
# λ(BEL)默认 5:冒烟(GPI 600)里 λ=30(trunk 上读牌梯度 / 策略梯度 ≈ 0.3~0.6)打牌 klref 10 轮 0.124(λ=0 对照 0.014),长跑会很快撞 klref_stop;
#   λ=5(比值 ≈ 0.07~0.1)14 轮 0.042(对照 0.018)。读牌 held-out CE 两档都只降了 0.003~0.005(公开先验 0.654,起点 0.708)。
cd "$(dirname "$0")/../.."
caffeinate -i -w $$ &          # 只盯本脚本的 pid
ROOT=${ROOT:-ai3/out/rl4}; HOURS=${HOURS:-24}; NA=${NA:-5}; MIX=${MIX:-default}; ENGINE=${ENGINE:-1}; CURVE=${CURVE:-1}; MD=${MD:-ai3/out/stage4-status.md}
INIT=${INIT:-ai3/out/rl3/ckpt/c0773}; INIT_STATE=${INIT_STATE:-ai3/out/rl3/state.pt}; PROBE=${PROBE:-ai3/out/rl4-probe}
mkdir -p $ROOT $ROOT/logs ai3/out/logs
for f in $INIT/play $INIT/bid $INIT/bury $INIT_STATE $PROBE/belhead.pt $PROBE/heldout.npz; do [ -e $f ] || { echo "缺 $f(先跑 ai3/rl/probe-belief4.py)"; exit 1; }; done
[ -f $ROOT/new-test.html ] || git show HEAD:80fen-test.html > $ROOT/new-test.html     # ai-h2h 新方页面冻结一份(工作区的 80fen-test.html 另一条线在改)
[ -f ai3/out/old-v0767.html ] || git show 963462e:80fen-test.html > ai3/out/old-v0767.html
[ -f $ROOT/started_at ] || date +%s > $ROOT/started_at
T0=$(cat $ROOT/started_at); MINUTES=${MINUTES:-$((HOURS*60))}; DEADLINE=$((T0 + MINUTES*60))
PY=ai3/.venv/bin/python
LOG=${LOG:-ai3/out/logs}; SUF=${SUF:-}
echo "$(date '+%F %T') 启动 deadline=$(date -r $DEADLINE '+%F %T') BEL=${BEL:-5}"
rm -f $ROOT/STOP.stale; [ -f $ROOT/STOP ] && mv $ROOT/STOP $ROOT/STOP.stale
PIDS=""
# learner 每 IPR 轮退出一次再起;非 0 退出(崩了 / 被杀)就不再起,下面的循环看到 learner 没了就写 STOP
( while [ ! -f $ROOT/STOP ] && [ $(date +%s) -lt $DEADLINE ]; do
    $PY ai3/rl/rlcore4.py ppo --root $ROOT --init $INIT --init_state $INIT_STATE --critic ai3/out/rl3/critic0 \
      --bel ${BEL:-5} --lr_bel ${LR_BEL:-3e-4} --bel_init $PROBE/belhead.pt --bel_eval $PROBE/heldout.npz --bel_gr_every ${BEL_GR:-8} \
      --gpi ${GPI:-4000} --lr_play ${LR_PLAY:-3e-5} --lr_bid ${LR_BID:-5e-5} --lr_bury ${LR_BURY:-5e-5} \
      --beta0_play ${BETA0_PLAY:-0.02} --beta0_bid ${BETA0_BID:-0.1} --beta0_bury ${BETA0_BURY:-0.1} --beta_half ${BETA_HALF:-150} \
      --ent_play ${ENT_PLAY:-0.001} --ent_bid ${ENT_BID:-0.002} --ent_bury ${ENT_BURY:-0.001} --lam_open ${LAM_OPEN:-0.99} \
      --curve_every ${CURVE_EVERY:-300000} --pool_every ${POOL_EVERY:-20} --iters_per_run ${IPR:-30} >> $LOG/rl4-learner$SUF.log 2>&1 || break
  done ) &
LPID=$!; PIDS="$PIDS $LPID"
for i in $(seq 1 60); do [ -f $ROOT/cur.json ] && break; sleep 2; done      # 等 learner 写出 cur.json
for w in $(seq 0 $((NA-1))); do
  node ai3/rl/actor3.js --root=$ROOT --tag=a$w --w=$w --mix=$MIX --gpb=${GPB:-100} --seed0=${SEED0:-700000000} >> $LOG/rl4-actor-$w$SUF.log 2>&1 & PIDS="$PIDS $!"
done
[ "$ENGINE" = 1 ] && { node ai3/rl/engine-actor3.js --root=$ROOT --tag=e0 --gpb=${EGPB:-10} --seed0=${ESEED0:-780000000} >> $LOG/rl4-engine$SUF.log 2>&1 & PIDS="$PIDS $!"; }
CPID=""
[ "$CURVE" = 1 ] && { node ai3/rl/curve-runner3.js --root=$ROOT --md=$MD --n=${EVAL_N:-3000} --eng=${ENG_N:-350} --noeng=${NOENG:-0} --ref=$INIT --newhtml=$ROOT/new-test.html >> $LOG/rl4-curve$SUF.log 2>&1 & CPID=$!; }
# 到点停(或 learner / 保护触发 STOP)
while [ $(date +%s) -lt $DEADLINE ] && [ ! -f $ROOT/STOP ] && kill -0 $LPID 2>/dev/null; do sleep 30; done
[ -f $ROOT/STOP ] || echo "$(date '+%F %T') 到点或 learner 退出,写 STOP" | tee $ROOT/STOP
wait $PIDS $CPID
echo "$(date '+%F %T') 全部退出"
