/* ai3/eg-pimc.js —— 收官真搜索的选牌(eval-egsearch / eval-guess 共用;以后搬进浏览器也从这里搬)。
 *   const P=require('./eg-pimc.js').create({L,K,roll:<打牌网络>,buryNet:<扣底网络>,W:16,z:1,kodds:<ai3/kitty-odds.json 的 odds>});
 *   const opt=P.parse('npkw-P1');                 // 猜牌办法,见 parse
 *   const {b,gain}=P.choose(st,seat,cands,pins,opt,rs,stat,onWorld);   // cands:候选(各自 [len,牌…]),第 0 个 = 网络首选
 * 选法:抽 W 个世界(别家手牌 + 不是庄家时的底),每个候选在每个世界上用推演网络 argmax 打完,算本队效用 L.utility;
 *   候选 c 对首选的配对差均值 > z × 标准误且 > 0 才改判,取均值最大的。
 *   带似然(-P / -B)时先抽 M 个世界,按「像不像」加权,系统重抽 W 个(重复的世界只推演一次,按次数加权;标准误按有效样本数)。
 * stat(可选):ess(有效样本数 / M 之和)。onWorld(W,次数)(可选):每个用到的世界回调一次(量猜牌准头用)。noRoll:只抽世界不推演(只量准头)。 */
'use strict';
function create(o){
  const {L,K}=o, NW=o.W||16, Z=o.z===undefined?1:o.z;
  const WS=require('./eg-worlds.js').create(), LK=require('./eg-lik.js').create(L,K,o.roll,o.buryNet);
  const RST=K.newState(), WP=[], LW=new Float64Array(256), MU=new Int32Array(256);
  const P={WS,LK,lastPts:0,lastLv:0};
  /* 候选 cand 打下去,四家都 argmax 打完;返回本队效用,P.lastPts = 本队得分,P.lastLv = 净升级 */
  P.rollout=function(st,cand,seat,rseed){
    K.copy(RST,st); o.roll.rng=K.makeRng(rseed);
    if(RST.nPlays===0) K.playLead(RST,cand,0); else K.playFollow(RST,cand,0);
    while(!K.done(RST)){
      const n=L.evalPolicy(o.roll,RST), i=n>1?L.argmax(o.roll.sc,n):0, p=K.pos[i];
      if(RST.nPlays===0) K.playLead(RST,o.roll.buf,p); else K.playFollow(RST,o.roll.buf,p);
    }
    const sc=K.score(RST), team=seat&1, declTeam=RST.declarer&1, me=team===declTeam;
    P.lastPts=me?200-sc.total:sc.total;
    const defUp=sc.defendersWin?1+sc.ups:0, decUp=sc.defendersWin?0:sc.ups;
    P.lastLv=(me?decUp:defUp)-(me?defUp:decUp);
    return L.utility({total:sc.total,defendersWin:sc.defendersWin,ups:sc.ups},team,declTeam);
  };
  /* 猜牌办法 = 底子[-P β][-B β][-M m][-H h]:底子 base(均匀)/ np(+「没对子」)/ kw(+扣底几率比)/ npkw(两样);
   *   -P 按别家出牌在打牌网络下的似然加权(指数 β),-B 按底牌在扣底网络下的似然加权(有 kw 时除掉 kw 的偏置),
   *   -M 先抽 m 个世界(默认 4W),-H 只算出牌时手里 ≤ h 张的那些出牌(默认全算);
   *   bn = nopair + 读牌网络(create 的 o.bel,ai3/bel-net.js)出的每张牌落点概率;-T τ = 网络 logits 的温度(默认 1,>1 更分散)。
   *   -L f 只给量尺子用:偷看,把 f 比例的没见过的牌钉到真实位置 */
  P.parse=function(v){
    const a=v.split('-'), base={base:{},np:{nopair:true},kw:{kodds:o.kodds},npkw:{nopair:true,kodds:o.kodds},bn:{nopair:true,bel:true}}[a[0]];
    if(!base) throw new Error('未知猜牌办法 '+v);
    const r=Object.assign({},base);
    if(r.kodds===undefined&&(a[0]==='kw'||a[0]==='npkw')) throw new Error('kw 要 kodds');
    if(r.bel&&!o.bel) throw new Error('bn 要读牌网络(create 的 o.bel)');
    for(const x of a.slice(1)){ const k=x[0], val=+x.slice(1);
      if(k==='P') r.P=val; else if(k==='B') r.B=val; else if(k==='L') r.leak=val; else if(k==='M') r.M=val; else if(k==='H') r.H=val; else if(k==='T') r.T=val; else throw new Error('未知后缀 '+x); }
    if((r.P||r.B)&&!r.M) r.M=4*NW;
    if(r.H===undefined) r.H=99;
    return r;
  };
  P.choose=function(st,seat,cands,pins,opt,rs,stat,onWorld,noRoll){
    let po=opt.leak?Object.assign({},opt,{leakSeed:rs}):opt;
    if(opt.bel===true) po=Object.assign({},po,{bel:(s2,m2,p2,W2)=>o.bel.probs(s2,m2,p2,W2,opt.T||1)});
    WS.prep(st,seat,pins,po);
    const wr=K.makeRng((rs*2654435761)>>>0), M=opt.M||NW;
    while(WP.length<M) WP.push(K.newState());
    for(let m=0;m<M;m++) WS.sample(st,wr,WP[m]);
    if(opt.M){
      let mx=-Infinity;
      for(let m=0;m<M;m++){ let lw=0;
        if(opt.P) lw+=opt.P*LK.play(WP[m],seat,opt.H);
        if(opt.B&&WS.hasKit){ lw+=opt.B*LK.bury(WP[m]); if(WS.kw) for(let t=0;t<54;t++) for(let k=0;k<WP[m].kitty[t];k++) lw-=Math.log(WS.kw[t]); }
        LW[m]=lw; if(lw>mx) mx=lw; }
      let z=0, z2=0; for(let m=0;m<M;m++){ LW[m]=Math.exp(LW[m]-mx); z+=LW[m]; z2+=LW[m]*LW[m]; }
      if(stat) stat.ess=(stat.ess||0)+z*z/z2/M;
      MU.fill(0,0,M); const u0=wr()/NW; let c=0, m=0;
      for(let k=0;k<NW;k++){ const x=(u0+k/NW)*z; while(m<M-1&&c+LW[m]<x){ c+=LW[m]; m++; } MU[m]++; }
    } else MU.fill(1,0,M);
    const idx=[], mu=[]; for(let m=0;m<M;m++) if(MU[m]){ idx.push(m); mu.push(MU[m]); }
    const u=cands.map(()=>new Float64Array(idx.length));
    let sm=0, sm2=0;
    for(let i=0;i<idx.length;i++){
      const W=WP[idx[i]]; sm+=mu[i]; sm2+=mu[i]*mu[i];
      if(onWorld) onWorld(W,mu[i]);
      if(noRoll) continue;
      for(let c=0;c<cands.length;c++) u[c][i]=P.rollout(W,cands[c],seat,rs+idx[i]*17);
    }
    if(noRoll) return {b:0,gain:0};
    const neff=sm*sm/sm2;
    let b=0, gain=0;
    for(let c=1;c<cands.length;c++){
      let m=0; for(let i=0;i<idx.length;i++) m+=mu[i]*(u[c][i]-u[0][i]); m/=sm;
      let v=0; for(let i=0;i<idx.length;i++){ const d=u[c][i]-u[0][i]-m; v+=mu[i]*d*d; } v/=sm;
      const se=neff>1?Math.sqrt(v/(neff-1)):0;
      if(m>1e-9&&m>Z*se&&m>gain){ b=c; gain=m; }
    }
    return {b,gain};
  };
  return P;
}
module.exports={create};
