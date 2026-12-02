"""ai3/rl/rlcore.py —— 阶段 2 learner(PyTorch / mps):评论家预训练、log 概率对账、PPO。
  critic : python ai3/rl/rlcore.py critic --data ai3/out/rl/critic-data --out ai3/out/rl/critic0 [--epochs 6]
  logp   : python ai3/rl/rlcore.py logp --traj <轨迹文件> --w <权重目录>
  ppo    : python ai3/rl/rlcore.py ppo --root ai3/out/rl --critic ai3/out/rl/critic0 [--init ai3/out/net-r3b] ...  (断点续跑:同命令重跑)
演员 = net-r3b 的结构(只看自己的牌);评论家 = 演员特征 + 全知特征(另三家手牌 + 底)→ 512 → 256 → 1。
奖励 = 升级效用(局末、本队共享);γ = 1;优势 = GAE(λ,沿同一座位的决策序列),评论家目标 = 本队局末奖励(蒙特卡洛回报)。
轨迹文件格式见 ai3/rl/lib.js 的 Rec.flush。"""
import argparse, glob, json, os, struct, sys, time, shutil
import numpy as np, torch, torch.nn as nn, torch.nn.functional as Fn

HERE = os.path.dirname(os.path.abspath(__file__))
sc = json.load(open(os.path.join(HERE, '..', 'out', 'feat-scales.json')))
SD, CD, OD = sc['SD'], sc['CD'], 216
dev = torch.device('mps' if torch.backends.mps.is_available() else 'cpu')
sscale = torch.tensor(sc['sscale'], device=dev); cscale = torch.tensor(sc['cscale'], device=dev)

class Actor(nn.Module):               # 与 train.py 的 Net 同结构(无 dropout)
    def __init__(s, h1=1024, h2=512):
        super().__init__()
        s.e1 = nn.Linear(SD, h1); s.e2 = nn.Linear(h1, h1)
        s.wa = nn.Linear(h1, h2); s.wb = nn.Linear(CD, h2, bias=False)
        s.c2 = nn.Linear(h2, h2); s.o = nn.Linear(h2, 1)
    def forward(s, x, c, mask):       # x (B,SD) 已乘 scale;c (B,Cm,CD) 已乘 scale;mask (B,Cm)
        ctx = Fn.relu(s.e2(Fn.relu(s.e1(x))))
        h = Fn.relu(s.wa(ctx)[:, None, :] + s.wb(c))
        h = Fn.relu(s.c2(h))
        return s.o(h).squeeze(-1).masked_fill(~mask, -1e9)

class Critic(nn.Module):
    def __init__(s, h1=512, h2=256, p=0.0):
        super().__init__()
        s.dr = nn.Dropout(p); s.h1, s.h2 = h1, h2
        s.l1 = nn.Linear(SD + OD, h1); s.l2 = nn.Linear(h1, h2); s.l3 = nn.Linear(h2, 1)
    def forward(s, x, o):             # x (B,SD) 已乘 scale;o (B,OD) 原始计数
        return s.l3(s.dr(Fn.relu(s.l2(s.dr(Fn.relu(s.l1(torch.cat([x, o], 1)))))))).squeeze(-1)

ORDER = ['e1.weight', 'e1.bias', 'e2.weight', 'e2.bias', 'wa.weight', 'wa.bias', 'wb.weight', 'c2.weight', 'c2.bias', 'o.weight', 'o.bias']
def load_actor(d):
    man = json.load(open(os.path.join(d, 'manifest.json')))
    net = Actor(man['h1'], man['h2'])
    raw = np.fromfile(os.path.join(d, 'weights.f32'), dtype=np.float32)
    net.load_state_dict({t['name']: torch.from_numpy(raw[t['offset']:t['offset'] + t['n']].reshape(t['shape']).copy()) for t in man['tensors']})
    return net.to(dev)
def export_actor(net, d):
    os.makedirs(d, exist_ok=True)
    sd = {k: v.detach().cpu().numpy().astype(np.float32) for k, v in net.state_dict().items()}
    h1, h2 = net.e1.out_features, net.wa.out_features
    man = {'SD': SD, 'CD': CD, 'h1': h1, 'h2': h2, 'tensors': []}; off = 0; buf = bytearray()
    for k in ORDER:
        arr = np.ascontiguousarray(sd[k]); man['tensors'].append({'name': k, 'shape': list(arr.shape), 'offset': off, 'n': int(arr.size)})
        buf += arr.tobytes(); off += arr.size
    open(os.path.join(d, 'weights.f32'), 'wb').write(bytes(buf)); json.dump(man, open(os.path.join(d, 'manifest.json'), 'w'), indent=1)

def atomic_json(path, obj):
    json.dump(obj, open(path + '.tmp', 'w')); os.replace(path + '.tmp', path)

# ---------------- 轨迹文件 ----------------
def read_header(path):
    with open(path, 'rb') as f:
        hl = struct.unpack('<I', f.read(4))[0]; return json.loads(f.read(hl))
def read_traj(path):
    b = np.fromfile(path, dtype=np.uint8)
    hl = struct.unpack('<I', b[:4].tobytes())[0]; h = json.loads(b[4:4 + hl].tobytes()); off = (4 + hl + 7) & ~7
    nd, nct = h['nd'], h['ncTot']
    def take(n, dt):
        nonlocal off
        arr = np.frombuffer(b, dtype=dt, count=n, offset=off); off = (off + arr.nbytes + 7) & ~7; return arr
    d = {'h': h}
    d['S'] = take(nd * SD, np.uint8).reshape(nd, SD); d['O'] = take(nd * OD, np.uint8).reshape(nd, OD)
    d['C'] = take(nct * CD, np.uint8).reshape(nct, CD)
    d['nc'] = take(nd, np.int16); d['ch'] = take(nd, np.int16); d['seq'] = take(nd, np.int32)
    d['logp'] = take(nd, np.float32); d['ret'] = take(nd, np.float32)
    return d
def concat_trajs(ds, need_c=True):
    out = {'S': np.concatenate([d['S'] for d in ds]), 'O': np.concatenate([d['O'] for d in ds]),
           'nc': np.concatenate([d['nc'] for d in ds]).astype(np.int64), 'ch': np.concatenate([d['ch'] for d in ds]).astype(np.int64),
           'logp': np.concatenate([d['logp'] for d in ds]), 'ret': np.concatenate([d['ret'] for d in ds])}
    # seq 加文件偏移,保证全局唯一(文件内 seq = 局序号*4+座位)
    sq = []; base = 0
    for d in ds: sq.append(d['seq'].astype(np.int64) + base); base += int(d['seq'].max()) + 4 if len(d['seq']) else 0
    out['seq'] = np.concatenate(sq)
    if need_c: out['C'] = np.concatenate([d['C'] for d in ds])
    return out

# ---------------- 批 ----------------
def make_batches(nc, rng, rows=80000, maxb=4096, block=100000, shuffle=True):
    N = len(nc); idx = rng.permutation(N) if shuffle else np.arange(N); out = []
    for st0 in range(0, N, block):
        sub = idx[st0:st0 + block]; n = nc[sub]
        key = n + (rng.random(len(sub)) * 0.9 if shuffle else 0)
        order = sub[np.argsort(key, kind='stable')]; ns = nc[order]
        i = 0; M = len(order)
        while i < M:
            lo, hi = i + 1, min(M, i + maxb)
            while lo < hi:
                mid = (lo + hi + 1) // 2
                if (mid - i) * ns[mid - 1] <= rows: lo = mid
                else: hi = mid - 1
            out.append(np.sort(order[i:lo])); i = lo
    if shuffle: rng.shuffle(out)
    return out

class Dev:
    """一批数据搬上 mps(uint8),按下标取批。"""
    def __init__(s, D, with_c=True):
        s.S = torch.from_numpy(D['S']).to(dev); s.O = torch.from_numpy(D['O']).to(dev)
        s.nc = D['nc']; s.n = len(s.nc)
        if with_c:
            s.C = torch.from_numpy(D['C']).to(dev); s.coff = np.concatenate([[0], np.cumsum(s.nc)[:-1]]).astype(np.int64); s.nct = len(D['C'])
        s.ch = torch.from_numpy(D['ch']).to(dev); s.logp = torch.from_numpy(D['logp']).to(dev)
    def xo(s, b):
        bt = torch.from_numpy(b).to(dev)
        return s.S[bt].float() * sscale, s.O[bt].float(), bt
    def actor_in(s, b):
        x, o, bt = s.xo(b); n = s.nc[b]; cm = int(n.max()); ar = np.arange(cm)
        mask = torch.from_numpy(ar[None, :] < n[:, None]).to(dev)
        ix = torch.from_numpy(np.minimum(s.coff[b][:, None] + ar[None, :], s.nct - 1)).to(dev)
        c = s.C[ix].float() * cscale
        return x, o, c, mask, bt

# ---------------- 评论家 ----------------
def ev_stats(pred, y):
    r = y - pred; v = y.var()
    return float(1 - r.var() / v), float(np.abs(r).mean())

def cmd_critic(a):
    torch.manual_seed(0); rng = np.random.default_rng(0)
    files = sorted(glob.glob(os.path.join(a.data, 'c_*.bin'))); print(len(files), '个文件', flush=True)
    val_f = [f for i, f in enumerate(files) if i % 20 == 0]; tr_f = [f for i, f in enumerate(files) if i % 20 != 0]
    def load(fs):
        ds = [read_traj(f) for f in fs]; return concat_trajs(ds, need_c=False), sum(d['h']['games'] for d in ds)
    Dv, gv = load(val_f); print(f'held-out {len(Dv["ret"])} 决策 / {gv} 局', flush=True)
    Dt, gt = load(tr_f); print(f'train {len(Dt["ret"])} 决策 / {gt} 局', flush=True)
    Dtd = Dev(Dt, False); Dvd = Dev(Dv, False)
    yt = torch.from_numpy(Dt['ret']).to(dev); yv = Dv['ret']
    print(f'奖励 均值 {Dt["ret"].mean():.3f} 标准差 {Dt["ret"].std():.3f}', flush=True)
    cr = Critic(a.h1, a.h2, a.dropout).to(dev); opt = torch.optim.AdamW(cr.parameters(), lr=a.lr, weight_decay=a.wd)
    N = len(yt); BS = 4096; steps = a.epochs * (N // BS + 1)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=a.lr, total_steps=steps, pct_start=0.05)
    @torch.no_grad()
    def predict(Dd, n):
        cr.eval(); out = []
        for i in range(0, n, 16384):
            b = np.arange(i, min(n, i + 16384)); x, o, _ = Dd.xo(b); out.append(cr(x, o).cpu().numpy())
        cr.train(); return np.concatenate(out)
    best = -9
    for ep in range(a.epochs):
        t1 = time.time(); perm = rng.permutation(N); tl = 0; k = 0
        for i in range(0, N, BS):
            b = np.sort(perm[i:i + BS]); x, o, bt = Dtd.xo(b)
            loss = Fn.mse_loss(cr(x, o), yt[bt]); opt.zero_grad(set_to_none=True); loss.backward(); opt.step()
            if sched.last_epoch < steps - 1: sched.step()
            tl += loss.item(); k += 1
        pv = predict(Dvd, len(yv)); ev, mae = ev_stats(pv, yv)
        print(f'epoch {ep+1} train_mse {tl/k:.4f} held-out EV {ev:.4f} MAE {mae:.4f} ({time.time()-t1:.0f}s)', flush=True)
        if ev > best: best = ev; os.makedirs(a.out, exist_ok=True); torch.save(cr.state_dict(), os.path.join(a.out, 'critic.pt')); json.dump({'h1': a.h1, 'h2': a.h2}, open(os.path.join(a.out, 'arch.json'), 'w'))
    cr.load_state_dict(torch.load(os.path.join(a.out, 'critic.pt'))); pv = predict(Dvd, len(yv)); ev, mae = ev_stats(pv, yv)
    hn = np.rint(Dv['S'][:, 614 + 28].astype(np.float32) / 250 * 25).astype(int)
    res = {'held_out_decisions': int(len(yv)), 'held_out_games': gv, 'train_decisions': int(N), 'train_games': gt, 'EV': ev, 'MAE': mae,
           'ret_std': float(yv.std()), 'baseline_MAE(predict mean)': float(np.abs(yv - yv.mean()).mean()), 'by_hand': {}}
    for lo, hi in [(21, 25), (16, 20), (11, 15), (6, 10), (1, 5)]:
        m = (hn >= lo) & (hn <= hi)
        if m.sum() > 100: e, ma = ev_stats(pv[m], yv[m]); res['by_hand'][f'{lo}-{hi}'] = {'EV': e, 'MAE': ma, 'n': int(m.sum())}
    print(json.dumps(res, ensure_ascii=False, indent=1)); json.dump(res, open(os.path.join(a.out, 'metrics.json'), 'w'), ensure_ascii=False, indent=1)

# ---------------- log 概率对账 ----------------
def cmd_logp(a):
    d = read_traj(a.traj); D = concat_trajs([d]); net = load_actor(a.w).eval(); dd = Dev(D)
    n = min(a.n, len(D['nc'])); sel = np.sort(np.random.default_rng(0).choice(len(D['nc']), n, replace=False))
    lp = np.zeros(n, np.float64); k = 0
    with torch.no_grad():
        for b in make_batches(D['nc'][sel], np.random.default_rng(1), shuffle=False):
            bb = sel[b]; x, o, c, mask, bt = dd.actor_in(bb)
            lg = net(x, c, mask).cpu().double(); l = torch.log_softmax(lg, 1)
            v = l.gather(1, dd.ch[bt].cpu()[:, None]).squeeze(1).numpy()
            lp[b] = v
    old = D['logp'][sel].astype(np.float64); ad = np.abs(lp - old); rel = ad / np.maximum(np.abs(old), 1e-2)
    big = np.abs(old) >= 1e-2
    print(f'决策 {n}:|Δlogp| 最大 {ad.max():.2e} 均值 {ad.mean():.2e};相对误差(|logp|≥0.01 的 {big.sum()} 个)最大 {rel[big].max():.2e};'
          f'(|logp|<0.01 的 {(~big).sum()} 个按绝对误差,最大 {ad[~big].max() if (~big).any() else 0:.2e});比率 exp(Δ) 偏离 1 最大 {np.abs(np.exp(lp-old)-1).max():.2e}')

# ---------------- PPO ----------------
def gae(seq, v, ret, lam):
    """seq / v / ret:按文件顺序;同 seq 的决策按出现顺序。返回优势(同顺序)。γ=1,奖励只在序列末(= ret)。"""
    order = np.argsort(seq, kind='stable'); s = seq[order]; vv = v[order].astype(np.float64); rr = ret[order].astype(np.float64)
    adv = np.zeros(len(s)); n = len(s)
    ends = np.where(np.r_[s[1:] != s[:-1], True])[0]
    st = 0; sl = s.tolist(); vl = vv.tolist(); rl = rr.tolist(); al = [0.0] * n
    for e in ends.tolist():
        nxt = 0.0
        for t in range(e, st - 1, -1):
            nv = rl[t] if t == e else vl[t + 1]       # 末步:V(终态) 用实际回报
            d = nv - vl[t]; nxt = d + lam * nxt; al[t] = nxt
        st = e + 1
    adv[order] = np.array(al); return adv

def cmd_ppo(a):
    root = a.root; trajDir = os.path.join(root, 'traj'); os.makedirs(trajDir, exist_ok=True)
    for sub in ('w', 'pool', 'ckpt', 'logs'): os.makedirs(os.path.join(root, sub), exist_ok=True)
    torch.manual_seed(a.seed); rng = np.random.default_rng(a.seed)
    ref = load_actor(a.init).eval()
    for p in ref.parameters(): p.requires_grad_(False)
    actor = load_actor(a.init); ar_ = json.load(open(os.path.join(a.critic, 'arch.json'))) if os.path.exists(os.path.join(a.critic, 'arch.json')) else {'h1': 512, 'h2': 256}
    critic = Critic(ar_['h1'], ar_['h2']).to(dev); critic.load_state_dict(torch.load(os.path.join(a.critic, 'critic.pt')))
    opt_a = torch.optim.Adam(actor.parameters(), lr=a.lr_a); opt_c = torch.optim.Adam(critic.parameters(), lr=a.lr_c)
    stF = os.path.join(root, 'state.pt'); it = 0; games = 0; ver = 0; beta = a.beta0; next_curve = a.curve_every; nbad = 0
    def export(ver_):
        d = os.path.join(root, 'w', f'v{ver_:06d}'); export_actor(actor, d)
        atomic_json(os.path.join(root, 'cur.json'), {'ver': ver_, 'games': games, 'dir': f'w/v{ver_:06d}'})
        for old in sorted(glob.glob(os.path.join(root, 'w', 'v*')))[:-8]: shutil.rmtree(old, ignore_errors=True)
    if os.path.exists(stF):
        S_ = torch.load(stF, map_location='cpu', weights_only=False)
        actor.load_state_dict(S_['actor']); critic.load_state_dict(S_['critic']); opt_a.load_state_dict(S_['opt_a']); opt_c.load_state_dict(S_['opt_c'])
        it, games, ver, next_curve = S_['it'], S_['games'], S_['ver'], S_['next_curve']
        torch.set_rng_state(S_['trng']); rng = np.random.default_rng(); rng.bit_generator.state = S_['nrng']
        print(f'续跑:iter {it} games {games} ver {ver}', flush=True)
    else:
        export(0)
        if os.path.exists(os.path.join(root, 'ckpt')) and not os.path.exists(os.path.join(root, 'ckpt', 'c0000')):
            shutil.copytree(os.path.join(root, 'w', 'v000000'), os.path.join(root, 'ckpt', 'c0000'))
            json.dump({'iter': 0, 'games': 0}, open(os.path.join(root, 'ckpt', 'c0000', 'meta.json'), 'w'))
    def save_state():
        torch.save({'actor': actor.state_dict(), 'critic': critic.state_dict(), 'opt_a': opt_a.state_dict(), 'opt_c': opt_c.state_dict(),
                    'it': it, 'games': games, 'ver': ver, 'next_curve': next_curve, 'trng': torch.get_rng_state(), 'nrng': rng.bit_generator.state}, stF + '.tmp')
        os.replace(stF + '.tmp', stF)
    if not os.path.exists(stF): save_state()
    logf = open(os.path.join(root, 'logs', 'ppo.tsv'), 'a')
    it0 = it
    def final_ckpt():
        cd = os.path.join(root, 'ckpt', f'c{it:04d}')
        if it > 0 and not os.path.exists(cd):
            shutil.copytree(os.path.join(root, 'w', f'v{ver:06d}'), cd); json.dump({'iter': it, 'games': games, 'final': True}, open(os.path.join(cd, 'meta.json'), 'w'))
    while not os.path.exists(os.path.join(root, 'STOP')):
        # ---- 收数据 ----
        t_w = time.time(); files = []; ng = 0
        while True:
            if os.path.exists(os.path.join(root, 'STOP')): final_ckpt(); return
            cand = sorted(glob.glob(os.path.join(trajDir, 't_*.bin')))
            files = []; ng = 0
            for f in cand:
                try: h = read_header(f)
                except Exception: continue
                if ver - h['ver'] > a.maxlag: os.remove(f); continue
                files.append((f, h)); ng += h['games']
            if ng >= a.gpi: break
            time.sleep(3)
        t_wait = time.time() - t_w; t0 = time.time()
        ds = []; lags = []; typ = {}
        for f, h in files:
            ds.append(read_traj(f)); lags.append((ver - h['ver'], h['games']))
            for k, v in h['stats'].items():
                e = typ.setdefault(k, {'n': 0, 'pts': 0.0, 'u': 0.0})
                for kk in v: e[kk] = e.get(kk, 0) + v[kk]
        D = concat_trajs(ds); del ds
        for f, h in files: os.remove(f)
        N = len(D['nc']); dd = Dev(D); ret = D['ret']
        # ---- V、GAE ----
        critic.eval(); V = np.zeros(N, np.float32)
        with torch.no_grad():
            for i in range(0, N, 16384):
                b = np.arange(i, min(N, i + 16384)); x, o, _ = dd.xo(b); V[b] = critic(x, o).cpu().numpy()
        critic.train()
        ev_before, mae_before = ev_stats(V, ret)
        adv = gae(D['seq'], V, ret, a.lam); advn = (adv - adv.mean()) / (adv.std() + 1e-8)
        advd = torch.from_numpy(advn.astype(np.float32)).to(dev); retd = torch.from_numpy(ret).to(dev)
        # ---- PPO ----
        agg = {k: 0.0 for k in ('pg', 'vf', 'ent', 'klref', 'klold', 'clipf', 'n')}; stop_ep = False
        for ep in range(a.epochs):
            for b in make_batches(D['nc'], rng, rows=a.rows, maxb=a.maxb):
                x, o, c, mask, bt = dd.actor_in(b)
                lg = actor(x, c, mask); lp_all = torch.log_softmax(lg, 1); p = lp_all.exp()
                lp = lp_all.gather(1, dd.ch[bt][:, None]).squeeze(1)
                with torch.no_grad(): lr_all = torch.log_softmax(ref(x, c, mask), 1)
                ratio = torch.exp(lp - dd.logp[bt]); A = advd[bt]
                pg = -torch.min(ratio * A, torch.clamp(ratio, 1 - a.clip, 1 + a.clip) * A).mean()
                ent = -(p * lp_all).sum(1).mean(); klref = (p * (lp_all - lr_all)).sum(1).mean()
                loss = pg - a.ent * ent + beta * klref
                vloss = Fn.mse_loss(critic(x, o), retd[bt])
                opt_a.zero_grad(set_to_none=True); opt_c.zero_grad(set_to_none=True)
                (loss + a.vf * vloss).backward()
                torch.nn.utils.clip_grad_norm_(actor.parameters(), a.maxgrad); torch.nn.utils.clip_grad_norm_(critic.parameters(), 5.0)
                opt_a.step(); opt_c.step()
                klold = (dd.logp[bt] - lp).mean().item(); m = len(b)
                agg['pg'] += pg.item() * m; agg['vf'] += vloss.item() * m; agg['ent'] += ent.item() * m; agg['klref'] += klref.item() * m
                agg['klold'] += klold * m; agg['clipf'] += ((ratio - 1).abs() > a.clip).float().mean().item() * m; agg['n'] += m
                if klold > a.kl_stop: stop_ep = True; break
            if stop_ep: break
        n_ = max(agg['n'], 1); R = {k: agg[k] / n_ for k in agg if k != 'n'}
        # critic EV 之后(在同一批上,训练过)
        it += 1; games += ng; ver += 1
        beta = a.beta0 * (0.5 ** (it / a.beta_half))
        export(ver); 
        if a.pool_every and it % a.pool_every == 0:
            ph = os.path.join(root, 'pool', f'h{it:06d}'); shutil.copytree(os.path.join(root, 'w', f'v{ver:06d}'), ph)
            for old in sorted(glob.glob(os.path.join(root, 'pool', 'h*')))[:-a.pool_keep]: shutil.rmtree(old, ignore_errors=True)
        if games >= next_curve:
            cd = os.path.join(root, 'ckpt', f'c{it:04d}'); shutil.copytree(os.path.join(root, 'w', f'v{ver:06d}'), cd)
            json.dump({'iter': it, 'games': games}, open(os.path.join(cd, 'meta.json'), 'w')); next_curve += a.curve_every
        save_state()
        lagm = sum(l * g for l, g in lags) / max(ng, 1)
        tp = lambda k: typ[k]['pts'] / max(typ[k]['n'], 1) if k in typ else float('nan')
        row = {'iter': it, 'games': games, 'dec': N, 'lag': round(lagm, 2), 'ev_pre': round(ev_before, 4), 'mae_pre': round(mae_before, 4),
               'pg': round(R['pg'], 5), 'vf': round(R['vf'], 4), 'ent': round(R['ent'], 4), 'klold': round(R['klold'], 5), 'klref': round(R['klref'], 5),
               'clipf': round(R['clipf'], 4), 'beta': round(beta, 4), 'ret': round(float(ret.mean()), 4),
               'pts_ref': round(tp('ref'), 3), 'pts_hist': round(tp('hist'), 3), 'n_ref': typ.get('ref', {}).get('n', 0), 'n_hist': typ.get('hist', {}).get('n', 0),
               't_wait': round(t_wait), 't_learn': round(time.time() - t0)}
        print(json.dumps(row, ensure_ascii=False), flush=True); logf.write(json.dumps(row, ensure_ascii=False) + '\n'); logf.flush()
        del dd
        if not np.isfinite([R['pg'], R['vf'], R['klref']]).all() or R['klref'] > a.klref_stop:
            nbad += 1
            if not np.isfinite(R['pg']) or nbad >= 2:
                open(os.path.join(root, 'STOP'), 'w').write(f'learner: 数值异常 iter {it} {row}\n'); print('数值炸了,STOP'); return
        if dev.type == 'mps': torch.mps.empty_cache()
        if a.iters_per_run and it - it0 >= a.iters_per_run:   # 进程内存会越跑越大(12-01 量到 58 GB),定期退出让 run-rl.sh 重启;状态每轮已存
            print(f'本进程跑了 {it - it0} 轮,退出重启', flush=True); return
    final_ckpt()

ap = argparse.ArgumentParser(); sp = ap.add_subparsers(dest='cmd')
c = sp.add_parser('critic'); c.add_argument('--data'); c.add_argument('--out'); c.add_argument('--epochs', type=int, default=6); c.add_argument('--lr', type=float, default=1e-3); c.add_argument('--h1', type=int, default=512); c.add_argument('--h2', type=int, default=256); c.add_argument('--dropout', type=float, default=0.0); c.add_argument('--wd', type=float, default=1e-4)
l = sp.add_parser('logp'); l.add_argument('--traj'); l.add_argument('--w'); l.add_argument('--n', type=int, default=5000)
p = sp.add_parser('ppo'); p.add_argument('--root', default='ai3/out/rl'); p.add_argument('--critic'); p.add_argument('--init', default='ai3/out/net-r3b')
for k, d in (('lr_a', 1e-5), ('lr_c', 3e-4), ('clip', 0.2), ('ent', 0.001), ('vf', 0.5), ('lam', 0.95), ('beta0', 0.1), ('beta_half', 150.0), ('maxgrad', 1.0),
             ('kl_stop', 0.03), ('klref_stop', 1.0)): p.add_argument('--' + k, type=float, default=d)
for k, d in (('gpi', 4000), ('epochs', 3), ('rows', 80000), ('maxb', 4096), ('maxlag', 4), ('seed', 0), ('curve_every', 400000), ('pool_every', 20), ('pool_keep', 12), ('iters_per_run', 0)): p.add_argument('--' + k, type=int, default=d)
a = ap.parse_args()
{'critic': cmd_critic, 'logp': cmd_logp, 'ppo': cmd_ppo}[a.cmd](a)
