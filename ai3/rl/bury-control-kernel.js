/* ai3/rl/bury-control-kernel.js —— 内核里:同一副牌、同一手 33 张,只换「埋哪 8 张」,四家 c0773 出牌网络(argmax)打到底,记控制力尺子。
 *   node ai3/rl/bury-control-kernel.js --shard=0 --nshard=3 [--seed0=150000000] [--n=2000] [--out=ai3/out/bury-control/kernel] [--search=0|k](k>0:每 k 个种子加一个搜索扣底变体)
 * 一行 JSONL = 一个庄家手牌:{seed,declSeat,ts,tr,hand33,v:{名字:{bury,A,B,o}}}。可续跑。
 * 变体:net = c0773 扣底网络(= 开局里的);eng = 引擎 aiDiscard;xv1 / xv2 / xv3 / xv4 / xv5 = 专家规则(见 bury-control.js expertBury)。 */
'use strict';
const fs=require('fs'), path=require('path');
const C=require('./bury-control.js'), {K}=C;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const SH=+arg('shard','0'), NS=+arg('nshard','1'), S0=+arg('seed0','150000000'), N=+arg('n','2000'), SRCH=+arg('search','0');
const OUT=path.resolve(arg('out','ai3/out/bury-control/kernel'))+`-${SH}.jsonl`;
fs.mkdirSync(path.dirname(OUT),{recursive:true});
const {X,BS,E,T,S,dn}=require('./bury-env.js').setup();
const {L}=X;
const typeOf=BS.typeOf;
const done=new Set();
if(fs.existsSync(OUT)) for(const l of fs.readFileSync(OUT,'utf8').split('\n')){ if(!l.trim()) continue; try{ done.add(JSON.parse(l).seed); }catch(e){} }

const ST=K.newState();
/* 打一手:hands = 4 座位 25 张牌种(庄家已去掉扣底),kit = 8 张;返回 {g,res} */
function rollout(hands,kit,ts,tr,declSeat){
  K.reset(ST,hands,kit,ts,tr,declSeat);
  const pol=T.play; pol.rng=K.makeRng(1);
  const tricks=[]; let cur=[];
  while(!K.done(ST)){
    const seat=ST.cur, n=L.evalPolicy(pol,ST); let i=0;
    if(n>1) i=L.argmax(pol.sc,n);
    const pos=K.pos[i], ln=pol.buf[pos], ty=[]; for(let q=0;q<ln;q++) ty.push(pol.buf[pos+1+q]);
    cur.push({seat,types:ty});
    let r;
    if(ST.nPlays===0) r=K.playLead(ST,pol.buf,pos); else r=K.playFollow(ST,pol.buf,pos);
    if(cur.length===4){
      // 注意:playLead 可能把甩牌改成较小的一组(forced),实际领出的牌以内核记录为准
      tricks.push({plays:cur,winner:ST.lastWinner,pts:ST.trickPts}); cur=[];
    }
  }
  // 领出被内核改写时 cur[0].types 与实际不同:用内核 log 重建本局的出牌序列
  const sc=K.score(ST);
  const g={ts,tr,declSeat,hands,tricks,kittyPts:ST.kittyPts,mult:sc.mult};
  // 用 log 修正领出牌型(log = [seat,n,types...] 逐手)
  let p=0; for(const tk of tricks){ for(const pl of tk.plays){ const seat=ST.log[p++], n=ST.log[p++]; const ty=[]; for(let q=0;q<n;q++) ty.push(ST.log[p++]); pl.seat=seat; pl.types=ty; } }
  return {g,sc:{total:sc.total,defendersWin:sc.defendersWin,ups:sc.ups}};
}
function run(op,buryT,ts,tr){
  const D=op.declSeat, hand33=op.hands[D].map(c=>c.id%54).concat(op.kT);       // 33 张牌种
  const cnt=new Uint8Array(54); for(const t of hand33) cnt[t]++; for(const t of buryT) cnt[t]--;
  const mine=[]; for(let t=0;t<54;t++) for(let k=0;k<cnt[t];k++) mine.push(t);
  if(mine.length!==25) throw new Error('扣底不是手里的 8 张');
  const hands=op.hT.map((h,s)=>s===D?mine:h);
  const {g,sc}=rollout(hands,buryT,ts,tr,D);
  const o=C.outcome(sc.total,sc.defendersWin);
  return {bury:buryT.slice().sort((a,b)=>a-b),A:C.keptMetrics(mine,buryT,ts,tr),B:C.playMetrics(g),o};
}
const XV={xv1:{maxVoid:1,ptsRule:'strong'},xv2:{maxVoid:2,ptsRule:'strong'},xv3:{maxVoid:2,ptsRule:'never'},xv4:{maxVoid:2,ptsRule:'free'},xv5:{maxVoid:2,ptsRule:'light'}};

const fd=fs.openSync(OUT,'a'); let k=0; const t0=Date.now();
for(let i=0;i<N;i++){
  if(i%NS!==SH) continue; const seed=S0+i; if(done.has(seed)) continue;
  const op=X.openGame(E,seed,{learn:[true,true],learnDec:dn,oppDec:dn,rb:'mix'});
  const ts=op.ts, tr=op.level, D=op.declSeat;
  const hand33c=op.hands[D].concat(op.buried), hand33=hand33c.map(c=>c.id%54);
  const row={seed,declSeat:D,ts,tr,hand33:hand33.slice().sort((a,b)=>a-b),v:{}};
  row.v.net=run(op,op.kT,ts,tr);
  row.v.eng=run(op,E.aiDiscard(hand33c.slice(),op.trump).map(c=>c.id%54).sort((a,b)=>a-b),ts,tr);
  for(const [nm,o] of Object.entries(XV)) row.v[nm]=run(op,C.expertBury(hand33,ts,tr,o),ts,tr);
  if(SRCH>0&&i%SRCH===0){
    const st=BS.stateFromOpening(op);
    const r=S.search(st,{n0:8,keep:4,n1:24});
    row.v.srch=run(op,r.types.slice(),ts,tr); row.srchChanged=r.changed;
  }
  fs.writeSync(fd,JSON.stringify(row)+'\n'); k++;
  if(k%25===0) console.log(`[shard ${SH}] ${k} 手,最近 seed ${seed},${((Date.now()-t0)/k/1000).toFixed(2)} s/手`);
}
console.log(`[shard ${SH}] 完成,新写 ${k} 个,${((Date.now()-t0)/1000).toFixed(0)} s`);
