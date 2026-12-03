"""ai3/bid-train.py —— 亮主网络模仿训练(学引擎 aiDeclDecide 的「裸判断」:不动 / 亮哪个 / 加固;另一个输出头学边际分,供环境掷骰子用)。
  ai3/.venv/bin/python ai3/bid-train.py --data ai3/out/open-data/bid-train --out ai3/out/bid-v1 [--epochs 6] [--h1 512 --h2 256] [--no-aug]
数据由 ai3/bid-export.js 导出。损失:候选上 softmax 交叉熵(样本权重 = 抽样还原权重)+ λ·Huber(边际头在标签候选上的值,min(边际,25)/10)。
训练时每个样本随机一个花色置换(4 门的块、当前亮主花色、候选花色 one-hot 同步换位),标签不变。按验证集加权损失选最好的一轮导出。"""
import argparse, json, os, sys, time, threading, queue
import numpy as np, torch, torch.nn.functional as Fn
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from candnet import CandNet, export

ap = argparse.ArgumentParser()
ap.add_argument('--data', default='ai3/out/open-data/bid-train'); ap.add_argument('--out', default='ai3/out/bid-v1')
ap.add_argument('--epochs', type=int, default=6); ap.add_argument('--bs', type=int, default=4096)
ap.add_argument('--lr', type=float, default=1e-3); ap.add_argument('--wd', type=float, default=1e-4)
ap.add_argument('--h1', type=int, default=512); ap.add_argument('--h2', type=int, default=256)
ap.add_argument('--lam', type=float, default=1.0); ap.add_argument('--wdecl', type=float, default=1.0, help='标签为「要亮」的样本损失倍数'); ap.add_argument('--wnow', type=float, default=1.0, help='now=true(到点复判)的样本损失倍数'); ap.add_argument('--no-aug', action='store_true')
ap.add_argument('--seed', type=int, default=0); ap.add_argument('--limit', type=int, default=0)
ap.add_argument('--resume', action='store_true')
a = ap.parse_args()
torch.manual_seed(a.seed); rs = np.random.RandomState(a.seed)
dev = torch.device('mps' if torch.backends.mps.is_available() else 'cpu')
lay = json.load(open(os.path.join(a.data, 'layout.json'))); SD, CD, NCM = lay['SD'], lay['CD'], lay['maxNc']
sscale = np.array(lay['sscale'], np.float32); cscale = np.array(lay['cscale'], np.float32)
sidx = torch.tensor(lay['sidx'], device=dev); cidx = torch.tensor(lay['cidx'], device=dev)
ss, cs = torch.tensor(sscale, device=dev), torch.tensor(cscale, device=dev)
NOW = lay['off']['now']

class Split:
    def __init__(s, d):
        s.S = np.fromfile(os.path.join(d, 'S.bin'), np.uint8).reshape(-1, SD)
        s.C = np.fromfile(os.path.join(d, 'C.bin'), np.uint8).reshape(-1, CD)
        M = np.fromfile(os.path.join(d, 'M.bin'), np.int32).reshape(-1, 5)
        s.nc, s.coff, s.lab, s.flags, s.mg = (M[:, i].copy() for i in range(5))
        s.w = np.fromfile(os.path.join(d, 'W.bin'), np.float32); s.n = len(s.nc)
    def batch(s, idx):
        nc = s.nc[idx]; pos = s.coff[idx][:, None] + np.arange(NCM)[None, :]
        valid = np.arange(NCM)[None, :] < nc[:, None]; pos = np.where(valid, pos, 0)
        return (s.S[idx], s.C[pos], valid, s.lab[idx], s.flags[idx], s.mg[idx], s.w[idx])
tr, va = Split(os.path.join(a.data, 'train')), Split(os.path.join(a.data, 'val'))
if a.limit: tr.n = a.limit
print(f'train {tr.n} val {va.n};要亮占比(加权)train {(tr.w[:tr.n]*(tr.lab[:tr.n]>0)).sum()/tr.w[:tr.n].sum():.4f}', flush=True)

def to_dev(b, aug):
    S, C, valid, lab, flags, mg, w = b
    x = torch.from_numpy(S).to(dev); c = torch.from_numpy(C).to(dev)
    if aug:
        pi = torch.randint(0, sidx.shape[0], (x.shape[0],), device=dev)
        x = torch.gather(x, 1, sidx[pi]); c = torch.gather(c, 2, cidx[pi][:, None, :].expand(-1, c.shape[1], -1))
    x = x.float() * ss; c = c.float() * cs
    return (x, c, torch.from_numpy(valid).to(dev), torch.from_numpy(lab.astype(np.int64)).to(dev),
            torch.from_numpy(flags).to(dev), torch.from_numpy(mg.astype(np.float32)).to(dev) / 4, torch.from_numpy(w).to(dev))

def forward(net, x, c, valid):
    o = net(x, c); return o[..., 0].masked_fill(~valid, -1e9), o[..., 1]

def losses(net, b):
    x, c, valid, lab, flags, mg, w = b
    lg, mo = forward(net, x, c, valid)
    ce = Fn.cross_entropy(lg, lab, reduction='none')
    if a.wdecl != 1.0 or a.wnow != 1.0:
        w = w * torch.where(lab > 0, a.wdecl, 1.0) * torch.where(x[:, NOW] > 0, a.wnow, 1.0)
    hasm = ((flags & 1) > 0).float()
    pm = mo.gather(1, lab[:, None]).squeeze(1)
    hub = Fn.huber_loss(pm, torch.clamp(mg, 0, 25) / 10, reduction='none', delta=1.0)
    lce = (ce * w).sum() / w.sum(); lm = (hub * hasm).sum() / hasm.sum().clamp(min=1)
    return lce, lm, lg, pm

def prefetch(sp, order, bs, q):
    for lo in range(0, len(order), bs): q.put(sp.batch(order[lo:lo + bs]))
    q.put(None)
def batches(sp, order, bs):
    q = queue.Queue(maxsize=6); threading.Thread(target=prefetch, args=(sp, order, bs, q), daemon=True).start()
    while True:
        b = q.get()
        if b is None: return
        yield b

net = CandNet(SD, CD, a.h1, a.h2, 2).to(dev)
print('参数量', sum(p.numel() for p in net.parameters()), flush=True)
opt = torch.optim.AdamW(net.parameters(), lr=a.lr, weight_decay=a.wd)
nb = (tr.n + a.bs - 1) // a.bs; total = a.epochs * nb
sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=a.lr, total_steps=total, pct_start=0.05, anneal_strategy='cos', final_div_factor=100)
ep0, best = 0, 1e9
ck = os.path.join(a.out, 'ckpt.pt'); os.makedirs(a.out, exist_ok=True)
if a.resume and os.path.exists(ck):
    st = torch.load(ck, map_location=dev); net.load_state_dict(st['net']); opt.load_state_dict(st['opt']); sched.load_state_dict(st['sched']); ep0, best = st['ep'], st['best']
    print('续跑自第', ep0, '轮', flush=True)

def evaluate():
    net.eval(); sw = sce = sm = nm = 0.0; acc = tp = fp = fn = agree = both = 0.0
    with torch.no_grad():
        for b0 in batches(va, np.arange(va.n), 8192):
            b = to_dev(b0, False); x, c, valid, lab, flags, mg, w = b
            lce, lm, lg, pm = losses(net, b)
            pred = lg.argmax(1); wv = w
            sw += wv.sum().item(); sce += lce.item() * wv.sum().item()
            acc += (wv * (pred == lab)).sum().item()
            pd, ld = pred > 0, lab > 0
            tp += (wv * (pd & ld)).sum().item(); fp += (wv * (pd & ~ld)).sum().item(); fn += (wv * (~pd & ld)).sum().item()
            both += (wv * (pd & ld)).sum().item(); agree += (wv * (pd & ld & (pred == lab))).sum().item()
            hm = ((flags & 1) > 0); sm += (pm - torch.clamp(mg, 0, 25) / 10).abs()[hm].sum().item() * 10; nm += hm.sum().item()
    net.train()
    return dict(loss=sce / sw, acc=acc / sw, recall=tp / max(tp + fn, 1e-9), prec=tp / max(tp + fp, 1e-9), optagree=agree / max(both, 1e-9), mae=sm / max(nm, 1))

for ep in range(ep0, a.epochs):
    t0 = time.time(); order = rs.permutation(tr.n); tl = tm = tn = 0
    for i, b0 in enumerate(batches(tr, order, a.bs)):
        b = to_dev(b0, not a.no_aug); lce, lm, _, _ = losses(net, b)
        loss = lce + a.lam * lm; opt.zero_grad(); loss.backward(); opt.step(); sched.step()
        tl += lce.item(); tm += lm.item(); tn += 1
        if i % 200 == 0: print(f'  ep {ep} b {i}/{nb} ce {tl/tn:.4f} m {tm/tn:.4f} ({time.time()-t0:.0f}s)', flush=True)
    r = evaluate()
    print(f'ep {ep}: train ce {tl/tn:.4f}  val ' + ' '.join(f'{k} {v:.4f}' for k, v in r.items()) + f'  ({time.time()-t0:.0f}s)', flush=True)
    if r['loss'] < best:
        best = r['loss']; export(net, a.out, sscale, cscale, {'kind': 'bid', 'featVer': lay.get('featVer', 2), 'val': r, 'epoch': ep})
    torch.save({'net': net.state_dict(), 'opt': opt.state_dict(), 'sched': sched.state_dict(), 'ep': ep + 1, 'best': best}, ck)
print('best val loss', best)
