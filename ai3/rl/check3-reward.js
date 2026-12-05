/* ai3/rl/check3-reward.js —— 自检 b:真实开局的整局(OP.run + 内核打牌)
 *   1. 内核算出的局末结果(score:total / 胜负 / 升级数)和效用(L.utility),与「同一手牌序列交给引擎重放」的 scoreRound / levelUtility 逐局对照(两队各一次);
 *   2. 交给 playKernelGame 的开局状态(hands / 底 / 主 / 庄家 / 级数)与 OP.run 产出的一致:
 *      牌守恒(4×25 + 底 8 = 108 张互异)、内核 reset 后的手牌 / 底 / 主 / 庄与 op 一致、庄家 25 张 + 底 = 重发后那副牌的 25 + 8、非庄家手牌 = 那副牌里原来的手牌。
 *   node ai3/rl/check3-reward.js [--games=600] [--init=ai3/out/rl3/init3]    (一半局用采样的亮主 / 扣底 / 打牌网络,一半 argmax;一部分局造反重发) */
'use strict';
const path=require('path');
const X=require('./lib3.js'), {L,K,OP}=X;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const G=+arg('games','600'), INIT=path.resolve(arg('init','ai3/out/rl3/init3'));
const E=require('../../ai2/sim.js').loadEngine();
const T=X.loadTriple(INIT,E,'t'), decS=X.mkDecider(E,T,true), decA=X.mkDecider(E,T,false);
let badScore=0, badU=0, nU=0, maxDu=0, badState=0, redeal=0, noDecl=0, illegal=0, nTr=0; const msgs=[];
const bad=(m)=>{ badState++; if(msgs.length<8) msgs.push(m); };
const sortT=a=>a.map(c=>c.id%54).sort((x,y)=>x-y).join(',');
for(let g=0;g<G;g++){
  const seed=470000000+g*13, sample=g%2===0, dec=sample?decS:decA, rb=g%5===0?'redeal':'mix';
  const trace=[]; X.seedRngs(T,seed);
  const {op,res}=X.playGame(E,seed,{learn:[true,true],cur:T,learnDec:dec,oppDec:dec,opp:T,rec:null,gi:0,rb,noPlayRec:true,greedy:!sample,trace,rngS:K.makeRng(seed*977+5)});
  if(op.redeals) redeal++; if(!op.curDecl) noDecl++;
  // ---- 2. 开局状态 ----
  const {hands,buried,trump,declSeat}=op;
  const ids=new Set(); for(const h of hands){ if(h.length!==25) bad(`seed ${seed} 手牌张数 ${h.length}`); h.forEach(c=>ids.add(c.id)); } buried.forEach(c=>ids.add(c.id));
  if(buried.length!==8||ids.size!==108) bad(`seed ${seed} 牌不守恒:底 ${buried.length} 张,互异 ${ids.size} 张`);
  const st=K.newState(); K.reset(st,op.hT,op.kT,op.ts,op.level,op.declSeat);
  for(let s=0;s<4;s++){ const t=new Array(54).fill(0); hands[s].forEach(c=>t[c.id%54]++); for(let k=0;k<54;k++) if(st.hand[s*54+k]!==t[k]){ bad(`seed ${seed} 内核手牌与 op 不符 seat ${s}`); break; } }
  { const t=new Array(54).fill(0); buried.forEach(c=>t[c.id%54]++); for(let k=0;k<54;k++) if(st.kitty[k]!==t[k]){ bad(`seed ${seed} 内核底与 op 不符`); break; } }
  if(st.ts!==(trump.suit?'SHDC'.indexOf(trump.suit):4)||st.tr!==trump.rank||op.level!==trump.rank||st.declarer!==declSeat||st.cur!==declSeat) bad(`seed ${seed} 主 / 级数 / 庄不符`);
  const deal=E.dealRound(op.dealSeed,op.first);
  for(let s=0;s<4;s++){ if(s===declSeat) continue; if(sortT(hands[s])!==sortT(deal.hands[s])) bad(`seed ${seed} 非庄家 ${s} 手牌与重发后那副牌不符`); }
  { const a=[...hands[declSeat],...buried].map(c=>c.id).sort((x,y)=>x-y).join(), b=[...deal.hands[declSeat],...deal.kitty].map(c=>c.id).sort((x,y)=>x-y).join();
    if(a!==b) bad(`seed ${seed} 庄家 25 张 + 底 与那副牌的 25 + 底 不符`); }
  // ---- 1. 引擎重放同一手牌序列 ----
  const hh=hands.map(h=>h.slice()), declTeam=declSeat%2; let leader=declSeat, defPts=0, lastW=declSeat, lastLead=1, ti=0, ok=true;
  const nTricks=trace.length/4;
  for(let t=0;t<nTricks&&ok;t++){
    const plays=[];
    for(let i=0;i<4;i++){
      const tr=trace[t*4+i], seat=(leader+i)%4; if(tr.seat!==seat){ ok=false; break; }
      const used=new Set(), cards=[];
      for(const ty of tr.types){ const c=hh[seat].find(x=>x.id%54===ty&&!used.has(x.id)); if(!c){ ok=false; break; } used.add(c.id); cards.push(c); }
      if(!ok) break;
      if(i>0){ const lead=E.classify(plays[0].cards,trump); if(!E.isLegalFollow(hh[seat],lead,cards,trump)) illegal++; }
      cards.forEach(c=>E.removeCard(hh[seat],c)); plays.push({seat,cards});
    }
    if(!ok) break;
    const r=E.resolveTrick(plays,trump); leader=r.winner; lastW=r.winner; lastLead=plays[0].cards.length; if(r.winner%2!==declTeam) defPts+=r.points; nTr++;
  }
  if(!ok||hh.some(h=>h.length)){ badScore++; if(msgs.length<8) msgs.push(`seed ${seed} 重放失败`); continue; }
  const es=E.scoreRound({defPoints:defPts,kitty:buried,defWonLastTrick:lastW%2!==declTeam,lastLeadSize:lastLead});
  const eups=es.defendersWin?es.defenderLevelsUp:es.declarerLevelsUp;
  if(es.total!==res.total||es.defendersWin!==res.defendersWin||eups!==res.ups||declTeam!==res.declTeam){ badScore++; if(msgs.length<8) msgs.push(`seed ${seed} 得分不符 引擎 ${es.total}/${es.defendersWin}/${eups} 内核 ${res.total}/${res.defendersWin}/${res.ups}`); }
  for(const team of [0,1]){ const ue=E.levelUtility(es,team,declTeam), uk=L.utility(res,team,res.declTeam); nU++; const d=Math.abs(ue-uk); if(d>maxDu) maxDu=d; if(d>1e-12) badU++; }
}
msgs.forEach(m=>console.log('  !',m));
console.log(`真实开局整局 ${G} 局(采样 / argmax 各半,每 5 局一个造反重发局;重发 ${redeal} 局,无人亮主 ${noDecl} 局),${nTr} 墩:`);
console.log(`  得分(total / 胜负 / 升级数 / 庄队)与引擎 scoreRound 不一致 ${badScore};levelUtility 不一致 ${badU}/${nU}(最大差 ${maxDu});内核跟牌在引擎里不合法 ${illegal}`);
console.log(`  开局状态(牌守恒 / 内核 reset 一致 / 庄家 25 + 底 / 非庄家手牌)不一致 ${badState}`);
process.exit(badScore||badU||badState?1:0);
