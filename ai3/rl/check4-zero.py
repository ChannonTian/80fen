"""ai3/rl/check4-zero.py —— 2b 自检 (b):BEL=0 时 rlcore4 与 rlcore3 逐位相同。
  python ai3/rl/check4-zero.py [--src ai3/out/rl3/traj] [--nfiles 3] [--work <临时目录>]
做法:同一份轨迹(rl3 末尾剩下的 traj3 文件)、同一初值(c0773 + rl3 的评论家初始化路径)、CPU float32、同样线程数,
  各跑 1 轮 PPO(rlcore3 ppo / rlcore4 ppo --bel 0,子进程里用 runpy 跑原脚本,只把 mps 关掉);
  逐个小批量记下:反传的总损失(float32 位模式)、clip 之前所有梯度的 sha1(演员 / 评论家各一次);跑完比较 state.pt 里所有张量(演员 / 评论家 / Adam 状态)。
  另核对 belief4.fwd_ctx 与 CandNet.forward 在一批真实局面上逐位相同(λ>0 时用的前向)。"""
import argparse, glob, hashlib, json, os, runpy, shutil, subprocess, sys
HERE = os.path.dirname(os.path.abspath(__file__)); REPO = os.path.abspath(os.path.join(HERE, '..', '..'))

def child(which, root, out):
    import torch, numpy as np
    torch.backends.mps.is_available = lambda: False          # 两边都在 CPU 上跑(mps 不保证逐位可复现)
    torch.set_num_threads(3)
    rec = {'loss': [], 'grad': []}
    ob = torch.Tensor.backward
    def bw(self, *x, **k):
        rec['loss'].append(self.detach().cpu().float().numpy().tobytes().hex()); return ob(self, *x, **k)
    torch.Tensor.backward = bw
    oc = torch.nn.utils.clip_grad_norm_
    def cg(params, max_norm, *x, **k):
        params = list(params); h = hashlib.sha1()
        for p in params:
            if p.grad is not None: h.update(p.grad.detach().cpu().numpy().tobytes())
        rec['grad'].append(h.hexdigest()); return oc(params, max_norm, *x, **k)
    torch.nn.utils.clip_grad_norm_ = cg
    script = os.path.join(HERE, 'rlcore3.py' if which == '3' else 'rlcore4.py')
    args = ['ppo', '--root', root, '--init', 'ai3/out/rl3/ckpt/c0773', '--critic', 'ai3/out/rl3/critic0', '--play_critic', 'ai3/out/rl/state.pt',
            '--gpi', '1', '--iters_per_run', '1', '--curve_every', '1000000000', '--pool_every', '0']
    if which == '4': args += ['--bel', '0']
    sys.argv = [script] + args
    runpy.run_path(script, run_name='__main__')
    S = torch.load(os.path.join(root, 'state.pt'), map_location='cpu', weights_only=False)
    def walk(x, pre, d):
        if isinstance(x, torch.Tensor): d[pre] = hashlib.sha1(x.detach().cpu().numpy().tobytes()).hexdigest()
        elif isinstance(x, dict):
            for k, v in x.items(): walk(v, f'{pre}/{k}', d)
        elif isinstance(x, (list, tuple)):
            for i, v in enumerate(x): walk(v, f'{pre}/{i}', d)
        elif isinstance(x, (int, float, str)) or x is None: d[pre] = repr(x)
    hs = {}
    for k in ('actor', 'critic', 'opt_a', 'opt_c', 'it', 'games', 'ver'): walk(S[k], k, hs)
    rec['state'] = hs
    json.dump(rec, open(out, 'w'))

def fwd_check(nfiles_src):
    import torch, numpy as np
    sys.path.insert(0, HERE); sys.path.insert(0, os.path.join(HERE, '..'))
    torch.backends.mps.is_available = lambda: False
    import rlcore4 as R4, belief4 as B4
    f = sorted(glob.glob(os.path.join(nfiles_src, 't_*.bin')))[0]; D = R4.concat3([R4.read_traj3(f)])['play']
    net, man = R4.load_net('ai3/out/rl3/ckpt/c0773/play', torch.device('cpu')); ss, cs = R4.scales(man, 'play')
    d = R4.Dev(D, ss.cpu(), cs.cpu()); b = np.arange(min(2000, d.n)); x, o, c, mask, bt = d.actor_in(b)
    with torch.no_grad(): s1 = net(x, c); s2, ctx = B4.fwd_ctx(net, x, c)
    return bool(torch.equal(s1, s2)), int(len(b))

if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('--child', default=''); ap.add_argument('--root', default=''); ap.add_argument('--out', default='')
    ap.add_argument('--src', default='ai3/out/rl3/traj'); ap.add_argument('--nfiles', type=int, default=3); ap.add_argument('--work', default='ai3/out/rl4-check/zero')
    a = ap.parse_args(); os.chdir(REPO)
    if a.child: child(a.child, a.root, a.out); sys.exit(0)
    src = sorted(glob.glob(os.path.join(a.src, 't_*_a*.bin')))[:a.nfiles]
    res = {}
    for w in ('3', '4'):
        root = os.path.join(a.work, f'r{w}')
        if os.path.exists(root): shutil.rmtree(root)
        os.makedirs(os.path.join(root, 'traj'))
        for f in src: shutil.copy(f, os.path.join(root, 'traj'))
        out = os.path.join(a.work, f'rec{w}.json')
        r = subprocess.run([sys.executable, __file__, '--child', w, '--root', root, '--out', out], capture_output=True, text=True)
        if r.returncode: print(r.stdout[-3000:], r.stderr[-3000:]); sys.exit(1)
        res[w] = json.load(open(out)); print(f'rlcore{w}:', r.stdout.strip().splitlines()[-2][:300])
    A, B = res['3'], res['4']
    nl = len(A['loss']); ng = len(A['grad']); ns = len(A['state'])
    eq_l = A['loss'] == B['loss']; eq_g = A['grad'] == B['grad']; eq_s = A['state'] == B['state']
    print(f"文件 {len(src)} 个;反传 {nl} 次(rlcore4 {len(B['loss'])}):总损失逐位相同 {eq_l};clip 前梯度 sha1 {ng} 组逐位相同 {eq_g};state.pt 张量 / 计数 {ns} 项逐位相同 {eq_s}")
    if not eq_s: print('不同的项:', [k for k in A['state'] if A['state'][k] != B['state'].get(k)][:20])
    ok_f, nb = fwd_check(a.src)
    print(f'belief4.fwd_ctx 与 CandNet.forward 在 {nb} 个真实局面上逐位相同:{ok_f}')
    print('BEL=0 零点', '通过' if (eq_l and eq_g and eq_s and ok_f and nl > 0) else '未通过')
