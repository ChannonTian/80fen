/* ai3/rl/bury-pilot.js —— 扣底搜索噪声试点:每个扣底状态,全部候选 × nW 个世界的完整结果表(可续跑、分片)。
 *   node ai3/rl/bury-pilot.js --shard=0 --nshard=7 [--seed0=900000000] [--n=300] [--nW=64] [--out=ai3/out/bury-search/pilot]
 * 一行 JSONL = 一个状态:{seed,declSeat,trump,levels,hand33(牌种),cands:[{src,types}],rew,pts,lv(候选 × 世界),ms}。 */
'use strict';
const fs=require('fs'), path=require('path');
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const SH=+arg('shard','0'), NS=+arg('nshard','1'), S0=+arg('seed0','900000000'), N=+arg('n','300'), NW=+arg('nW','64');
const OUT=path.resolve(arg('out','ai3/out/bury-search/pilot'))+`-${SH}.jsonl`;
fs.mkdirSync(path.dirname(OUT),{recursive:true});
const {X,BS,E,T,S,dn}=require('./bury-env.js').setup();
const done=new Set();
if(fs.existsSync(OUT)) for(const l of fs.readFileSync(OUT,'utf8').split('\n')){ if(!l.trim()) continue; try{ done.add(JSON.parse(l).seed); }catch(e){} }
const fd=fs.openSync(OUT,'a'); let k=0;
for(let i=0;i<N;i++){
  if(i%NS!==SH) continue; const seed=S0+i; if(done.has(seed)) continue;
  const t0=Date.now();
  const op=X.openGame(E,seed,{learn:[true,true],learnDec:dn,oppDec:dn,rb:'mix'});
  const st=BS.stateFromOpening(op);
  const ev=S.evalAll(st,{nW:NW});
  const row={seed,declSeat:st.declSeat,trump:st.trump,levels:st.levels,dealerKnown:st.dealerKnown,dealer:st.dealer,declLog:st.declLog,hand33:st.hand33.map(BS.typeOf).sort((a,b)=>a-b),
    cands:ev.cands,rew:ev.rew.map(a=>Array.from(a)),pts:ev.pts.map(a=>Array.from(a)),lv:ev.lv.map(a=>Array.from(a)),ms:Date.now()-t0};
  fs.writeSync(fd,JSON.stringify(row)+'\n'); k++;
  if(k%5===0) console.log(`[shard ${SH}] ${k} 个状态,最近 seed ${seed},${row.ms} ms,${ev.cands.length} 候选`);
}
console.log(`[shard ${SH}] 完成,新写 ${k} 个`);
