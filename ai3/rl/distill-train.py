# -*- coding: utf-8 -*-
"""ai3/rl/distill-train.py —— 拿 distill-gen.js 的数据(每个收官决策点上前 K 个候选打到底的效用)改进打牌网络。
  python ai3/rl/distill-train.py eval  --test ai3/out/distill/test                                  现网络 / 老师(现测试版搜索)/ 偷看上限 在留出集上每个决策多赚多少
  python ai3/rl/distill-train.py train --data ai3/out/distill/train --out ai3/out/distill/m1 [--mode adv|pg] [--lr 1e-4] [--epochs 6]
两种学法(都从 c0807 的打牌网络起步,输入只有自己看得见的牌):
  adv(默认):回归「候选 c 比同一决策点的平均候选多赚多少」。输出头清零重来(身子沿用 c0807),选牌 = 预测优势 + lam × 原网络对数概率 最大的;lam 在验证集上挑。
             u 是真实牌面上的结果,均方误差的最优解就是条件期望,不会学成偷看。
  pg:直接最大化 Σπ(c)·u(c) − beta·KL(原 ‖ 新),π 用温度 T 的 softmax(原网络有四成决策首选概率 > 0.999,T=1 时那些点没有梯度)。
量法:gain = 真实牌面上 u[新选的] − u[原首选] 的平均(效用 / 决策),± 是按局聚类的标准误;真实牌面是后验的无偏样本,所以 gain 是无偏的(不是偷看上限)。
切分:训练目录里 seed % 20 == 0 的局做验证(早停、挑 lam),其余训练;留出集只在最后报数。"""
import argparse, glob, json, os, sys, time
import numpy as np, torch, torch.nn.functional as Fn
sys.argv, _argv = [sys.argv[0], 'noop'], sys.argv
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rlcore4 as R
sys.argv = _argv
dev = R.dev
ap = argparse.ArgumentParser(); ap.add_argument('cmd', choices=['eval', 'train'])
ap.add_argument('--data', default='ai3/out/distill/train'); ap.add_argument('--test', default='ai3/out/distill/test'); ap.add_argument('--out', default='')
ap.add_argument('--init', default='ai3/out/rl4p/ckpt/c0807/play'); ap.add_argument('--mode', default='adv'); ap.add_argument('--lr', type=float, default=1e-4)
ap.add_argument('--epochs', type=int, default=6); ap.add_argument('--bs', type=int, default=2048); ap.add_argument('--wd', type=float, default=1e-4)
ap.add_argument('--T', type=float, default=3.0); ap.add_argument('--beta', type=float, default=0.05); ap.add_argument('--maxn', type=int, default=0); ap.add_argument('--w', default='')
ap.add_argument('--inject', type=float, default=0, help='对照:往标签里埋一个学得到的信号(c0773 的网络身子 + 随机输出头,按标准差 × 这个数),看训练能不能在真实噪声里找回来')
a = ap.parse_args()

def load(d, maxn=0):
    fs = sorted(glob.glob(os.path.join(d, 'd*.bin'))); assert fs, '没有数据 ' + d
    J = json.load(open(fs[0][:-4] + '.json')); RB = J['RB']; n = 0; use = []
    for f in fs:
        use.append(f); n += os.path.getsize(f) // RB
        if maxn and n >= maxn: break
    b = np.empty((n, RB), np.uint8); i = 0                       # 一次分好,不在内存里存两份
    for f in use: q = np.fromfile(f, np.uint8).reshape(-1, RB); b[i:i + len(q)] = q; i += len(q)
    K, H, SD, CD = J['KC'], J['HB'], J['SDP'], J['CD']; o = H + 8 * K
    f4 = lambda x, y: b[:, x:y].copy().view('<f4')
    return {'b': b, 'o': o, 'K': K, 'SD': SD, 'CD': CD, 'seed': b[:, :4].copy().view('<i4')[:, 0], 'nc': b[:, 4], 'hn': b[:, 5], 'seat': b[:, 6], 'lead': b[:, 7], 'kind': b[:, 8],
            'te': b[:, 9].view(np.int8), 'm': b[:, 10].astype(np.int64), 'sc': f4(H, H + 4 * K), 'u': f4(H + 4 * K, H + 8 * K)}

ss, cs = R.scales(None, 'play')
def batch(D, idx):
    b = D['b'][idx]; o = D['o']; K = D['K']; sd0 = len(ss)
    S = torch.from_numpy(b[:, o:o + D['SD']]).to(dev).float()
    C = torch.from_numpy(b[:, o + D['SD']:o + D['SD'] + K * D['CD']]).to(dev).float().view(-1, K, D['CD'])
    mask = torch.arange(K, device=dev)[None] < torch.from_numpy(D['m'][idx]).to(dev)[:, None]
    return S[:, :sd0] * ss, C * cs, mask, S[:, sd0:] * R.PSCALE, torch.from_numpy(D['sc'][idx]).to(dev), torch.from_numpy(D['u'][idx]).to(dev)
def predict(net, D, idx):
    net.eval(); out = []
    with torch.no_grad():
        for i in range(0, len(idx), 8192):
            x, c, mk, p, _, _ = batch(D, idx[i:i + 8192]); out.append(R.scores_p(net, x, c, mk, p).cpu().numpy())
    net.train(); return np.concatenate(out)
def logpi(D, idx):
    s = np.where(np.arange(D['K']) < D['m'][idx][:, None], D['sc'][idx], -1e9); s = s - s.max(1, keepdims=True); return s - np.log(np.exp(s).sum(1, keepdims=True))
def gain(D, idx, ch):
    """每个决策的平均多赚(效用)± 按局聚类标准误;另给改判率、每局每队多赚"""
    r = np.arange(len(idx)); g = D['u'][idx][r, ch] - D['u'][idx][:, 0]
    _, inv = np.unique(D['seed'][idx], return_inverse=True); t = np.bincount(inv, g); c = np.bincount(inv); m = g.mean()
    se = np.sqrt(((t - m * c) ** 2).sum()) / len(g); return float(m), float(se), float((ch != 0).mean())
def show(name, g): print(f'  {name:<28} {g[0]*1000:+7.2f} ±{g[1]*1000:.2f} 毫效用/决策  改判 {100*g[2]:.1f}%', flush=True)
def report(D, idx, extra=()):
    U = np.where(np.arange(D['K']) < D['m'][idx][:, None], D['u'][idx], -9e9)
    if (D['te'][idx] >= 0).all(): show('老师(现测试版搜索)', gain(D, idx, D['te'][idx].astype(np.int64)))
    show('偷看上限', gain(D, idx, U.argmax(1)))
    for n, ch in extra: show(n, gain(D, idx, ch))
def inject(D):
    """给每个候选的 u 加上 a.inject × 标准化后的隐藏函数;返回「直接照隐藏函数选」的牌(lam 逐个试,取最好)当上限"""
    h, _ = R.load_net('ai3/out/rl3/ckpt/c0773/play'); g = torch.Generator().manual_seed(77)
    with torch.no_grad(): h.o.weight.copy_(torch.randn(h.o.weight.shape, generator=g).to(dev)); h.o.bias.zero_()
    idx = np.arange(len(D['m'])); mk = np.arange(D['K']) < D['m'][:, None]; f = []
    with torch.no_grad():
        for i in range(0, len(idx), 8192): x, c, *_ = batch(D, idx[i:i + 8192]); f.append(h.eval()(x, c)[..., 0].cpu().numpy())
    f = np.where(mk, np.concatenate(f), 0)
    f = np.where(mk, f - f.sum(1, keepdims=True) / D['m'][:, None], 0); f *= a.inject / f[mk].std(); D['u'] = (D['u'] + f).astype(np.float32)
    lp = logpi(D, idx); return max(((np.where(mk, f, -1e9) + l * lp).argmax(1) for l in LAMS), key=lambda c: gain(D, idx, c)[0])
LAMS = [0, .003, .01, .02, .03, .05, .08, .12, .2, .4]

if a.cmd == 'eval':
    D = load(a.test); idx = np.arange(len(D['m'])); print(f'{len(idx)} 个决策,{len(np.unique(D["seed"]))} 局')
    net, _ = R.load_net(a.init); s = predict(net, D, idx); mk = np.arange(D['K']) < D['m'][idx][:, None]
    print('  JS 记的分数 vs PyTorch 最大差', float(np.abs(s - D['sc'])[mk].max()))
    report(D, idx)
    for lo, hi in ((1, 4), (5, 8), (9, 12)): q = idx[(D['hn'] >= lo) & (D['hn'] <= hi)]; print(f' 手里 {lo}~{hi} 张:{len(q)}'); report(D, q)
    sys.exit()

torch.manual_seed(1); rng = np.random.default_rng(1)
D = load(a.data, a.maxn); va = np.where(D['seed'] % 20 == 0)[0]; tr = np.where(D['seed'] % 20 != 0)[0]
if a.inject: inject(D)
print(f'训练 {len(tr)} 决策,验证 {len(va)}', flush=True)
net, man = R.load_net(a.init); ref = predict(net, D, va)
if a.mode == 'adv':
    with torch.no_grad(): net.o.weight.zero_(); net.o.bias.zero_()
opt = torch.optim.AdamW(net.parameters(), lr=a.lr, weight_decay=a.wd); steps = a.epochs * (len(tr) // a.bs); k = 0; t0 = time.time(); best = None
lpva = logpi(D, va); os.makedirs(a.out, exist_ok=True)
def pick(net, D, idx, lam):
    s = predict(net, D, idx); lp = logpi(D, idx)
    if a.mode == 'pg': return s.argmax(1)
    return (np.where(s > -1e8, s, -1e9) + lam * lp).argmax(1)
def evaluate(tag):
    global best
    s = predict(net, D, va); mk = np.arange(D['K']) < D['m'][va][:, None]; res = []
    if a.mode == 'adv':
        for lam in LAMS: res.append((gain(D, va, (s + lam * lpva).argmax(1)), lam))
        y = np.where(mk, D['u'][va], 0); y = np.where(mk, y - y.sum(1, keepdims=True) / D['m'][va][:, None], 0); q = np.where(mk, s, 0); q = np.where(mk, q - q.sum(1, keepdims=True) / D['m'][va][:, None], 0)
        r2 = 1 - ((y - q) ** 2).sum() / (y ** 2).sum()
    else: res.append((gain(D, va, s.argmax(1)), 0)); r2 = float('nan')
    g, lam = max(res, key=lambda z: z[0][0])
    print(f'{tag} R2 {r2:+.4f}  验证最好 {g[0]*1000:+.2f} ±{g[1]*1000:.2f} 毫效用/决策 改判 {100*g[2]:.1f}% lam {lam}  [{time.time()-t0:.0f}s]', flush=True)
    if best is None or g[0] > best[0]:
        best = (g[0], lam, tag); R.export_net(net, man, os.path.join(a.out, 'play')); json.dump({'mode': a.mode, 'lam': lam, 'val': g[0], 'val_se': g[1], 'tag': tag, 'args': vars(a)}, open(os.path.join(a.out, 'info.json'), 'w'))
for ep in range(a.epochs):
    perm = rng.permutation(tr); tot = 0; nb = len(tr) // a.bs
    for i in range(nb):
        for g in opt.param_groups: g['lr'] = a.lr * min(1, (k + 1) / 200) * 0.5 * (1 + np.cos(np.pi * k / steps))
        x, c, mk, p, sc, u = batch(D, np.sort(perm[i * a.bs:(i + 1) * a.bs])); s = net(x, c, p)[..., 0]; mf = mk.float(); m = mf.sum(1, keepdim=True)
        if a.mode == 'adv':
            y = (u - (u * mf).sum(1, keepdim=True) / m) * mf; q = (s - (s * mf).sum(1, keepdim=True) / m) * mf
            loss = ((q - y) ** 2).sum() / mf.sum()
        else:
            lp = Fn.log_softmax((s / a.T).masked_fill(~mk, -1e9), 1); l0 = Fn.log_softmax((sc / a.T).masked_fill(~mk, -1e9), 1); du = (u - u[:, :1]) * mf
            loss = -(lp.exp() * du).sum(1).mean() + a.beta * (l0.exp() * (l0 - lp) * mf).sum(1).mean()
        opt.zero_grad(); loss.backward(); torch.nn.utils.clip_grad_norm_(net.parameters(), 1.0); opt.step(); tot += loss.detach(); k += 1
        if nb >= 400 and (i + 1) % (nb // 2) == 0 and i + 1 < nb - 1: evaluate(f'ep {ep+.5}')
    evaluate(f'ep {ep+1} loss {float(tot)/max(1,nb):.4f}')
print('最好', best)
if glob.glob(os.path.join(a.test, 'd*.bin')):
    net, _ = R.load_net(os.path.join(a.out, 'play')); T = load(a.test); idx = np.arange(len(T['m'])); ex = [('埋的信号本身(上限)', inject(T))] if a.inject else []; ch = pick(net, T, idx, best[1])
    print(f'留出集 {len(idx)} 决策:'); report(T, idx, ex + [('新网络', ch)])
    for lo, hi in ((1, 4), (5, 8), (9, 12)): q = (T['hn'] >= lo) & (T['hn'] <= hi); print(f' 手里 {lo}~{hi} 张:{q.sum()}'); report(T, idx[q], [('新网络', ch[q])])
