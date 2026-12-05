#!/bin/bash
# 阶段 3 全新开始前的准备(只做一次):1) 软化初始三件套 init3;2) 初始策略自对弈采样,只记亮主 / 扣底步;3) 预训练亮主 / 扣底评论家 critic0(打牌评论家直接用阶段 2 的,见 run-rl3.sh)。
#   TAU_BID / TAU_BURY 见 docs/notes/ai-progress.md(标定:0.2 / 1.0 → 学习队局里采样开局与 argmax 不同约 18%)。
cd "$(dirname "$0")/../.."
ROOT=${ROOT:-ai3/out/rl3}; PY=ai3/.venv/bin/python; mkdir -p $ROOT ai3/out/logs
[ -d ai3/out/ref3 ] || { mkdir -p ai3/out/ref3; ln -sfn ../net-rl1 ai3/out/ref3/play; ln -sfn ../bid-v3 ai3/out/ref3/bid; ln -sfn ../bury-v1 ai3/out/ref3/bury; }
[ -f ai3/out/old-v0767.html ] || git show 963462e:80fen-test.html > ai3/out/old-v0767.html
$PY ai3/rl/rlcore3.py init --ref ai3/out/ref3 --out $ROOT/init3 --tau_bid ${TAU_BID:-0.2} --tau_bury ${TAU_BURY:-1.0} && rm -f $ROOT/init3/*/ckpt.pt
ROOT=$ROOT NW=${NW:-6} PER=${PER:-5000} ai3/rl/gen-critic3.sh > ai3/out/logs/critic3-gen.log 2>&1
$PY ai3/rl/rlcore3.py critic --data $ROOT/critic-data --out $ROOT/critic0 --init $ROOT/init3 --h1 256 --h2 128 --dropout 0.3 --lr 3e-4 --wd 1e-2 --epochs ${EPOCHS:-8} 2>&1 | tee ai3/out/logs/critic3-train.log
