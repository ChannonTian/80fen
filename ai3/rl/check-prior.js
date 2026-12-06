/* 2b-prior 自检(c):公开信息先验(ai3/prior.js)在真实牌局上不违反约束 + 每个决策花多少时间。
 *   node ai3/rl/check-prior.js [--w=ai3/out/rl3/ckpt/c0773/play] [--games=300] [--seed0=797000000] [--dump=<文件前缀>]
 * 每局:简化开局(lib.opening,含 kitty 被扣)+ 网络四家采样打完;每个候选 ≥ 2 的决策上用演员特征行 S 算 Prior.expect(S, info),
 * 对着全知 O(另三家真实手牌 + 底)核:
 *   1. 真持有者可行:O[l,t] > 0 ⇒ elig[l,t] = 1(断门 / 容量没把真持有者排除)= 「违反数」;庄家视角的底已知(S 的 kitty 段),不算隐藏位置、不核
 *   2. 每张牌没见过的张数 U[t] = Σ_{可行位置} O[l,t](庄家:底不算位置)
 *   3. 每个位置容量 cap[l] = Σ_t O[l,t]
 *   4. Sinkhorn 收敛:行和 = U、列和 = cap 的最大偏差
 * 计时:Prior.fill(S) 单独计(ms / 决策),另计同一决策上网络打分(c0773 不带 prior)作对照。
 * --dump:写 <前缀>.S(N×656 uint8)和 <前缀>.E(N×216 float64),供和 belief4.py prior_probs 对账。 */
'use strict';
const path=require('path'), fs=require('fs');
const L=require('./lib.js'), K=L.K, F=L.F, Prior=require('../prior.js');
const E=require('../../ai2/sim.js').loadEngine();
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const W=path.resolve(arg('w','ai3/out/rl3/ckpt/c0773/play')), N=+arg('games','300'), seed0=+arg('seed0','797000000'), DUMP=arg('dump','');
const pol=L.mkPolicy(W,'c0773');
const S=new Uint8Array(F.SD+Prior.PD), OM=new Uint8Array(F.OD), info={};
let nd=0, nDeclK=0, viol=0, badU=0, badCap=0, maxRow=0, maxCol=0, tPrior=0n, tNet=0n, nPos=0, sumE=0;
const viByLoc=[0,0,0,0], Sd=[], Ed=[];
const hr=process.hrtime.bigint;
const rec={nd:0,ret:[],seq:[],add(Sx,Om,C,n,i,seq){ this.seq[this.nd]=seq;
  nd++; this.nd++;
  S.set(Sx.subarray(0,F.SD),0);
  let t0=hr(); Prior.fill(S,F.SD); tPrior+=hr()-t0;
  const Ex=Prior.expect(S,info);                 // 同一份(fill 内部也调 expect);这里拿 info
  const sc=new Float32Array(64); t0=hr(); pol.net.scores(Sx,C,n,sc); tNet+=hr()-t0;
  for(let l=0;l<4;l++){ let cs=0, co=0;
    if(l===3&&info.isDecl){ nDeclK++; continue; }    // 庄家:底在 S 的 kitty 段里已知,不是隐藏位置(O 里仍有底)
    for(let t=0;t<54;t++){ const o=Om[l*54+t]; co+=o; cs+=Ex[l*54+t];
      if(o>0&&!info.elig[l*54+t]){ viol++; viByLoc[l]++; } }
    if(co!==Math.max(info.cap[l],0)) badCap++;
    if(info.cap[l]>0) maxCol=Math.max(maxCol,Math.abs(cs-info.cap[l])); }
  for(let t=0;t<54;t++){ let so=0, se=0; for(let l=0;l<4;l++){ if(info.elig[l*54+t]) so+=Om[l*54+t]; se+=Ex[l*54+t]; }
    if(so!==info.U[t]) badU++;
    if(info.U[t]>0){ maxRow=Math.max(maxRow,Math.abs(se-info.U[t])); nPos++; sumE+=se; } }
  if(DUMP){ Sd.push(Buffer.from(S.subarray(0,F.SD))); Ed.push(Buffer.from(Float64Array.from(Ex).buffer)); }
}};
const roles=[0,1,2,3].map(()=>({pol,sample:true,record:true}));
const T0=Date.now();
for(let g=0;g<N;g++){ const seed=seed0+g, op=L.opening(E,seed), rng=K.makeRng(seed*977+5);
  L.playKernelGame(op,roles,rec,g,rng); }
const ms=x=>Number(x)/1e6;
console.log(JSON.stringify({games:N,decisions:nd,declKittySkipped:nDeclK,violations:viol,violByLoc:viByLoc,badU,badCap,
  sinkhornMaxRowErr:+maxRow.toExponential(2),sinkhornMaxColErr:+maxCol.toExponential(2),
  priorMsPerDecision:+(ms(tPrior)/nd).toFixed(4),netMsPerDecision:+(ms(tNet)/nd).toFixed(4),sec:(Date.now()-T0)/1000}));
if(DUMP){ fs.writeFileSync(DUMP+'.S',Buffer.concat(Sd)); fs.writeFileSync(DUMP+'.E',Buffer.concat(Ed)); console.log('写', DUMP+'.{S,E}', nd, '行'); }
process.exit(viol||badU||badCap?1:0);
