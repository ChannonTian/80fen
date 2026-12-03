/* ai3/rl/check3-hint.js —— 自检(设计 2):骰子的边际改取「引擎提示的边际(≥0)」后,未训练的 bid-v3(argmax)的开局与旧行为(网络边际头)一致吗?
 *   node ai3/rl/check3-hint.js [--n=4000] [--bid=ai3/out/bid-v3] [--bury=ai3/out/bury-v1]
 * 同种子、同整场状态、四个座位都用网络:A = 边际头(旧),B = 引擎提示边际(新),C = 全引擎。报告 A≠B、A≠C、B≠C 的开局比例(开局 = 主花色 / 庄家 / 强度 / 重发 / 扣底)。 */
'use strict';
const path=require('path');
const X=require('./lib3.js'), {K,OP,ON}=X;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const N=+arg('n','4000'), BID=path.resolve(arg('bid','ai3/out/bid-v3')), BURY=path.resolve(arg('bury','ai3/out/bury-v1')), S0=+arg('seed0','440000000');
const E=require('../../ai2/sim.js').loadEngine();
const dA=ON.netDeciders(E,{bidDir:BID,buryDir:BURY,hintMargin:false}), dB=ON.netDeciders(E,{bidDir:BID,buryDir:BURY,hintMargin:true}), dC=OP.engineDecider(E,'ui');
let ab=0,ac=0,bc=0,abBid=0;
for(let i=0;i<N;i++){
  const seed=S0+i, M=X.matchOf(E,seed), rb=X.rbOf(E,seed);
  const run=d=>OP.run(E,seed,M,{deciders:()=>d,fullRebel:rb});
  const A=run(dA), B=run(dB), C=run(dC), ka=X.openKey(A), kb=X.openKey(B), kc=X.openKey(C);
  if(ka!==kb){ ab++; if(X.bidKey(A)!==X.bidKey(B)) abBid++; } if(ka!==kc) ac++; if(kb!==kc) bc++;
}
const f=x=>`${x}/${N} = ${(100*x/N).toFixed(2)}%`;
console.log(`${N} 局(四座位同一决策器,argmax):旧边际头 vs 引擎提示边际:开局不同 ${f(ab)}(其中亮主侧不同 ${abBid});旧 vs 全引擎 ${f(ac)};提示 vs 全引擎 ${f(bc)}`);
