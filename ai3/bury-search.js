/* ai3/bury-search.js —— 扣底搜索(v1):庄家知道 33 张时,生成一批候选扣法,在按已知信息重抽的别家手牌上用出牌网络把整手打完,选平均奖励最高的。
 *
 *   const BS=require('./bury-search.js');
 *   const S=BS.create({E,play,nets:{n773:BuryPolicy,n758:BuryPolicy}});   // play = NetPolicy(c0773/play,argmax);nets 各自带 rng 字段
 *   const st=BS.stateFromOpening(op);                                     // 从开局结果(OP.run 的返回)取扣底那一刻庄家合法知道的东西
 *   const r=S.search(st,{n0:8,keep:4,n1:24});  // → {cards(8 张牌对象),types,table:[{src,types,mean,se,n,pts,lv}],best,rollouts}
 *
 * 状态 st(只含庄家合法知道的):{seed(确定性用),declSeat,hand33(33 张牌对象),trump:{suit|null,rank},levels,dealerKnown,dealer,declLog(亮主 / 加固 / 反主的公开亮牌记录)}。
 * 世界抽样:别家三座各 25 张;未见的 75 张(108 − 庄家 33)均匀随机分给三座,但开局里公开亮出过的牌(declLog)钉在亮牌者手里。
 *   v1 忽略的公开信息:谁「没」亮主 / 没反主(只看了前几张牌的决定,信息很弱)、低分造反的问询结果(只在 rb=redeal 模式下、够格者说「不反」才有,弱信息)、
 *   亮主时机。估计偏差小(让别家主牌 / 对子的分布略偏均匀),没有量化。
 * 评价:每个候选在同一批世界(共同随机数)上从第 1 墩起四家都用 c0773/play argmax 打完(= playGame 扣底后的打法),
 *   每个 rollout 的结果取庄家队视角:reward = L.utility(res,庄队,庄队) = (守方赢 ? −1 : 升级数) + 0.008 × (200 − total)(rl3 学习器给扣底步的回报,rlcore3 GAE 末步 = 这个)、
 *   pts = 100 − total(= 每局得分 − 100)、lv = (庄队升级 − 守方升级) / 2(eval-vs3 的 级/局 口径)。total 已含底牌分 × 倍数。
 * 逐轮淘汰:全部候选 × n0 个世界 → 取均值前 keep 个(c0773 argmax 恒留) × 再 n1 个世界 → 均值最高者;并列取 c0773 argmax(其次候选顺序靠前者)。 */
'use strict';
const K=require('./kernel.js');
const L=require('./rl/lib.js');
const SUITC='SHDC';
const typeOf=c=>c.suit==='X'?(c.rank===15?52:53):SUITC.indexOf(c.suit)*13+c.rank-2;

/* ---- 公开亮牌 → 各座位被钉住的牌(座位 → 牌种 → 张数) ---- */
function pinsFromLog(st){
  const pins=[0,1,2,3].map(()=>new Uint8Array(54));
  for(const e of st.declLog||[]){
    if(e.seat===st.declSeat) continue;                    // 庄家自己的牌本来就在 33 张里
    const rank=st.dealerKnown?st.levels[st.dealer%2]:st.levels[e.seat%2];
    let t=-1, n=0;
    if(e.suit===null||e.suit===undefined){ if(e.strength>=4){ t=53; n=2; } else if(e.strength===3){ t=52; n=2; } }
    else{ t=SUITC.indexOf(e.suit)*13+rank-2; n=e.strength>=2?2:1; }
    if(t>=0&&pins[e.seat][t]<n) pins[e.seat][t]=n;
  }
  return pins;
}

function stateFromOpening(op){
  return {seed:op.seed,declSeat:op.declSeat,hand33:op.hands[op.declSeat].concat(op.buried),trump:{suit:op.trump.suit,rank:op.trump.rank},
    levels:op.M.levels.slice(),dealerKnown:op.dealerKnown,dealer:op.M.dealer,declLog:op.declLog.map(e=>({...e}))};
}

/* ---- 世界抽样:返回 3 个别家座位的牌种数组(下标 = 座位号,庄家座位为 null) ---- */
function prepWorld(st){
  const cnt=new Uint8Array(54); for(const c of st.hand33) cnt[typeOf(c)]++;
  const pins=pinsFromLog(st), pool=[], need=[25,25,25,25];
  for(let t=0;t<54;t++){
    let left=2-cnt[t]; for(let s=0;s<4;s++) left-=pins[s][t];
    if(left<0) throw new Error('钉住的牌与庄家手牌冲突:牌种 '+t);
    for(let k=0;k<left;k++) pool.push(t);
  }
  let np=0; for(let s=0;s<4;s++){ if(s===st.declSeat){ need[s]=0; pins[s].fill(0); } else{ let n=0; for(let t=0;t<54;t++) n+=pins[s][t]; need[s]-=n; np+=need[s]; } }
  if(np!==pool.length) throw new Error('未见牌数不对 '+np+' vs '+pool.length);
  return {cnt,pins,pool,need};
}
function sampleWorld(st,P,rng){
  const pool=P.pool.slice();
  for(let i=pool.length-1;i>0;i--){ const j=(rng()*(i+1))|0; const x=pool[i]; pool[i]=pool[j]; pool[j]=x; }
  const hands=[null,null,null,null]; let q=0;
  for(let s=0;s<4;s++){
    if(s===st.declSeat) continue;
    const h=[]; for(let t=0;t<54;t++) for(let k=0;k<P.pins[s][t];k++) h.push(t);
    for(let k=0;k<P.need[s];k++) h.push(pool[q++]);
    hands[s]=h;
  }
  return hands;
}
const worldSeed=(seed,w)=>((seed*1000003+w*7919+17)>>>0);

/* ---- 候选扣法(牌种多重集,8 个)---- */
function tableOf(st){
  const ts=st.trump.suit?SUITC.indexOf(st.trump.suit):4;
  return K.tbl(ts,st.trump.rank);
}
function mkCands(S,st,opts){
  const T=tableOf(st), types=st.hand33.map(typeOf).sort((a,b)=>a-b), cnt=new Uint8Array(54); for(const t of types) cnt[t]++;
  const isT=t=>T.eff[t]===4, pts=t=>T.pts[t];
  const suitLen=new Uint8Array(5); for(const t of types) suitLen[T.eff[t]]++;
  /* 越小越想埋:非主非分按点数升序(同点数取该门更短的),再非主分牌,最后主牌 */
  const keep=t=>isT(t)?1000+T.ord[t]:pts(t)>0?500+pts(t)*10+T.ord[t]:T.ord[t]*4+(3-Math.min(3,suitLen[T.eff[t]]>>2));
  const byKeep=types.slice().sort((a,b)=>keep(a)-keep(b)||a-b);
  const fill=(chosen)=>{                              // chosen:牌种数组(≤8),补到 8 张:从没选的里按 keep 升序
    const c=cnt.slice(); for(const t of chosen) c[t]--;
    const out=chosen.slice();
    for(const t of byKeep){ if(out.length>=8) break; if(c[t]>0){ c[t]--; out.push(t); } }
    return out.sort((a,b)=>a-b);
  };
  const cands=[], seen=new Set();
  const add=(src,arr)=>{ if(!arr||arr.length!==8) return; const a=arr.slice().sort((x,y)=>x-y), k=a.join(','); if(seen.has(k)) return; seen.add(k); cands.push({src,types:a}); };
  const netPick=(pol,sample)=>pol.choose(st.hand33,st.trump,null,{sample,record:false}).cards.map(typeOf);
  const eng=S.E.aiDiscard(st.hand33.slice(),st.trump).map(typeOf);
  const b773=netPick(S.nets.n773,false), b758=S.nets.n758?netPick(S.nets.n758,false):null;
  add('n773',b773);
  if(b758) add('n758',b758);
  add('eng',eng);
  /* (a) 分牌留在手里:把埋进去的分牌(5/10/K)换成手里最低的非分非主牌 */
  const swapPts=(base)=>{
    const c=cnt.slice(); for(const t of base) c[t]--;
    const rep=byKeep.filter(t=>!isT(t)&&pts(t)===0);
    const out=[]; const used=new Uint8Array(54);
    for(const t of base){
      if(pts(t)>0){ let r=-1; for(const u of rep){ if(c[u]-used[u]>0){ r=u; break; } } if(r>=0){ used[r]++; out.push(r); continue; } }
      out.push(t);
    }
    return out;
  };
  add('keepPts773',swapPts(b773));
  if(b758) add('keepPts758',swapPts(b758));
  /* (c3) 不埋主:把埋进去的主牌换成手里最低的非主牌 */
  const swapTrump=(base)=>{
    const c=cnt.slice(); for(const t of base) c[t]--;
    const rep=byKeep.filter(t=>!isT(t)); const used=new Uint8Array(54), out=[];
    for(const t of base){
      if(isT(t)){ let r=-1; for(const u of rep){ if(c[u]-used[u]>0){ r=u; break; } } if(r>=0){ used[r]++; out.push(r); continue; } }
      out.push(t);
    }
    return out;
  };
  add('noTrump773',swapTrump(b773));
  /* (c1) 分全埋:非主分牌里分高的先埋,凑满 8 张(底分守方抠到底牌时 ×倍数,庄家保得住末墩就是白赚) */
  const ptList=byKeep.filter(t=>!isT(t)&&pts(t)>0).sort((a,b)=>pts(b)-pts(a)||T.ord[a]-T.ord[b]);
  add('maxPts',fill(ptList.slice(0,8)));
  /* (b) 断一门:每个非主花色(≤8 张)全埋,其余补最低牌 */
  const sufs=[]; for(let s=0;s<4;s++) if(suitLen[s]>=1&&suitLen[s]<=8) sufs.push(s);
  for(const s of sufs) add('void'+s,fill(types.filter(t=>T.eff[t]===s)));
  /* (c2) 断两门 */
  const pairs=[];
  for(let i=0;i<sufs.length;i++) for(let j=i+1;j<sufs.length;j++) if(suitLen[sufs[i]]+suitLen[sufs[j]]<=8) pairs.push([sufs[i],sufs[j]]);
  /* 网络采样:T1 = c0773 τ=1(网络很尖,多半都落回 argmax,去重后只剩零星几个);T2 / T3 = 分数头 ×0.5 / ×0.33(温度 2 / 3)的副本,多出些不同的扣法 */
  const samp=S.nets.samp||[{tag:'smp773',pol:S.nets.n773,n:opts.nSample===undefined?6:opts.nSample}];
  for(const sp of samp){
    sp.pol.rng=K.makeRng(worldSeed(st.seed,999983+sp.tag.length*17+sp.n));
    for(let i=0,tries=0;i<sp.n&&tries<5*sp.n;tries++){ const before=cands.length; add(sp.tag,netPick(sp.pol,true)); if(cands.length>before) i++; }
  }
  for(const [a,b] of pairs) add('void'+a+b,fill(types.filter(t=>T.eff[t]===a||T.eff[t]===b)));
  const allow=opts.srcs?new Set(opts.srcs.concat(['n773'])):null;     // 试点结论:void* / maxPts / keepPts* 平均比 c0773 argmax 差 0.3~0.6 reward,几乎只会靠噪声赢 → 门检里砍掉
  const cap=opts.maxCands||20;
  return cands.filter(c=>!allow||allow.has(c.src)).slice(0,cap);
}

/* ---- 搜索器 ---- */
function create(o){
  const S={E:o.E,play:o.play,nets:o.nets,rollouts:0,rolloutMs:0};
  const ST=K.newState();
  /* 一次 rollout:hands = 4 个座位的牌种数组(庄家座位已去掉扣的 8 张),kit = 8 个牌种。返回结果对象(重用,调用方立刻取走) */
  const RES={total:0,defendersWin:false,ups:0,declTeam:0};
  S.rollout=function(hands,kit,ts,level,declSeat,rngSeed){
    K.reset(ST,hands,kit,ts,level,declSeat);
    const pol=S.play; pol.rng=K.makeRng(rngSeed);
    while(!K.done(ST)){
      const n=L.evalPolicy(pol,ST); let i=0;
      if(n>1) i=L.argmax(pol.sc,n);
      const pos=K.pos[i];
      if(ST.nPlays===0) K.playLead(ST,pol.buf,pos); else K.playFollow(ST,pol.buf,pos);
    }
    const sc=K.score(ST);
    RES.total=sc.total; RES.defendersWin=sc.defendersWin; RES.ups=sc.ups; RES.declTeam=ST.declarer&1;
    S.rollouts++;
    return RES;
  };
  S.outcome=function(r){                       // 庄家队视角的三个尺度
    const dw=r.defendersWin, decUp=dw?0:r.ups, defUp=dw?1+r.ups:0;
    return {rew:L.utility(r,r.declTeam,r.declTeam),pts:100-r.total,lv:(decUp-defUp)/2};
  };
  /* 把候选 c(牌种)放进世界 hands(别家座位)里打一遍 */
  S.runCand=function(st,P,cand,worldHands,seedForRng){
    const T=st.trump, ts=T.suit?SUITC.indexOf(T.suit):4;
    const cnt=P.cnt.slice(); for(const t of cand.types) cnt[t]--;
    const mine=[]; for(let t=0;t<54;t++) for(let k=0;k<cnt[t];k++) mine.push(t);
    const hands=worldHands.slice(); hands[st.declSeat]=mine;
    return S.outcome(S.rollout(hands,cand.types,ts,T.rank,st.declSeat,seedForRng));
  };
  S.candidates=(st,opts)=>mkCands(S,st,opts||{});
  S.prep=prepWorld;
  S.world=(st,P,w)=>sampleWorld(st,P,K.makeRng(worldSeed(st.seed,w)));
  /* 全表评价(试点用):每个候选 × nW 个世界,返回 {cands,rew,pts,lv}(Float32Array[c][w]) */
  S.evalAll=function(st,opts){
    opts=opts||{}; const cands=S.candidates(st,opts), P=prepWorld(st), nW=opts.nW||64, nc=cands.length;
    const rew=cands.map(()=>new Float32Array(nW)), pts=cands.map(()=>new Float32Array(nW)), lv=cands.map(()=>new Float32Array(nW));
    for(let w=0;w<nW;w++){
      const wh=S.world(st,P,w);
      for(let c=0;c<nc;c++){ const r=S.runCand(st,P,cands[c],wh,worldSeed(st.seed,w)^0x5bd1e995); rew[c][w]=r.rew; pts[c][w]=r.pts; lv[c][w]=r.lv; }
    }
    return {cands,rew,pts,lv,nW};
  };
  /* 逐轮淘汰搜索 */
  S.search=function(st,opts){
    opts=Object.assign({n0:8,keep:4,n1:24,keepBase:true},opts||{});
    const cands=S.candidates(st,opts), P=prepWorld(st), nc=cands.length, r0=S.rollouts;
    const rew=cands.map(()=>[]), pts=cands.map(()=>[]), lv=cands.map(()=>[]);
    const run=(ids,w0,w1)=>{
      for(let w=w0;w<w1;w++){
        const wh=S.world(st,P,w);
        for(const c of ids){ const r=S.runCand(st,P,cands[c],wh,worldSeed(st.seed,w)^0x5bd1e995); rew[c].push(r.rew); pts[c].push(r.pts); lv[c].push(r.lv); }
      }
    };
    const mean=a=>a.reduce((x,y)=>x+y,0)/a.length;
    let alive=cands.map((_,i)=>i);
    run(alive,0,opts.n0);
    if(opts.n1>0&&nc>opts.keep){
      const order=alive.slice().sort((a,b)=>mean(rew[b])-mean(rew[a])||a-b);
      alive=order.slice(0,opts.keep);
      if(opts.keepBase&&!alive.includes(0)) alive.push(0);
      run(alive,opts.n0,opts.n0+opts.n1);
    }
    let best=alive[0];
    for(const c of alive) if(mean(rew[c])>mean(rew[best])+1e-12||(Math.abs(mean(rew[c])-mean(rew[best]))<=1e-12&&c<best)) best=c;
    const sd=(a)=>{ const m=mean(a); return Math.sqrt(a.reduce((x,y)=>x+(y-m)*(y-m),0)/Math.max(1,a.length-1)); };
    const table=cands.map((c,i)=>({src:c.src,types:c.types,n:rew[i].length,mean:rew[i].length?mean(rew[i]):null,se:rew[i].length>1?sd(rew[i])/Math.sqrt(rew[i].length):null,
      pts:rew[i].length?mean(pts[i]):null,lv:rew[i].length?mean(lv[i]):null}));
    /* 把牌种换成手里的牌对象 */
    const pool=st.hand33.slice(), cards=cands[best].types.map(t=>{ const k=pool.findIndex(c=>typeOf(c)===t); return pool.splice(k,1)[0]; });
    return {cards,types:cands[best].types,best,table,rollouts:S.rollouts-r0,changed:best!==0};
  };
  return S;
}

module.exports={create,stateFromOpening,prepWorld,sampleWorld,pinsFromLog,worldSeed,typeOf};
