"""ai3/rl/bel-train.py —— 读牌网络(DeepSets):token MLP → 按相对座位分 4 池求和 → 与静态特征拼接 → MLP → 54×4 logits,每张牌在 4 个位置上做掩码 softmax。
  python ai3/rl/bel-train.py --data 'ai3/out/bel/data/g*.bin' --out ai3/out/bel [--epochs 8] [--limit N 局,试跑用]
  可续跑:--out/ckpt/last.pt 有就接着训。局按 (种子−300000000)%10 切:0 = test,1 = val,其余 train。
  训完在 test 上报 per-copy NLL / 真位置上的概率质量 / top-1,按手牌张数 ≤8 / 9–12 拆;对照两个基线:
    (a) 在允许位置里按剩余容量比例(现在的抽样器);(b) (a) 再把底那一列乘进底几率比(ai3/kitty-odds.json)并归一(≈ npkw)。
  存 ai3/out/bel/ckpt/best.pt,并导出给 JS 的 bel-v1.json + bel-v1.f32。
  --parity <chunk.bin>:用 best.pt 对该文件里前 2000 个 test 局面算 p(τ=1),写 parity.f32(bel-parity.js 对拍用)。"""
import argparse, json, os, subprocess, sys, time
import numpy as np, torch, torch.nn as nn, torch.nn.functional as Fn
HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.abspath(os.path.join(HERE, '..', '..')); sys.path.insert(0, HERE)
import bel_data as BD
ap = argparse.ArgumentParser()
ap.add_argument('--data', default='ai3/out/bel/data/g*.bin'); ap.add_argument('--out', default='ai3/out/bel')
ap.add_argument('--epochs', type=int, default=8); ap.add_argument('--bs', type=int, default=1024); ap.add_argument('--lr', type=float, default=2e-3)
ap.add_argument('--limit', type=int, default=0); ap.add_argument('--parity', default=''); ap.add_argument('--name', default='bel-v1')
ap.add_argument('--tok', type=int, default=128); ap.add_argument('--hid', type=int, default=512)
a = ap.parse_args()
dev = torch.device('mps' if torch.backends.mps.is_available() else 'cpu')
torch.manual_seed(0)
LAY = json.loads(subprocess.check_output(['node', '-e', "const B=require('./ai3/bel-feat.js');console.log(JSON.stringify({SD:B.SD,TD:B.TD,TOKB:B.TOKB,SSCALE:Array.from(B.SSCALE),S:B.S}))"], cwd=ROOT))
SD, TD = LAY['SD'], LAY['TD']; S = LAY['S']; SSC = torch.tensor(LAY['SSCALE'], dtype=torch.float32)
POOLSC = 1 / 8.0
CK = os.path.join(a.out, 'ckpt'); os.makedirs(CK, exist_ok=True)

def oh(x, n): return Fn.one_hot(x, n).float()
def expand(meta, cnt, me):
    """meta (B,T,16) long;cnt (B,T,54);me (B,) → (B,T,91)。与 ai3/bel-feat.js expandToken 逐位一致。"""
    m = meta; f = lambda i, d=1.0: (m[..., i:i + 1].float() / d)
    rel = (m[..., 0] - me[:, None]) & 3; d = m[..., 14]
    return torch.cat([oh(rel, 4), ((rel & 1) == 0).float()[..., None], cnt.float(), f(1), oh(m[..., 2], 4), oh(m[..., 3], 5), f(4, 12), f(5, 6), oh(m[..., 6], 4),
                      oh(m[..., 7], 3), f(8, 100), f(9, 50), oh(m[..., 10], 5), f(11), f(12, 25), f(13, 25), (d & 1).float()[..., None], ((d >> 1) & 1).float()[..., None], f(15, 12)], -1)

class Bel(nn.Module):
    def __init__(s, tok=128, hid=512):
        super().__init__()
        s.t1 = nn.Linear(TD, tok); s.t2 = nn.Linear(tok, 64)
        s.m1 = nn.Linear(256 + SD, hid); s.m2 = nn.Linear(hid, 256); s.m3 = nn.Linear(256, 216)
        s.register_buffer('ssc', SSC.clone())
    def forward(s, stat, meta, cnt, nt, me):
        x = expand(meta, cnt, me)
        h = Fn.relu(s.t2(Fn.relu(s.t1(x))))                                     # (B,T,64)
        T = meta.shape[1]; valid = (torch.arange(T, device=meta.device)[None, :] < nt[:, None])
        rel = (meta[..., 0] - me[:, None]) & 3
        w = oh(rel, 4) * valid[..., None].float()                                # (B,T,4)
        pooled = torch.einsum('btk,btd->bkd', w, h).reshape(h.shape[0], 256) * POOLSC
        z = torch.cat([stat.float() * s.ssc, pooled], 1)
        return s.m3(Fn.relu(s.m2(Fn.relu(s.m1(z))))).reshape(-1, 54, 4)

def masked_logp(logits, mask, tau=1.0):
    return Fn.log_softmax((logits / tau).masked_fill(mask == 0, -1e4), -1)

# ---- 数据 ----
t0 = time.time()
files = sorted(__import__('glob').glob(a.data))
if a.limit: files = files[:max(1, a.limit // 250)]
D = BD.load_all(files)
gs = (D['gseed'][D['pg']] - 300000000) % 10
tei = np.where(gs == 0)[0]; vai = np.where(gs == 1)[0]; tri = np.where(gs >= 2)[0]
G = len(D['gseed']); NP = len(D['pg'])
print(f'{len(D["files"])} 文件, {G} 局, {NP} 局面; train {len(tri)} val {len(vai)} test {len(tei)}  ({time.time()-t0:.0f}s)', flush=True)
tcnt = BD.dense_tokens(D['tmeta'], D['tcards'])
T = lambda x, dt=None: torch.from_numpy(np.ascontiguousarray(x)).to(dev)
dm = T(D['tmeta']); dc = T(tcnt); del tcnt
dst = T(D['stat']); dmk = T(D['mask']); dlb = T(D['label']); dpg = T(D['pg'].astype(np.int64)); dme = T(D['pme'].astype(np.int64)); dnt = T(D['pnt'].astype(np.int64)); dhn = T(D['php'].astype(np.int64))
print(f'上显存/内存完成 ({time.time()-t0:.0f}s)', flush=True)

def batch(idx):
    g = dpg[idx]
    return dst[idx], dm[g].long(), dc[g], dnt[idx], dme[idx], dmk[idx].reshape(-1, 54, 4), dlb[idx].reshape(-1, 54, 4).float(), dhn[idx]

def loss_fn(model, idx):
    st, me_, cn, nt, me, mk, lb, hn = batch(idx)
    lp = masked_logp(model(st, me_, cn, nt, me), mk)
    return -(lb * lp).sum() / lb.sum().clamp(min=1)

@torch.no_grad()
def probs_of(model, idx, tau=1.0, bs=4096):
    out = []
    for i in range(0, len(idx), bs):
        st, me_, cn, nt, me, mk, lb, hn = batch(idx[i:i + bs])
        out.append(masked_logp(model(st, me_, cn, nt, me), mk, tau).exp())
    return torch.cat(out)

@torch.no_grad()
def val_nll(model, idx):
    tot = 0.0; n = 0.0
    for i in range(0, len(idx), 4096):
        j = idx[i:i + 4096]; st, me_, cn, nt, me, mk, lb, hn = batch(j)
        lp = masked_logp(model(st, me_, cn, nt, me), mk); tot += float(-(lb * lp).sum()); n += float(lb.sum())
    return tot / n

# ---- 训练(可续跑) ----
model = Bel(a.tok, a.hid).to(dev)
if not a.parity:
    opt = torch.optim.Adam(model.parameters(), lr=a.lr)
    spe = len(tri) // a.bs
    sch = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=a.lr, total_steps=a.epochs * spe, pct_start=0.15)
    ep0 = 0; best = 1e9; hist = []
    lp_ = os.path.join(CK, 'last.pt')
    if os.path.exists(lp_):
        c = torch.load(lp_, map_location=dev); model.load_state_dict(c['model']); opt.load_state_dict(c['opt']); sch.load_state_dict(c['sch']); ep0 = c['ep']; best = c['best']; hist = c['hist']
        print(f'续跑:已完成 {ep0} 轮', flush=True)
    tri_t = torch.from_numpy(tri).to(dev); vai_t = torch.from_numpy(vai).to(dev)
    for ep in range(ep0, a.epochs):
        model.train(); perm = tri_t[torch.randperm(len(tri_t), device=dev)]; tl = 0.0; t1 = time.time()
        for b in range(spe):
            loss = loss_fn(model, perm[b * a.bs:(b + 1) * a.bs]); opt.zero_grad(set_to_none=True); loss.backward(); opt.step(); sch.step(); tl += float(loss) if b % 50 == 0 else 0
            if b % 500 == 0: print(f'  ep{ep} step {b}/{spe} loss {float(loss):.4f} ({time.time()-t1:.0f}s)', flush=True)
        model.eval(); vl = val_nll(model, vai_t)
        hist.append({'ep': ep + 1, 'train': tl / (spe / 50), 'val': vl}); print(f'epoch {ep+1}/{a.epochs} train~{tl/(spe/50):.4f} val {vl:.4f}  ({time.time()-t1:.0f}s)', flush=True)
        if vl < best: best = vl; torch.save(model.state_dict(), os.path.join(CK, 'best.pt'))
        torch.save({'model': model.state_dict(), 'opt': opt.state_dict(), 'sch': sch.state_dict(), 'ep': ep + 1, 'best': best, 'hist': hist}, lp_)
        json.dump(hist, open(os.path.join(a.out, 'train-hist.json'), 'w'))
model.load_state_dict(torch.load(os.path.join(CK, 'best.pt'), map_location=dev)); model.eval()

# ---- 导出给 JS ----
def export():
    names = ['t1', 't2', 'm1', 'm2', 'm3']; man = {'layers': [], 'SD': SD, 'TD': TD, 'POOLSC': POOLSC, 'SSCALE': LAY['SSCALE']}; buf = []; off = 0
    for n in names:
        l = getattr(model, n); w = l.weight.detach().cpu().numpy().astype('<f4'); b = l.bias.detach().cpu().numpy().astype('<f4')
        man['layers'].append({'name': n, 'in': w.shape[1], 'out': w.shape[0], 'w': off, 'b': off + w.size}); buf += [w.ravel(), b.ravel()]; off += w.size + b.size
    man['f32'] = a.name + '.f32'; np.concatenate(buf).tofile(os.path.join(a.out, a.name + '.f32')); json.dump(man, open(os.path.join(a.out, a.name + '.json'), 'w'))
    print('导出', os.path.join(a.out, a.name + '.json'), off * 4 / 1e6, 'MB', flush=True)
if not a.parity: export()

# ---- 基线 ----
RK = '23456789TJQKA'
ODDS = json.load(open(os.path.join(ROOT, 'ai3', 'kitty-odds.json')))['odds']
def odds_table():                                             # [无主 0/1][级 2..14][规范槽] 的底几率比
    tab = np.zeros((2, 15, 54), np.float32)
    for nt_ in range(2):
        for L in range(2, 15):
            for c in range(54):
                if c >= 52: k = 'J'
                elif c >= 48: k = 'L'
                else:
                    cs, kk = c // 12, c % 12; r = kk + 2 if kk + 2 < L else kk + 3
                    k = ('T' if (cs == 0 and not nt_) else 'N') + RK[r - 2]
                o = ODDS.get(k, 0); tab[nt_, L, c] = o if o > 0 else 1e-3
    return tab
def baselines(idx):
    """idx:局面下标(torch)。返回 (a) 容量比例 (b) 加底几率比 的 p (n,54,4)(numpy)"""
    st = dst[idx].long(); mk = dmk[idx].reshape(-1, 54, 4).float()
    pin = st[:, S['SEAT'] : S['SEAT'] + 3 * S['SEATSZ']].reshape(-1, 3, S['SEATSZ'])
    cap = torch.zeros(len(idx), 4, device=dev)
    for j in range(3): cap[:, j] = pin[:, j, 0] - pin[:, j, 11:].sum(1)
    cap[:, 3] = st[:, S['HASKIT']] * (8 - st[:, S['PINKIT']:S['PINKIT'] + 54].sum(1))
    w = mk * cap[:, None, :]; pa = w / w.sum(-1, keepdim=True).clamp(min=1e-9)
    lv = st[:, S['LEVEL']:S['LEVEL'] + 13].argmax(1) + 2; nt_ = st[:, S['NOTR']]
    ot = torch.from_numpy(odds_table()).to(dev); o = ot[nt_, lv]                     # (n,54)
    w2 = w.clone(); w2[:, :, 3] = w2[:, :, 3] * o; pb = w2 / w2.sum(-1, keepdim=True).clamp(min=1e-9)
    return pa, pb

def metrics(p, idx):
    st, me_, cn, nt, me, mk, lb, hn = batch(idx)
    n = lb.sum((1, 2))
    nll = -(lb * p.clamp(min=1e-9).log()).sum((1, 2)); mass = (lb * p).sum((1, 2)); top = (lb.gather(2, p.argmax(2, keepdim=True)).squeeze(2)).sum(1)
    res = {}
    for nm, m in [('hn<=8', hn <= 8), ('hn 9-12', hn > 8), ('all', hn > 0)]:
        N = float(n[m].sum()); res[nm] = {'n_pos': int(m.sum()), 'n_copy': N, 'nll': float(nll[m].sum()) / N, 'mass': float(mass[m].sum()) / N, 'top1': float(top[m].sum()) / N}
    return res
@torch.no_grad()
def report():
    tei_t = torch.from_numpy(tei).to(dev); out = {}
    P = {'bn': [], 'cap': [], 'cap+kodds': []}
    for i in range(0, len(tei_t), 8192):
        j = tei_t[i:i + 8192]; pa, pb = baselines(j); P['cap'].append(pa); P['cap+kodds'].append(pb); P['bn'].append(probs_of(model, j))
    P = {k: torch.cat(v) for k, v in P.items()}
    for k, p in P.items(): out[k] = metrics(p, tei_t)
    print(f'\ntest 局面 {len(tei)}(局 {len(set((D["gseed"][D["pg"][tei]]).tolist()))})')
    for ph in ['hn<=8', 'hn 9-12', 'all']:
        print(f' [{ph}]  局面 {out["bn"][ph]["n_pos"]}')
        for k in ['cap', 'cap+kodds', 'bn']:
            r = out[k][ph]; print(f'   {k:10s} NLL/copy {r["nll"]:.4f}  真位置概率质量 {100*r["mass"]:.1f}%  top-1 {100*r["top1"]:.1f}%')
    json.dump(out, open(os.path.join(a.out, 'test-metrics.json'), 'w'), indent=1)
if not a.parity: report()
else:
    outp = []; meta_ = []; fs_ = sorted(__import__('glob').glob(a.parity)); tot = 0
    for f in fs_:
        c = BD.read_chunk(f); gsd = (c['gseed'][c['pg']] - 300000000) % 10; sel = np.where(gsd == 0)[0][:600]
        st = torch.from_numpy(c['stat'][sel]).to(dev); me_ = torch.from_numpy(c['tmeta'][c['pg'][sel]]).long().to(dev); cn = torch.from_numpy(BD.dense_tokens(c['tmeta'], c['tcards'])[c['pg'][sel]]).to(dev)
        nt = torch.from_numpy(c['pnt'][sel].astype(np.int64)).to(dev); me = torch.from_numpy(c['pme'][sel].astype(np.int64)).to(dev); mk = torch.from_numpy(c['mask'][sel]).reshape(-1, 54, 4).to(dev)
        with torch.no_grad(): outp.append((masked_logp(model(st, me_, cn, nt, me), mk).exp() * (mk.sum(-1, keepdim=True) > 0)).cpu().numpy().astype('<f4'))
        meta_.append({'chunk': f, 'sel': sel.tolist()}); tot += len(sel)
        if tot >= 2400: break
    p = np.concatenate(outp); p.tofile(os.path.join(a.out, 'parity.f32')); json.dump(meta_, open(os.path.join(a.out, 'parity.json'), 'w')); print('parity 写出', p.shape)
