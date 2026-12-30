/* ai3/rl/distill-gen.js —— 「收官搜索练回打牌网络」的数据:手里 ≤ N 张的每个决策点,前 K 个候选各自打到底的本队效用。
 *   node ai3/rl/distill-gen.js --seed0=610000000 --n=500 --out=ai3/out/distill/train [--teach=1 --bel=ai3/out/bel2/bel-v2.json]
 * 标签 u[c] = 候选 c 在【发牌时真实的四家牌 + 真底牌】上打下去、四家都 c0807 argmax 打完的 L.utility(同 eval-egsearch --W=0 的推演)。
 *   网络的输入仍只有自己看得见的牌。真实牌面本身就是「按这局打法、看见这些公开信息」的后验里抽的一个样本,所以 u 对信息集上的真值是无偏的(单个点噪声大,靠很多点平均),
 *   不经过读牌网络(没有猜牌的偏差),每个候选只推演 1 次,而抽 16 个世界要 16 次 —— 同样的机器时间能做多得多的局面。
 *   注意不能拿 u 的最大值当「正确答案」去学(那是在学偷看),训练用期望:max Σπ(c)·u(c),见 distill-train.py。
 * 每局按种子定一类:0 c0807 自对弈 argmax 50% | 1 c0807 自对弈按策略采样 25% | 2 c0807 对 c0773 argmax 25%(只记 c0807 两个座位)。真实开局。
 * --teach=1(留出集):同一点上再跑一遍现测试版的收官搜索(bn、16 个世界、前 4 个候选、z 1、钉亮主),记它选了哪个 —— 用同一把尺子(真实牌面上的 u)量老师值多少。
 * 文件 d<seed0>.bin:定长记录(见 REC),先 .tmp 再改名;已有就跳过(续跑)。同名 .json:条数、耗时、top-K 以外的概率。 */
'use strict';
const fs=require('fs'), path=require('path');
const X=require('./lib3.js'), {L,K,F}=X, Prior=require('../prior.js'), BS=require('../bury-search.js');
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const S0=+arg('seed0','610000000'), N=+arg('n','500'), OUT=arg('out','ai3/out/distill/train'), EGN=+arg('N','12'), KC=+arg('K','4'), TEACH=arg('teach','0')==='1', CHECK=arg('check','0')==='1';
const NEW=arg('new','ai3/out/rl4p/ckpt/c0807'), OLD=arg('old','ai3/out/rl3/ckpt/c0773');
fs.mkdirSync(OUT,{recursive:true});
const file=path.join(OUT,`d${S0}.bin`);
if(fs.existsSync(file)){ console.log('skip '+file); process.exit(0); }
const E=require('../../ai2/sim.js').loadEngine();
const pn=X.loadTriple(path.resolve(NEW),E,'new'), po=X.loadTriple(path.resolve(OLD),E,'old');
const dn=X.mkDecider(E,pn,false), dO=X.mkDecider(E,po,false);
const rp=L.mkPolicy(path.resolve(path.join(NEW,'play')),'roll');
const KODDS=JSON.parse(fs.readFileSync(path.join(__dirname,'..','kitty-odds.json'),'utf8')).odds;
const BEL=TEACH?require('../bel-net.js').load(path.resolve(arg('bel','ai3/out/bel2/bel-v2.json'))):null;
const PS=require('../eg-pimc.js').create({L,K,roll:rp,buryNet:pn.bury.net,W:16,z:1,kodds:KODDS,bel:BEL}), VOPT=TEACH?PS.parse('bn'):null;
const pinsOf=op=>BS.pinsFromLog({declLog:op.declLog,dealerKnown:op.dealerKnown,levels:op.M.levels,dealer:op.M.dealer,declSeat:-1});

/* REC:seed i32 | nc u8(候选总数,封顶 255)hn u8 seat u8 lead u8 | kind u8 teach i8(没跑 = −1)m u8(记了几个候选)0 | sc f32[K] u f32[K] | S u8[SD+PD] | C u8[K×CD],补齐到 4 */
const SDP=F.SD+Prior.PD, HB=12, RB=(HB+8*KC+SDP+KC*F.CD+3)&~3;
let cap=1<<13, B=Buffer.alloc(cap*RB), nr=0;
const ST=K.newState(), CB=new Uint8Array(64);
let ngame=0, tail=0, ntail=0, tRoll=0, bad=0;
const t0=Date.now();
for(let g=0;g<N;g++){
  const seed=S0+g, r=K.makeRng(seed*53+19), u0=r(), kind=u0<0.5?0:u0<0.75?1:2, nt=r()<0.5?0:1;
  const op=X.openGame(E,seed,kind===2?{learn:[nt===0,nt===1],learnDec:dn,oppDec:dO,rb:'mix'}:{learn:[true,true],learnDec:dn,oppDec:dn,rb:'mix'});
  const pins=TEACH?pinsOf(op):null, st=ST; K.reset(st,op.hT,op.kT,op.ts,op.level,op.declSeat);
  const mine=s=>kind!==2||(s&1)===nt;
  pn.play.rng=K.makeRng(seed*31+1016); po.play.rng=K.makeRng(seed*31+2025);
  const first=nr, ov0=pn.play.stat.over; let dec=0;
  while(!K.done(st)){
    const seat=st.cur, pol=mine(seat)?pn.play:po.play;
    const n=L.evalPolicy(pol,st);
    let i=0; if(n>1) i=kind===1?L.sample(pol.sc,n,r()):L.argmax(pol.sc,n);
    { const p=K.pos[i], ln=pol.buf[p]; CB.set(pol.buf.subarray(p,p+1+ln)); }            // 先拷出这一手:推演会改 K.pos
    if(n>1&&mine(seat)&&st.hn[seat]<=EGN){
      const ord=[]; for(let j=0;j<n;j++) ord.push(j);
      ord.sort((a,b)=>pol.sc[b]-pol.sc[a]||a-b);
      const m=Math.min(KC,n);
      if(n>KC){ let z=0, zt=0; for(let j=0;j<n;j++){ const e=Math.exp(pol.sc[ord[j]]-pol.sc[ord[0]]); z+=e; if(j>=KC) zt+=e; } tail+=zt/z; ntail++; }
      if(nr>=cap){ cap*=2; const b=Buffer.alloc(cap*RB); B.copy(b,0,0,nr*RB); B=b; }
      const o=nr*RB, Sx=B.subarray(o+HB+8*KC,o+HB+8*KC+SDP);
      Sx.set(pol.S.subarray(0,SDP));
      for(let j=0;j<m;j++){ B.set(pol.C.subarray(ord[j]*F.CD,ord[j]*F.CD+F.CD),o+HB+8*KC+SDP+j*F.CD); B.writeFloatLE(pol.sc[ord[j]],o+HB+4*j); }
      const cands=ord.slice(0,m).map(j=>{ const p=K.pos[j], ln=pol.buf[p]; return pol.buf.slice(p,p+1+ln); });
      const rs=seed*7919+(dec++)*131, tq=process.hrtime.bigint(), us=cands.map(c=>PS.rollout(st,c,seat,rs));
      tRoll+=Number(process.hrtime.bigint()-tq)/1e6;
      for(let j=0;j<KC;j++) B.writeFloatLE(j<m?us[j]:0,o+HB+4*KC+4*j);
      let te=-1; if(TEACH) te=PS.choose(st,seat,cands.slice(0,4),pins,VOPT,rs,null,null).b;
      B.writeInt32LE(seed,o); B[o+4]=Math.min(255,n); B[o+5]=st.hn[seat]; B[o+6]=seat; B[o+7]=st.nPlays===0?1:0;
      B[o+8]=kind; B.writeInt8(te,o+9); B[o+10]=m; B[o+11]=0; nr++;
    }
    if(st.nPlays===0) K.playLead(st,CB,0); else K.playFollow(st,CB,0);
  }
  ngame++;
  if(CHECK&&kind===0&&pn.play.stat.over===ov0){                                   // 自检:自对弈 argmax 局里,首选推演到底的结果 = 这局真打出来的结果(首选就是真打的那手,推演策略也是 c0807);候选太多要随机删减的局(over)两边骰子不同,不比
    const sc=K.score(st), dt=st.declarer&1;
    for(let q=first;q<nr;q++){ const o=q*RB, t=B[o+6]&1, u=L.utility({total:sc.total,defendersWin:sc.defendersWin,ups:sc.ups},t,dt); if(Math.abs(u-B.readFloatLE(o+HB+4*KC))>1e-5) bad++; }
  }
}
fs.writeFileSync(file+'.tmp',B.subarray(0,nr*RB));
const info={seed0:S0,games:ngame,n:nr,RB,KC,SDP,CD:F.CD,HB,N:EGN,teach:TEACH,tail:+(tail/Math.max(1,nr)).toFixed(6),tailShare:+(ntail/Math.max(1,nr)).toFixed(3),sec:Math.round((Date.now()-t0)/1000),rollMs:+(tRoll/Math.max(1,nr)).toFixed(1)};
if(CHECK) info.checkBad=bad;
fs.writeFileSync(file.replace(/\.bin$/,'.json'),JSON.stringify(info));
fs.renameSync(file+'.tmp',file);
console.log(JSON.stringify(info));
