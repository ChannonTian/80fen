/* ai3/rl/lib.js —— 阶段 2(自对弈强化学习)共用:开局、奖励、按策略选牌 / 采样、轨迹文件写入、整局打牌(纯内核 / 带引擎对手)。
 * 开局(发牌 + 亮主 + 埋底)用现引擎(约 1.5 ms/副),打牌阶段用内核 + 网络。 */
'use strict';
const fs=require('fs'), path=require('path');
const K=require('../kernel.js'), F=require('../feat.js'), Net=require('../net.js'), NetPolicy=require('../policy.js'), Prior=require('../prior.js');
const SUITC='SHDC';
const EPS=0.008;                                   // = 80fen-test.html AIP.egPointsEps

/* ---- 开局:照 gen-records.js playGame 的前半(种子 → 级数 / 牌 / 主 / 庄 / 底) ---- */
function levelOf(seed){
  const u=K.makeRng(seed*7919+13)(), u2=K.makeRng(seed*104729+17)();
  return u<0.5?2:3+Math.min(11,Math.floor(u2*12));
}
const ty=cards=>cards.map(c=>c.id%54).sort((x,y)=>x-y);
function opening(E,seed,level){
  if(level===undefined) level=levelOf(seed);
  E.RULES.levelStart=level;
  const {first}=E.cutForFirst(seed);
  const {hands,kitty}=E.dealRound(seed,first);
  let best=null, declSeat=-1;
  for(let s=0;s<4;s++){ const o=E.declOptions(hands[s],level)[0]; if(o&&(!best||o.strength>best.strength)){best=o;declSeat=s;} }
  const rand=E.rng(seed^0x9e3779b9);
  let trump;
  if(!best){ trump={suit:null,rank:level}; declSeat=first; }
  else{ trump={suit:best.suit,rank:level};
    for(let s=0;s<4;s++) if(s!==declSeat&&E.jokerPairOf(hands[s])&&rand()<0.3){ trump={suit:null,rank:level}; declSeat=s; break; } }
  const curDecl=!best?null:{seat:declSeat,suit:trump.suit,
    strength:trump.suit?best.strength:(E.jokerPairOf(hands[declSeat])||{strength:3}).strength};
  hands[declSeat].push(...kitty);
  const buried=E.aiDiscard(hands[declSeat],trump);
  buried.forEach(c=>E.removeCard(hands[declSeat],c));
  return {seed,level,ts:trump.suit?SUITC.indexOf(trump.suit):4,declSeat,trump,curDecl,hands,buried,rand,
    hT:hands.map(ty),kT:ty(buried)};
}

/* ---- 真实开局(ai3/opening.js):切牌定先 / 逐张发牌边发边亮 / 反主 / 低分造反(可重发)/ 拿底扣底,决策可插拔。
 * 返回形状同 opening()(seed / level(= 主牌级数)/ ts / declSeat / trump / curDecl / hands / buried / rand / hT / kT),另带 M、declLog、redeals、kitty、log。
 * opts:M(整场状态,默认按种子从 sampleMatch 的池子抽)、deciders(座位 → 决策器,默认 E 的引擎界面语义决策器)、contest、fullRebel、gates、log 等,见 opening.js。 */
function openingReal(E,seed,opts){
  opts=opts||{};
  const OP=require('../opening.js');
  const M=opts.M||OP.sampleMatch(K.makeRng(seed*31+7));
  const dec=OP.engineDecider(E,opts.contest?'contest':'ui');
  return OP.run(E,seed,M,Object.assign({deciders:()=>dec},opts));
}

/* ---- 奖励:80fen-test.html levelUtility 的形状(sc 来自内核 score:defendersWin / ups / total) ---- */
function utility(sc,myTeam,declTeam){
  const dw=sc.defendersWin, ups=sc.ups;
  const gain=dw?(declTeam===myTeam?0:1+ups):(declTeam===myTeam?ups:0);
  const lose=dw&&declTeam===myTeam?1:0;
  const myPts=declTeam===myTeam?(200-sc.total):sc.total;
  return gain-lose+EPS*myPts;
}

/* ---- 策略:NetPolicy + 采样 ---- */
function mkPolicy(dir,name){ const p=new NetPolicy(Net.load(dir),K.makeRng(1)); p.name=name||dir; return p; }
const OM=new Uint8Array(F.OD);
/* 在内核状态上对当前座位:枚举候选、特征、前向。返回候选数 n(n<=1 时没有前向,选 0)。S / C / sc 留在 pol 里 */
function evalPolicy(pol,st){
  const n=pol.candidates(st); pol.lastN=n;
  if(n<=1) return n;
  const seat=st.cur;
  F.stateFeat(st,seat,pol.S,0);
  if(pol.net.prior) Prior.fill(pol.S,F.SD);          // 2b-prior:只有带 prior 的网络才算(S 缓冲区多 216 字节,记录时一起存)
  const ctx=F.decisionCtx(st,seat), P=K.pos, C=pol.C;
  for(let i=0;i<n;i++) F.candFeat(ctx,pol.buf,P[i],C,i*F.CD);
  pol.net.scores(pol.S,C,n,pol.sc);
  return n;
}
function argmax(sc,n){ let b=0; for(let i=1;i<n;i++) if(sc[i]>sc[b]) b=i; return b; }
let LASTLOGP=0;
function sample(sc,n,u){
  let m=-Infinity; for(let i=0;i<n;i++) if(sc[i]>m) m=sc[i];
  let z=0; for(let i=0;i<n;i++) z+=Math.exp(sc[i]-m);
  let r=u*z, k=n-1; for(let i=0;i<n;i++){ r-=Math.exp(sc[i]-m); if(r<0){ k=i; break; } }
  LASTLOGP=sc[k]-m-Math.log(z); return k;
}

/* ---- 轨迹记录 + 文件 ---- */
class Rec{
  constructor(noC){ this.noC=!!noC; this.nd=0; this.ncTot=0; this.cap=1<<14; this.ccap=1<<18;
    this.S=new Uint8Array(this.cap*F.SD); this.O=new Uint8Array(this.cap*F.OD); this.C=new Uint8Array(this.ccap*F.CD);
    this.nc=new Int16Array(this.cap); this.ch=new Int16Array(this.cap); this.seq=new Int32Array(this.cap);
    this.logp=new Float32Array(this.cap); this.ret=new Float32Array(this.cap); }
  grow(){ const g=(a,k)=>{ const b=new a.constructor(a.length*2); b.set(a); return b; };
    this.cap*=2; this.S=g(this.S); this.O=g(this.O); this.nc=g(this.nc); this.ch=g(this.ch); this.seq=g(this.seq); this.logp=g(this.logp); this.ret=g(this.ret); }
  add(S,Om,C,n,chosen,seq,logp){
    if(this.nd>=this.cap) this.grow();
    const d=this.nd++;
    this.S.set(S.subarray(0,F.SD),d*F.SD); this.O.set(Om,d*F.OD);
    if(!this.noC){ while((this.ncTot+n)*F.CD>this.C.length){ const b=new Uint8Array(this.C.length*2); b.set(this.C); this.C=b; }
      this.C.set(C.subarray(0,n*F.CD),this.ncTot*F.CD); this.ncTot+=n; }
    this.nc[d]=n; this.ch[d]=chosen; this.seq[d]=seq; this.logp[d]=logp; return d;
  }
  /* 写文件(先 .tmp 再改名)。header 是 JSON 对象(会补 nd / ncTot / noC) */
  flush(file,header){
    const h=Object.assign({},header,{nd:this.nd,ncTot:this.ncTot,noC:this.noC,SD:F.SD,OD:F.OD,CD:F.CD});
    const hb=Buffer.from(JSON.stringify(h)), hl=(4+hb.length+7)&~7;
    const nd=this.nd, p8=x=>(x+7)&~7;
    const parts=[this.S.subarray(0,nd*F.SD),this.O.subarray(0,nd*F.OD),this.C.subarray(0,this.ncTot*F.CD),
      Buffer.from(this.nc.buffer,0,nd*2),Buffer.from(this.ch.buffer,0,nd*2),Buffer.from(this.seq.buffer,0,nd*4),
      Buffer.from(this.logp.buffer,0,nd*4),Buffer.from(this.ret.buffer,0,nd*4)];
    const head=Buffer.alloc(hl); head.writeUInt32LE(hb.length,0); hb.copy(head,4);
    const fd=fs.openSync(file+'.tmp','w');
    fs.writeSync(fd,head);
    for(const p of parts){ const b=Buffer.from(p.buffer,p.byteOffset,p.byteLength); fs.writeSync(fd,b); const pad=p8(b.length)-b.length; if(pad) fs.writeSync(fd,Buffer.alloc(pad)); }
    fs.closeSync(fd); fs.renameSync(file+'.tmp',file);
  }
  reset(){ this.nd=0; this.ncTot=0; }
}

/* ---- 纯内核整局。roles[seat] = {pol, sample:bool, record:bool};同一座位可共用同一个 pol。
 * rec:Rec(可为 null);gi:本文件内的局序号;keep:记录某个决策的概率(critic 数据抽样用,默认 1);rngS:采样 / 抽样用的 rng。
 * 返回 {st, sc(内核 score 的拷贝), recStart} */
const KST=K.newState();
function playKernelGame(op,roles,rec,gi,rngS,keep,trace){   // trace(可选):数组,逐手压入 {seat,types}(自检用)
  const st=KST; K.reset(st,op.hT,op.kT,op.ts,op.level,op.declSeat);
  const r0=rec?rec.nd:0;
  const used=new Set(); for(const r of roles) used.add(r.pol);
  let k=0; for(const p of used) p.rng=K.makeRng(op.seed*31+(++k)*1009+7);
  while(!K.done(st)){
    const seat=st.cur, ro=roles[seat], pol=ro.pol;
    const n=evalPolicy(pol,st);
    let i=0;
    if(n>1){
      if(ro.sample){
        i=sample(pol.sc,n,rngS());
        if(ro.record&&rec&&(keep===undefined||keep>=1||rngS()<keep)){ F.omniFeat(st,seat,OM,0); rec.add(pol.S,OM,pol.C,n,i,gi*4+seat,LASTLOGP); }
      } else i=argmax(pol.sc,n);
    }
    const pos=K.pos[i];
    if(trace){ const ln=pol.buf[pos], ty=[]; for(let q=0;q<ln;q++) ty.push(pol.buf[pos+1+q]); trace.push({seat,types:ty}); }
    if(st.nPlays===0) K.playLead(st,pol.buf,pos); else K.playFollow(st,pol.buf,pos);
  }
  const sc=K.score(st);
  const res={total:sc.total,defendersWin:sc.defendersWin,ups:sc.ups,declTeam:st.declarer&1};
  if(rec&&rec.nd>r0){ const u=[utility(res,0,res.declTeam),utility(res,1,res.declTeam)];
    for(let d=r0;d<rec.nd;d++) rec.ret[d]=u[rec.seq[d]&1]; }  // seq=gi*4+seat,队号 = seat&1(gi*4 为偶数)
  return {res,recStart:r0};
}

module.exports={K,F,Net,NetPolicy,levelOf,opening,openingReal,utility,mkPolicy,evalPolicy,argmax,sample,Rec,playKernelGame,EPS,
  lastLogp:()=>LASTLOGP,OM,ty};
