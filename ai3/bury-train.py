"""ai3/bury-train.py —— 扣底网络模仿训练(学引擎 aiDiscard)。
  ai3/.venv/bin/python ai3/bury-train.py --data ai3/out/open-data/bury-train --out ai3/out/bury-v1 [--epochs 12] [--h1 512 --h2 256]
数据由 ai3/bury-export.js 导出(逐步的特征行,每条样本 K 个随机顺序)。损失:每一步在「还剩的不同牌种」上 softmax,
  −log Σ_{c ∈ 引擎埋的、还没挑的牌种} p(c)(与顺序无关:目标集 = 引擎的未挑部分)。
按验证集损失选最好的一轮导出(manifest.json + weights.f32,JS 端 ai3/cand-net.js 读)。可续跑:--resume 读 <out>/ckpt.pt。"""
import argparse, json, os, sys, time, threading, queue
import numpy as np, torch, torch.nn.functional as Fn
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from candnet import CandNet, export

ap = argparse.ArgumentParser()
ap.add_argument('--data', default='ai3/out/open-data/bury-train'); ap.add_argument('--out', default='ai3/out/bury-v1')
ap.add_argument('--epochs', type=int, default=12); ap.add_argument('--bs', type=int, default=4096)
ap.add_argument('--lr', type=float, default=1e-3); ap.add_argument('--wd', type=float, default=1e-4)
ap.add_argument('--h1', type=int, default=512); ap.add_argument('--h2', type=int, default=256)
ap.add_argument('--seed', type=int, default=0); ap.add_argument('--limit', type=int, default=0, help='只用前 N 行训练(调试)')
ap.add_argument('--resume', action='store_true')
a = ap.parse_args()
torch.manual_seed(a.seed); rs = np.random.RandomState(a.seed)
dev = torch.device('mps' if torch.backends.mps.is_available() else 'cpu')
lay = json.load(open(os.path.join(a.data, 'layout.json'))); SD, CD = lay['SD'], lay['CD']
sscale = np.array(lay['sscale'], np.float32); cscale = np.array(lay['cscale'], np.float32)
NCM = 33

class Split:
    """分块顺序读(内存吃紧时随机读 memmap 会抖盘):按块读进内存,块内洗牌,块的顺序每轮随机。"""
    def __init__(s, d, chunk=1 << 18):
        s.S = np.memmap(os.path.join(d, 'S.bin'), np.uint8, 'r').reshape(-1, SD)
        s.CS = np.memmap(os.path.join(d, 'CS.bin'), np.uint8, 'r')
        s.CDN = np.memmap(os.path.join(d, 'CDN.bin'), np.uint8, 'r').reshape(-1, 15)
        s.T = np.memmap(os.path.join(d, 'T.bin'), np.int64, 'r')
        M = np.fromfile(os.path.join(d, 'M.bin'), np.int32).reshape(-1, 2); s.nc, s.coff = M[:, 0].copy(), M[:, 1].copy()
        s.n = len(s.nc); s.ncTot = len(s.CS); s.chunk = chunk
    def load(s, lo, hi):
        c0 = int(s.coff[lo]); c1 = int(s.coff[hi - 1] + s.nc[hi - 1])
        return dict(S=np.array(s.S[lo:hi]), CS=np.array(s.CS[c0:c1]), CDN=np.array(s.CDN[c0:c1]), T=np.array(s.T[lo:hi]),
                    nc=s.nc[lo:hi], coff=s.coff[lo:hi] - c0)
    @staticmethod
    def batch(ch, idx):
        nc = ch['nc'][idx]; pos = ch['coff'][idx][:, None] + np.arange(NCM)[None, :]
        valid = np.arange(NCM)[None, :] < nc[:, None]; pos = np.where(valid, pos, 0)
        t = ch['T'][idx]; tm = ((t[:, None] >> np.arange(NCM, dtype=np.int64)[None, :]) & 1).astype(bool) & valid
        return ch['S'][idx], ch['CS'][pos], ch['CDN'][pos], valid, tm, None
    def epoch(s, bs, rng, limit=0):
        """产出一轮的批:块顺序随机、块内洗牌(最后一块不足 bs 的尾巴并进下一块的批里,这里简单丢弃块尾不足一批的部分)"""
        n = limit or s.n; starts = np.arange(0, n, s.chunk); rng.shuffle(starts)
        for lo in starts:
            hi = min(lo + s.chunk, n); ch = s.load(lo, hi); perm = rng.permutation(hi - lo)
            for b in range(0, len(perm), bs): yield s.batch(ch, perm[b:b + bs])
tr, va = Split(os.path.join(a.data, 'train')), Split(os.path.join(a.data, 'val'))
print(f'train 步 {tr.n} val 步 {va.n}', flush=True)
ss, cs = torch.tensor(sscale, device=dev), torch.tensor(cscale, device=dev)

def to_dev(b):
    S, CS, CDN, valid, tm, k = b
    x = torch.from_numpy(S.astype(np.float32)).to(dev) * ss
    oh = Fn.one_hot(torch.from_numpy(CS.astype(np.int64)).to(dev), 54).float()
    c = torch.cat([oh, torch.from_numpy(CDN.astype(np.float32)).to(dev)], -1) * cs
    return x, c, torch.from_numpy(valid).to(dev), torch.from_numpy(tm).to(dev)

def loss_fn(net, x, c, valid, tm):
    lg = net(x, c).squeeze(-1).masked_fill(~valid, -1e9)
    lz = torch.logsumexp(lg, 1); lt = torch.logsumexp(lg.masked_fill(~tm, -1e9), 1)
    nll = lz - lt
    top = lg.argmax(1); hit = tm.gather(1, top[:, None]).squeeze(1).float()
    return nll, hit

def threaded(gen, depth=6):
    q = queue.Queue(maxsize=depth)
    def run():
        for b in gen: q.put(b)
        q.put(None)
    threading.Thread(target=run, daemon=True).start()
    while True:
        b = q.get()
        if b is None: return
        yield b

net = CandNet(SD, CD, a.h1, a.h2, 1).to(dev)
print('参数量', sum(p.numel() for p in net.parameters()), flush=True)
opt = torch.optim.AdamW(net.parameters(), lr=a.lr, weight_decay=a.wd)
_n = a.limit or tr.n
nb = sum(-(-(min(lo + tr.chunk, _n) - lo) // a.bs) for lo in range(0, _n, tr.chunk)); total = a.epochs * nb
sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=a.lr, total_steps=total, pct_start=0.05, anneal_strategy='cos', final_div_factor=100)
ep0, best = 0, 1e9
ck = os.path.join(a.out, 'ckpt.pt')
os.makedirs(a.out, exist_ok=True)
if a.resume and os.path.exists(ck):
    st = torch.load(ck, map_location=dev); net.load_state_dict(st['net']); opt.load_state_dict(st['opt']); sched.load_state_dict(st['sched']); ep0, best = st['ep'], st['best']
    print('续跑自第', ep0, '轮', flush=True)

def evaluate():
    net.eval(); tl = th = n = 0; per = np.zeros((8, 2))
    with torch.no_grad():
        for b in threaded(va.epoch(8192, np.random.RandomState(1))):
            x, c, valid, tm = to_dev(b); nll, hit = loss_fn(net, x, c, valid, tm)
            tl += nll.sum().item(); th += hit.sum().item(); n += len(nll)
    net.train(); return tl / n, th / n

for ep in range(ep0, a.epochs):
    t0 = time.time(); tl = tn = 0
    for i, b in enumerate(threaded(tr.epoch(a.bs, rs, a.limit))):
        x, c, valid, tm = to_dev(b); nll, hit = loss_fn(net, x, c, valid, tm)
        loss = nll.mean(); opt.zero_grad(); loss.backward(); opt.step(); sched.step()
        tl += loss.item() * len(nll); tn += len(nll)
        if i % 200 == 0: print(f'  ep {ep} b {i}/{nb} loss {tl/tn:.4f} ({time.time()-t0:.0f}s)', flush=True)
    vl, vh = evaluate()
    print(f'ep {ep}: train {tl/tn:.4f}  val loss {vl:.4f} top1 {vh:.4f}  ({time.time()-t0:.0f}s)', flush=True)
    if vl < best:
        best = vl; export(net, a.out, sscale, cscale, {'kind': 'bury', 'val_loss': vl, 'val_top1': vh, 'epoch': ep})
    torch.save({'net': net.state_dict(), 'opt': opt.state_dict(), 'sched': sched.state_dict(), 'ep': ep + 1, 'best': best}, ck)
print('best val loss', best)
