/* ai3/rl/eval-vs.js —— 网络对网络(内核里,argmax),配对种子(换座位),口径同 test/ai-h2h.js(分/局 = 新方每局得分 − 100;级/局 = 净升级差 / 2;配对 SE)。
 *   node ai3/rl/eval-vs.js --new=<目录> --old=<目录> --seed0=100000000 --n=5000 [--level=mix|2]
 * 开局 = 现引擎(发牌 + 亮主 + 埋底),级数默认按训练分布(一半 2、一半 3..14),--level=2 则固定打 2。输出一行 JSON 与一行人读文字。 */
'use strict';
const L=require('./lib.js'), {K}=L;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const NEWD=arg('new'), OLDD=arg('old'), S0=+arg('seed0','100000000'), N=+arg('n','2000'), LV=arg('level','mix');
const E=require('../../ai2/sim.js').loadEngine();
const pn=L.mkPolicy(NEWD,'new'), po=L.mkPolicy(OLDD,'old');
function netLv(r,team){ const defUp=r.defendersWin?1+r.ups:0, decUp=r.defendersWin?0:r.ups;
  const iAmDecl=team===r.declTeam; return {mine:iAmDecl?decUp:defUp, theirs:iAmDecl?defUp:decUp}; }
const P=[],PL=[]; const t0=Date.now();
for(let s=0;s<N;s++){
  const seed=S0+s, op=L.opening(E,seed,LV==='mix'?undefined:+LV); const d2=[],l2=[];
  for(const nt of [0,1]){
    const roles=[0,1,2,3].map(q=>({pol:(q&1)===nt?pn:po,sample:false,record:false}));
    const {res}=L.playKernelGame(op,roles,null,0,null);
    const newPts=res.declTeam===nt?200-res.total:res.total; d2.push(newPts-(200-newPts));
    const lv=netLv(res,nt); l2.push(lv.mine-lv.theirs);
  }
  P.push((d2[0]+d2[1])/2); PL.push((l2[0]+l2[1])/2);
}
const ms=a=>{ const m=a.reduce((x,y)=>x+y,0)/a.length; const sd=Math.sqrt(a.reduce((x,y)=>x+(y-m)*(y-m),0)/a.length); return [m/2,sd/Math.sqrt(a.length)/2]; };
const [pm,pse]=ms(P), [lm,lse]=ms(PL);
console.log(JSON.stringify({new:NEWD,old:OLDD,seed0:S0,seeds:N,games:2*N,pts:pm,ptsSE:pse,lv:lm,lvSE:lse,sec:(Date.now()-t0)/1000}));
console.log(`新方对旧方 ${2*N} 局(${N} 种子 × 换座位):${pm.toFixed(2)} ±${pse.toFixed(2)} 分/局,${lm.toFixed(3)} ±${lse.toFixed(3)} 级/局 (${((Date.now()-t0)/1000).toFixed(0)}s)`);
