/* ai3/view-state.js —— 从引擎「view」(自己的手牌 + 平铺出牌历史 + 主 + 庄 + 已知底)重建 ai3 内核状态。
 * pnet-hook(验收尺子的场景类)和 engines/build-nn.js 生成的浏览器端 nn 引擎共用这一份。
 *
 *   const r=rebuildFromView(st,view,plays,opts);   // r={} 成功;r={skip:原因} 信息不全 / 内核表示不了
 *   view={seat,hand,trump,declSeat,history:[{seat,cards}],buriedKnown};plays=本墩已出的牌(空 = 领出)
 *   opts.rawLead:历史里的领出用 playLeadRaw 原样放进去,不过甩牌校验。
 *     别家手牌是补出来的,真实历史里成功的甩牌对着补的牌可能「不成立」被 playLead 改出;
 *     历史是已发生的事实,不该再判一遍。pnet-hook 保持 false(= 旧行为,逐字节一致)。
 * 别家手牌 = 他们在 history / plays 里出过的牌 + 从没见过的牌里确定性补满
 * (网络的演员 / 候选特征不看别家手牌,ai3/rl/check-actor-feat.js 验过,所以补什么不影响选牌)。
 * 牌种用花色 / 点数算,不依赖 id。 */
'use strict';
const KERN=require('./kernel.js');
const typeOf=c=>c.suit==='X'?(c.rank===15?52:53):'SHDC'.indexOf(c.suit)*13+c.rank-2;
const tsOf=trump=>trump.suit?'SHDC'.indexOf(trump.suit):4;
const KBUF=new Uint8Array(64);

function rebuildFromView(st,view,plays,opts){
  plays=plays||[]; const rawLead=!!(opts&&opts.rawLead);
  const hist=view.history||[], all=[...hist,...plays], seat=view.seat, tr=view.trump;
  if(view.declSeat==null||!tr||!view.hand||seat==null) return {skip:'缺 declSeat / trump / hand / seat'};
  const cnt=new Uint8Array(54), add=c=>{ cnt[typeOf(c)]++; };
  view.hand.forEach(add); all.forEach(p=>p.cards.forEach(add));
  const buried=(seat===view.declSeat&&view.buriedKnown)?view.buriedKnown:[]; buried.forEach(add);
  for(let t=0;t<54;t++) if(cnt[t]>2) return {skip:'某牌已知张数 >2(场景牌面不是一副真牌)'};
  const L=view.hand.length, need=[0,0,0,0], hs=[[],[],[],[]];
  for(let s=0;s<4;s++) need[s]=s===seat?0:L;
  for(const p of plays) if(p.seat!==seat) need[p.seat]=Math.max(0,L-p.cards.length);
  for(const p of all) for(const c of p.cards) hs[p.seat].push(typeOf(c));
  view.hand.forEach(c=>hs[seat].push(typeOf(c)));
  const pool=[]; for(let t=0;t<54;t++) for(let k=cnt[t];k<2;k++) pool.push(t);
  if(pool.length<need[0]+need[1]+need[2]+need[3]) return {skip:'没见过的牌不够补满别家手牌'};
  const rng=KERN.makeRng(12345); for(let i=pool.length-1;i>0;i--){ const j=(rng()*(i+1))|0; const x=pool[i]; pool[i]=pool[j]; pool[j]=x; }
  let q=0; for(let s=0;s<4;s++) for(let k=0;k<need[s];k++) hs[s].push(pool[q++]);
  KERN.reset(st,hs,buried.map(typeOf),tsOf(tr),tr.rank,view.declSeat);
  const first=all.length?all[0].seat:seat; st.leader=st.cur=first;
  for(const p of all){
    if(st.cur!==p.seat) return {skip:'历史出牌顺序对不上(轮到的座位与场景不符)'};
    const ts=p.cards.map(typeOf).sort((a,b)=>a-b); KBUF[0]=ts.length; for(let k=0;k<ts.length;k++) KBUF[1+k]=ts[k];
    if(st.nPlays===0){
      if(rawLead) KERN.playLeadRaw(st,KBUF,0);
      else if(KERN.playLead(st,KBUF,0)!==0) return {skip:'历史里的领出内核不认(甩牌不成立)'};
    } else KERN.playFollow(st,KBUF,0);
  }
  if(st.cur!==seat) return {skip:'重放后轮到的不是被问的座位'};
  if((st.nPlays===0)!==(plays.length===0)) return {skip:'重放后本墩状态与场景不符'};
  return {};
}
module.exports={rebuildFromView,typeOf,tsOf};
