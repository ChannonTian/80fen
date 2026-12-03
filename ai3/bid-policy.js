/* ai3/bid-policy.js —— 亮主策略:替换引擎 aiDeclDecide 的「裸判断」(不含界面的骰子;骰子由环境在决策器之后加,见 opening.js applyDice)。
 *   const P=new BidPolicy(CandNet.load(dir),rng);
 *   const r=P.decide(D,{sample:false});        // D = opening.js 给决策器的上下文(vis 牌对象、seat、trumpRank、curDecl、dealerKnown、dealer、firstTaker、levels、gates、rebelHappened、dealt、now、legal())
 *   r = {opt, pass, re, margin, score, threshold, logp, chosen, nc, feat}
 *     · opt:选中的选项 {suit,strength[,hasPair]}(不动时 = 分最高的非「不动」候选,同 aiDeclDecide 在 pass=false 时仍返回 opt;没有合法选项时 null);
 *     · pass:要不要动(= 选中的不是「不动」);re:选中的是加固项(此时 opt = {suit,strength:2});
 *     · margin:边际头预测的 score−threshold(≥0,环境用它算 0.45+margin/40 的骰子);score / threshold 为兼容 aiDeclDecide 的形状(score = margin,threshold = 0;不动时 margin = −1);
 *     · logp:选中候选的对数概率(softmax 在 [不动, ...合法选项] 上;没有合法选项时 0、不前向);feat = {S,C,nc,chosen}(PPO 学习器重算 logp 用;legal 为空时 null)。
 *   decideRec(rec,opts):同上,rec 是 bid-feat.js 的记录形状(评估 / 数据回放用)。
 * v3 另返回 hints(= rec.hints:引擎对每个合法选项的边际 m、top、pass …,见 bid-hints.js),RL 环境用它做骰子的边际(与权重无关)。
 * 特征版本取自 manifest.featVer(没有 = 2 = 纯局面候选特征,CD=32);v3(CD=40)的候选带引擎提示(ai3/bid-hints.js),
 * 所以 v3 的构造要给 E(块① 导出),decide(D) 里现算;decideRec(rec) 用 rec.hints(数据记录里带着)。
 *   const P=BidPolicy.load(dir,E,rng) */
'use strict';
const BF=require('./bid-feat.js'), BH=require('./bid-hints.js');
class BidPolicy{
  static load(dir,E,rng){ return new BidPolicy(require('./cand-net.js').load(dir),rng,E); }
  constructor(net,rng,E){
    const ver=(net.man&&net.man.featVer)||2, CD=BF.CDV(ver);
    if(net.SD!==BF.SD||net.CD!==CD) throw new Error('亮主网络维数与 bid-feat.js 不一致');
    if(ver>=3&&!E) throw new Error('亮主网络 v3 需要引擎 E(算引擎提示)');
    this.net=net; this.rng=rng||Math.random; this.ver=ver; this.CD=CD; this.E=E||null;
    this.S=new Uint8Array(BF.SD); this.C=new Uint8Array(32*CD); this.sc=new Float32Array(32); this.mg=new Float32Array(32);
  }
  decide(D,opts){
    const legal=D.legal();
    const hints=this.ver>=3&&legal.length?BH.engineHints(this.E,D,legal).h:undefined;
    return this.decideRec({hints,vis:D.vis.map(c=>c.id%54),seat:D.seat,trumpRank:D.trumpRank,dealt:D.dealt,now:D.now,dealerKnown:D.dealerKnown,dealer:D.dealer,
      first:D.firstTaker,levels:D.levels,rebel:D.rebelHappened,cur:D.curDecl,legal,gates:D.gates},opts);
  }
  decideRec(rec,opts){
    const legal=rec.legal, sample=!!(opts&&opts.sample);
    if(!legal.length) return {opt:null,pass:false,re:false,margin:-1,score:-1,threshold:0,logp:0,chosen:0,nc:1,feat:null};
    const {S,C,sc,mg}=this, nc=BF.feat(rec,S,C,this.ver);
    this.net.scores(S,C,nc,sc,mg);
    let m=-Infinity; for(let i=0;i<nc;i++) if(sc[i]>m) m=sc[i];
    let z=0; for(let i=0;i<nc;i++) z+=Math.exp(sc[i]-m);
    let ch=0;
    if(sample){ let r=this.rng()*z; ch=nc-1; for(let i=0;i<nc;i++){ r-=Math.exp(sc[i]-m); if(r<0){ ch=i; break; } } }
    else for(let i=1;i<nc;i++) if(sc[i]>sc[ch]) ch=i;
    const logp=sc[ch]-m-Math.log(z);
    let top=ch; if(top===0){ top=1; for(let i=2;i<nc;i++) if(sc[i]>sc[top]) top=i; }
    const o=legal[top-1], opt={suit:o.suit,strength:o.strength};
    if(o.strength===1&&!o.re){ let n=0; for(const t of rec.vis) if(t<52&&(t/13|0)===BF.suitIdx(o.suit)&&t%13+2===rec.trumpRank) n++; if(n>=2) opt.hasPair=true; }
    const pass=ch>0, margin=pass?Math.min(40,Math.max(0,mg[ch]*10)):-1;
    return {opt,pass,re:pass&&!!o.re,margin,score:margin,threshold:0,logp,chosen:ch,nc,hints:rec.hints,feat:{S:Uint8Array.from(S),C:Uint8Array.from(C.subarray(0,nc*this.CD)),nc,chosen:ch}};
  }
}
module.exports=BidPolicy;
