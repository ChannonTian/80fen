/* ai3/rl/eval-bury-search.js —— 扣底搜索的内核门检,协议同 eval-vs3 --only=bury(配对种子 × 换座位,真实开局,全 argmax),可分片、可续跑。
 *   node ai3/rl/eval-bury-search.js --mode=search|net [--bury=<扣底网络目录>(net 模式)] --seed0=130000000 --n=2000 --shard=0 --nshard=7 --out=<前缀> [--n0=8 --keep=4 --n1=24]
 * 新方 = 扣底换成 search(搜索选的 8 张)或 net(--bury 的网络 argmax),其余全是 c0773;旧方 = c0773 三件套。
 * search 模式:先用 c0773 把开局打到扣底那一刻(开局与扣底方无关:扣底是开局最后一步),搜索,再用「返回搜索结果的扣底」整局重打;庄家在新方这一队才换扣底。
 * 每种子一行 JSONL:{seed,P,PL,...}(P / PL = eval-vs3 里的同名量,合并脚本 bury-gate-merge.js 照 eval-vs3 的公式算)。 */
'use strict';
const fs=require('fs'), path=require('path');
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const MODE=arg('mode','search'), S0=+arg('seed0','130000000'), N=+arg('n','2000'), SH=+arg('shard','0'), NS=+arg('nshard','1'), RB=arg('rb','mix');
const SP={n0:+arg('n0','16'),keep:+arg('keep','4'),n1:+arg('n1','16'),srcs:arg('srcs','n758,eng,smpT1,smpT2,smpT3').split(',').filter(Boolean)};
const OUT=path.resolve(arg('out','ai3/out/bury-search/gate-'+MODE))+`-${SH}.jsonl`;
fs.mkdirSync(path.dirname(OUT),{recursive:true});
const {X,BS,E,T,S}=require('./bury-env.js').setup();
const po=T;                                              // 旧方 = c0773 三件套
const dO=X.mkDecider(E,po,false);
let dN, pn=po;
if(MODE==='net'){
  const buryDir=path.resolve(arg('bury'));
  const bury=new X.BuryPolicy(X.CandNet.load(buryDir),null);
  pn={name:'new-bury',play:po.play,bid:po.bid,bury};
  dN=X.mkDecider(E,pn,false);
}
const netLv=(r,team)=>{ const defUp=r.defendersWin?1+r.ups:0, decUp=r.defendersWin?0:r.ups; const iAmDecl=team===r.declTeam; return {mine:iAmDecl?decUp:defUp, theirs:iAmDecl?defUp:decUp}; };
const done=new Set();
if(fs.existsSync(OUT)) for(const l of fs.readFileSync(OUT,'utf8').split('\n')){ if(!l.trim()) continue; try{ done.add(JSON.parse(l).seed); }catch(e){} }
const fd=fs.openSync(OUT,'a'); let k=0; const tStart=Date.now();
for(let i=0;i<N;i++){
  if(i%NS!==SH) continue; const seed=S0+i; if(done.has(seed)) continue;
  let dn=dN, info={};
  if(MODE==='search'){
    const op0=X.openGame(E,seed,{learn:[true,true],learnDec:dO,oppDec:dO,rb:RB});
    const st=BS.stateFromOpening(op0);
    const t0=Date.now(); const r=S.search(st,SP); const ms=Date.now()-t0;
    const want=r.types.slice();
    dn=Object.assign({},dO,{discard(hand,trump,ctx){
      if(ctx.seat!==op0.declSeat) throw new Error('庄家座位对不上 seed '+seed);
      const pool=hand.slice(), out=[];
      for(const t of want){ const j=pool.findIndex(c=>BS.typeOf(c)===t); if(j<0) throw new Error('搜索的牌不在手里 seed '+seed); out.push(pool.splice(j,1)[0]); }
      return out; }});
    info={ms,changed:r.changed?1:0,nc:r.table.length,roll:r.rollouts,src:r.table[r.best].src,decl:op0.declSeat&1};
  }
  const d2=[], l2=[];
  for(const nt of [0,1]){
    const {res}=X.playGame(E,seed,{learn:[nt===0,nt===1],cur:pn,learnDec:dn,opp:po,oppDec:dO,rec:null,gi:0,rb:RB,noPlayRec:true,greedy:true});
    const newPts=res.declTeam===nt?200-res.total:res.total; d2.push(newPts-(200-newPts));
    const lv=netLv(res,nt); l2.push(lv.mine-lv.theirs);
  }
  fs.writeSync(fd,JSON.stringify({seed,P:(d2[0]+d2[1])/2,PL:(l2[0]+l2[1])/2,...info})+'\n'); k++;
  if(k%10===0) console.log(`[${MODE} shard ${SH}] ${k} 个种子,${((Date.now()-tStart)/1000).toFixed(0)}s`);
}
console.log(`[${MODE} shard ${SH}] 完成,新写 ${k} 个`);
