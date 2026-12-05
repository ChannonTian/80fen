/* ai3/rl/eval-vs3.js —— 三件套对三件套(内核里,真实开局 + 打牌,全 argmax),配对种子(换座位),口径同 eval-vs.js / test/ai-h2h.js。
 *   node ai3/rl/eval-vs3.js --new=<三件套目录> --old=<三件套目录> --seed0=100000000 --n=3000 [--rb=mix|off|redeal|scramble] [--only=bid|bury|play|open]
 * 开局 = OP.sampleMatch(rng(seed*31+7)) + OP.run,新方 / 旧方各用自己的亮主 + 扣底网络(造反恒为引擎);rb 默认 mix(训练分布:种子定 85% 关 / 15% 重发)。
 * --only:新方只换一部分(其余用旧方的):play = 只换打牌,open = 只换亮主 + 扣底,bid / bury 同理 —— 看哪一块在贡献。
 * 输出一行 JSON 与一行人读文字。分/局 = 新方每局得分 − 100;级/局 = 净升级差 / 2;SE 是配对 SE。 */
'use strict';
const path=require('path');
const X=require('./lib3.js'), {L,K}=X;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const NEWD=path.resolve(arg('new')), OLDD=path.resolve(arg('old')), S0=+arg('seed0','100000000'), N=+arg('n','2000'), RB=arg('rb','mix'), ONLY=arg('only','');
const E=require('../../ai2/sim.js').loadEngine();
let pn=X.loadTriple(NEWD,E,'new'); const po=X.loadTriple(OLDD,E,'old');
if(ONLY){ const m=pn; pn={name:'new-'+ONLY,play:po.play,bid:po.bid,bury:po.bury};
  if(ONLY==='play') pn.play=m.play; else if(ONLY==='bid') pn.bid=m.bid; else if(ONLY==='bury') pn.bury=m.bury; else if(ONLY==='open'){ pn.bid=m.bid; pn.bury=m.bury; } else throw new Error('--only'); }
const dn=X.mkDecider(E,pn,false), dO=X.mkDecider(E,po,false);
function netLv(r,team){ const defUp=r.defendersWin?1+r.ups:0, decUp=r.defendersWin?0:r.ups;
  const iAmDecl=team===r.declTeam; return {mine:iAmDecl?decUp:defUp, theirs:iAmDecl?defUp:decUp}; }
const P=[],PL=[]; const t0=Date.now();
for(let s=0;s<N;s++){
  const seed=S0+s, d2=[], l2=[];
  for(const nt of [0,1]){
    const {res}=X.playGame(E,seed,{learn:[nt===0,nt===1],cur:pn,learnDec:dn,opp:po,oppDec:dO,rec:null,gi:0,rb:RB,noPlayRec:true,greedy:true});
    const newPts=res.declTeam===nt?200-res.total:res.total; d2.push(newPts-(200-newPts));
    const lv=netLv(res,nt); l2.push(lv.mine-lv.theirs);
  }
  P.push((d2[0]+d2[1])/2); PL.push((l2[0]+l2[1])/2);
}
const ms=a=>{ const m=a.reduce((x,y)=>x+y,0)/a.length; const sd=Math.sqrt(a.reduce((x,y)=>x+(y-m)*(y-m),0)/a.length); return [m/2,sd/Math.sqrt(a.length)/2]; };
const [pm,pse]=ms(P), [lm,lse]=ms(PL);
console.log(JSON.stringify({new:NEWD,old:OLDD,seed0:S0,seeds:N,games:2*N,rb:RB,only:ONLY,pts:pm,ptsSE:pse,lv:lm,lvSE:lse,sec:(Date.now()-t0)/1000}));
console.log(`新方对旧方 ${2*N} 局(${N} 种子 × 换座位,开局 ${RB}${ONLY?',只换 '+ONLY:''}):${pm.toFixed(2)} ±${pse.toFixed(2)} 分/局,${lm.toFixed(3)} ±${lse.toFixed(3)} 级/局 (${((Date.now()-t0)/1000).toFixed(0)}s)`);
