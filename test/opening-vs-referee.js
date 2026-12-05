/* 验收:ai3/opening.js 的比赛语义({contest:true})对 contest/referee.js 的开局段逐局一致。
 *   node test/opening-vs-referee.js [局数=2000] [起始种子=1]
 * 做法:同一个 (种子, 整场状态 M, 造反规则) 各跑一遍
 *   · 裁判:referee.playRound,四座位都是 contest/baseline.js 的基线(包一层记事件);出牌用廉价随机合法手(开局之后不关心)
 *   · 本模块:opening.run({contest:true}),四座位都是 engineDecider(...,'contest')(包同一层记事件)
 * 比对:事件流(每次 onDeal / onRebel / discard 调用:座位、已发张数、当时的亮主、手牌指纹)、定主、庄家、重发次数、扣的 8 张、亮主者与强度。 */
'use strict';
const path=require('path'); const ROOT=path.join(__dirname,'..'); process.chdir(ROOT);
const {load}=require('../contest/engine.js'), {makeBaseline}=require('../contest/baseline.js');
const REF=require('../contest/referee.js'), O=require('../ai3/opening.js');
const N=+process.argv[2]||2000, S0=+process.argv[3]||1;
const {E,AI}=load(process.env.BUILD||'80fen-test.html');
const base=makeBaseline(AI,'b');
const fp=ids=>{ let h=17; for(const x of ids) h=(h*31+x+1)>>>0; return h; };
const dk=d=>d?`${d.seat}${d.suit}${d.strength}`:'-';

let ev=null;
const wrapRef=()=>({
  onDeal(v){ ev.push(`D${v.seat}/${v.hand.length}/${dk(v.curDecl)}/${v.rebelHappened?1:0}/${v.trumpRank}/${fp(v.hand.map(c=>c.id))}`); return base.onDeal(v); },
  onRebel(v){ ev.push(`R${v.seat}/${fp(v.hand.map(c=>c.id))}`); return base.onRebel(v); },
  discard(v){ const r=base.discard(v); ev.push(`B${v.seat}/${fp(v.hand.map(c=>c.id))}/${r.map(c=>c.id).sort((a,b)=>a-b).join(',')}`); return r; },
  lead(v){ return E.aiLead(v.hand,v.trump,E.rng(v.hand.length*7+v.seat)); },
  follow(v,plays){ return E.genFollow(v.hand,E.classify(plays[0].cards,v.trump),v.trump,E.rng(v.hand.length*13+v.seat)); },
});
const refAI=wrapRef();
const dec=O.engineDecider(AI,process.env.NEG?'ui':'contest'); // NEG=1:反例对照(换成界面决策器,应当出不一致)
const myDec={
  decl(D){ ev.push(`D${D.seat}/${D.vis.length}/${dk(D.curDecl)}/${D.rebelHappened?1:0}/${D.trumpRank}/${fp(D.vis.map(c=>c.id))}`); return dec.decl(D); },
  lowRebel(v){ ev.push(`R${v.seat}/${fp(v.hand.map(c=>c.id))}`); return dec.lowRebel(v); },
  discard(h,t,c){ const r=dec.discard(h,t,c); ev.push(`B${c.seat}/${fp(h.map(x=>x.id))}/${r.map(x=>x.id).sort((a,b)=>a-b).join(',')}`); return r; },
  trusted:true,
};
const pickFR=r=>['scramble','scramble','scramble','redeal','off'][Math.floor(r()*5)];
let mism=0, n=0, nRedeal=0, nDecl=0, nRe=0, nCtr=0, nScr=0; const kinds={};
const rr=E.rng(987654321);
for(let i=0;i<N;i++){
  const seed=S0+i, M=O.sampleMatch(rr), fr=pickFR(rr), scr=rr()<0.1;
  const matchSeed=seed*7+3, nextSeed=k=>((matchSeed*100003+k*7919)>>>0), seed0=nextSeed(0);
  // 裁判
  ev=[];
  const st={E,M:{levels:M.levels.slice(),dealer:M.dealer,round:M.round,played:M.played.slice(),past:[]},aiOf:()=>refAI,
    opt:{gates:[2,5,10,13],fullRebel:fr,logPlays:true,engine:E},vio:[new REF.Violations(),new REF.Violations()],
    redeals:0,scrambleNext:scr&&M.dealer>=0,
    nextSeed:(()=>{let c=0;return ()=>nextSeed(c++);})(),
    fallbackDiscard:(h,t)=>AI.aiDiscard(h,t),fallbackLead:(h,t,rd)=>AI.aiLead(h,t,rd)};
  const R=REF.playRound(st), evR=ev;
  // 本模块
  ev=[];
  const mm={levels:M.levels.slice(),dealer:M.dealer,round:M.round,played:M.played.slice(),scramble:scr&&M.dealer>=0};
  const o=O.run(AI,seed0,mm,{deciders:()=>myDec,contest:true,fullRebel:fr,nextSeed:k=>nextSeed(k)});
  const evO=ev;
  const bad=[];
  if(evR.join('|')!==evO.join('|')) bad.push('events');
  if(R.trump.suit!==o.trump.suit||R.trump.rank!==o.trump.rank) bad.push('trump');
  if(R.declSeat!==o.declSeat) bad.push('declSeat');
  if(R.redealCount!==o.redeals) bad.push('redeals');
  if(R.declBy!==o.declBy||R.declStrength!==o.declStrength) bad.push('declBy');
  if(R.deal.buried.slice().sort((a,b)=>a-b).join()!==o.buried.map(c=>c.id).sort((a,b)=>a-b).join()) bad.push('buried');
  if(R.deal.kitty.join()!==o.kitty.map(c=>c.id).join()) bad.push('kitty');
  n++; if(o.redeals) nRedeal++; if(o.declBy>=0) nDecl++;
  nRe+=evO.filter(e=>e[0]==='R').length>0?1:0;
  if(o.curDecl&&o.curDecl.strength>=3) nCtr++; if(!o.dealerKnown) nScr++;
  if(bad.length){ mism++; for(const b of bad) kinds[b]=(kinds[b]||0)+1; if(mism<=5) console.log('MISMATCH',seed,JSON.stringify(M),fr,scr,bad.join(','),'\n R:',evR.slice(-4).join('|'),'\n O:',evO.slice(-4).join('|')); }
}
console.log(`rounds ${n}  mismatches ${mism} ${JSON.stringify(kinds)}`);
console.log(`coverage: redealt rounds ${nRedeal}  rounds with a decl ${nDecl}  rebel-asked rounds ${nRe}  final counter(王对) ${nCtr}  final round 无庄盘 ${nScr}`);
