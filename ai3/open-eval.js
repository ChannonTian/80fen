/* ai3/open-eval.js —— 扣底 / 亮主网络的留出集指标(测试划分 = 种子划分 2,训练从没见过)。走生产路径(BuryPolicy / BidPolicy,JS 前向,argmax)。
 *   node ai3/open-eval.js bury <open-data 目录> <扣底网络目录> [最多样本数=40000]
 *   node ai3/open-eval.js bid  <open-data 目录> <亮主网络目录>
 *   node ai3/open-eval.js flow <种子起点> <局数> [--bid=<目录>] [--bury=<目录>]   同种子、同整场状态下:引擎四家 vs 网络四家(同样的骰子)整局开局,比较定主 / 庄家 / 底牌
 * 扣底:整套 8 张完全一致率 / 平均重合张数(/8)/ 埋进底的分(5 / 10 / K)分布与差 / 造出的断门数 vs 引擎。
 * 亮主:按权重还原的正确率(只算有合法选项的决策)/ 「要亮」的召回与精确 / 都要亮时选的选项一致率 / 加固项 / 边际头平均绝对误差。*/
'use strict';
const fs=require('fs'), path=require('path');
const OD=require('./open-data.js'), CandNet=require('./cand-net.js'), BuryPolicy=require('./bury-policy.js'), BidPolicy=require('./bid-policy.js'), OP=require('./opening.js');
const SUITC='SHDC';
const a=process.argv.slice(2);
const files=(dir,pre)=>fs.readdirSync(dir).filter(f=>new RegExp('^'+pre+'-\\d+\\.bin$').test(f)).sort((x,y)=>parseInt(x.slice(pre.length+1))-parseInt(y.slice(pre.length+1)));
const pts=t=>t<52?((t%13+2)===5?5:((t%13+2)===10||(t%13+2)===13)?10:0):0;
const hist=(arr,keys)=>{ const h={}; for(const k of keys) h[k]=0; for(const x of arr) h[Math.min(x,keys[keys.length-1])]++; return h; };

if(a[0]==='bury'){
  const dir=a[1], P=new BuryPolicy(CandNet.load(a[2]),()=>0.5), MAX=+(a[3]||40000);
  let n=0, exact=0, ov=0, pe=[], pn=[], ve=0, vn=0, vagree=0, ptdiff=0; const byTs={};
  const fakeCards=types=>{ const seen={}; return types.map(t=>{ const k=seen[t]=(seen[t]||0)+1; return {id:t+(k>1?54:0)}; }); };
  const effSide=(t,ts,rk)=>{ if(t>=52) return -1; const s=(t/13)|0, r=t%13+2; return (r===rk||s===ts)?-1:s; };
  outer: for(const f of files(dir,'bury')){
    const buf=fs.readFileSync(path.join(dir,f));
    for(let o=0;o+OD.BURY_REC<=buf.length;o+=OD.BURY_REC){
      const r=OD.readBury(buf,o); if(OD.split(r.seed)!==2) continue;
      const trump={suit:r.ts<4?SUITC[r.ts]:null,rank:r.rank};
      const res=P.choose(fakeCards(r.types),trump,{},{sample:false,record:false});
      const mine=res.types.slice().sort((x,y)=>x-y), eng=r.chosen.slice().sort((x,y)=>x-y);
      if(res.cards.length!==8||new Set(res.cards.map(c=>c.id)).size!==8) throw new Error('扣底不是 8 张互异的牌');
      const same=mine.join()===eng.join(); exact+=same?1:0;
      const cnt=new Map(); for(const t of eng) cnt.set(t,(cnt.get(t)||0)+1);
      let o8=0; for(const t of mine){ if(cnt.get(t)>0){ o8++; cnt.set(t,cnt.get(t)-1); } } ov+=o8;
      const pe_=eng.reduce((s,t)=>s+pts(t),0), pn_=mine.reduce((s,t)=>s+pts(t),0); pe.push(pe_); pn.push(pn_); ptdiff+=Math.abs(pe_-pn_);
      const voids=(ch)=>{ const have=[0,0,0,0], b=[0,0,0,0]; for(const t of r.types){ const s=effSide(t,r.ts,r.rank); if(s>=0) have[s]++; } for(const t of ch){ const s=effSide(t,r.ts,r.rank); if(s>=0) b[s]++; }
        let v=0; for(let s=0;s<4;s++) if(have[s]>0&&b[s]===have[s]) v++; return v; };
      const e_=voids(eng), m_=voids(mine); ve+=e_; vn+=m_; vagree+=e_===m_?1:0;
      const k=r.ts<4?'有主':'无主'; const b=byTs[k]||(byTs[k]={n:0,exact:0,ov:0}); b.n++; b.exact+=same?1:0; b.ov+=o8;
      if(++n>=MAX) break outer;
    }
  }
  const mean=x=>x.reduce((s,y)=>s+y,0)/x.length, keys=[0,5,10,15,20,25,30,35,40];
  const bin=x=>hist(x.map(v=>Math.floor(v/5)*5),keys);
  console.log(JSON.stringify({n,exactSet:exact/n,overlap8:ov/n/8*8,meanPtsEngine:mean(pe),meanPtsNet:mean(pn),meanAbsPtsDiff:ptdiff/n,
    ptsHistEngine:bin(pe),ptsHistNet:bin(pn),voidsEngine:ve/n,voidsNet:vn/n,voidCountAgree:vagree/n,
    byTrump:Object.fromEntries(Object.entries(byTs).map(([k,v])=>[k,{n:v.n,exact:v.exact/v.n,overlap:v.ov/v.n}]))},null,1));
}
else if(a[0]==='bid'){
  const dir=a[1], P=new BidPolicy(CandNet.load(a[2]),()=>0.5,OD.loadE());
  let W=0, acc=0, tp=0, fp=0, fn=0, both=0, agree=0, re=0, reOk=0, mae=0, nm=0, n=0, nNow={0:[0,0],1:[0,0]};
  const decl=[0,0,0,0]; // 要亮的决策按强度
  for(const f of files(dir,'bid')){
    const buf=fs.readFileSync(path.join(dir,f));
    for(let o=0;o+OD.BID_REC<=buf.length;o+=OD.BID_REC){
      const r=OD.readBid(buf,o); if(OD.split(r.seed)!==2) continue;
      const res=P.decideRec({vis:r.vis,seat:r.seat,trumpRank:r.trumpRank,dealt:r.dealt,now:r.now,dealerKnown:r.dealerKnown,dealer:r.dealer,first:r.first,levels:r.levels,rebel:r.rebel,cur:r.cur,legal:r.legal,hints:r.hints},{sample:false});
      const w=r.weight, lab=r.label+1, ch=res.chosen; n++; W+=w;
      const ok=lab===ch; acc+=ok?w:0; const a_=nNow[r.now]; a_[1]+=w; if(ok) a_[0]+=w;
      if(lab>0&&ch>0){ tp+=w; both+=w; if(lab===ch) agree+=w; } else if(lab>0) fn+=w; else if(ch>0) fp+=w;
      if(r.flags&2){ re+=w; if(ok) reOk+=w; }
      if((r.flags&1)&&ch===lab){ mae+=Math.abs(res.margin-Math.min(r.margin,25)); nm++; }
    }
  }
  console.log(JSON.stringify({testDecisions:n,weightedN:W,accuracy:acc/W,declareRecall:tp/(tp+fn),declarePrecision:tp/(tp+fp),optionAgreeWhenBothDeclare:agree/both,
    reinforceShare:re/W,reinforceAcc:reOk/re,fireTimeAgreement_accNowTrue:nNow[1][0]/nNow[1][1],accNowFalse:nNow[0][0]/nNow[0][1],accNowTrue:nNow[1][0]/nNow[1][1],marginMAE_onCorrectDeclare:mae/nm},null,1));
  const T=OD.stat(dir); console.log(`全量:空选项决策 ${T.empty}(引擎必不动,网络也不前向)/ 非空 ${T.declare+T.nullAll};把空选项计作正确后的整体正确率 ≈ ${((acc/W*(T.declare+T.nullAll)+T.empty)/(T.declare+T.nullAll+T.empty)).toFixed(4)}`);
}
else if(a[0]==='flow'){
  const ON=require('./open-net.js'), E=OD.loadE();
  const opt=k=>{ const x=a.find(s=>s.startsWith('--'+k+'=')); return x?x.slice(k.length+3):undefined; };
  const eng=OP.engineDecider(E,'ui'), net=ON.netDeciders(E,{bidDir:opt('bid'),buryDir:opt('bury')});
  const s0=+a[1], N=+a[2];
  let same={ts:0,decl:0,str:0,first:0,buried:0,none:0}, nn=0, nonE=0, nonN=0, tsHist={};
  let bn=0, bsame=0;
  for(let s=s0+1;s<=s0+N;s++){
    const M=OP.sampleMatch(E.rng(s*31+7)), rb=E.rng(s*77+3)()<0.15?'redeal':'off';
    const A=OP.run(E,s,M,{deciders:()=>eng,fullRebel:rb}), B=OP.run(E,s,M,{deciders:()=>net,fullRebel:rb});
    nn++; if(A.ts===B.ts) same.ts++; if(A.declSeat===B.declSeat) same.decl++; if(A.declStrength===B.declStrength) same.str++;
    if(A.declBy===B.declBy) same.first++;
    if(A.curDecl===null) nonE++; if(B.curDecl===null) nonN++;
    const key=x=>x.kT.join();
    if(A.ts===B.ts&&A.declSeat===B.declSeat&&A.redeals===B.redeals){ bn++; if(key(A)===key(B)) bsame++; }
  }
  console.log(JSON.stringify({openings:nn,sameTrumpSuit:same.ts/nn,sameDealerSeat:same.decl/nn,sameDeclStrength:same.str/nn,sameDeclarerSeat:same.first/nn,noDeclEngine:nonE/nn,noDeclNet:nonN/nn,
    buriedSameGivenSameTrumpAndDealer:bn?bsame/bn:null,netStat:net.stat},null,1));
}
