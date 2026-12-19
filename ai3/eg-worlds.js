/* ai3/eg-worlds.js —— 收官搜索的世界抽样:在内核状态 st 上,只用座位 me 合法知道的东西,给别家三家(+ me 不是庄家时的底)抽一副牌。
 *   const W=require('./eg-worlds.js').create();
 *   W.prep(st,me,pins)        // pins:可选,4 × Uint8Array(54)(开局里公开亮出的牌,见 bury-search.pinsFromLog;按座位、牌种计张数)
 *   W.sample(st,rng,WST)      // 把 st 拷进 WST,别家手牌(和底)换成抽出来的;返回 WST
 * 用到的公开信息:没见过的牌(K.viewInfo:2 − 自己手里 − 出过的 − 自己是庄家时的底)、已暴露的断门(有效花色,主 = 4)、
 *   各家剩余张数、亮主亮出的牌(没出掉的钉在亮牌者手里;亮牌者是庄家且已断这门 → 在底里)。
 * 可选(prep 的第 4 个参数 opt):
 *   opt.nopair —— 跟牌结构透露的「这门没对子了」:领出里有 need 对、某家这门跟满了却只跟了 cp < need 对 → 那一刻起这家这门没有对子(硬约束)。
 *   opt.kodds  —— 底牌是庄家挑的:牌类 → 进底几率比(ai3/kitty-odds.json 的 odds,牌类见 cat());先按几率比逐张挑满底,再把其余牌均匀分给三家。
 *   opt.bel    —— 读牌网络(ai3/bel-net.js):函数 (st,me,pins,W)→Float32Array(216),下标 牌种*4+位置(下家/对家/上家/底)= 一张该牌落在该位置的概率;有它时放牌权重 ∝ q·剩余容量/初始容量,底也走这条路(不用 kodds)。
 *   opt.leak   —— 只给量尺子用(偷看):把这个比例的没见过的牌钉到真实位置(opt.leakSeed 定挑哪些),看猜得更准能值多少。
 * 没用的:出牌习惯。
 * 抽法:钉住的牌先放;其余牌随机排序后逐张放,落到每个允许位置的概率 ∝ 该位置剩余容量,放之前用 Hall 条件(5 个有效花色 × 4 个位置)
 *   确认剩下的还放得下 —— 不会走进死路;分布接近、但不严格等于约束下的均匀分布。 */
'use strict';
const K=require('./kernel.js');

function create(){
  const U=new Uint8Array(54), V=new Uint8Array(20), PL=new Uint8Array(216), NP=new Uint8Array(20), KW=new Float64Array(54), CNT=new Uint8Array(216);
  const W={me:0,seats:[0,0,0],hasKit:false,cap:[0,0,0,0],allow:new Uint8Array(5),fixed:[[],[],[],[]],free:[],n0:new Int32Array(5),eff:null,usedPins:true,
    np:null,kw:null,npFail:0,q:null,cap0:null};
  /* Hall:每个有效花色子集 G,G 里剩下的牌数 ≤ G 能去的位置的剩余容量之和 */
  function feas(n,cap){
    for(let G=1;G<32;G++){
      let sn=0, sl=0;
      for(let g=0;g<5;g++) if(G>>g&1){ sn+=n[g]; sl|=W.allow[g]; }
      if(!sn) continue;
      let sc=0; for(let j=0;j<4;j++) if(sl>>j&1) sc+=cap[j];
      if(sn>sc) return false;
    }
    return true;
  }
  W.prep=function(st,me,pins,opt){
    opt=opt||{};
    K.viewInfo(st,me,U,V);
    W.np=opt.nopair?noPairs(st,NP):null;
    if(opt.kodds){ for(let t=0;t<54;t++){ const o=opt.kodds[cat(t,st.ts,st.tr)]; KW[t]=o>0?o:1e-3; } W.kw=KW; } else W.kw=null;
    PL.fill(0); for(let p=0;p<st.logLen;){ const sd=st.log[p], n=st.log[p+1]; for(let k=0;k<n;k++) PL[sd*54+st.log[p+2+k]]++; p+=2+n; }
    const eff=st.tbl.eff, decl=st.declarer, hasKit=me!==decl, seats=[1,2,3].map(k=>(me+k)&3);
    W.me=me; W.seats=seats; W.hasKit=hasKit; W.eff=eff;
    for(let g=0;g<5;g++){ let m=hasKit?8:0; for(let j=0;j<3;j++) if(!V[seats[j]*5+g]) m|=1<<j; W.allow[g]=m; }
    const build=(usePins)=>{
      const cap=[st.hn[seats[0]],st.hn[seats[1]],st.hn[seats[2]],hasKit?8:0], rem=Uint8Array.from(U), fixed=[[],[],[],[]];
      if(usePins&&pins) for(let j=0;j<3;j++){
        const s=seats[j];
        for(let t=0;t<54;t++){
          let n=pins[s][t]-PL[s*54+t]; if(n<=0) continue;
          let slot=j;
          if(V[s*5+eff[t]]){ if(s===decl&&hasKit) slot=3; else continue; }
          for(let k=0;k<n&&rem[t]>0&&cap[slot]>0;k++){ fixed[slot].push(t); rem[t]--; cap[slot]--; }
        }
      }
      const free=[], n0=new Int32Array(5);
      for(let t=0;t<54;t++) for(let k=0;k<rem[t];k++){ free.push(t); n0[eff[t]]++; }
      return {cap,fixed,free,n0};
    };
    let b=build(true); W.usedPins=true;
    const tot=b.cap[0]+b.cap[1]+b.cap[2]+b.cap[3];
    if(tot!==b.free.length) throw new Error(`eg-worlds: 没见过的牌 ${b.free.length} ≠ 容量 ${tot}`);
    if(!feas(b.n0,b.cap)){ b=build(false); W.usedPins=false; if(!feas(b.n0,b.cap)) throw new Error('eg-worlds: 约束无解'); }
    if(opt.leak>0){                                     // 量尺子用(偷看):随机把 leak 比例的没见过的牌钉到真实位置(st 须是真实状态)
      const tr=[]; for(let j=0;j<4;j++){ const c=new Int32Array(54);
        for(let t=0;t<54;t++) c[t]=j<3?st.hand[seats[j]*54+t]:(hasKit?st.kitty[t]:0);
        for(const t of b.fixed[j]) c[t]--; tr.push(c); }
      const cp=[]; for(const t of b.free){ let j=0; while(tr[j][t]<=0) j++; tr[j][t]--; cp.push([t,j]); }
      const lr=K.makeRng(((opt.leakSeed||1)*40503+17)>>>0);
      for(let i=cp.length-1;i>0;i--){ const k=(lr()*(i+1))|0; const x=cp[i]; cp[i]=cp[k]; cp[k]=x; }
      const nl=Math.round(opt.leak*cp.length), free=[], n0=new Int32Array(5), fixed=b.fixed.map(a=>a.slice()), cap=b.cap.slice();
      for(let i=0;i<cp.length;i++){ const [t,j]=cp[i]; if(i<nl){ fixed[j].push(t); cap[j]--; } else { free.push(t); n0[eff[t]]++; } }
      b={cap,fixed,free,n0};
    }
    W.cap=b.cap; W.fixed=b.fixed; W.free=b.free; W.n0=b.n0;
    W.q=null;
    if(opt.bel){ W.cap0=b.cap.slice(); W.q=opt.bel(st,me,pins,W); W.kw=null; }   // 读牌网络:q[牌种*4+位置] = 一张该牌落在该位置的概率(已按允许位置归一),放牌时权重 q·cap/cap0
    return W;
  };
  const OUT=[[],[],[],[]], BW=new Float64Array(4);
  /* 按容量逐张放(t 不能进的位置:断门、或「这门没对子」且这家已有一张 t);走进死路返回 false */
  function place(cards,n,cap,np){
    const eff=W.eff;
    for(const t of cards){
      const g=eff[t]; let m=W.allow[g];
      if(np) for(let j=0;j<3;j++) if(np[W.seats[j]*5+g]&&CNT[j*54+t]) m&=~(1<<j);
      for(;;){
        let tot=0;
        if(W.q){ for(let j=0;j<4;j++) if((m>>j&1)&&cap[j]>0){ BW[j]=(W.q[t*4+j]+1e-6)*cap[j]/W.cap0[j]; tot+=BW[j]; } else BW[j]=0; }
        else for(let j=0;j<4;j++) if(m>>j&1) tot+=cap[j];
        if(tot<=0){ if(np) return false; throw new Error('eg-worlds: 走进死路'); }
        let r=rng0()*tot, j=0, last=-1;
        if(W.q){ for(j=0;j<4;j++){ if(BW[j]<=0) continue; last=j; r-=BW[j]; if(r<0) break; } }
        else for(j=0;j<4;j++){ if(!(m>>j&1)||cap[j]<=0) continue; last=j; r-=cap[j]; if(r<0) break; }
        if(j===4) j=last;
        n[g]--; cap[j]--;
        if(feas(n,cap)){ OUT[j].push(t); CNT[j*54+t]++; break; }
        n[g]++; cap[j]++; m&=~(1<<j);
      }
    }
    return true;
  }
  let rng0=null;
  function once(rng,np){
    rng0=rng;
    const n=Int32Array.from(W.n0), cap=W.cap.slice(), eff=W.eff;
    let cards=W.free.slice();
    CNT.fill(0);
    for(let j=0;j<4;j++){ OUT[j].length=0; for(const t of W.fixed[j]){ OUT[j].push(t); CNT[j*54+t]++; } }
    if(W.kw&&cap[3]>0){                                  // 先按进底几率比挑满底(挑了会让剩下的放不下就换一张)
      const ok=new Uint8Array(cards.length); ok.fill(1);
      while(cap[3]>0){
        let tot=0; for(let i=0;i<cards.length;i++) if(ok[i]) tot+=W.kw[cards[i]];
        if(tot<=0) throw new Error('eg-worlds: 底挑不满');
        let r=rng()*tot, i=0, last=-1;
        for(i=0;i<cards.length;i++){ if(!ok[i]) continue; last=i; r-=W.kw[cards[i]]; if(r<0) break; }
        if(i===cards.length) i=last;
        const t=cards[i], g=eff[t];
        n[g]--; cap[3]--;
        if(feas(n,cap)){ OUT[3].push(t); CNT[3*54+t]++; cards.splice(i,1); ok.copyWithin(i,i+1); }
        else { n[g]++; cap[3]++; ok[i]=0; }
      }
      cards=cards.slice(0,cards.length);
    }
    for(let i=cards.length-1;i>0;i--){ const j=(rng()*(i+1))|0; const x=cards[i]; cards[i]=cards[j]; cards[j]=x; }
    return place(cards,n,cap,np);
  }
  W.sample=function(st,rng,WST){
    let ok=false;
    for(let k=0;k<30&&!ok;k++) ok=once(rng,W.np);
    if(!ok){ W.npFail++; once(rng,null); }
    K.copy(WST,st);
    for(let j=0;j<3;j++){ const s=W.seats[j], b=s*54; WST.hand.fill(0,b,b+54); for(const t of OUT[j]) WST.hand[b+t]++; }
    if(W.hasKit){ WST.kitty.fill(0); let kp=0; for(const t of OUT[3]){ WST.kitty[t]++; kp+=K.PTS[t]; } WST.kittyPts=kp; }
    return WST;
  };
  W.out=OUT;
  return W;
}
/* 牌类(相对主花色 ts、级牌 tr):J 大小王,L 级牌,T2..TA 主花色非级牌,N2..NA 副牌 */
const RK='23456789TJQKA';
function cat(t,ts,tr){
  if(t>=52) return 'J';
  const s=(t/13)|0, r=t%13+2;
  if(r===tr) return 'L';
  return (s===ts?'T':'N')+RK[r-2];
}
/* 跟牌透露的「没对子」:NP[座位*5+有效花色] = 1 */
function noPairs(st,NP){
  const eff=st.tbl.eff, lg=st.log, C=new Uint8Array(54);
  NP.fill(0);
  let p=0, i=0, ls=0, need=0;
  while(p<st.logLen){
    const sd=lg[p], n=lg[p+1];
    if((i&3)===0){
      ls=eff[lg[p+2]]; need=0;
      for(let k=0;k<n;k++) if(++C[lg[p+2+k]]===2) need++;
      for(let k=0;k<n;k++) C[lg[p+2+k]]=0;
    } else if(need>0){
      let inS=0, cp=0;
      for(let k=0;k<n;k++){ const t=lg[p+2+k]; if(eff[t]===ls){ inS++; if(++C[t]===2) cp++; } }
      for(let k=0;k<n;k++) C[lg[p+2+k]]=0;
      if(inS===n&&cp<need) NP[sd*5+ls]=1;
    }
    p+=2+n; i++;
  }
  return NP;
}
module.exports={create,cat,noPairs};
