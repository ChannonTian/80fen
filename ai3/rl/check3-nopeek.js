/* ai3/rl/check3-nopeek.js —— 自检 d:亮主 / 扣底演员的特征不随「别家手牌 / 底牌」的重排而变。
 *   对每个 (种子, 观察座位 s):A = 原发牌;B = 同一副牌,但 s 以外三家的手牌(亮主检查时连同底)洗牌重新分给他们(s 的手牌不动);
 *   决策器 = 谁都不亮、不造反(公开信息两边完全一样),s 座位的亮主决策点逐个记 (局面行 S, 候选行 C, 候选数)、s 是庄家时再记扣底每一步的 (S, C),A / B 逐字节比。
 *   同时用「别家手牌排列」做对照:确认这个检验灵敏 —— 换成「改变 s 自己的一张牌」后特征必须变。
 *   node ai3/rl/check3-nopeek.js [--seeds=300] [--init=ai3/out/rl3/init3] */
'use strict';
const path=require('path');
const X=require('./lib3.js'), {K,OP}=X;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const NS=+arg('seeds','300'), INIT=path.resolve(arg('init','ai3/out/rl3/init3'));
const E=require('../../ai2/sim.js').loadEngine();
const T=X.loadTriple(INIT,E,'t');
const hex=(...a)=>a.map(x=>Buffer.from(x).toString('hex')).join('|');
function observe(EE,seed,s,mode){
  const M=X.matchOf(E,seed), out={bid:[],bury:[]};
  const dec={trusted:false,name:'spy',
    decl(D){ if(D.seat===s){ const legal=D.legal(); if(legal.length){ const r=T.bid.decide(Object.assign(Object.create(D),{legal:()=>legal}),{sample:false}); out.bid.push(hex(r.feat.S,r.feat.C)+':'+r.feat.nc); } else out.bid.push('nolegal'); } return null; },
    lowRebel:()=>false,
    discard(hand,trump,ctx){ if(ctx.seat===s){ const r=T.bury.choose(hand,trump,ctx,{sample:false}); for(const st of r.steps) out.bury.push(hex(st.S,st.C)+':'+st.nc); return r.cards; } return E.aiDiscard(hand,trump); } };
  const op=OP.run(EE,seed,M,{deciders:()=>dec,fullRebel:'off'});
  out.declSeat=op.declSeat; return out;
}
/* 改发牌:s 以外三家的 25 张(mode 'hands')/ 三家 25 张 + 底(mode 'all')洗牌重分 */
function permuted(seed,s,mode){
  const rng=K.makeRng(seed*7+s+(mode==='all'?1000:0));
  const EE=Object.create(E);
  EE.dealRound=(aseed,first)=>{
    const d=E.dealRound(aseed,first), hands=d.hands.map(h=>h.slice()), kitty=d.kitty.slice();
    const others=[0,1,2,3].filter(x=>x!==s), pool=[]; others.forEach(o=>pool.push(...hands[o])); if(mode==='all') pool.push(...kitty);
    for(let i=pool.length-1;i>0;i--){ const j=(rng()*(i+1))|0; const x=pool[i]; pool[i]=pool[j]; pool[j]=x; }
    let k=0; others.forEach(o=>{ hands[o]=pool.slice(k,k+hands[o].length); k+=hands[o].length; });
    const nk=mode==='all'?pool.slice(k,k+kitty.length):kitty;
    return {hands,kitty:nk};
  };
  return EE;
}
let nBid=0, nBury=0, badBid=0, badBury=0, noChange=0, nSens=0;
for(let i=0;i<NS;i++){
  const seed=480000000+i;
  for(let s=0;s<4;s++){
    const A=observe(E,seed,s);
    const B=observe(permuted(seed,s,'all'),seed,s);         // 别家手牌 + 底 洗牌:亮主特征必须不变
    nBid+=A.bid.length; if(A.bid.join('\n')!==B.bid.join('\n')) badBid++;
    // 扣底:s 是庄家时,别家手牌洗牌(底属于庄家的 33 张,不动)→ 扣底特征不变;非庄家的「底」不进任何特征(亮主检查已含底洗牌)
    const C=observe(permuted(seed,s,'hands'),seed,s);
    if(A.declSeat===s){ nBury+=A.bury.length; if(A.bury.join('\n')!==C.bury.join('\n')) badBury++; }
    if(A.bid.join('\n')!==C.bid.join('\n')) badBid++;
  }
}
// 灵敏度:把 s 自己的手牌换一张,亮主特征应该变
{ let changed=0, tot=0;
  for(let i=0;i<40;i++){ const seed=480000000+i, s=i%4, A=observe(E,seed,s);
    const EE=Object.create(E); EE.dealRound=(aseed,first)=>{ const d=E.dealRound(aseed,first), hands=d.hands.map(h=>h.slice()), o=(s+1)%4; const t=hands[s][3]; hands[s][3]=hands[o][3]; hands[o][3]=t; return {hands,kitty:d.kitty}; };
    const B=observe(EE,seed,s); tot++; if(A.bid.join('\n')!==B.bid.join('\n')) changed++; }
  nSens=changed; noChange=tot-changed; console.log(`灵敏度对照:换 s 自己一张牌后亮主特征变了 ${changed}/${tot} 个 (座位,种子)`); }
console.log(`${NS} 个种子 × 4 个观察座位:亮主决策点 ${nBid} 个,扣底步 ${nBury} 个;亮主特征随别家手牌 / 底变了的 (座位,种子) ${badBid},扣底特征随别家手牌变了 ${badBury}`);
process.exit(badBid||badBury||nSens===0?1:0);
