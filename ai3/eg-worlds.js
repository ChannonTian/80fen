/* ai3/eg-worlds.js —— 收官搜索的世界抽样:在内核状态 st 上,只用座位 me 合法知道的东西,给别家三家(+ me 不是庄家时的底)抽一副牌。
 *   const W=require('./eg-worlds.js').create();
 *   W.prep(st,me,pins)        // pins:可选,4 × Uint8Array(54)(开局里公开亮出的牌,见 bury-search.pinsFromLog;按座位、牌种计张数)
 *   W.sample(st,rng,WST)      // 把 st 拷进 WST,别家手牌(和底)换成抽出来的;返回 WST
 * 用到的公开信息:没见过的牌(K.viewInfo:2 − 自己手里 − 出过的 − 自己是庄家时的底)、已暴露的断门(有效花色,主 = 4)、
 *   各家剩余张数、亮主亮出的牌(没出掉的钉在亮牌者手里;亮牌者是庄家且已断这门 → 在底里)。
 * 没用的:跟牌结构透露的「没有对子」、出牌习惯、底牌是庄家挑的(底按均匀算)。
 * 抽法:钉住的牌先放;其余牌随机排序后逐张放,落到每个允许位置的概率 ∝ 该位置剩余容量,放之前用 Hall 条件(5 个有效花色 × 4 个位置)
 *   确认剩下的还放得下 —— 不会走进死路;分布接近、但不严格等于约束下的均匀分布。 */
'use strict';
const K=require('./kernel.js');

function create(){
  const U=new Uint8Array(54), V=new Uint8Array(20), PL=new Uint8Array(216);
  const W={me:0,seats:[0,0,0],hasKit:false,cap:[0,0,0,0],allow:new Uint8Array(5),fixed:[[],[],[],[]],free:[],n0:new Int32Array(5),eff:null,usedPins:true};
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
  W.prep=function(st,me,pins){
    K.viewInfo(st,me,U,V);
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
    W.cap=b.cap; W.fixed=b.fixed; W.free=b.free; W.n0=b.n0;
    return W;
  };
  const OUT=[[],[],[],[]];
  W.sample=function(st,rng,WST){
    const n=Int32Array.from(W.n0), cap=W.cap.slice(), cards=W.free.slice(), eff=W.eff;
    for(let i=cards.length-1;i>0;i--){ const j=(rng()*(i+1))|0; const x=cards[i]; cards[i]=cards[j]; cards[j]=x; }
    for(let j=0;j<4;j++){ OUT[j].length=0; for(const t of W.fixed[j]) OUT[j].push(t); }
    for(const t of cards){
      const g=eff[t]; let m=W.allow[g];
      for(;;){
        let tot=0; for(let j=0;j<4;j++) if(m>>j&1) tot+=cap[j];
        if(tot<=0) throw new Error('eg-worlds: 走进死路');
        let r=rng()*tot, j=0, last=-1;
        for(j=0;j<4;j++){ if(!(m>>j&1)||cap[j]<=0) continue; last=j; r-=cap[j]; if(r<0) break; }
        if(j===4) j=last;
        n[g]--; cap[j]--;
        if(feas(n,cap)){ OUT[j].push(t); break; }
        n[g]++; cap[j]++; m&=~(1<<j);
      }
    }
    K.copy(WST,st);
    for(let j=0;j<3;j++){ const s=W.seats[j], b=s*54; WST.hand.fill(0,b,b+54); for(const t of OUT[j]) WST.hand[b+t]++; }
    if(W.hasKit){ WST.kitty.fill(0); let kp=0; for(const t of OUT[3]){ WST.kitty[t]++; kp+=K.PTS[t]; } WST.kittyPts=kp; }
    return WST;
  };
  W.out=OUT;
  return W;
}
module.exports={create};
