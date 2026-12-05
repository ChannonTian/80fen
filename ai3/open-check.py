"""ai3/open-check.py —— 扣底 / 亮主网络自检(PyTorch 一侧):读 open-check.js dump 出的 JSON,用 PyTorch(float32 与 float64 各一份)重算分数和对数概率,比相对误差。
  ai3/.venv/bin/python ai3/open-check.py <网络目录> <dump.json>
相对误差 = max|JS − PyTorch| / max(max|PyTorch|, 1)(分数),对数概率同口径;逐步 / 逐样本都比。"""
import json, sys, os
import numpy as np, torch
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from candnet import load
net, man = load(sys.argv[1]); d = json.load(open(sys.argv[2]))
ss = torch.tensor(man['sscale']); cs = torch.tensor(man['cscale'])
net64, _ = load(sys.argv[1]); net64 = net64.double()
errs, lerrs, merrs = [], [], []
scale = 1e-9
for r in d['res']:
    lp_sum = 0.0
    for st in r['steps']:
        nc = st['nc']
        S = torch.tensor(st['S'], dtype=torch.float32)[None]; C = torch.tensor(st['C'], dtype=torch.float32).reshape(1, nc, -1)
        if d['kind'] == 'bury':
            # JS 候选行是完整 69 维(牌槽 one-hot + 稠密),与训练时 expand 出来的一致
            pass
        with torch.no_grad():
            o = net(S * ss, C * cs)[0]            # (nc,nout)
            o64 = net64((S * ss).double(), (C * cs).double())[0]
        sc = o[:, 0].numpy(); sc64 = o64[:, 0].numpy(); js = np.array(st['scores'])
        scale = max(scale, np.abs(sc64).max(), 1.0)
        errs.append(np.abs(js - sc64).max())
        lp = float(sc64[st['chosen']] - np.log(np.exp(sc64 - sc64.max()).sum()) - sc64.max())
        lerrs.append(abs(lp - st['logp'])); lp_sum += lp
        if 'margin' in st: merrs.append(np.abs(np.array(st['margin']) - o64[:, 1].numpy()).max())
    if d['kind'] == 'bury': lerrs.append(abs(lp_sum - r['logp']))
    if r['sample'] and d['kind'] == 'bid': pass
errs = np.array(errs)
print(f"{d['kind']}: 样本 {d['n']}(argmax + 采样各半),步 {len(errs)}")
print(f"  分数:绝对误差 max {errs.max():.3e},相对(÷max(|分|max,1)={scale:.2f})max {errs.max()/scale:.3e}  均值 {errs.mean():.3e}")
print(f"  对数概率(JS 记录的采样 / argmax 动作 vs PyTorch float64 重算):绝对误差 max {max(lerrs):.3e}")
if merrs: print(f"  边际头:绝对误差 max {max(merrs):.3e}")
ok = errs.max() / scale <= 1e-5 and max(lerrs) <= 1e-4
print('通过' if ok else '未通过(相对误差 > 1e-5 或 logp 差 > 1e-4)')
