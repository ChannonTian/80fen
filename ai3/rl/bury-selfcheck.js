/* ai3/rl/bury-selfcheck.js —— 扣底搜索自检:(a) 真世界 rollout 与 playGame 逐位一致;(b) 抽样器;(c) 确定性;测速。
 *   node ai3/rl/bury-selfcheck.js [--seed0=990000000] [--n=200] */
'use strict';
const path=require('path');
const X=require('./lib3.js'), {L,K}=X;
const BS=require('../bury-search.js');
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const S0=+arg('seed0','990000000'), N=+arg('n','200');
const ROOT=path.resolve(__dirname,'../out');
const E=require('../../ai2/sim.js').loadEngine();
const T=X.loadTriple(path.join(ROOT,'rl3/ckpt/c0773'),E,'c0773');
const dn=X.mkDecider(E,T,false);
const B758=new X.BuryPolicy(X.CandNet.load(path.join(ROOT,'rl4p/ckpt/c0758/bury')),null);
const mkSoft=tau=>{ const b=new X.BuryPolicy(X.CandNet.load(path.join(ROOT,'rl3/ckpt/c0773/bury')),null); const net=b.net; for(let k=0;k<net.h2;k++) net.ow[k]*=tau; net.ob[0]*=tau; return b; };
const mkNets=()=>({n773:T.bury,n758:B758,samp:[{tag:'smpT1',pol:T.bury,n:4},{tag:'smpT2',pol:mkSoft(0.5),n:6},{tag:'smpT3',pol:mkSoft(0.33),n:6}]});
const S=BS.create({E,play:T.play,nets:mkNets()});
const typeOf=BS.typeOf;
let bad=0, nSeeds=0, nCmp=0, badNet=0, candN=0; const t0=Date.now();
const srcCnt={};
for(let i=0;i<N;i++){
  const seed=S0+i;
  const {op,res}=X.playGame(E,seed,{learn:[true,true],cur:T,learnDec:dn,opp:T,oppDec:dn,rec:null,gi:0,rb:'mix',noPlayRec:true,greedy:true});
  const st=BS.stateFromOpening(op);
  const cands=S.candidates(st);
  candN+=cands.length; for(const c of cands) srcCnt[c.src]=(srcCnt[c.src]||0)+1;
  if(cands[0].src!=='n773'||cands[0].types.join(',')!==op.kT.join(',')){ badNet++; }
  // 真世界:别家手牌取真实的
  const ts=op.ts, P=BS.prepWorld(st);
  const hands=op.hands.map(h=>h.map(typeOf));
  const wh=[0,1,2,3].map(s=>s===st.declSeat?null:hands[s]);
  const mine=hands[st.declSeat]; const cnt=P.cnt.slice(); for(const t of cands[0].types) cnt[t]--;
  // 与 playGame 同一把 rng 种子(playKernelGame:seed*31+1*1009+7)
  const r=S.rollout(wh.map((h,s)=>s===st.declSeat?mine:h),op.kT,ts,op.level,op.declSeat,op.seed*31+1009+7);
  nSeeds++;
  const same=r.total===res.total&&r.defendersWin===res.defendersWin&&r.ups===res.ups&&r.declTeam===res.declTeam;
  if(!same){ bad++; if(bad<5) console.log('不符 seed',seed,{rollout:{...r},play:res}); }
  // 用 runCand 走一遍(从候选重建庄家手牌):结果应相同
  const o=S.runCand(st,P,cands[0],wh,op.seed*31+1009+7);
  const o2=S.outcome(res);
  if(Math.abs(o.rew-o2.rew)>1e-9||o.pts!==o2.pts||o.lv!==o2.lv){ bad++; console.log('runCand 不符',seed,o,o2); }
  nCmp++;
}
console.log(`(a) 真世界 rollout vs playGame:${nSeeds} 局,不符 ${bad};候选 0 号 ≠ playGame 的扣底:${badNet};平均候选数 ${(candN/N).toFixed(1)}`);
console.log('    候选来源出现次数:',JSON.stringify(srcCnt));
console.log(`    用时 ${((Date.now()-t0)/1000).toFixed(1)}s`);

/* (b) 抽样器 */
{
  let errs=0, nStates=0, devMax=0, pinChecked=0, pinN=0, pinTrueOk=0;
  for(let i=0;i<60;i++){
    const seed=S0+i;
    const {op}=X.playGame(E,seed,{learn:[true,true],cur:T,learnDec:dn,opp:T,oppDec:dn,rec:null,gi:0,rb:'mix',noPlayRec:true,greedy:true});
    const st=BS.stateFromOpening(op), P=BS.prepWorld(st); nStates++;
    for(const pins of P.pins) for(const v of pins) if(v) pinN+=1;
    // 真手牌是否包含钉住的牌
    for(let s=0;s<4;s++){ if(s===st.declSeat) continue; const c=new Uint8Array(54); for(const x of op.hands[s]) c[typeOf(x)]++; let ok=true; for(let t=0;t<54;t++) if(c[t]<P.pins[s][t]) ok=false; if(ok) pinTrueOk++; pinChecked++; }
    const NW=4000, tot=[0,1,2,3].map(()=>new Float64Array(54));
    for(let w=0;w<NW;w++){
      const wh=S.world(st,P,w);
      const all=new Uint8Array(54); for(const t of st.hand33) all[typeOf(t)]++;
      for(let s=0;s<4;s++){
        if(s===st.declSeat){ if(wh[s]!==null) errs++; continue; }
        if(wh[s].length!==25) errs++;
        for(const t of wh[s]){ all[t]++; tot[s][t]++; }
        for(let t=0;t<54;t++) if(wh[s].filter(x=>x===t).length<P.pins[s][t]) errs++;
      }
      for(let t=0;t<54;t++) if(all[t]!==2) errs++;
    }
    // 边际均匀:E[count(s,t)] = pins + pool[t]*need[s]/|pool|,偏差以二项标准差为单位
    const poolN=P.pool.length, pc=new Uint8Array(54); for(const t of P.pool) pc[t]++;
    for(let s=0;s<4;s++){ if(s===st.declSeat) continue; for(let t=0;t<54;t++){ if(!pc[t]) continue; const p=P.need[s]/poolN, mu=pc[t]*p, sd=Math.sqrt(pc[t]*p*(1-p)*(poolN-pc[t])/(poolN-1)/NW);
      const dev=Math.abs(tot[s][t]/NW-P.pins[s][t]-mu)/sd; if(dev>devMax) devMax=dev; } }
  }
  console.log(`(b) 抽样器:${nStates} 个状态 × 4000 世界,手牌张数 / 重复 / 钉牌错误 ${errs};钉牌项 ${pinN} 个,真手牌包含钉牌 ${pinTrueOk}/${pinChecked} 座;边际偏差最大 ${devMax.toFixed(2)} σ(约 ${60*3*54*0.8|0} 个检验,期望最大 ≈4σ)`);
}

/* (c) 确定性 + 速度 */
{
  const seed=S0+7;
  const {op}=X.playGame(E,seed,{learn:[true,true],cur:T,learnDec:dn,opp:T,oppDec:dn,rec:null,gi:0,rb:'mix',noPlayRec:true,greedy:true});
  const st=BS.stateFromOpening(op);
  const t1=Date.now(); const a=S.search(st,{n0:8,keep:4,n1:24}); const dt=Date.now()-t1;
  const b=S.search(st,{n0:8,keep:4,n1:24});
  const same=JSON.stringify(a.table)===JSON.stringify(b.table)&&a.types.join()===b.types.join();
  console.log(`(c) 确定性:同状态两次搜索表 / 选择 ${same?'完全相同':'不同!'};一次搜索 ${dt} ms,${a.rollouts} 次 rollout,${a.table.length} 个候选`);
  // 新建一个 S 再来一次(不同对象、不同 rollouts 计数)
  const S2=BS.create({E,play:T.play,nets:mkNets()});
  const c=S2.search(st,{n0:8,keep:4,n1:24});
  console.log('    新建搜索器重算相同:',JSON.stringify(c.table)===JSON.stringify(a.table));
  const r0=S.rollouts, t2=Date.now(); const ev=S.evalAll(st,{nW:16}); const dt2=Date.now()-t2;
  console.log(`    速度:${(S.rollouts-r0)} 次 rollout ${dt2} ms = ${((S.rollouts-r0)/(dt2/1000)).toFixed(1)} 次/秒/核`);
}
