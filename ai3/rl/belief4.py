"""ai3/rl/belief4.py —— 2b「教打牌网络读牌」共用:读牌头(belief head)、公开信息先验、读牌指标。rlcore4.py / probe-belief4.py 都用。
标签 = 打牌全知向量 O(feat.js omniFeat,216 = 下家 / 对家 / 上家 手牌 54 + 底 54,规范牌槽,每格 0/1/2 张),每格 3 类(0/1/2 张)。
读牌头 = Linear(h1→256) → ReLU → Linear(256→4·54·3),接在打牌网络的 ctx(= ReLU(e2·ReLU(e1·x)))上;不进导出,不影响策略前向。

公开信息先验(只用演员特征 S,也就是该座位能看到的东西):
  每种牌「没见过的张数」U(S 的 unseen 段;庄家的底已扣掉)要分到 4 个位置:下家 / 对家 / 上家 / 底(庄家自己看底 → 底不是位置)。
  位置容量 = 该家剩余手牌数(25 − 已出完的墩里出的 − 本墩已出的)、底 8 张;某家已暴露断门(S 的 void 段,有效花色,主 = 4)→ 该家不可能有这门的牌。
  在「可能」格子上做 Sinkhorn(行和 = U、列和 = 容量)得到每张牌在每个位置的期望张数 E,每张的概率 p = E/U,
  两张同种牌当独立:P(0/1/2) = (1−p)² / 2p(1−p) / p²(U=1 时 1−p / p / 0)。已知的格子(U=0,或庄家看底)概率 1。
  不用的公开信息:出牌结构推断(没跟对子 → 这门没对子)、甩牌失败暴露的牌、亮主亮过的牌。"""
import numpy as np, torch, torch.nn as nn, torch.nn.functional as Fn

O_HAND, O_PLAYED, O_TRICK, O_UNSEEN, O_KITTY, O_VOID, O_SC = 0, 54, 270, 432, 486, 540, 614
NLOC, NK, NCL = 4, 54, 3
LOCS = ['next', 'partner', 'prev', 'kitty']
PHASES = ['>18', '7-18', '<=6']

class BeliefHead(nn.Module):
    def __init__(s, h1=1024, hb=256):
        super().__init__()
        s.l1 = nn.Linear(h1, hb); s.l2 = nn.Linear(hb, NLOC * NK * NCL)
    def forward(s, ctx):            # (B,h1) → (B, 216, 3) logits
        return s.l2(Fn.relu(s.l1(ctx))).view(-1, NLOC * NK, NCL)

def trunk(net, x):
    """打牌网络的 ctx(与 CandNet.forward 前两层同一组运算)。"""
    return Fn.relu(net.e2(Fn.relu(net.e1(x))))
def fwd_ctx(net, x, c):
    """= CandNet.forward(x,c),另返回 ctx。运算顺序与 candnet.py 完全一致(结果逐位相同)。"""
    ctx = Fn.relu(net.e2(Fn.relu(net.e1(x))))
    h = Fn.relu(net.wa(ctx)[:, None, :] + net.wb(c))
    h = Fn.relu(net.c2(h))
    return net.o(h), ctx

def bel_ce(logits, O):
    """每格交叉熵(nats)的均值:logits (B,216,3);O (B,216) uint8/long 计数。"""
    return Fn.cross_entropy(logits.reshape(-1, NCL), O.reshape(-1).long())

# ---------------- 公开信息:从 S 读 ----------------
def eff_suit_tab(notrump):
    """(N,54) 每个规范牌槽的有效花色(void 段的下标:0..3 规范花色,4 = 主)。有主时规范花色 0 = 主花色。"""
    base = np.zeros(54, np.int64); base[:48] = np.arange(48) // 12; base[48:] = 4
    t = np.tile(base, (len(notrump), 1))
    t[~notrump, :12] = 4
    return t
def public_info(S):
    """S (N,656) uint8 → dict:U (N,54) 没见过的张数、cap (N,4) 位置容量、elig (N,4,54) 可能格子、isDecl、hn(自己手牌数)、kit(庄家看到的底)。"""
    S = np.asarray(S); N = len(S)
    U = S[:, O_UNSEEN:O_UNSEEN + 54].astype(np.int64)
    isDecl = S[:, O_SC + 1] == 250; notrump = S[:, O_SC] == 250
    cap = np.zeros((N, NLOC), np.int64)
    for r in (1, 2, 3):
        pl = S[:, O_PLAYED + r * 54:O_PLAYED + r * 54 + 54].astype(np.int64).sum(1)
        tr = S[:, O_TRICK + (r - 1) * 54:O_TRICK + (r - 1) * 54 + 54].astype(np.int64).sum(1)
        cap[:, r - 1] = 25 - pl - tr
    cap[:, 3] = np.where(isDecl, 0, 8)
    es = eff_suit_tab(notrump)
    elig = np.zeros((N, NLOC, 54), bool)
    for r in (1, 2, 3):
        vd = S[:, O_VOID + r * 5:O_VOID + r * 5 + 5] > 0             # (N,5)
        elig[:, r - 1, :] = ~np.take_along_axis(vd, es, 1) & (cap[:, r - 1:r] > 0)
    elig[:, 3, :] = ~isDecl[:, None]
    hn = S[:, O_HAND:O_HAND + 54].astype(np.int64).sum(1)
    kit = S[:, O_KITTY:O_KITTY + 54].astype(np.int64)
    return {'U': U, 'cap': cap, 'elig': elig, 'isDecl': isDecl, 'hn': hn, 'kit': kit}

def hidden_mask(pi):
    """(N,216) bool:该座位看不到、且这种牌还有没见过的(U≥1)的格子 —— 读牌指标只在这些格子上算。"""
    N = len(pi['U']); m = np.zeros((N, NLOC, 54), bool)
    m[:, :3, :] = pi['U'][:, None, :] > 0
    m[:, 3, :] = (pi['U'] > 0) & ~pi['isDecl'][:, None]
    return m.reshape(N, NLOC * 54)

def phase_of(hn):
    return np.where(hn > 18, 0, np.where(hn >= 7, 1, 2))

def prior_probs(S, iters=60):
    """公开信息先验 → (N,216,3) 概率(float64),顺序同标签。"""
    pi = public_info(S); U = pi['U'].astype(np.float64); cap = pi['cap'].astype(np.float64); el = pi['elig']
    E = el * U[:, None, :] * np.maximum(cap, 0)[:, :, None]
    for _ in range(iters):
        cs = E.sum(2); E *= np.where(cs > 0, cap / np.maximum(cs, 1e-12), 0)[:, :, None]
        rs = E.sum(1); E *= np.where(rs > 0, U / np.maximum(rs, 1e-12), 0)[:, None, :]
    p = np.clip(np.where(U[:, None, :] > 0, E / np.maximum(U[:, None, :], 1e-12), 0), 0, 1)   # 每张在该位置的概率
    P = np.zeros(E.shape + (3,))
    u1 = (U == 1)[:, None, :]; u2 = (U == 2)[:, None, :]
    P[..., 0] = np.where(u2, (1 - p) ** 2, np.where(u1, 1 - p, 1.0))
    P[..., 1] = np.where(u2, 2 * p * (1 - p), np.where(u1, p, 0.0))
    P[..., 2] = np.where(u2, p * p, 0.0)
    # 庄家看底:底是已知的
    kd = pi['isDecl']
    if kd.any():
        kt = pi['kit'][kd]; Pk = np.zeros(kt.shape + (3,)); np.put_along_axis(Pk, kt[..., None], 1.0, -1); P[kd, 3] = Pk
    N = len(U)
    return P.reshape(N, NLOC * 54, 3), pi

def metrics(logp, O, S=None, pi=None):
    """logp:(N,216,3) 对数概率(numpy);O:(N,216) 计数。返回 {ce, acc, ce_all, acc_all, by_phase{...}, by_loc{...}, by_phase_loc{...}}(ce / acc 都在 hidden 格子上)。"""
    if pi is None: pi = public_info(S)
    lab = np.asarray(O).astype(np.int64); N = len(lab)
    ce = -np.take_along_axis(logp, lab[..., None], 2)[..., 0]             # (N,216)
    ok = (logp.argmax(2) == lab)
    hm = hidden_mask(pi); ph = phase_of(pi['hn'])
    def agg(m):
        n = int(m.sum()); return {'n': n, 'ce': float(ce[m].mean()) if n else float('nan'), 'acc': float(ok[m].mean()) if n else float('nan')}
    out = agg(hm); out['ce_all'] = float(ce.mean()); out['acc_all'] = float(ok.mean())
    locm = np.zeros((N, NLOC, 54), bool)
    out['by_phase'] = {PHASES[k]: agg(hm & (ph == k)[:, None]) for k in range(3)}
    out['by_loc'] = {}
    for li, nm in enumerate(LOCS):
        locm[:] = False; locm[:, li, :] = True; out['by_loc'][nm] = agg(hm & locm.reshape(N, -1))
    out['by_phase_loc'] = {}
    for k in range(3):
        for li, nm in enumerate(LOCS):
            locm[:] = False; locm[:, li, :] = True; out['by_phase_loc'][f'{PHASES[k]}|{nm}'] = agg(hm & locm.reshape(N, -1) & (ph == k)[:, None])
    return out

def logp_from_probs(P, eps=1e-6):
    P = np.clip(P, eps, 1.0); return np.log(P / P.sum(2, keepdims=True))
