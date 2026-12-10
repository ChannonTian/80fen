/* ai3/rl/bury-control-extra.js —— 在 bury-control-kernel 的结果上追加「网络扣底 + 最小修补」变体 nr(修零碎门)、nv(修零碎门 + 一门没断就断一门),写成 k2-*.jsonl。
 *   node ai3/rl/bury-control-extra.js --shard=0 --nshard=3 [--from=ai3/out/bury-control/kernel] [--out=ai3/out/bury-control/k2] */
'use strict';
const fs=require('fs'), path=require('path');
const C=require('./bury-control.js'), {K}=C;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const SH=+arg('shard','0'), NS=+arg('nshard','1');
const FROM=path.resolve(arg('from','ai3/out/bury-control/kernel')), OUT=path.resolve(arg('out','ai3/out/bury-control/k2'))+`-${SH}.jsonl`;
const {X,E,T,dn}=require('./bury-env.js').setup(); const {L}=X;
const ST=K.newState();
function rollout(hands,kit,ts,tr,declSeat){
  K.reset(ST,hands,kit,ts,tr,declSeat); const pol=T.play; pol.rng=K.makeRng(1); const tricks=[]; let cur=[];
  while(!K.done(ST)){ const seat=ST.cur, n=L.evalPolicy(pol,ST); let i=0; if(n>1) i=L.argmax(pol.sc,n); const pos=K.pos[i]; cur.push({seat,types:[]});
    if(ST.nPlays===0) K.playLead(ST,pol.buf,pos); else K.playFollow(ST,pol.buf,pos);
    if(cur.length===4){ tricks.push({plays:cur,winner:ST.lastWinner,pts:ST.trickPts}); cur=[]; } }
  const sc=K.score(ST); let p=0; for(const tk of tricks) for(const pl of tk.plays){ const seat=ST.log[p++], n=ST.log[p++]; const ty=[]; for(let q=0;q<n;q++) ty.push(ST.log[p++]); pl.seat=seat; pl.types=ty; }
  return {g:{ts,tr,declSeat,hands,tricks,kittyPts:ST.kittyPts,mult:sc.mult},sc};
}
function run(op,buryT,ts,tr){
  const D=op.declSeat, hand33=op.hands[D].map(c=>c.id%54).concat(op.kT), cnt=new Uint8Array(54);
  for(const t of hand33) cnt[t]++; for(const t of buryT) cnt[t]--;
  const mine=[]; for(let t=0;t<54;t++) for(let k=0;k<cnt[t];k++) mine.push(t);
  const {g,sc}=rollout(op.hT.map((h,s)=>s===D?mine:h),buryT,ts,tr,D);
  return {bury:buryT.slice().sort((a,b)=>a-b),A:C.keptMetrics(mine,buryT,ts,tr),B:C.playMetrics(g),o:C.outcome(sc.total,sc.defendersWin)};
}
const rows=[];
for(let s=0;s<3;s++){ const f=FROM+`-${s}.jsonl`; if(fs.existsSync(f)) for(const l of fs.readFileSync(f,'utf8').split('\n')) if(l.trim()) rows.push(JSON.parse(l)); }
rows.sort((a,b)=>a.seed-b.seed);
const fd=fs.openSync(OUT,'w'); let k=0,ch=0;
rows.forEach((r,i)=>{
  if(i%NS!==SH) return;
  const ts=r.ts, tr=r.tr;
  const nb=r.v.net.bury;
  const need={}; let op=null;
  for(const [nm,mode] of [['nr','junk'],['nv','void']]){
    const b=C.repairBury(r.hand33,nb,ts,tr,mode);
    if(b.join()===nb.join()) r.v[nm]=r.v.net;
    else{ if(!op) op=X.openGame(E,r.seed,{learn:[true,true],learnDec:dn,oppDec:dn,rb:'mix'}); r.v[nm]=run(op,b,ts,tr); ch++; }
  }
  fs.writeSync(fd,JSON.stringify(r)+'\n'); k++;
});
console.log(`[shard ${SH}] ${k} 手,其中修补过的变体 ${ch} 个`);
