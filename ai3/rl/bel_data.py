"""ai3/rl/bel_data.py —— 读 ai3/rl/bel-gen.js 写的 g*.bin(格式见 bel-gen.js 头注释)。"""
import json, struct, glob, numpy as np

def read_chunk(path):
    b = open(path, 'rb').read()
    hl = struct.unpack('<I', b[:4])[0]; h = json.loads(b[4:4 + hl]); off = (4 + hl + 7) & ~7
    ng, np_, SD, TB = h['ng'], h['np'], h['SD'], h['TOKB']
    out = {'h': h}
    def take(name, dtype, n, shape):
        nonlocal off
        a = np.frombuffer(b, dtype=dtype, count=n, offset=off).reshape(shape); out[name] = a
        off += (a.nbytes + 7) & ~7
    take('gseed', np.int32, ng, (ng,)); take('tn', np.uint8, ng, (ng,))
    take('tmeta', np.uint8, ng * 100 * TB, (ng, 100, TB)); take('tcards', np.uint8, ng * 100, (ng, 100))
    take('pg', np.uint16, np_, (np_,)); take('pme', np.uint8, np_, (np_,)); take('pnt', np.uint8, np_, (np_,)); take('php', np.uint8, np_, (np_,))
    take('stat', np.uint8, np_ * SD, (np_, SD)); take('mask', np.uint8, np_ * 216, (np_, 216)); take('label', np.uint8, np_ * 216, (np_, 216))
    return out

def dense_tokens(meta, cards):
    """meta (G,100,TB) cards (G,100) -> 每手牌的牌槽计数 (G,100,54) uint8(每局 100 张牌按手牌顺序拼接,NC 字节给每手张数)"""
    G = meta.shape[0]; nc = meta[:, :, 15].astype(np.int64)
    off = np.cumsum(nc, 1) - nc                                   # 每手牌在 cards 里的起点
    out = np.zeros((G, 100, 54), np.uint8)
    for k in range(25):                                           # 一手牌最多 25 张
        m = nc > k
        gi, ti = np.nonzero(m)
        out[gi, ti, cards[gi, off[gi, ti] + k]] += 1
    return out

def load_all(pattern):
    """读全部 chunk,合并;局号 = chunk 内局序 + 偏移。返回 dict:meta(G,100,TB) tcnt(G,100,54) tn(G,) gseed + 局面各数组(pg 改为全局局号)"""
    fs = sorted(glob.glob(pattern)) if isinstance(pattern, str) else list(pattern); parts = []; go = 0
    for f in fs:
        c = read_chunk(f); c['pg'] = c['pg'].astype(np.int64) + go; go += c['h']['ng']; parts.append(c)
    cat = lambda k: np.concatenate([p[k] for p in parts])
    d = {k: cat(k) for k in ['gseed', 'tn', 'tmeta', 'pg', 'pme', 'pnt', 'php', 'stat', 'mask', 'label']}
    d['tcards'] = cat('tcards'); d['files'] = fs
    return d
