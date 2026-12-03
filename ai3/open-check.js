/* ai3/open-check.js —— 扣底 / 亮主网络的自检(JS 一侧)。
 *   node ai3/open-check.js dump bury <网络目录> <输出.json> [N=1000]   取测试划分的真实样本,走 BuryPolicy,存每步的特征行 + JS 分数 + JS 的对数概率(argmax 与采样各一份)
 *   node ai3/open-check.js dump bid  <网络目录> <输出.json> [N=1000]   同上,亮主(含边际头)
 *   node ai3/open-check.js legal <扣底目录> <亮主目录> [局数=3000]        整局开局跑网络(采样 + argmax):扣底恒 8 张互异的手牌、亮主恒是合法选项或不动,开局无异常
 * Python 一侧(ai3/open-check.py)读 dump,用 PyTorch 重算分数 / 对数概率,比相对误差。 */
'use strict';
const fs=require('fs'), path=require('path');
const OD=require('./open-data.js'), CandNet=require('./cand-net.js'), BuryPolicy=require('./bury-policy.js'), BidPolicy=require('./bid-policy.js'), OP=require('./opening.js'), K=require('./kernel.js');
const SUITC='SHDC';
const a=process.argv.slice(2);
const files=(dir,pre)=>fs.readdirSync(dir).filter(f=>new RegExp('^'+pre+'-\\d+\\.bin$').test(f)).sort((x,y)=>parseInt(x.slice(pre.length+1))-parseInt(y.slice(pre.length+1)));
const DATA='ai3/out/open-data';
function samples(pre,read,rec,N){
  const out=[];
  for(const f of files(DATA,pre)){ const buf=fs.readFileSync(path.join(DATA,f));
    for(let o=0;o+rec<=buf.length&&out.length<N;o+=rec){ const r=read(buf,o); if(OD.split(r.seed)===2&&(o/rec)%7===0) out.push(r); }
    if(out.length>=N) break; }
  return out;
}
if(a[0]==='dump'){
  const kind=a[1], net=CandNet.load(a[2]), N=+(a[4]||1000), res=[];
  if(kind==='bury'){
    const P=new BuryPolicy(net,K.makeRng(7)), rs=samples('bury',OD.readBury,OD.BURY_REC,N);
    const fake=types=>{ const seen={}; return types.map(t=>{ const k=seen[t]=(seen[t]||0)+1; return {id:t+(k>1?54:0)}; }); };
    for(const r of rs){
      const trump={suit:r.ts<4?SUITC[r.ts]:null,rank:r.rank};
      for(const sample of [false,true]){
        const x=P.choose(fake(r.types),trump,{},{sample}), scores=[];
        const sc=new Float32Array(64);
        for(const st of x.steps){ net.scores(st.S,st.C,st.nc,sc); scores.push(Array.from(sc.subarray(0,st.nc))); }
        res.push({sample,logp:x.logp,steps:x.steps.map((st,i)=>({S:Array.from(st.S),C:Array.from(st.C),nc:st.nc,chosen:st.chosen,logp:st.logp,scores:scores[i]}))});
      }
    }
  }else{
    const P=new BidPolicy(net,K.makeRng(7),OD.loadE()), rs=samples('bid',OD.readBid,OD.BID_REC,N*3).filter(r=>r.nlegal>0).slice(0,N);
    const sc=new Float32Array(32), mg=new Float32Array(32);
    for(const r of rs) for(const sample of [false,true]){
      const x=P.decideRec({vis:r.vis,seat:r.seat,trumpRank:r.trumpRank,dealt:r.dealt,now:r.now,dealerKnown:r.dealerKnown,dealer:r.dealer,first:r.first,levels:r.levels,rebel:r.rebel,cur:r.cur,legal:r.legal,hints:r.hints},{sample});
      net.scores(Uint8Array.from(x.feat.S),Uint8Array.from(x.feat.C),x.nc,sc,mg);
      res.push({sample,logp:x.logp,steps:[{S:Array.from(x.feat.S),C:Array.from(x.feat.C),nc:x.nc,chosen:x.chosen,logp:x.logp,scores:Array.from(sc.subarray(0,x.nc)),margin:Array.from(mg.subarray(0,x.nc))}]});
    }
  }
  fs.writeFileSync(a[3],JSON.stringify({kind,n:res.length,res}));
  console.log('dump',kind,res.length);
}
else if(a[0]==='legal'){
  const ON=require('./open-net.js'), E=OD.loadE(), eng=OP.engineDecider(E,'ui'), N=+(a[3]||3000);
  let badOpt=0, badBury=0, nBid=0, nBury=0, nonLegal=0, redeal=0;
  for(const sample of [false,true]){
    const rng=K.makeRng(sample?11:12);
    const hooks={
      onBid(D,r){ nBid++; if(r.opt){ const L=D.legal(); if(!L.some(o=>o.suit===r.opt.suit&&o.strength===r.opt.strength&&(!!o.re===r.re||!r.pass))) badOpt++; } else if(r.pass) badOpt++; },
      onBury(hand,trump,r){ nBury++; const ids=new Set(r.cards.map(c=>c.id)); if(r.cards.length!==8||ids.size!==8||!r.cards.every(c=>hand.some(h=>h.id===c.id))) badBury++; },
    };
    const net=ON.netDeciders(E,{bidDir:a[2],buryDir:a[1],sample,rng,hooks});
    for(let s=1;s<=N;s++){
      const seed=500000000+s, M=OP.sampleMatch(E.rng(seed*31+7));
      const op=OP.run(E,seed,M,{deciders:()=>net,fullRebel:s%7===0?'redeal':'off'});
      if(op.badBury) nonLegal++; if(op.redeals) redeal++;
      if(op.buried.length!==8||op.hands[op.declSeat].length!==25) nonLegal++;
    }
    console.log(`${sample?'采样':'argmax'}:${N} 局;亮主决策 ${nBid} 次(非法选项 ${badOpt}),扣底 ${nBury} 次(非法 ${badBury}),开局异常 ${nonLegal},重发局 ${redeal},回退引擎 ${net.stat.fallback}`);
  }
}
