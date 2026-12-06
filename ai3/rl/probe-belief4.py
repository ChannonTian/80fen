"""ai3/rl/probe-belief4.py —— 2b 第 1 步「探针」:c0773 的打牌网络 ctx 里已经有多少「读牌」信息?
  数据:actor3.js --mode=dump(c0773 三件套,四家都按训练时的采样打)记下的打牌局面 S + 全知 O(另三家手牌 + 底)。
  python ai3/rl/probe-belief4.py --data 'ai3/out/rl4-probe/data/p*.bin' --play ai3/out/rl3/ckpt/c0773/play --out ai3/out/rl4-probe
  按局切:局号 %10 == 0 → test(报数),== 1 → val(挑 epoch),其余训练。
  比较:公开信息先验(belief4.prior_probs)/ (a) ctx 上的线性探针 / (b) ctx 上的一层 MLP(= 读牌头结构,存成 belhead.pt 给 rlcore4 --bel_init)/
        (c) 同一个 MLP 接原始 S / (c') S 上更深的 MLP(1024-1024-256,从零训,「能读出多少」的上参照)。
  指标只在 hidden 格子上算(该座位看不到、且这种牌还有没见过的):每格交叉熵(nats)、每格准确率(3 类 argmax);按阶段(自己手里剩 >18 / 7–18 / ≤6 张)和位置(下家 / 对家 / 上家 / 底)拆。
  另存 test 局面的 S / O 为 heldout.npz(rlcore4 --bel_eval 每轮量读牌用)。"""
import argparse, glob, json, os, sys, time
import numpy as np, torch, torch.nn as nn, torch.nn.functional as Fn
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import rlcore4 as R4, belief4 as B4
dev = R4.dev

ap = argparse.ArgumentParser()
ap.add_argument('--data', default='ai3/out/rl4-probe/data/p*.bin'); ap.add_argument('--play', default='ai3/out/rl3/ckpt/c0773/play')
ap.add_argument('--out', default='ai3/out/rl4-probe'); ap.add_argument('--epochs', type=int, default=14); ap.add_argument('--bs', type=int, default=1024)
ap.add_argument('--lr', type=float, default=1e-3); ap.add_argument('--only', default='')
a = ap.parse_args()
torch.manual_seed(0); rng = np.random.default_rng(0)

# ---- 数据 ----
files = sorted(glob.glob(a.data)); Ss, Os, G = [], [], []
for fi, f in enumerate(files):
    d = R4.read_traj3(f)['play']; Ss.append(np.array(d['S'])); Os.append(np.array(d['O'])); G.append(fi * 100000 + (np.array(d['seq']) >> 2))
S = np.concatenate(Ss); O = np.concatenate(Os); G = np.concatenate(G); del Ss, Os
gm = (G % 100000) % 10
te = np.where(gm == 0)[0]; va = np.where(gm == 1)[0]; tr = np.where(gm >= 2)[0]
print(f'{len(files)} 个文件,{len(S)} 个打牌局面({len(np.unique(G))} 局);train {len(tr)} / val {len(va)} / test {len(te)}', flush=True)
os.makedirs(a.out, exist_ok=True)
np.savez(os.path.join(a.out, 'heldout.npz'), S=S[te], O=O[te])

# ---- 公开信息的自洽检查 ----
pi = B4.public_info(S)
lab = O.reshape(-1, 4, 54).astype(np.int64)
c1 = int((pi['U'].sum(1) != pi['cap'].sum(1)).sum())
labx = lab.copy(); labx[pi['isDecl'], 3, :] = 0          # 每种牌:另三家 + 底的张数 = 没见过的张数(庄家:底已知 → 底不算 unseen)
c2 = int(((labx.sum(1) != pi['U'])).any(1).sum())
viol = (lab > 0) & ~pi['elig']; viol[pi['isDecl'], 3, :] = False; c3 = int(viol.any((1, 2)).sum())
c4 = int((lab[:, :3].sum(2) != pi['cap'][:, :3]).any(1).sum())
print(f'自洽:U 总数 ≠ 容量总数 {c1} 个局面;每种牌 位置张数和 ≠ U {c2};真实持有者被判「不可能」(断门推断错){c3};某家实际张数 ≠ 推算的剩余张数 {c4}', flush=True)

# ---- 先验 ----
t0 = time.time(); P, _ = B4.prior_probs(S[te]); res = {}
res['prior'] = B4.metrics(B4.logp_from_probs(P), O[te], S=S[te]); print(f"先验:{time.time()-t0:.1f}s  hidden CE {res['prior']['ce']:.4f} acc {res['prior']['acc']:.4f}", flush=True)
# 均匀先验(只按 U 和位置数):参照
pi_te = B4.public_info(S[te]); Pu = np.zeros_like(P)
nl = np.where(pi_te['isDecl'], 3, 4)[:, None, None]; U = pi_te['U'][:, None, :].astype(float); pu = np.broadcast_to(1.0 / nl, (len(te), 4, 54))
Pu4 = np.zeros((len(te), 4, 54, 3)); Pu4[..., 0] = np.where(U == 2, (1 - pu) ** 2, np.where(U == 1, 1 - pu, 1)); Pu4[..., 1] = np.where(U == 2, 2 * pu * (1 - pu), np.where(U == 1, pu, 0)); Pu4[..., 2] = np.where(U == 2, pu * pu, 0)
res['naive'] = B4.metrics(B4.logp_from_probs(Pu4.reshape(len(te), 216, 3)), O[te], pi=pi_te)
del P, Pu4

# ---- 探针 ----
net, man = R4.load_net(a.play); net.eval()
for p_ in net.parameters(): p_.requires_grad_(False)
ss = torch.tensor(R4.fsc['sscale'], device=dev)
Sd = torch.from_numpy(S).to(dev); Od = torch.from_numpy(O).to(dev)
class Lin(nn.Module):
    def __init__(s, d): super().__init__(); s.l = nn.Linear(d, 216 * 3)
    def forward(s, x): return s.l(x).view(-1, 216, 3)
class Deep(nn.Module):
    def __init__(s, d): super().__init__(); s.f = nn.Sequential(nn.Linear(d, 1024), nn.ReLU(), nn.Linear(1024, 1024), nn.ReLU(), nn.Linear(1024, 256), nn.ReLU(), nn.Linear(256, 648))
    def forward(s, x): return s.f(x).view(-1, 216, 3)
class SMlp(B4.BeliefHead):
    def __init__(s): super().__init__(656, 256)
def feats(kind, idx):
    x = Sd[idx].float() * ss
    if kind == 'ctx':
        with torch.no_grad(): return B4.trunk(net, x)
    return x
@torch.no_grad()
def predict(model, kind, idx):
    model.eval(); out = []
    for i in range(0, len(idx), 8192):
        b = torch.from_numpy(idx[i:i + 8192]).to(dev); out.append(torch.log_softmax(model(feats(kind, b)), 2).cpu().numpy().astype(np.float64))
    model.train(); return np.concatenate(out)
def train(name, model, kind, epochs, lr):
    model = model.to(dev); opt = torch.optim.Adam(model.parameters(), lr=lr)
    steps = epochs * (len(tr) // a.bs + 1); sch = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=lr, total_steps=steps, pct_start=0.1)
    best = 9e9; bsd = None
    for ep in range(epochs):
        t1 = time.time(); perm = rng.permutation(tr); tl = 0; k = 0
        for i in range(0, len(perm), a.bs):
            b = torch.from_numpy(np.sort(perm[i:i + a.bs])).to(dev)
            loss = B4.bel_ce(model(feats(kind, b)), Od[b]); opt.zero_grad(set_to_none=True); loss.backward(); opt.step()
            if sch.last_epoch < steps - 1: sch.step()
            tl += loss.item(); k += 1
        lv = predict(model, kind, va); mv = B4.metrics(lv, O[va], S=S[va])
        print(f'[{name}] epoch {ep+1} train CE(全格) {tl/k:.4f}  val hidden CE {mv["ce"]:.4f} acc {mv["acc"]:.4f}  ({time.time()-t1:.0f}s)', flush=True)
        if mv['ce'] < best: best = mv['ce']; bsd = {k_: v.detach().cpu().clone() for k_, v in model.state_dict().items()}
    model.load_state_dict(bsd); return model
probes = [('ctx-linear', lambda: Lin(1024), 'ctx'), ('ctx-mlp', lambda: B4.BeliefHead(1024, 256), 'ctx'), ('S-mlp', lambda: SMlp(), 'S'), ('S-deep', lambda: Deep(656), 'S')]
for name, mk, kind in probes:
    if a.only and name not in a.only.split(','): continue
    m = train(name, mk(), kind, a.epochs, a.lr)
    res[name] = B4.metrics(predict(m, kind, te), O[te], pi=pi_te)
    print(f"[{name}] test hidden CE {res[name]['ce']:.4f} acc {res[name]['acc']:.4f}", flush=True)
    if name == 'ctx-mlp': torch.save({'sd': m.state_dict(), 'h1': 1024, 'hb': 256, 'src': a.play}, os.path.join(a.out, 'belhead.pt'))
json.dump(res, open(os.path.join(a.out, 'probe.json'), 'w'), ensure_ascii=False, indent=1)

# ---- 表 ----
cols = ['all'] + [f'ph {p}' for p in B4.PHASES] + B4.LOCS
def cell(m, c, k):
    if c == 'all': return m[k]
    if c.startswith('ph '): return m['by_phase'][c[3:]][k]
    return m['by_loc'][c][k]
for k, title in (('ce', 'hidden 格子每格交叉熵(nats,越低越好)'), ('acc', 'hidden 格子每格准确率(越高越好)')):
    print('\n' + title); print('%-11s' % 'model' + ''.join('%10s' % c for c in cols))
    for nm, m in res.items(): print('%-11s' % nm + ''.join('%10.4f' % cell(m, c, k) for c in cols))
print('\n格子数:' + ' '.join(f'{c}={cell(res["prior"], c, "n")}' for c in cols))
