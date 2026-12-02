/* 自检 c:演员特征(stateFeat)和候选特征不随另三家手牌 / 底牌的重排而变,全知特征(omniFeat)会变。
 *   node ai3/rl/check-actor-feat.js [--games=40] */
'use strict';
const path=require('path'), K=require('../kernel.js'), F=require('../feat.js'), {replayGame,readRecs}=require('../replay.js');
const G=+((process.argv.find(x=>x.startsWith('--games='))||'--games=40').slice(8));
const rng=K.makeRng(5), BUF=new Uint8Array(1<<16);
let dec=0, sBad=0, cBad=0, oChanged=0, oSame=0, n=0;
const cands=(st,seat)=>{ const nn=st.nPlays===0?K.enumLeads(st,BUF,2):K.enumFollows(st,BUF,256); if(nn<0) return null;
  const ctx=F.decisionCtx(st,seat), o=[]; for(let i=0;i<nn;i++){ const c=new Uint8Array(F.CD); F.candFeat(ctx,BUF,K.pos[i],c,0); o.push(Buffer.from(c).toString('hex')); } return o.sort().join('|'); };
for(const rec of readRecs(path.join(__dirname,'..','out','rec'))){
  if(n++>=G) break;
  replayGame(rec,(st)=>{
    const seat=st.cur; dec++;
    const S0=new Uint8Array(F.SD), O0=new Uint8Array(F.OD), S1=new Uint8Array(F.SD), O1=new Uint8Array(F.OD);
    F.stateFeat(st,seat,S0,0); F.omniFeat(st,seat,O0,0); const c0=cands(st,seat);
    const keepH=Uint8Array.from(st.hand), keepK=Uint8Array.from(st.kitty);
    const pool=[]; for(let p=0;p<4;p++) if(p!==seat) for(let t=0;t<54;t++) for(let c=0;c<st.hand[p*54+t];c++) pool.push(t);
    for(let i=pool.length-1;i>0;i--){ const j=(rng()*(i+1))|0; const x=pool[i]; pool[i]=pool[j]; pool[j]=x; }
    let o=0; for(let p=0;p<4;p++){ if(p===seat) continue; const hn=st.hn[p]; st.hand.fill(0,p*54,p*54+54); for(let q=0;q<hn;q++) st.hand[p*54+pool[o++]]++; }
    if(seat!==st.declarer){ st.kitty.fill(0); for(let q=0;q<8;q++) st.kitty[(rng()*54)|0]++; }   // 非庄家看不到底:随便改
    F.stateFeat(st,seat,S1,0); F.omniFeat(st,seat,O1,0); const c1=cands(st,seat);
    st.hand.set(keepH); st.kitty.set(keepK);
    if(Buffer.compare(Buffer.from(S0),Buffer.from(S1))) sBad++;
    if(c0!==c1) cBad++;
    if(Buffer.compare(Buffer.from(O0),Buffer.from(O1))) oChanged++; else oSame++;
  });
}
console.log(`${n-1} 局 ${dec} 个决策:演员特征变了 ${sBad},候选集 / 候选特征变了 ${cBad};全知特征随之变了 ${oChanged}、没变 ${oSame}(没变 = 另三家手牌恰好等价的少数决策)`);
process.exit(sBad||cBad?1:0);
