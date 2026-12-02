/* ai3/pnet-hook.js —— 让验收尺子用「策略网络」代替现引擎打牌阶段(领出 / 跟牌)。
 * 语义与 test/ai-h2h.js 的 PNET 完全一致:
 *   PNET=<权重目录>[:agree][:early](或逗号分隔的 flag)
 *   被测方的打牌阶段由 ai3 策略网络 argmax 决定;亮主 / 埋底仍用引擎;
 *   early = 手里 > 12 张用网络、≤ 12 张交还引擎(带收官搜索);agree 在尺子里被忽略(只有 ai-h2h 统计一致率)。
 * 不设 PNET 时 create() 返回 null,尺子里一切照旧。
 *
 * 用法(整局类尺子:ai-pool / records-seat-swap):
 *   const hook=require('../ai3/pnet-hook.js').create(process.env.PNET);       // 可能是 null
 *   开打前   hook.begin(hands, buried, trump, declSeat)                          // hands:四家手牌(已扣底)
 *   轮到被测座位  if(hook.use(hands[seat].length)) cards=hook.pick(hands[seat]); // 否则交还引擎
 *   每一手(四家都要,已过 checkThrow / 合法性修正)  hook.sync(cards, isLead)
 * 用法(场景类尺子:ai-scenarios):hook.fromView(view, plays) —— 从场景给的局面重建内核状态再选牌。
 * 牌种用花色 / 点数算,不依赖 id(牌谱重放的 id 是 'c0' 这样的字符串);数字 id 时与 id%54 相同。 */
'use strict';
const KERN=require('./kernel.js'), NetPolicy=require('./policy.js'), Net=require('./net.js');
const typeOf=c=>c.suit==='X'?(c.rank===15?52:53):'SHDC'.indexOf(c.suit)*13+c.rank-2;
const tsOf=trump=>trump.suit?'SHDC'.indexOf(trump.suit):4;

function create(spec){
  if(!spec) return null;
  const [dir,flag]=spec.split(':'), fl=(flag||'').split(',');
  const st=KERN.newState(), P=new NetPolicy(Net.load(dir),KERN.makeRng(1)), KBUF=new Uint8Array(64);
  const hook={
    dir, early:fl.includes('early'), P, st, nnet:0, nsync:0, nskip:0, skips:{},
    begin(hands,buried,trump,declSeat){
      KERN.reset(st,hands.map(h=>h.map(typeOf)),buried.map(typeOf),tsOf(trump),trump.rank,declSeat);
    },
    use(handLen){ return !(hook.early&&handLen<=12); },
    /* 网络在当前内核状态上选一手,映射成 hand 里的牌对象 */
    pick(hand){
      const i=P.choose(st), p=KERN.pos[i], L=P.buf[p], used=new Set(), out=[];
      for(let k=0;k<L;k++){ const t=P.buf[p+1+k], c=hand.find(x=>typeOf(x)===t&&!used.has(x)); used.add(c); out.push(c); }
      hook.nnet++; return out;
    },
    sync(cards,isLead){
      const ts=cards.map(typeOf).sort((a,b)=>a-b); KBUF[0]=ts.length; for(let k=0;k<ts.length;k++) KBUF[1+k]=ts[k];
      if(isLead){ if(KERN.playLead(st,KBUF,0)!==0) hook.nsync++; } else KERN.playFollow(st,KBUF,0);
    },
    /* 场景类:view={seat,hand,trump,declSeat,history(平铺的 {seat,cards}),buriedKnown},plays=本墩已出的牌(空 = 领出)。
     * 别家手牌 = 他们在 history / plays 里出过的牌 + 从没见过的牌里确定性补满(网络特征不看别家手牌,所以补什么不影响选牌)。
     * 返回 {cards,reason} 或 {skip:原因}(信息不全 / 内核表示不了)。 */
    fromView(view,plays){
      const r=hook.rebuild(view,plays); if(r.skip){ hook.nskip++; hook.skips[r.skip]=(hook.skips[r.skip]||0)+1; return r; }
      return {cards:hook.pick(view.hand),reason:'策略网络',cand:P.lastN};
    },
    rebuild(view,plays){
      plays=plays||[]; const hist=view.history||[], all=[...hist,...plays], seat=view.seat, tr=view.trump;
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
        if(st.nPlays===0){ if(KERN.playLead(st,KBUF,0)!==0) return {skip:'历史里的领出内核不认(甩牌不成立)'}; } else KERN.playFollow(st,KBUF,0);
      }
      if(st.cur!==seat) return {skip:'重放后轮到的不是被问的座位'};
      if((st.nPlays===0)!==(plays.length===0)) return {skip:'重放后本墩状态与场景不符'};
      return {};
    },
    /* 候选集对账:网络在 rebuild 出来的内核状态上的候选集合,和引擎(E)判的合法出牌是否一致。先要 rebuild 成功。
     *  跟牌:把手里所有同张数的牌组合(按牌种去重)用 E.isLegalFollow 过一遍,与网络候选逐个比;组合 > 30 万则不比(返回 skip)。
     *  领出:非甩牌的单张 / 对子 / 拖拉机,≤ 4 张的与暴力枚举(E.classify 判型)逐个比,更长的只查「E.classify 认得」;甩牌候选只计数。
     *  返回 {kind,netN,legalN,extra:[网络有引擎不认],missing:[引擎认网络没有],throws} 或 {skip}。 */
    checkCands(E,view,plays){
      plays=plays||[]; const hand=view.hand, tr=view.trump, K=KERN;
      const buf=new Uint8Array(1<<16), key=ts=>ts.slice().sort((a,b)=>a-b).join(',');
      const lead=plays.length===0; let n=lead?K.enumLeads(st,buf,2):K.enumFollows(st,buf,256);
      if(n<0) return {skip:'候选超 cap(网络会降级抽样,不整套比)'};
      const net=new Map(); for(let i=0;i<n;i++){ const p=K.pos[i], L=buf[p], ts=[]; for(let k=0;k<L;k++) ts.push(buf[p+1+k]); net.set(key(ts),ts); }
      const types=hand.map(typeOf), cards=hand;
      const combos=(k,cb)=>{ const idx=[]; const rec=(st0)=>{ if(idx.length===k){ cb(idx); return; }
        for(let i=st0;i<types.length;i++){ if(i>st0&&types[i]===types[i-1]&&false) continue; idx.push(i); rec(i+1); idx.pop(); } }; rec(0); };
      const binom=(a,b)=>{ let r=1; for(let i=1;i<=b;i++) r=r*(a-b+i)/i; return r; };
      const legal=new Map(); let throws=0;
      if(!lead){
        const lc=E.classify(plays[0].cards,tr), k=plays[0].cards.length;
        if(binom(hand.length,k)>3e5) return {skip:`C(${hand.length},${k}) 组合太多`};
        combos(k,idx=>{ const cs=idx.map(i=>cards[i]); if(E.isLegalFollow(hand,lc,cs,tr)){ const ts=idx.map(i=>types[i]); legal.set(key(ts),ts); } });
        const extra=[...net.keys()].filter(x=>!legal.has(x)), missing=[...legal.keys()].filter(x=>!net.has(x));
        return {kind:'follow',netN:net.size,legalN:legal.size,extra,missing,throws:0};
      }
      const extra=[], seenBig=[];
      for(const [kk,ts] of net){
        const cs=[]; const used=new Set(); let okc=true;
        for(const t of ts){ const c=cards.find(x=>typeOf(x)===t&&!used.has(x)); if(!c){ okc=false; break; } used.add(c); cs.push(c); }
        if(!okc){ extra.push(kk+'(手里没有)'); continue; }
        const cl=E.classify(cs,tr); if(!cl){ extra.push(kk+'(classify 不认)'); continue; }
        if(cl.type==='throw'){ throws++; continue; }
        if(ts.length<=4) continue; // 在下面与暴力枚举比
      }
      const legalSmall=new Map();
      for(let k=1;k<=4;k++){ if(binom(hand.length,k)>3e5) continue;
        combos(k,idx=>{ const cs=idx.map(i=>cards[i]); const cl=E.classify(cs,tr); if(cl&&cl.type!=='throw'){ const ts=idx.map(i=>types[i]); legalSmall.set(key(ts),ts); } }); }
      const netSmall=[...net.entries()].filter(([kk,ts])=>ts.length<=4&&!extra.some(x=>x.startsWith(kk+'(')));
      const nsKeys=new Set(netSmall.filter(([kk,ts])=>{ const cs=[],used=new Set(); for(const t of ts){ const c=cards.find(x=>typeOf(x)===t&&!used.has(x)); used.add(c); cs.push(c); } const cl=E.classify(cs,tr); return cl&&cl.type!=='throw'; }).map(x=>x[0]));
      for(const kk of nsKeys) if(!legalSmall.has(kk)) extra.push(kk+'(暴力枚举里没有)');
      const missing=[...legalSmall.keys()].filter(x=>!nsKeys.has(x));
      return {kind:'lead',netN:net.size,legalN:legalSmall.size,extra,missing,throws};
    },
    summary(){
      const s=P.stat;
      return `[PNET] 网络接管 ${hook.nnet} 手(领出 ${s.lead} / 跟牌 ${s.follow},降级或超 cap ${s.over}),内核同步不符 ${hook.nsync}`;
    },
  };
  return hook;
}
module.exports={create,typeOf,tsOf,KERN};
