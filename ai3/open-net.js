/* ai3/open-net.js —— 把亮主网络(BidPolicy)/ 扣底网络(BuryPolicy)接进 ai3/opening.js 的决策器。
 *   const ON=require('./open-net.js');
 *   const dec=ON.netDeciders(E,{bidDir,buryDir,sample,rng,hooks});   // 一个决策器,可给任意座位
 *   OP.run(E,seed,M,{deciders:s=>(s 用网络?dec:engineDec)})
 * 亮主:网络只替换引擎的「裸判断」pre(opening.js enginePre),骰子仍由环境的 applyDice 掷(同一把 D.rand,顺序同界面);没有合法选项时直接不动(不前向)。
 * 扣底:网络逐张挑 8 张。造反:仍是引擎(界面出厂就是关)。
 * 只给 bidDir / buryDir 之一就只替换那一件,另一件仍是引擎。hooks.onBid(D,r) / hooks.onBury(hand,trump,r,ctx) 可挂记录(PPO 轨迹用)。
 * 返回的决策器带 stat:{bid:被问次数(含无合法选项),bidNet:真前向次数,bury:次数,fallback:扣底网络出问题回退引擎的次数}。 */
'use strict';
const OP=require('./opening.js'), CandNet=require('./cand-net.js'), BidPolicy=require('./bid-policy.js'), BuryPolicy=require('./bury-policy.js');
function netDeciders(E,o){
  o=o||{};
  const base=OP.engineDecider(E,'ui');
  const rng=o.rng||(()=>Math.random());
  const bid=o.bid||(o.bidDir?new BidPolicy(CandNet.load(o.bidDir),rng,E):null);
  const bury=o.bury||(o.buryDir?new BuryPolicy(CandNet.load(o.buryDir),rng):null);
  /* 骰子的边际:默认取网络的边际头(旧行为);manifest 里 marginSrc:'hints'(阶段 3 PPO 导出的亮主网络)或 o.hintMargin 时取「引擎对所选选项的边际(≥0)」,
   * 与权重无关 —— 环境(骰子)不随训练漂移。 */
  const hintMargin=o.hintMargin!==undefined?!!o.hintMargin:!!(bid&&bid.net&&bid.net.man&&bid.net.man.marginSrc==='hints');
  const hooks=o.hooks||{}, sample=!!o.sample, stat={bid:0,bidNet:0,bury:0,fallback:0};
  return {trusted:false,name:'net'+(bid?'-bid':'')+(bury?'-bury':''),stat,bid,bury,
    pre:base.pre,
    decl(D){
      if(!bid) return base.decl(D);
      stat.bid++;
      const legal=D.legal();
      if(!legal.length) return null;
      stat.bidNet++;
      const r=bid.decide(Object.assign(Object.create(D),{legal:()=>legal}),{sample});
      if(hooks.onBid) hooks.onBid(D,r);
      const pre={re:null,d:null};
      if(r.pass){ if(r.re) pre.re={suit:r.opt.suit,strength:2}; else pre.d={opt:r.opt,margin:hintMargin&&r.hints?Math.max(0,r.hints.m[r.chosen-1]):r.margin,pass:true}; }
      return OP.applyDice(D,pre,false);
    },
    lowRebel:base.lowRebel,
    discard(hand,trump,ctx){
      if(!bury) return base.discard(hand,trump,ctx);
      stat.bury++;
      let r; try{ r=bury.choose(hand,trump,ctx,{sample}); }catch(e){ r=null; }
      if(!r||r.cards.length!==8){ stat.fallback++; return base.discard(hand,trump,ctx); }
      if(hooks.onBury) hooks.onBury(hand,trump,r,ctx);
      return r.cards;
    }};
}
module.exports={netDeciders};
