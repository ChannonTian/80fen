/* ai3/rl/calib3.js —— 探索温度标定:亮主 / 扣底网络分数头乘 tau(软化)后采样,和「原网络 argmax」的开局比,看多大比例的学习队局开局不同。
 *   node ai3/rl/calib3.js --tb=0.1 --ty=0.5 [--n=1500] [--seed0=410000000] [--dir=ai3/out/ref3]
 * 每个种子:学习队随机(种子定),另一队 = 原三件套 argmax;A = 全 argmax 的开局,B = 学习队用软化网络采样的开局。
 * 输出:开局不同比例(总 / 亮主侧:亮主花色·庄家·强度·重发 / 仅扣底不同)、亮主 / 扣底每决策平均熵、每局学习队的亮主 / 扣底步数。 */
'use strict';
const path=require('path');
const X=require('./lib3.js'), {K,OP}=X;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const TB=+arg('tb','1'), TY=+arg('ty','1'), N=+arg('n','1500'), S0=+arg('seed0','410000000'), DIR=path.resolve(arg('dir','ai3/out/ref3'));
const E=require('../../ai2/sim.js').loadEngine();
const base=X.loadTriple(DIR,E,'base'), soft=X.soften(X.loadTriple(DIR,E,'soft'),TB,TY);
const decBase=X.mkDecider(E,base,false);
let nb=0,hb=0,nBurySteps=0,hy=0, bidSteps=0;
const sc=new Float32Array(64), ent=(net,S,C,nc)=>{ net.scores(S,C,nc,sc); let m=-1e9; for(let i=0;i<nc;i++) m=Math.max(m,sc[i]); let z=0; for(let i=0;i<nc;i++) z+=Math.exp(sc[i]-m); let h=0; for(let i=0;i<nc;i++){ const p=Math.exp(sc[i]-m)/z; if(p>0) h-=p*Math.log(p); } return h; };
const hooks={ onBid:(D,r)=>{ if(!r.feat||r.feat.nc<2) return; bidSteps++; nb++; hb+=ent(soft.bid.net,r.feat.S,r.feat.C,r.feat.nc); },
  onBury:(hand,trump,r)=>{ for(const st of r.steps){ if(st.nc<2) continue; nBurySteps++; hy+=ent(soft.bury.net,st.S,st.C,st.nc); } } };
const decSoft=X.mkDecider(E,soft,true,hooks);
let diffAny=0, diffBid=0, diffBury=0, games=0, diffBidDecl=0;
for(let i=0;i<N;i++){
  const seed=S0+i, lt=K.makeRng(seed*6151+3)()<0.5?0:1, M=X.matchOf(E,seed), rb=X.rbOf(E,seed);
  soft.bid.rng=K.makeRng(seed*1319+11); soft.bury.rng=K.makeRng(seed*2131+13);
  const A=OP.run(E,seed,M,{deciders:()=>decBase,fullRebel:rb});
  const B=OP.run(E,seed,M,{deciders:s=>(s&1)===lt?decSoft:decBase,fullRebel:rb});
  games++;
  if(X.openKey(A)!==X.openKey(B)){ diffAny++; if(X.bidKey(A)!==X.bidKey(B)) diffBid++; else diffBury++; }
}
console.log(JSON.stringify({tb:TB,ty:TY,games,diffAny:+(diffAny/games).toFixed(4),diffBidSide:+(diffBid/games).toFixed(4),diffBuryOnly:+(diffBury/games).toFixed(4),
  bidSteps:+(bidSteps/games).toFixed(2),burySteps:+(nBurySteps/games).toFixed(2),bidEnt:+(hb/Math.max(nb,1)).toFixed(4),buryEnt:+(hy/Math.max(nBurySteps,1)).toFixed(4)}));
