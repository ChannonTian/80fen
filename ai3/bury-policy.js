/* ai3/bury-policy.js —— 扣底策略:33 张里逐张挑 8 张(自回归,每步在「还剩的不同牌种」上 softmax)。
 *   const P=new BuryPolicy(CandNet.load(dir),rng);
 *   const r=P.choose(hand33,trump,ctx,{sample:false});   // hand33:牌对象({id,...})33 张;trump:{suit|null,rank};ctx 目前不用(留给以后加级数 / 关卡)
 *   r = {cards: 8 张牌对象(都在 hand33 里、互不相同), logp: 8 步对数概率之和, types: 8 个牌种(按挑的先后),
 *        steps: [{S:Uint8Array(SD),C:Uint8Array(nc*CD),nc,chosen,logp}] —— 每步的特征行和选了第几个候选,PPO 学习器可据此重算 logp}
 * sample=false 取 argmax;sample=true 按 softmax 采样(用 P.rng)。record:false 不拷贝每步特征(省一点分配)。 */
'use strict';
const BF=require('./bury-feat.js');
const SUITC='SHDC', NMAX=64;
class BuryPolicy{
  constructor(net,rng){
    if(net.SD!==BF.SD||net.CD!==BF.CD) throw new Error('扣底网络维数与 bury-feat.js 不一致');
    this.net=net; this.rng=rng||Math.random;
    this.S=new Uint8Array(BF.SD); this.C=new Uint8Array(NMAX*BF.CD); this.sc=new Float32Array(NMAX);
  }
  choose(hand,trump,ctx,opts){
    const sample=!!(opts&&opts.sample), record=!(opts&&opts.record===false), n=8;
    const types=hand.map(c=>c.id%54), ts=trump.suit?SUITC.indexOf(trump.suit):4;
    const bc=BF.mkCtx(types,ts,trump.rank), S=this.S, C=this.C, sc=this.sc, steps=record?[]:null;
    let logp=0; const outTypes=[];
    for(let k=0;k<n;k++){
      const nc=BF.step(bc,S,C);
      this.net.scores(S,C,nc,sc);
      let m=-Infinity; for(let i=0;i<nc;i++) if(sc[i]>m) m=sc[i];
      let z=0; for(let i=0;i<nc;i++) z+=Math.exp(sc[i]-m);
      let ch=0;
      if(sample){ let r=this.rng()*z; ch=nc-1; for(let i=0;i<nc;i++){ r-=Math.exp(sc[i]-m); if(r<0){ ch=i; break; } } }
      else for(let i=1;i<nc;i++) if(sc[i]>sc[ch]) ch=i;
      const lp=sc[ch]-m-Math.log(z); logp+=lp;
      if(record) steps.push({S:Uint8Array.from(S),C:Uint8Array.from(C.subarray(0,nc*BF.CD)),nc,chosen:ch,logp:lp});
      outTypes.push(bc.inv[bc.cslot[ch]]);
      BF.take(bc,ch);
    }
    const used=new Set(), cards=[];
    for(const t of outTypes){ const c=hand.find(x=>x.id%54===t&&!used.has(x.id)); used.add(c.id); cards.push(c); }
    return {cards,logp,types:outTypes,steps};
  }
}
module.exports=BuryPolicy;
