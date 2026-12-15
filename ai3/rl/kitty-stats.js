/* ai3/rl/kitty-stats.js —— 庄家扣底的统计:扣进底的牌 vs 留在手里的牌,按牌类分的「进底几率比」(odds ratio,以全体为 1)。
 *   node ai3/rl/kitty-stats.js --a=<三件套> --b=<三件套> --seed0=180000000 --n=4000 > ai3/kitty-odds.json
 * 两套三件套各坐一边(learn 方 = a),换边各一次;庄家 33 张 = 开局后庄家手牌 25 + 底 8。
 * 牌类(相对本局的主花色 ts、级牌 tr):J = 大小王;L = 级牌;T2..TA = 主花色里的非级牌按点数;N2..NA = 副牌按点数。 */
'use strict';
const path=require('path');
const X=require('./lib3.js'), {K}=X;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const E=require('../../ai2/sim.js').loadEngine();
const A=X.loadTriple(path.resolve(arg('a')),E,'a'), B=X.loadTriple(path.resolve(arg('b')),E,'b');
const dA=X.mkDecider(E,A,false), dB=X.mkDecider(E,B,false);
const S0=+arg('seed0','180000000'), N=+arg('n','4000');
const RK='23456789TJQKA';
function cat(t,ts,tr){
  if(t>=52) return 'J';
  const s=(t/13)|0, r=t%13+2;
  if(r===tr) return 'L';
  return (s===ts?'T':'N')+RK[r-2];
}
const kc={}, hc={}; let K8=0, H25=0;
for(let i=0;i<N;i++){
  for(const side of [0,1]){
    const op=X.openGame(E,S0+i,{learn:[side===0,side===1],learnDec:dA,oppDec:dB,rb:'mix'});
    const d=op.declSeat;
    for(const t of op.kT){ const c=cat(t,op.ts,op.level); kc[c]=(kc[c]||0)+1; K8++; }
    for(const t of op.hT[d]){ const c=cat(t,op.ts,op.level); hc[c]=(hc[c]||0)+1; H25++; }
  }
}
const base=K8/H25, odds={};
for(const c of Object.keys({...kc,...hc}).sort()){ const k=kc[c]||0, h=hc[c]||0; odds[c]=+(((k+0.5)/(h+0.5))/base).toFixed(4); }
console.log(JSON.stringify({games:2*N,base:+base.toFixed(4),odds,kc,hc}));
