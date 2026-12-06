"""ai3/rl/probe-shape4.py —— 2b 诊断:把打牌网络的策略钉在 c0773(蒸馏 KL),只练「读牌」,trunk 能学多快、策略要动多少?
  python ai3/rl/probe-shape4.py --kappa 30 --steps 3000 [--lr 3e-5] [--out ai3/out/rl4-probe/shape-k30]
  数据 = probe-belief4.py 同一批 dump(c0773 采样自对弈),同样按局切 test(局号 %10 == 0)。
  损失 = CE_bel + κ·KL(π_c0773 ‖ π_θ)(每个局面在全部候选上的 KL);网络(trunk + 策略头)Adam lr 同 PPO(3e-5),读牌头 3e-4、从 belhead.pt 起。
  每 --every 步在 test 上量:读牌 hidden CE / 准确率、策略 KL(c0773 ‖ θ)均值、argmax 与 c0773 一致率。
  --save 时把训好的打牌网络按原 manifest 导出(policy 张量)+ 读牌头,给「先塑形再 PPO」用。"""
import argparse, glob, json, os, sys, time
import numpy as np, torch, torch.nn.functional as Fn
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import rlcore4 as R4, belief4 as B4
dev = R4.dev
ap = argparse.ArgumentParser()
ap.add_argument('--data', default='ai3/out/rl4-probe/data/p*.bin'); ap.add_argument('--play', default='ai3/out/rl3/ckpt/c0773/play')
ap.add_argument('--belinit', default='ai3/out/rl4-probe/belhead.pt'); ap.add_argument('--kappa', type=float, default=30.0)
ap.add_argument('--lr', type=float, default=3e-5); ap.add_argument('--lr_bel', type=float, default=3e-4); ap.add_argument('--steps', type=int, default=3000)
ap.add_argument('--rows', type=int, default=20000); ap.add_argument('--every', type=int, default=500); ap.add_argument('--out', default=''); ap.add_argument('--save', type=int, default=0)
a = ap.parse_args(); torch.manual_seed(0); rng = np.random.default_rng(0)

ds = [R4.read_traj3(f) for f in sorted(glob.glob(a.data))]
gin = np.concatenate([np.array(x['play']['seq']) >> 2 for x in ds])     # 文件内局号(与 probe-belief4.py 同一切法:局号 %10 == 0 → test)
D = R4.concat3(ds)['play']; del ds
te_m = (gin % 10 == 0)
idx_te = np.where(te_m)[0]; idx_tr = np.where(~te_m)[0]
net, man = R4.load_net(a.play); ref, _ = R4.load_net(a.play); ref.eval()
for p in ref.parameters(): p.requires_grad_(False)
ss, cs = R4.scales(man, 'play'); d = R4.Dev(D, ss, cs)
belh = B4.BeliefHead(1024, 256).to(dev); belh.load_state_dict(torch.load(a.belinit, map_location='cpu', weights_only=False)['sd'])
opt = torch.optim.Adam(net.parameters(), lr=a.lr); optb = torch.optim.Adam(belh.parameters(), lr=a.lr_bel)
S_te = D['S'][idx_te]; O_te = D['O'][idx_te]; pi_te = B4.public_info(S_te)
P, _ = B4.prior_probs(S_te); prior = B4.metrics(B4.logp_from_probs(P), O_te, pi=pi_te); del P
print(f"train {len(idx_tr)} / test {len(idx_te)} 局面;test 上公开先验 hidden CE {prior['ce']:.4f} acc {prior['acc']:.4f}", flush=True)
def batches(ix, shuffle):
    out = R4.make_batches(D['nc'][ix], rng, rows=a.rows, maxb=4096, shuffle=shuffle); return [ix[b] for b in out]
te_b = batches(idx_te, False)
@torch.no_grad()
def evaluate():
    net.eval(); belh.eval(); lps = np.zeros((len(D['nc']), 216, 3), np.float32); kl = 0.0; agree = 0; n = 0
    for b in te_b:
        x, o, c, mask, bt = d.actor_in(b)
        lg_, ctx = B4.fwd_ctx(net, x, c); lg = lg_[..., 0].masked_fill(~mask, -1e9); lr_ = R4.scores(ref, x, c, mask)
        lq = torch.log_softmax(lg, 1); lpr = torch.log_softmax(lr_, 1); pr = lpr.exp()
        kl += (pr * (lpr - lq)).sum(1).sum().item(); agree += (lg.argmax(1) == lr_.argmax(1)).sum().item(); n += len(b)
        lps[b] = torch.log_softmax(belh(ctx), 2).cpu().numpy()
    net.train(); belh.train()
    m = B4.metrics(lps[idx_te].astype(np.float64), O_te, pi=pi_te)
    return {'ho_ce': m['ce'], 'ho_acc': m['acc'], 'ce_seat': np.mean([m['by_loc'][k]['ce'] for k in ('next', 'partner', 'prev')]), 'ce_kitty': m['by_loc']['kitty']['ce'], 'kl': kl / n, 'agree': agree / n}
log = []; r = evaluate(); r['step'] = 0; log.append(r); print(json.dumps(r), flush=True)
step = 0; t0 = time.time()
while step < a.steps:
    for b in batches(idx_tr, True):
        x, o, c, mask, bt = d.actor_in(b)
        lg_, ctx = B4.fwd_ctx(net, x, c); lg = lg_[..., 0].masked_fill(~mask, -1e9)
        with torch.no_grad(): lpr = torch.log_softmax(R4.scores(ref, x, c, mask), 1)
        kl = (lpr.exp() * (lpr - torch.log_softmax(lg, 1))).sum(1).mean()
        ce = B4.bel_ce(belh(ctx), d.O[bt])
        loss = ce + a.kappa * kl
        opt.zero_grad(set_to_none=True); optb.zero_grad(set_to_none=True); loss.backward()
        torch.nn.utils.clip_grad_norm_(net.parameters(), 1.0); torch.nn.utils.clip_grad_norm_(belh.parameters(), 5.0); opt.step(); optb.step()
        step += 1
        if step % a.every == 0 or step == a.steps:
            r = evaluate(); r['step'] = step; r['sec'] = round(time.time() - t0); log.append(r); print(json.dumps(r), flush=True)
        if step >= a.steps: break
if a.out:
    os.makedirs(a.out, exist_ok=True); json.dump({'args': vars(a), 'prior': prior['ce'], 'log': log}, open(os.path.join(a.out, 'log.json'), 'w'), indent=1)
    if a.save:
        R4.export_net(net, man, os.path.join(a.out, 'play')); torch.save({'sd': belh.state_dict(), 'h1': 1024, 'hb': 256}, os.path.join(a.out, 'belhead.pt'))
