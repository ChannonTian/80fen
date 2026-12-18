/* ai3/eg-lik.js —— 收官猜牌的「像不像」:一个抽出的世界,能多好地解释别家已经出过的牌(和庄家扣的底)。
 *   const LK=require('./eg-lik.js').create(L,K,playPol,buryNet);
 *   LK.play(WST,me,minHn)   // 从开打重放到现在:别家每次出牌(候选 > 1、出牌时手里 ≤ minHn 张)在打牌网络 softmax 下的对数概率之和
 *   LK.bury(WST)            // 底牌在扣底网络下的对数概率(8 步自回归;顺序取「每步在剩下的底牌里挑网络最想扣的」,是一个下界近似)
 * WST:抽出的世界(K 状态,别家手牌 + 底已换);开打时的手牌 = 现在的手牌 + 各自出过的牌。网络 = 我们自己的(对方真实是谁不知道)。 */
'use strict';
const BF=require('./bury-feat.js');
function create(L,K,pol,buryNet){
  const R=K.newState(), CB=new Uint8Array(64), H=[[],[],[],[]], KT=[], C=new Uint8Array(54);
  const BS=new Uint8Array(BF.SD), BC=new Uint8Array(64*BF.CD), BSC=new Float32Array(64);
  function start(W){
    for(let s=0;s<4;s++){ const h=H[s]; h.length=0; for(let t=0;t<54;t++) for(let k=0;k<W.hand[s*54+t];k++) h.push(t); }
    for(let p=0;p<W.logLen;){ const sd=W.log[p], n=W.log[p+1]; for(let k=0;k<n;k++) H[sd].push(W.log[p+2+k]); p+=2+n; }
    KT.length=0; for(let t=0;t<54;t++) for(let k=0;k<W.kitty[t];k++) KT.push(t);
  }
  function play(W,me,minHn){
    start(W);
    K.reset(R,H,KT,W.ts,W.tr,W.declarer);
    let ll=0;
    for(let p=0;p<W.logLen;){
      const sd=W.log[p], n=W.log[p+1];
      if(sd!==me&&R.hn[sd]<=minHn){
        const nc=L.evalPolicy(pol,R);
        if(nc>1){
          for(let k=0;k<n;k++) C[W.log[p+2+k]]++;
          let hit=-1;
          for(let i=0;i<nc&&hit<0;i++){ const q=K.pos[i]; if(pol.buf[q]!==n) continue;
            let ok=true; for(let k=1;k<=n;k++) if(--C[pol.buf[q+k]]<0) ok=false;
            for(let k=1;k<=n;k++) C[pol.buf[q+k]]++;
            if(ok) hit=i; }
          for(let k=0;k<n;k++) C[W.log[p+2+k]]=0;
          if(hit>=0){ let m=-Infinity; for(let i=0;i<nc;i++) if(pol.sc[i]>m) m=pol.sc[i];
            let z=0; for(let i=0;i<nc;i++) z+=Math.exp(pol.sc[i]-m); ll+=pol.sc[hit]-m-Math.log(z); }
        }
      }
      CB[0]=n; for(let k=0;k<n;k++) CB[1+k]=W.log[p+2+k];
      if(R.nPlays===0) K.playLeadRaw(R,CB,0); else K.playFollow(R,CB,0);
      p+=2+n;
    }
    return ll;
  }
  function bury(W){
    start(W);
    const d=W.declarer, types=H[d].concat(KT), bc=BF.mkCtx(types,W.ts,W.tr);
    for(const t of KT) C[t]++;
    let ll=0;
    for(let k=0;k<8;k++){
      const nc=BF.step(bc,BS,BC); buryNet.scores(BS,BC,nc,BSC);
      let m=-Infinity, ch=-1;
      for(let i=0;i<nc;i++){ if(BSC[i]>m) m=BSC[i]; const t=bc.inv[bc.cslot[i]]; if(C[t]>0&&(ch<0||BSC[i]>BSC[ch])) ch=i; }
      let z=0; for(let i=0;i<nc;i++) z+=Math.exp(BSC[i]-m);
      ll+=BSC[ch]-m-Math.log(z);
      C[bc.inv[bc.cslot[ch]]]--; BF.take(bc,ch);
    }
    return ll;
  }
  return {play,bury,R};
}
module.exports={create};
