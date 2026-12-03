"""ai3/rl/rlcore3.py —— 阶段 3 learner(PyTorch / mps):亮主 + 扣底 + 打牌 三个演员的联合 PPO。
  init   : python ai3/rl/rlcore3.py init --ref ai3/out/ref3 --out ai3/out/rl3/init3 --tau_bid 0.2 --tau_bury 1.0     (软化:亮主 / 扣底网络分数头乘 tau,作为 PPO 的初值与 KL 锚)
  critic : python ai3/rl/rlcore3.py critic --data ai3/out/rl3/critic-data --out ai3/out/rl3/critic0 [--epochs 6]     (亮主 / 扣底评论家预训练)
  logp   : python ai3/rl/rlcore3.py logp --traj <traj3 文件> --w <三件套目录>                                       (JS 记录的 logp 与 PyTorch float64 重算对账,三类各一行)
  ppo    : python ai3/rl/rlcore3.py ppo --root ai3/out/rl3 --init ai3/out/rl3/init3 --critic ai3/out/rl3/critic0 ...  (断点续跑:同命令重跑)
三类演员都是同一种结构(candnet.py 的 CandNet:局面 + 候选 → 分),各有各的评论家:
  评论家 = 该决策的演员局面特征 + 全知开局向量 → 512 → 256 → 1;打牌的全知向量 = 另三家手牌 + 底(216),亮主 / 扣底的 = 四家 25 张手牌 + 底(270,相对座位)。
奖励 = 升级效用(局末、本队共享);γ = 1;优势 = GAE,沿「同一座位的整条决策序列」(亮主步 → 扣底步 → 打牌步,文件内先后),评论家目标 = 本队局末奖励。
KL 锚 = 冻结的初始(软化)三件套,每类各自的 β(半衰期衰减);熵奖励、学习率也按类分开。轨迹文件格式见 ai3/rl/lib3.js writeTraj3。"""
import argparse, glob, json, os, struct, sys, time, shutil
import numpy as np, torch, torch.nn as nn, torch.nn.functional as Fn

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))
from candnet import CandNet
fsc = json.load(open(os.path.join(HERE, '..', 'out', 'feat-scales.json')))
TYPES = ['bid', 'bury', 'play']
ODIM = {'bid': 270, 'bury': 270, 'play': 216}
dev = torch.device('mps' if torch.backends.mps.is_available() else 'cpu')

class Critic(nn.Module):
    def __init__(s, sd, od, h1=512, h2=256, p=0.0):
        super().__init__()
        s.dr = nn.Dropout(p)
        s.l1 = nn.Linear(sd + od, h1); s.l2 = nn.Linear(h1, h2); s.l3 = nn.Linear(h2, 1)
    def forward(s, x, o):             # x (B,SD) 已乘 scale;o (B,OD) 原始计数
        return s.l3(s.dr(Fn.relu(s.l2(s.dr(Fn.relu(s.l1(torch.cat([x, o], 1)))))))).squeeze(-1)

def atomic_json(path, obj):
    json.dump(obj, open(path + '.tmp', 'w')); os.replace(path + '.tmp', path)

# ---------------- 网络加载 / 导出 ----------------
def load_net(d, to=None):
    man = json.load(open(os.path.join(d, 'manifest.json')))
    net = CandNet(man['SD'], man['CD'], man['h1'], man['h2'], man.get('nout', 1))
    raw = np.fromfile(os.path.join(d, 'weights.f32'), dtype=np.float32)
    net.load_state_dict({t['name']: torch.from_numpy(raw[t['offset']:t['offset'] + t['n']].reshape(t['shape']).copy()) for t in man['tensors']})
    return net.to(to or dev), man
def export_net(net, man, d, extra=None):
    """按模板 manifest 的张量顺序写 weights.f32,manifest = 模板(+ extra)。"""
    os.makedirs(d, exist_ok=True)
    sd = {k: v.detach().cpu().numpy().astype(np.float32) for k, v in net.state_dict().items()}
    m = json.loads(json.dumps(man)); off = 0; buf = []
    for t in m['tensors']:
        a = np.ascontiguousarray(sd[t['name']]); assert list(a.shape) == t['shape'], t['name']
        t['offset'] = off; t['n'] = int(a.size); off += a.size; buf.append(a.reshape(-1))
    if extra: m.update(extra)
    np.concatenate(buf).tofile(os.path.join(d, 'weights.f32') + '.tmp'); os.replace(os.path.join(d, 'weights.f32') + '.tmp', os.path.join(d, 'weights.f32'))
    atomic_json(os.path.join(d, 'manifest.json'), m)
def scales(man, t):
    if t == 'play': return torch.tensor(fsc['sscale'], device=dev), torch.tensor(fsc['cscale'], device=dev)
    return torch.tensor(man['sscale'], device=dev), torch.tensor(man['cscale'], device=dev)
def scores(net, x, c, mask):
    return net(x, c)[..., 0].masked_fill(~mask, -1e9)

# ---------------- 轨迹文件(traj3) ----------------
def read_header(path):
    with open(path, 'rb') as f:
        hl = struct.unpack('<I', f.read(4))[0]; return json.loads(f.read(hl))
def read_traj3(path):
    b = np.fromfile(path, dtype=np.uint8)
    hl = struct.unpack('<I', b[:4].tobytes())[0]; h = json.loads(b[4:4 + hl].tobytes()); off = (4 + hl + 7) & ~7
    assert h.get('fmt') == 'traj3', 'not traj3'
    def take(n, dt):
        nonlocal off
        arr = np.frombuffer(b, dtype=dt, count=n, offset=off); off = (off + arr.nbytes + 7) & ~7; return arr
    out = {'h': h}
    for t in TYPES:
        s = h['sec'][t]; nd, nct, SD, OD, CD = s['nd'], s['ncTot'], s['SD'], s['OD'], s['CD']
        d = {}
        if nd:
            d['S'] = take(nd * SD, np.uint8).reshape(nd, SD); d['O'] = take(nd * OD, np.uint8).reshape(nd, OD)
            d['C'] = take(nct * CD, np.uint8).reshape(nct, CD)
            d['nc'] = take(nd, np.int16); d['ch'] = take(nd, np.int16); d['seq'] = take(nd, np.int32)
            d['logp'] = take(nd, np.float32); d['ret'] = take(nd, np.float32)
        else:
            d['S'] = np.zeros((0, SD), np.uint8); d['O'] = np.zeros((0, OD), np.uint8); d['C'] = np.zeros((0, CD), np.uint8)
            d['nc'] = np.zeros(0, np.int16); d['ch'] = np.zeros(0, np.int16); d['seq'] = np.zeros(0, np.int32)
            d['logp'] = np.zeros(0, np.float32); d['ret'] = np.zeros(0, np.float32)
        out[t] = d
    return out
def concat3(ds, need_c=True):
    """多个文件 → 每类一份;seq 加文件偏移(games*4)保证全局唯一,三类共用同一套偏移(同一个座位的序列跨类对得上)。"""
    out = {}; bases = []; base = 0
    for d in ds: bases.append(base); base += int(d['h']['games']) * 4 + 4
    for t in TYPES:
        parts = [d[t] for d in ds]
        o = {'S': np.concatenate([p['S'] for p in parts]), 'O': np.concatenate([p['O'] for p in parts]),
             'nc': np.concatenate([p['nc'] for p in parts]).astype(np.int64), 'ch': np.concatenate([p['ch'] for p in parts]).astype(np.int64),
             'logp': np.concatenate([p['logp'] for p in parts]), 'ret': np.concatenate([p['ret'] for p in parts]),
             'seq': np.concatenate([p['seq'].astype(np.int64) + b for p, b in zip(parts, bases)])}
        if need_c: o['C'] = np.concatenate([p['C'] for p in parts])
        out[t] = o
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
    def __init__(s, D, sscale, cscale, with_c=True):
        s.sscale, s.cscale = sscale, cscale
        s.S = torch.from_numpy(D['S']).to(dev); s.O = torch.from_numpy(D['O']).to(dev)
        s.nc = D['nc']; s.n = len(s.nc)
        if with_c:
            s.C = torch.from_numpy(D['C']).to(dev); s.coff = np.concatenate([[0], np.cumsum(s.nc)[:-1]]).astype(np.int64) if s.n else np.zeros(0, np.int64); s.nct = len(D['C'])
        s.ch = torch.from_numpy(D['ch']).to(dev); s.logp = torch.from_numpy(D['logp']).to(dev)
    def xo(s, b):
        bt = torch.from_numpy(b).to(dev)
        return s.S[bt].float() * s.sscale, s.O[bt].float(), bt
    def actor_in(s, b):
        x, o, bt = s.xo(b); n = s.nc[b]; cm = int(n.max()); ar = np.arange(cm)
        mask = torch.from_numpy(ar[None, :] < n[:, None]).to(dev)
        ix = torch.from_numpy(np.minimum(s.coff[b][:, None] + ar[None, :], s.nct - 1)).to(dev)
        c = s.C[ix].float() * s.cscale
        return x, o, c, mask, bt

def ev_stats(pred, y):
    if len(y) < 2: return float('nan'), float('nan')
    r = y - pred; v = y.var()
    return float(1 - r.var() / max(v, 1e-12)), float(np.abs(r).mean())

# ---------------- init:软化 ----------------
def cmd_init(a):
    os.makedirs(a.out, exist_ok=True)
    for t, tau in (('play', 1.0), ('bid', a.tau_bid), ('bury', a.tau_bury)):
        src = os.path.realpath(os.path.join(a.ref, t)); dst = os.path.join(a.out, t)
        if os.path.exists(dst): shutil.rmtree(dst)
        shutil.copytree(src, dst)
        if tau != 1.0:
            man = json.load(open(os.path.join(dst, 'manifest.json'))); raw = np.fromfile(os.path.join(dst, 'weights.f32'), dtype=np.float32).copy()
            h2 = man['h2']
            for tn in man['tensors']:
                if tn['name'] == 'o.weight': raw[tn['offset']:tn['offset'] + h2] *= np.float32(tau)      # 第 0 行 = 分数头(第 1 行 = 亮主边际头,不动)
                if tn['name'] == 'o.bias': raw[tn['offset']] *= np.float32(tau)
            raw.tofile(os.path.join(dst, 'weights.f32'))
        man = json.load(open(os.path.join(dst, 'manifest.json'))); man['tau'] = tau
        if t == 'bid': man['marginSrc'] = 'hints'
        atomic_json(os.path.join(dst, 'manifest.json'), man)
    atomic_json(os.path.join(a.out, 'tau.json'), {'tau_bid': a.tau_bid, 'tau_bury': a.tau_bury, 'ref': os.path.realpath(a.ref)})
    print('init3 写好:', a.out, {'tau_bid': a.tau_bid, 'tau_bury': a.tau_bury})

# ---------------- 评论家预训练(亮主 / 扣底) ----------------
def cmd_critic(a):
    torch.manual_seed(0); rng = np.random.default_rng(0)
    files = sorted(glob.glob(os.path.join(a.data, 'c_*.bin'))); print(len(files), '个文件', flush=True)
    val_f = [f for i, f in enumerate(files) if i % 10 == 0]; tr_f = [f for i, f in enumerate(files) if i % 10 != 0]
    mans = {t: json.load(open(os.path.join(a.init, t, 'manifest.json'))) for t in ('bid', 'bury')}
    Dv = concat3([read_traj3(f) for f in val_f], need_c=False); Dt = concat3([read_traj3(f) for f in tr_f], need_c=False)
    os.makedirs(a.out, exist_ok=True); res_all = {}
    for t in ('bid', 'bury'):
        ss, _ = scales(mans[t], t); SD = mans[t]['SD']
        yt = torch.from_numpy(Dt[t]['ret']).to(dev); yv = Dv[t]['ret']
        # 同一局内的步共享一个回报:按局切验证 / 训练(文件级已切开)
        print(f'[{t}] train {len(yt)} 步 / held-out {len(yv)} 步;奖励均值 {Dt[t]["ret"].mean():.3f} 标准差 {Dt[t]["ret"].std():.3f}', flush=True)
        cr = Critic(SD, ODIM[t], a.h1, a.h2, a.dropout).to(dev); opt = torch.optim.AdamW(cr.parameters(), lr=a.lr, weight_decay=a.wd)
        N = len(yt); BS = 2048; steps = a.epochs * (N // BS + 1)
        sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=a.lr, total_steps=steps, pct_start=0.05)
        Dtd = Dev(Dt[t], ss, None, False); Dvd = Dev(Dv[t], ss, None, False)
        @torch.no_grad()
        def predict(Dd, n):
            cr.eval(); out = []
            for i in range(0, n, 16384):
                b = np.arange(i, min(n, i + 16384)); x, o, _ = Dd.xo(b); out.append(cr(x, o).cpu().numpy())
            cr.train(); return np.concatenate(out)
        best = -9; bsd = None
        for ep in range(a.epochs):
            t1 = time.time(); perm = rng.permutation(N); tl = 0; k = 0
            for i in range(0, N, BS):
                b = np.sort(perm[i:i + BS]); x, o, bt = Dtd.xo(b)
                loss = Fn.mse_loss(cr(x, o), yt[bt]); opt.zero_grad(set_to_none=True); loss.backward(); opt.step()
                if sched.last_epoch < steps - 1: sched.step()
                tl += loss.item(); k += 1
            pv = predict(Dvd, len(yv)); ev, mae = ev_stats(pv, yv)
            print(f'[{t}] epoch {ep+1} train_mse {tl/k:.4f} held-out EV {ev:.4f} MAE {mae:.4f} ({time.time()-t1:.0f}s)', flush=True)
            if ev > best: best = ev; bsd = {k_: v.detach().cpu().clone() for k_, v in cr.state_dict().items()}
        cr.load_state_dict(bsd); pv = predict(Dvd, len(yv)); ev, mae = ev_stats(pv, yv)
        torch.save({'sd': bsd, 'h1': a.h1, 'h2': a.h2}, os.path.join(a.out, f'{t}.pt'))
        res_all[t] = {'held_out_steps': int(len(yv)), 'train_steps': int(N), 'EV': ev, 'MAE': mae, 'ret_std': float(yv.std()), 'baseline_MAE': float(np.abs(yv - yv.mean()).mean())}
        print(json.dumps({t: res_all[t]}, ensure_ascii=False), flush=True)
    json.dump(res_all, open(os.path.join(a.out, 'metrics.json'), 'w'), ensure_ascii=False, indent=1)

# ---------------- log 概率对账(float64,CPU) ----------------
def cmd_logp(a):
    d = read_traj3(a.traj); D = concat3([d]); worst = 0.0; ok = True
    cpu = torch.device('cpu')
    for t in TYPES:
        n_all = len(D[t]['nc'])
        if n_all == 0: print(f'[{t}] 无决策'); continue
        net, man = load_net(os.path.join(a.w, t), cpu); net = net.double().eval()
        ss, cs = scales(man, t); ss = ss.cpu().double(); cs = cs.cpu().double()
        n = min(a.n, n_all); sel = np.sort(np.random.default_rng(0).choice(n_all, n, replace=False))
        coff = np.concatenate([[0], np.cumsum(D[t]['nc'])[:-1]]).astype(np.int64)
        lp = np.zeros(n, np.float64)
        for b in make_batches(D[t]['nc'][sel], np.random.default_rng(1), rows=40000, shuffle=False):
            bb = sel[b]; nc = D[t]['nc'][bb]; cm = int(nc.max()); ar = np.arange(cm)
            mask = torch.from_numpy(ar[None, :] < nc[:, None])
            ix = np.minimum(coff[bb][:, None] + ar[None, :], len(D[t]['C']) - 1)
            x = torch.from_numpy(D[t]['S'][bb]).double() * ss; c = torch.from_numpy(D[t]['C'][ix]).double() * cs
            with torch.no_grad():
                lg = net(x, c)[..., 0].masked_fill(~mask, -1e9); l = torch.log_softmax(lg, 1)
            lp[b] = l.gather(1, torch.from_numpy(D[t]['ch'][bb])[:, None]).squeeze(1).numpy()
        old = D[t]['logp'][sel].astype(np.float64); ad = np.abs(lp - old); big = np.abs(old) >= 1e-2
        rel = ad / np.maximum(np.abs(old), 1e-2)
        mrel = rel[big].max() if big.any() else 0.0; msm = ad[~big].max() if (~big).any() else 0.0
        # 以「最大绝对误差 / 该类 logp 的典型尺度」再给一个口径
        print(f'[{t}] 决策 {n}:|Δlogp| 最大 {ad.max():.2e} 均值 {ad.mean():.2e};相对误差(|logp|≥0.01 的 {big.sum()} 个)最大 {mrel:.2e};'
              f'(|logp|<0.01 的 {(~big).sum()} 个按绝对误差,最大 {msm:.2e});比率 exp(Δ) 偏离 1 最大 {np.abs(np.exp(lp-old)-1).max():.2e}', flush=True)
        worst = max(worst, mrel)
        if mrel > 1e-5: ok = False
    print('对账', '通过(相对误差 ≤ 1e-5)' if ok else '未通过(相对误差 > 1e-5)')
    sys.exit(0 if ok else 1)

# ---------------- 往返对账:actor3.js --mode=dump 的 sidecar vs learner 实际读到的 ----------------
def cmd_roundtrip(a):
    side = json.load(open(a.traj + '.json')); d = read_traj3(a.traj); D = concat3([d])    # 走 learner 的读取 + 拼接路径(单文件:偏移 0)
    bad = 0
    for t in TYPES:
        s = side['sec'][t]; x = D[t]
        chk = {'nd': len(x['nc']) == s['nd'], 'ncTot': len(x['C']) == s['ncTot'] if s['nd'] else True, 'sum(nc)=ncTot': int(x['nc'].sum()) == s['ncTot'],
               'ch': np.array_equal(x['ch'], np.array(s['ch'], np.int64)), 'seq': np.array_equal(x['seq'], np.array(s['seq'], np.int64)),
               'nc': np.array_equal(x['nc'], np.array(s['nc'], np.int64)),
               'logp(float32 逐位)': np.array_equal(x['logp'], np.array(s['logp'], np.float32)), 'ret(float32 逐位)': np.array_equal(x['ret'], np.array(s['ret'], np.float32)),
               'ch<nc': bool((x['ch'] < x['nc']).all()) if s['nd'] else True}
        if s['nd']:
            u = np.array([g['u'] for g in side['games']], np.float32); gi = x['seq'] >> 2; tm = x['seq'] & 1
            chk['ret = 该局该队的效用(独立算)'] = np.array_equal(x['ret'], u[gi, tm])
        print(f"[{t}] 记录 {len(x['nc'])} 条;" + ';'.join(f"{k}:{'OK' if v else '不符'}" for k, v in chk.items()))
        bad += sum(0 if v else 1 for v in chk.values())
    h = d['h']; print('文件头:', {t: (h['sec'][t]['nd'], h['sec'][t]['ncTot']) for t in TYPES}, 'games', h['games'])
    print('往返对账', '通过' if bad == 0 else f'未通过({bad} 项不符)'); sys.exit(0 if bad == 0 else 1)

# ---------------- GAE ----------------
def gae3(seq, phase, V, ret, lam):
    """seq / phase / V / ret / lam:各类拼起来的一维数组。同 seq 的决策按 (phase, 文件内先后) 排,γ=1,末步 V(终态) = 实际回报。"""
    order = np.lexsort((phase, seq)); s = seq[order]; vl = V[order].astype(np.float64).tolist(); rl = ret[order].astype(np.float64).tolist(); ll = lam[order].tolist()
    n = len(s); al = [0.0] * n
    ends = np.where(np.r_[s[1:] != s[:-1], True])[0]; st = 0
    for e in ends.tolist():
        nxt = 0.0
        for t in range(e, st - 1, -1):
            nv = rl[t] if t == e else vl[t + 1]
            nxt = (nv - vl[t]) + ll[t] * nxt; al[t] = nxt
        st = e + 1
    adv = np.zeros(n); adv[order] = np.array(al); return adv

# ---------------- PPO ----------------
def cmd_ppo(a):
    root = a.root; trajDir = os.path.join(root, 'traj'); os.makedirs(trajDir, exist_ok=True)
    for sub in ('w', 'pool', 'ckpt', 'logs'): os.makedirs(os.path.join(root, sub), exist_ok=True)
    torch.manual_seed(a.seed); rng = np.random.default_rng(a.seed)
    cfg = {t: {'lr': getattr(a, 'lr_' + t), 'ent': getattr(a, 'ent_' + t), 'beta0': getattr(a, 'beta0_' + t), 'lam': a.lam if t == 'play' else a.lam_open} for t in TYPES}
    actors, refs, mans, ss, cs, critics, opt_a, opt_c = {}, {}, {}, {}, {}, {}, {}, {}
    for t in TYPES:
        actors[t], mans[t] = load_net(os.path.join(a.init, t)); refs[t], _ = load_net(os.path.join(a.init, t)); refs[t].eval()
        for p in refs[t].parameters(): p.requires_grad_(False)
        ss[t], cs[t] = scales(mans[t], t)
        h1c, h2c = 512, 256
        fcp = os.path.join(a.critic, f'{t}.pt')
        if t != 'play' and os.path.exists(fcp): ar_ = torch.load(fcp, map_location='cpu', weights_only=False); h1c, h2c = ar_['h1'], ar_['h2']
        critics[t] = Critic(mans[t]['SD'], ODIM[t], h1c, h2c).to(dev)
        opt_a[t] = torch.optim.Adam(actors[t].parameters(), lr=cfg[t]['lr']); opt_c[t] = torch.optim.Adam(critics[t].parameters(), lr=a.lr_c)
    stF = os.path.join(root, 'state.pt'); it = 0; games = 0; ver = 0; next_curve = a.curve_every; nbad = 0
    def export(ver_):
        d = os.path.join(root, 'w', f'v{ver_:06d}')
        for t in TYPES: export_net(actors[t], mans[t], os.path.join(d, t), {'marginSrc': 'hints'} if t == 'bid' else None)
        atomic_json(os.path.join(root, 'cur.json'), {'ver': ver_, 'games': games, 'dir': f'w/v{ver_:06d}'})
        for old in sorted(glob.glob(os.path.join(root, 'w', 'v*')))[:-8]: shutil.rmtree(old, ignore_errors=True)
    if os.path.exists(stF):
        S_ = torch.load(stF, map_location='cpu', weights_only=False)
        for t in TYPES:
            actors[t].load_state_dict(S_['actor'][t]); critics[t].load_state_dict(S_['critic'][t]); opt_a[t].load_state_dict(S_['opt_a'][t]); opt_c[t].load_state_dict(S_['opt_c'][t])
        it, games, ver, next_curve = S_['it'], S_['games'], S_['ver'], S_['next_curve']
        torch.set_rng_state(S_['trng']); rng = np.random.default_rng(); rng.bit_generator.state = S_['nrng']
        print(f'续跑:iter {it} games {games} ver {ver}', flush=True)
    else:
        # 评论家初值:打牌 = 阶段 2 学习器的最终评论家;亮主 / 扣底 = 预训练
        if a.play_critic:
            sd = torch.load(a.play_critic, map_location='cpu', weights_only=False)['critic']; critics['play'].load_state_dict(sd); print('打牌评论家 ← 阶段 2', a.play_critic, flush=True)
        for t in ('bid', 'bury'):
            f = os.path.join(a.critic, f'{t}.pt')
            if os.path.exists(f): critics[t].load_state_dict(torch.load(f, map_location='cpu', weights_only=False)['sd']); print(f'{t} 评论家 ←', f, flush=True)
            else: print(f'警告:没有 {f},{t} 评论家从随机初始化起', flush=True)
        export(0)
        c0 = os.path.join(root, 'ckpt', 'c0000')
        if not os.path.exists(c0):
            shutil.copytree(os.path.join(root, 'w', 'v000000'), c0); json.dump({'iter': 0, 'games': 0}, open(os.path.join(c0, 'meta.json'), 'w'))
    def save_state():
        torch.save({'actor': {t: actors[t].state_dict() for t in TYPES}, 'critic': {t: critics[t].state_dict() for t in TYPES},
                    'opt_a': {t: opt_a[t].state_dict() for t in TYPES}, 'opt_c': {t: opt_c[t].state_dict() for t in TYPES},
                    'it': it, 'games': games, 'ver': ver, 'next_curve': next_curve, 'trng': torch.get_rng_state(), 'nrng': rng.bit_generator.state, 'cfg': cfg}, stF + '.tmp')
        os.replace(stF + '.tmp', stF)
    if not os.path.exists(stF): save_state()
    logf = open(os.path.join(root, 'logs', 'ppo.tsv'), 'a'); it0 = it
    def final_ckpt():
        cd = os.path.join(root, 'ckpt', f'c{it:04d}')
        if it > 0 and not os.path.exists(cd):
            shutil.copytree(os.path.join(root, 'w', f'v{ver:06d}'), cd); json.dump({'iter': it, 'games': games, 'final': True}, open(os.path.join(cd, 'meta.json'), 'w'))
    while not os.path.exists(os.path.join(root, 'STOP')):
        # ---- 收数据 ----
        t_w = time.time(); files = []; ng = 0
        while True:
            if os.path.exists(os.path.join(root, 'STOP')): final_ckpt(); return
            cand = sorted(glob.glob(os.path.join(trajDir, 't_*.bin'))); files = []; ng = 0
            for f in cand:
                try: h = read_header(f)
                except Exception: continue
                if ver - h['ver'] > a.maxlag: os.remove(f); continue
                files.append((f, h)); ng += h['games']
            if ng >= a.gpi: break
            time.sleep(2)
        t_wait = time.time() - t_w; t0 = time.time()
        ds = []; lags = []; typ = {}; fb = 0
        for f, h in files:
            ds.append(read_traj3(f)); lags.append((ver - h['ver'], h['games'])); fb += h.get('fallback', 0)
            for k, v in h['stats'].items():
                e = typ.setdefault(k, {'n': 0, 'pts': 0.0, 'u': 0.0})
                for kk in v: e[kk] = e.get(kk, 0) + v[kk]
        D = concat3(ds); del ds
        for f, h in files: os.remove(f)
        dd = {t: (Dev(D[t], ss[t], cs[t]) if len(D[t]['nc']) else None) for t in TYPES}
        N = {t: len(D[t]['nc']) for t in TYPES}
        # ---- V、GAE(三类拼成一条序列)----
        V = {}; ev_pre = {}
        for t in TYPES:
            critics[t].eval(); V[t] = np.zeros(N[t], np.float32)
            if N[t]:
                with torch.no_grad():
                    for i in range(0, N[t], 16384):
                        b = np.arange(i, min(N[t], i + 16384)); x, o, _ = dd[t].xo(b); V[t][b] = critics[t](x, o).cpu().numpy()
            critics[t].train(); ev_pre[t] = ev_stats(V[t], D[t]['ret']) if N[t] else (float('nan'), float('nan'))
        seq = np.concatenate([D[t]['seq'] for t in TYPES]); ph = np.concatenate([np.full(N[t], i) for i, t in enumerate(TYPES)])
        Vall = np.concatenate([V[t] for t in TYPES]); Rall = np.concatenate([D[t]['ret'] for t in TYPES]); lam = np.concatenate([np.full(N[t], cfg[t]['lam']) for t in TYPES])
        adv_all = gae3(seq, ph, Vall, Rall, lam)
        # 优势归一:每类减自己的均值,三类用同一个标准差(保留各类优势的真实相对大小,不把噪声放大)
        sd_all = adv_all.std() + 1e-8; advd = {}; o_ = 0; adv_sd = {}
        for t in TYPES:
            ad = adv_all[o_:o_ + N[t]]; o_ += N[t]; adv_sd[t] = float(ad.std()) if N[t] else float('nan')
            advd[t] = torch.from_numpy(((ad - (ad.mean() if N[t] else 0)) / sd_all).astype(np.float32)).to(dev)
        retd = {t: torch.from_numpy(D[t]['ret']).to(dev) for t in TYPES}
        # ---- PPO(每类各自一轮)----
        R = {}
        for t in TYPES:
            agg = {k: 0.0 for k in ('pg', 'vf', 'ent', 'klref', 'klold', 'clipf', 'n')}
            if N[t] >= 2:
                stop_ep = False; act, crit, ref_ = actors[t], critics[t], refs[t]; d_ = dd[t]; c_ = cfg[t]
                beta = c_['beta0'] * (0.5 ** (it / a.beta_half))
                for ep in range(a.epochs):
                    for b in make_batches(D[t]['nc'], rng, rows=a.rows, maxb=a.maxb):
                        x, o, c, mask, bt = d_.actor_in(b)
                        lg = scores(act, x, c, mask); lp_all = torch.log_softmax(lg, 1); p = lp_all.exp()
                        lp = lp_all.gather(1, d_.ch[bt][:, None]).squeeze(1)
                        with torch.no_grad(): lr_all = torch.log_softmax(scores(ref_, x, c, mask), 1)
                        ratio = torch.exp(lp - d_.logp[bt]); A = advd[t][bt]
                        pg = -torch.min(ratio * A, torch.clamp(ratio, 1 - a.clip, 1 + a.clip) * A).mean()
                        ent = -(p * lp_all).sum(1).mean(); klref = (p * (lp_all - lr_all)).sum(1).mean()
                        loss = pg - c_['ent'] * ent + beta * klref
                        vloss = Fn.mse_loss(crit(x, o), retd[t][bt])
                        opt_a[t].zero_grad(set_to_none=True); opt_c[t].zero_grad(set_to_none=True)
                        (loss + a.vf * vloss).backward()
                        torch.nn.utils.clip_grad_norm_(act.parameters(), a.maxgrad); torch.nn.utils.clip_grad_norm_(crit.parameters(), 5.0)
                        opt_a[t].step(); opt_c[t].step()
                        klold = (d_.logp[bt] - lp).mean().item(); m = len(b)
                        agg['pg'] += pg.item() * m; agg['vf'] += vloss.item() * m; agg['ent'] += ent.item() * m; agg['klref'] += klref.item() * m
                        agg['klold'] += klold * m; agg['clipf'] += ((ratio - 1).abs() > a.clip).float().mean().item() * m; agg['n'] += m
                        if klold > a.kl_stop: stop_ep = True; break
                    if stop_ep: break
            n_ = max(agg['n'], 1); R[t] = {k: agg[k] / n_ for k in agg if k != 'n'}
        it += 1; games += ng; ver += 1
        export(ver)
        if a.pool_every and it % a.pool_every == 0:
            ph_ = os.path.join(root, 'pool', f'h{it:06d}'); shutil.copytree(os.path.join(root, 'w', f'v{ver:06d}'), ph_)
            for old in sorted(glob.glob(os.path.join(root, 'pool', 'h*')))[:-a.pool_keep]: shutil.rmtree(old, ignore_errors=True)
        if games >= next_curve:
            cd = os.path.join(root, 'ckpt', f'c{it:04d}'); shutil.copytree(os.path.join(root, 'w', f'v{ver:06d}'), cd)
            json.dump({'iter': it, 'games': games}, open(os.path.join(cd, 'meta.json'), 'w')); next_curve += a.curve_every
        save_state()
        lagm = sum(l * g for l, g in lags) / max(ng, 1)
        tp = lambda k: typ[k]['pts'] / max(typ[k]['n'], 1) if k in typ else float('nan')
        r4 = lambda x, n=4: round(float(x), n)
        row = {'iter': it, 'games': games, 'lag': round(lagm, 2), 'fallback': fb,
               'pts_ref': r4(tp('ref'), 3), 'pts_hist': r4(tp('hist'), 3), 'n_ref': typ.get('ref', {}).get('n', 0), 'n_hist': typ.get('hist', {}).get('n', 0),
               't_wait': round(t_wait), 't_learn': round(time.time() - t0)}
        for t in TYPES:
            r = R[t]
            row[t] = {'dec': N[t], 'ev_pre': r4(ev_pre[t][0]), 'mae_pre': r4(ev_pre[t][1]), 'adv_sd': r4(adv_sd[t]), 'pg': r4(r['pg'], 5), 'vf': r4(r['vf']), 'ent': r4(r['ent']),
                      'klold': r4(r['klold'], 5), 'klref': r4(r['klref'], 5), 'clipf': r4(r['clipf']), 'beta': r4(cfg[t]['beta0'] * (0.5 ** (it / a.beta_half)), 5),
                      'ret': r4(D[t]['ret'].mean()) if N[t] else None}
        print(json.dumps(row, ensure_ascii=False), flush=True); logf.write(json.dumps(row, ensure_ascii=False) + '\n'); logf.flush()
        del dd
        bad = [t for t in TYPES if N[t] >= 2 and (not np.isfinite([R[t]['pg'], R[t]['vf'], R[t]['klref']]).all() or R[t]['klref'] > a.klref_stop)]
        if bad:
            if any(not np.isfinite(R[t]['pg']) for t in bad):
                open(os.path.join(root, 'STOP'), 'w').write(f'learner: 数值异常 iter {it} {row}\n'); print('数值炸了,STOP'); return
            nbad += 1; print('警告:klref 超线', bad, flush=True)
            if nbad >= 2: open(os.path.join(root, 'STOP'), 'w').write(f'learner: klref 连续超线 {bad} iter {it}\n'); return
        else: nbad = 0
        if dev.type == 'mps': torch.mps.empty_cache()
        if a.iters_per_run and it - it0 >= a.iters_per_run:
            print(f'本进程跑了 {it - it0} 轮,退出重启', flush=True); return
    final_ckpt()

ap = argparse.ArgumentParser(); sp = ap.add_subparsers(dest='cmd')
c = sp.add_parser('init'); c.add_argument('--ref', default='ai3/out/ref3'); c.add_argument('--out', default='ai3/out/rl3/init3'); c.add_argument('--tau_bid', type=float, default=0.2); c.add_argument('--tau_bury', type=float, default=1.0)
c = sp.add_parser('critic'); c.add_argument('--data'); c.add_argument('--out'); c.add_argument('--init', default='ai3/out/rl3/init3'); c.add_argument('--epochs', type=int, default=6)
c.add_argument('--lr', type=float, default=1e-3); c.add_argument('--h1', type=int, default=512); c.add_argument('--h2', type=int, default=256); c.add_argument('--wd', type=float, default=1e-4); c.add_argument('--dropout', type=float, default=0.0)
l = sp.add_parser('roundtrip'); l.add_argument('--traj')
l = sp.add_parser('logp'); l.add_argument('--traj'); l.add_argument('--w'); l.add_argument('--n', type=int, default=5000)
p = sp.add_parser('ppo'); p.add_argument('--root', default='ai3/out/rl3'); p.add_argument('--init', default='ai3/out/rl3/init3'); p.add_argument('--critic', default='ai3/out/rl3/critic0')
p.add_argument('--play_critic', default='ai3/out/rl/state.pt')
for k, d in (('lr_play', 3e-5), ('lr_bid', 5e-5), ('lr_bury', 5e-5), ('lr_c', 3e-4), ('clip', 0.2), ('ent_play', 0.001), ('ent_bid', 0.002), ('ent_bury', 0.001), ('vf', 0.5),
             ('lam', 0.95), ('lam_open', 0.99), ('beta0_play', 0.02), ('beta0_bid', 0.1), ('beta0_bury', 0.1), ('beta_half', 150.0), ('maxgrad', 1.0), ('kl_stop', 0.03), ('klref_stop', 1.0)): p.add_argument('--' + k, type=float, default=d)
for k, d in (('gpi', 4000), ('epochs', 3), ('rows', 80000), ('maxb', 4096), ('maxlag', 4), ('seed', 0), ('curve_every', 300000), ('pool_every', 20), ('pool_keep', 12), ('iters_per_run', 0)): p.add_argument('--' + k, type=int, default=d)
a = ap.parse_args()
{'init': cmd_init, 'critic': cmd_critic, 'logp': cmd_logp, 'roundtrip': cmd_roundtrip, 'ppo': cmd_ppo}[a.cmd](a)
