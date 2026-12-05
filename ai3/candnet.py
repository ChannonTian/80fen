"""ai3/candnet.py —— 扣底 / 亮主网络共用:「局面 + 一组候选 → 每个候选的分」。
结构(同 ai3/net.js、cand-net.js):ctx=ReLU(e2·ReLU(e1·x));每个候选 h=ReLU(wa·ctx+wb·c);h=ReLU(c2·h);o(h)(nout 个输出)。
export() 写 manifest.json + weights.f32(张量顺序 / 名字同 train.py,多了 nout / sscale / cscale),JS 端 ai3/cand-net.js 读。"""
import json, os
import numpy as np, torch, torch.nn as nn, torch.nn.functional as Fn

class CandNet(nn.Module):
    def __init__(s, SD, CD, h1, h2, nout=1):
        super().__init__()
        s.SD, s.CD, s.h1, s.h2, s.nout = SD, CD, h1, h2, nout
        s.e1 = nn.Linear(SD, h1); s.e2 = nn.Linear(h1, h1)
        s.wa = nn.Linear(h1, h2); s.wb = nn.Linear(CD, h2, bias=False)
        s.c2 = nn.Linear(h2, h2); s.o = nn.Linear(h2, nout)
    def forward(s, x, c):            # x (B,SD) 已乘 scale;c (B,C,CD) 已乘 scale → (B,C,nout)
        ctx = Fn.relu(s.e2(Fn.relu(s.e1(x))))
        h = Fn.relu(s.wa(ctx)[:, None, :] + s.wb(c))
        h = Fn.relu(s.c2(h))
        return s.o(h)

def export(net, out, sscale, cscale, extra=None):
    os.makedirs(out, exist_ok=True)
    tens = []; off = 0; chunks = []
    for name, p in net.state_dict().items():
        a = p.detach().cpu().numpy().astype(np.float32)
        tens.append({'name': name, 'shape': list(a.shape), 'offset': off, 'n': int(a.size)}); off += a.size; chunks.append(a.reshape(-1))
    man = {'SD': net.SD, 'CD': net.CD, 'h1': net.h1, 'h2': net.h2, 'nout': net.nout,
           'sscale': [float(x) for x in sscale], 'cscale': [float(x) for x in cscale], 'tensors': tens}
    if extra: man.update(extra)
    np.concatenate(chunks).tofile(os.path.join(out, 'weights.f32'))
    json.dump(man, open(os.path.join(out, 'manifest.json'), 'w'), indent=1)

def load(dir, dev='cpu'):
    man = json.load(open(os.path.join(dir, 'manifest.json')))
    net = CandNet(man['SD'], man['CD'], man['h1'], man['h2'], man.get('nout', 1))
    raw = np.fromfile(os.path.join(dir, 'weights.f32'), dtype=np.float32)
    net.load_state_dict({t['name']: torch.from_numpy(raw[t['offset']:t['offset'] + t['n']].reshape(t['shape']).copy()) for t in man['tensors']})
    return net.to(dev), man
