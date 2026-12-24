"""ai3/rl/bel-train2.py —— 读牌网络 v2 训练(结构同 bel-train.py,层宽可调;数据约 940 万局面,内存里压缩存,按批送 MPS;早停)。
  python ai3/rl/bel-train2.py --out ai3/out/bel2/a --arch 128,64,512,256      # v1 结构
  python ai3/rl/bel-train2.py --out ai3/out/bel2/b --arch 192,96,768,384      # 加宽
    可续跑(--out/ckpt/last.pt)。验证 NLL 提升 < --delta 就把学习率 ×0.4,降到第 3 次停(上限 --epochs 轮)。训完导出 <out>/<name>.json/.f32。
  --test-only <json> [<json>…]:在 v2 测试集上量给定权重(v1 也行),按手牌 ≤8 / 9–12、按打法类别拆,写 --out/test-metrics.json
  --parity <chunk.bin>:用 ckpt/best.pt 算该文件里的 test 局面,写 --out/parity.{f32,json}(node ai3/rl/bel-parity.js --dir=… --w=… 对拍)
  局按 (种子−300000000)%10 切:0 = test,1 = val(同 v1)。"""
import argparse, glob, json, os, struct, subprocess, sys, time
import numpy as np, torch, torch.nn as nn, torch.nn.functional as Fn
HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.abspath(os.path.join(HERE, '..', '..')); sys.path.insert(0, HERE)
import bel_data as BD
ap = argparse.ArgumentParser()
ap.add_argument('--data', default='ai3/out/bel2/data/g*.bin'); ap.add_argument('--out', required=True); ap.add_argument('--arch', default='128,64,512,256')
ap.add_argument('--epochs', type=int, default=40); ap.add_argument('--bs', type=int, default=2048); ap.add_argument('--lr', type=float, default=2.5e-3)
ap.add_argument('--delta', type=float, default=0.0015); ap.add_argument('--name', default='bel-v2'); ap.add_argument('--limit', type=int, default=0)
ap.add_argument('--parity', default=''); ap.add_argument('--test-only', nargs='*', default=None)
a = ap.parse_args()
dev = torch.device('mps' if torch.backends.mps.is_available() else 'cpu')
torch.manual_seed(0); rng = np.random.default_rng(0)
LAY = json.loads(subprocess.check_output(['node', '-e', "const B=require('./ai3/bel-feat.js');console.log(JSON.stringify({SD:B.SD,TD:B.TD,TOKB:B.TOKB,SSCALE:Array.from(B.SSCALE)}))"], cwd=ROOT))
SD, TD, TB = LAY['SD'], LAY['TD'], LAY['TOKB']; POOLSC = 1 / 8.0
os.makedirs(os.path.join(a.out, 'ckpt'), exist_ok=True)

def oh(x, n): return Fn.one_hot(x, n).float()
def expand(m, cnt, me):
    """同 bel-train.py / bel-feat.js expandToken"""
    f = lambda i, d=1.0: (m[..., i:i + 1].float() / d)
    rel = (m[..., 0] - me[:, None]) & 3; d = m[..., 14]
    return torch.cat([oh(rel, 4), ((rel & 1) == 0).float()[..., None], cnt, f(1), oh(m[..., 2], 4), oh(m[..., 3], 5), f(4, 12), f(5, 6), oh(m[..., 6], 4),
                      oh(m[..., 7], 3), f(8, 100), f(9, 50), oh(m[..., 10], 5), f(11), f(12, 25), f(13, 25), (d & 1).float()[..., None], ((d >> 1) & 1).float()[..., None], f(15, 12)], -1)

class Bel(nn.Module):
    def __init__(s, tok=128, emb=64, hid=512, hid2=256):
        super().__init__()
        s.emb = emb
        s.t1 = nn.Linear(TD, tok); s.t2 = nn.Linear(tok, emb)
        s.m1 = nn.Linear(4 * emb + SD, hid); s.m2 = nn.Linear(hid, hid2); s.m3 = nn.Linear(hid2, 216)
        s.register_buffer('ssc', torch.tensor(LAY['SSCALE'], dtype=torch.float32))
    def forward(s, stat, meta, cnt, nt, me):
        x = expand(meta, cnt, me)
        h = Fn.relu(s.t2(Fn.relu(s.t1(x))))
        T = meta.shape[1]; valid = (torch.arange(T, device=meta.device)[None, :] < nt[:, None])
        w = oh((meta[..., 0] - me[:, None]) & 3, 4) * valid[..., None].float()
        pooled = torch.bmm(w.transpose(1, 2), h).reshape(h.shape[0], 4 * s.emb) * POOLSC
        z = torch.cat([stat.float() * s.ssc, pooled], 1)
        return s.m3(Fn.relu(s.m2(Fn.relu(s.m1(z))))).reshape(-1, 54, 4)

def from_json(path):
    man = json.load(open(path)); buf = np.fromfile(os.path.join(os.path.dirname(path), man['f32']), '<f4'); L = {l['name']: l for l in man['layers']}
    m = Bel(L['t1']['out'], L['t2']['out'], L['m1']['out'], L['m2']['out'])
    for n, l in L.items():
        lin = getattr(m, n); nw = l['in'] * l['out']
        lin.weight.data = torch.from_numpy(buf[l['w']:l['w'] + nw].reshape(l['out'], l['in']).copy()); lin.bias.data = torch.from_numpy(buf[l['b']:l['b'] + l['out']].copy())
    return m.to(dev).eval()

def masked_logp(logits, mask): return Fn.log_softmax(logits.masked_fill(mask == 0, -1e4), -1)

# ---- 对拍 ----
if a.parity:
    A = [int(x) for x in a.arch.split(',')]; model = Bel(*A).to(dev); model.load_state_dict(torch.load(os.path.join(a.out, 'ckpt', 'best.pt'), map_location=dev)); model.eval()
    outp = []; meta_ = []; tot = 0
    for f in sorted(glob.glob(a.parity)):
        c = BD.read_chunk(f); sel = np.where((c['gseed'][c['pg']] - 300000000) % 10 == 0)[0][:600]; g = c['pg'][sel]
        st = torch.from_numpy(c['stat'][sel].copy()).to(dev); me_ = torch.from_numpy(c['tmeta'][g].astype(np.int64)).to(dev); cn = torch.from_numpy(BD.dense_tokens(c['tmeta'], c['tcards'])[g]).to(dev).float()
        nt = torch.from_numpy(c['pnt'][sel].astype(np.int64)).to(dev); me = torch.from_numpy(c['pme'][sel].astype(np.int64)).to(dev); mk = torch.from_numpy(c['mask'][sel].copy()).reshape(-1, 54, 4).to(dev)
        with torch.no_grad(): outp.append((masked_logp(model(st, me_, cn, nt, me), mk).exp() * (mk.sum(-1, keepdim=True) > 0)).cpu().numpy().astype('<f4'))
        meta_.append({'chunk': f, 'sel': sel.tolist()}); tot += len(sel)
        if tot >= 2400: break
    p = np.concatenate(outp); p.tofile(os.path.join(a.out, 'parity.f32')); json.dump(meta_, open(os.path.join(a.out, 'parity.json'), 'w')); print('parity 写出', p.shape)
    sys.exit()

# ---- 读数据(压缩:掩码 1 位、标签 2 位、token 牌张按批在设备上散开) ----
t0 = time.time()
files = sorted(glob.glob(a.data))
if a.limit: files = files[:a.limit]
def header(f):
    with open(f, 'rb') as fh: hl = struct.unpack('<I', fh.read(4))[0]; return json.loads(fh.read(hl))
H = [header(f) for f in files]; NG = sum(h['ng'] for h in H); NP = sum(h['np'] for h in H)
MT = np.zeros((NG, 100, TB), np.uint8); CD = np.zeros((NG, 100), np.uint8); TI = np.zeros((NG, 100), np.uint8); GS = np.zeros(NG, np.int32); GK = np.zeros(NG, np.uint8)
ST = np.zeros((NP, SD), np.uint8); MK = np.zeros((NP, 27), np.uint8); LB = np.zeros((NP, 54), np.uint8)
PG = np.zeros(NP, np.int32); PME = np.zeros(NP, np.uint8); PNT = np.zeros(NP, np.uint8); PHP = np.zeros(NP, np.uint8)
go = po = 0
for f, h in zip(files, H):
    c = BD.read_chunk(f); ng, n = h['ng'], h['np']
    MT[go:go + ng] = c['tmeta']; CD[go:go + ng] = c['tcards']; GS[go:go + ng] = c['gseed']
    TI[go:go + ng] = np.repeat(np.tile(np.arange(100, dtype=np.uint8), ng), c['tmeta'][:, :, 15].reshape(-1)).reshape(ng, 100)
    if 'kms' in h: GK[go:go + ng] = np.fromfile(f, np.uint8)[-((ng + 7) & ~7):][:ng]
    ST[po:po + n] = c['stat']; MK[po:po + n] = np.packbits(c['mask'], axis=1, bitorder='little')
    l = c['label'].reshape(n, 54, 4); LB[po:po + n] = l[..., 0] | (l[..., 1] << 2) | (l[..., 2] << 4) | (l[..., 3] << 6)
    PG[po:po + n] = c['pg'].astype(np.int32) + go; PME[po:po + n] = c['pme']; PNT[po:po + n] = c['pnt']; PHP[po:po + n] = c['php']
    go += ng; po += n
split = ((GS.astype(np.int64) - 300000000) % 10)[PG]
tei = np.where(split == 0)[0]; vai = np.where(split == 1)[0]; tri = np.where(split >= 2)[0]
print(f'{len(files)} 文件, {NG} 局, {NP} 局面; train {len(tri)} val {len(vai)} test {len(tei)}  ({time.time()-t0:.0f}s)', flush=True)

SH2 = torch.tensor([0, 2, 4, 6], device=dev, dtype=torch.uint8); SH1 = torch.arange(8, device=dev, dtype=torch.uint8)
def T(x): return torch.from_numpy(x).to(dev)
def batch(idx):
    g = PG[idx]; nt = PNT[idx]; L = int(nt.max()); B = len(idx)
    meta = T(MT[g][:, :L].copy()).long()
    ncard = int(MT[g][:, :L, 15].sum(1).max())                                   # 前 L 手一共多少张(取批内最大)
    cd = T(CD[g][:, :ncard]).long(); ti = T(TI[g][:, :ncard]).long()
    ok = ti < L
    cnt = torch.zeros(B, L * 54, device=dev).scatter_add_(1, torch.where(ok, ti * 54 + cd, 0), ok.float()).reshape(B, L, 54)
    mk = ((T(MK[idx])[..., None] >> SH1) & 1).reshape(B, 54, 4)
    lb = ((T(LB[idx])[..., None] >> SH2) & 3).float()
    return T(ST[idx]), meta, cnt, T(nt.astype(np.int64)), T(PME[idx].astype(np.int64)), mk, lb

@torch.no_grad()
def val_nll(model, idx):
    tot = torch.zeros((), device=dev); n = torch.zeros((), device=dev)
    for i in range(0, len(idx), 4096):
        st, me_, cn, nt, me, mk, lb = batch(idx[i:i + 4096])
        tot += -(lb * masked_logp(model(st, me_, cn, nt, me), mk)).sum(); n += lb.sum()
    return float(tot) / float(n)

# ---- 测试指标 ----
@torch.no_grad()
def test_metrics(model):
    R = np.zeros((len(tei), 4), np.float32)                                      # 每局面:张数、Σ NLL、Σ 真位置概率、Σ top-1
    for i in range(0, len(tei), 4096):
        st, me_, cn, nt, me, mk, lb = batch(tei[i:i + 4096])
        lp = masked_logp(model(st, me_, cn, nt, me), mk); p = lp.exp()
        R[i:i + 4096] = torch.stack([lb.sum((1, 2)), -(lb * lp).sum((1, 2)), (lb * p).sum((1, 2)), lb.gather(2, p.argmax(2, keepdim=True)).squeeze(2).sum(1)], 1).cpu().numpy()
    hn = PHP[tei]; kind = GK[PG[tei]]; out = {}
    def agg(m):
        s = R[m].astype(np.float64).sum(0); return {'n_pos': int(m.sum()), 'nll': s[1] / s[0], 'mass': s[2] / s[0], 'top1': s[3] / s[0]}
    for nm, m in [('hn<=8', hn <= 8), ('hn 9-12', hn > 8), ('all', hn > 0)] + [(f'kind{k}', kind == k) for k in range(5)]:
        if m.any(): out[nm] = agg(m)
    return out
def show(name, r):
    for k, v in r.items(): print(f'  {name:10s} [{k:7s}] 局面 {v["n_pos"]:7d}  NLL {v["nll"]:.4f}  真位置概率 {100*v["mass"]:.1f}%  top-1 {100*v["top1"]:.1f}%', flush=True)

if a.test_only is not None:
    out = {}
    for w in a.test_only:
        out[w] = test_metrics(from_json(w)); show(os.path.basename(w), out[w])
    json.dump(out, open(os.path.join(a.out, 'test-metrics.json'), 'w'), indent=1); sys.exit()

# ---- 训练(可续跑,早停) ----
A = [int(x) for x in a.arch.split(',')]; model = Bel(*A).to(dev)
opt = torch.optim.Adam(model.parameters(), lr=a.lr)
CK = os.path.join(a.out, 'ckpt'); lp_ = os.path.join(CK, 'last.pt'); ep0 = 0; best = 1e9; ref = 1e9; drops = 0; lr = a.lr; hist = []
if os.path.exists(lp_):
    c = torch.load(lp_, map_location=dev, weights_only=False); model.load_state_dict(c['model']); opt.load_state_dict(c['opt']); ep0, best, ref, drops, lr, hist = c['ep'], c['best'], c['ref'], c['drops'], c['lr'], c['hist']
    print(f'续跑:已完成 {ep0} 轮', flush=True)
spe = len(tri) // a.bs; print(f'结构 {A},参数 {sum(p.numel() for p in model.parameters())},每轮 {spe} 步', flush=True)
for ep in range(ep0, a.epochs):
    if drops >= 3: break
    model.train(); perm = tri[rng.permutation(len(tri))]; t1 = time.time(); tl = torch.zeros((), device=dev)
    for b in range(spe):
        st, me_, cn, nt, me, mk, lb = batch(perm[b * a.bs:(b + 1) * a.bs])
        for g in opt.param_groups: g['lr'] = lr * (min(1.0, (ep * spe + b + 1) / min(1000, spe)))
        loss = -(lb * masked_logp(model(st, me_, cn, nt, me), mk)).sum() / lb.sum()
        opt.zero_grad(set_to_none=True); loss.backward(); opt.step(); tl += loss.detach()
        if b % 500 == 0: print(f'  ep{ep} step {b}/{spe} loss {float(loss.detach()):.4f} ({time.time()-t1:.0f}s)', flush=True)
    model.eval(); vl = val_nll(model, vai)
    hist.append({'ep': ep + 1, 'lr': lr, 'train': float(tl) / spe, 'val': vl, 's': round(time.time() - t1)})
    print(f'epoch {ep+1} lr {lr:.1e} train {float(tl)/spe:.4f} val {vl:.4f}  ({time.time()-t1:.0f}s)', flush=True)
    if vl < best: best = vl; torch.save(model.state_dict(), os.path.join(CK, 'best.pt'))
    if vl > ref - a.delta: drops += 1; lr *= 0.4
    ref = min(ref, vl)
    torch.save({'model': model.state_dict(), 'opt': opt.state_dict(), 'ep': ep + 1, 'best': best, 'ref': ref, 'drops': drops, 'lr': lr, 'hist': hist}, lp_)
    json.dump(hist, open(os.path.join(a.out, 'train-hist.json'), 'w'))
model.load_state_dict(torch.load(os.path.join(CK, 'best.pt'), map_location=dev)); model.eval()
man = {'layers': [], 'SD': SD, 'TD': TD, 'POOLSC': POOLSC, 'SSCALE': LAY['SSCALE']}; buf = []; off = 0
for n in ['t1', 't2', 'm1', 'm2', 'm3']:
    l = getattr(model, n); w = l.weight.detach().cpu().numpy().astype('<f4'); b = l.bias.detach().cpu().numpy().astype('<f4')
    man['layers'].append({'name': n, 'in': w.shape[1], 'out': w.shape[0], 'w': off, 'b': off + w.size}); buf += [w.ravel(), b.ravel()]; off += w.size + b.size
man['f32'] = a.name + '.f32'; np.concatenate(buf).tofile(os.path.join(a.out, a.name + '.f32')); json.dump(man, open(os.path.join(a.out, a.name + '.json'), 'w'))
print('导出', os.path.join(a.out, a.name + '.json'), off * 4 / 1e6, 'MB', flush=True)
r = test_metrics(model); show(a.name, r); json.dump(r, open(os.path.join(a.out, 'test-metrics.json'), 'w'), indent=1)
