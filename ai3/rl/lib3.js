/* ai3/rl/lib3.js —— 阶段 3(亮主 + 扣底 + 打牌 联合 PPO)共用:
 *   三件套(triple = {play,bid,bury} 三个权重目录)的加载、真实开局里的决策记录(亮主 / 扣底步)、三类决策共用的轨迹文件(traj3)、整局(纯内核)、软化(温度)。
 * 阶段 2 的 lib.js 不动(只加了可选的 trace / onDeal 参数);这里的东西全是新增。
 *
 * 一局 = 种子 → OP.sampleMatch → OP.run(学习队座位用 netDeciders(sample,hooks)、对手座位用自己的 decider)→ L.playKernelGame(打牌网络采样 + 记录)。
 * 骰子:学习队亮主的边际取「引擎对所选选项的边际(≥0)」(manifest marginSrc:'hints',见 open-net.js),与权重无关。
 * 低分造反:种子定,85% 关 / 15% 重发(同 open-data.js);造反决策恒是引擎。 */
'use strict';
const fs=require('fs'), path=require('path');
const L=require('./lib.js'), {K,F}=L;
const OP=require('../opening.js'), ON=require('../open-net.js'), CandNet=require('../cand-net.js'), BidPolicy=require('../bid-policy.js'), BuryPolicy=require('../bury-policy.js');
const BF=require('../bid-feat.js'), YF=require('../bury-feat.js'), Prior=require('../prior.js');
const DIMS={bid:{SD:BF.SD,CD:BF.CD,OD:270},bury:{SD:YF.SD,CD:YF.CD,OD:270},play:{SD:F.SD,CD:F.CD,OD:F.OD}};
const TYPES=['bid','bury','play'];
const P_REDEAL=0.15;
const rbOf=(E,seed,mode)=>{ mode=mode||'mix'; return mode!=='mix'?mode:(E.rng(seed*77+3)()<P_REDEAL?'redeal':'off'); };
const matchOf=(E,seed)=>OP.sampleMatch(E.rng(seed*31+7));

/* ---- 三件套 ---- */
function loadTriple(dir,E,name){
  const play=L.mkPolicy(path.join(dir,'play'),name||dir);
  const bid=new BidPolicy(CandNet.load(path.join(dir,'bid')),null,E), bury=new BuryPolicy(CandNet.load(path.join(dir,'bury')),null);
  return {dir,name:name||dir,play,bid,bury};
}
/* 软化(原地):亮主 / 扣底网络的分数头乘以 tau(只改 o 层第 0 行 + 偏置;亮主的边际头第 1 行不动)。tau<1 变平。 */
function soften(T,tauBid,tauBury){
  const sc=(net,tau)=>{ const h2=net.h2; for(let k=0;k<h2;k++) net.ow[k]*=tau; net.ob[0]*=tau; };
  if(tauBid!==1) sc(T.bid.net,tauBid);
  if(tauBury!==1) sc(T.bury.net,tauBury);
  return T;
}
function mkDecider(E,T,sample,hooks){ return ON.netDeciders(E,{bid:T.bid,bury:T.bury,sample,hooks}); }
function seedRngs(T,seed){ T.bid.rng=K.makeRng(seed*1319+11); T.bury.rng=K.makeRng(seed*2131+13); }

/* ---- 全知开局向量(评论家用):相对座位的 4 家 25 张手牌牌种计数 + 底(各 54 维),共 270 ---- */
class Omni{
  constructor(){ this.abs=new Uint8Array(5*54); }
  snap(info){ const a=this.abs; a.fill(0);
    for(let s=0;s<4;s++) for(const c of info.hands[s]) a[s*54+c.id%54]++;
    for(const c of info.kitty) a[216+c.id%54]++; }
  fill(seat,out){ for(let k=0;k<4;k++) out.set(this.abs.subarray(((seat+k)&3)*54,((seat+k)&3)*54+54),k*54); out.set(this.abs.subarray(216,270),216); }
}

/* ---- 轨迹记录(同 lib.js Rec,维数可配;没有 noC) ---- */
class Rec3{
  constructor(d){ this.d=d; this.nd=0; this.ncTot=0; this.cap=1<<12; this.ccap=1<<16;
    this.S=new Uint8Array(this.cap*d.SD); this.O=new Uint8Array(this.cap*d.OD); this.C=new Uint8Array(this.ccap*d.CD);
    this.nc=new Int16Array(this.cap); this.ch=new Int16Array(this.cap); this.seq=new Int32Array(this.cap);
    this.logp=new Float32Array(this.cap); this.ret=new Float32Array(this.cap); }
  grow(){ const g=a=>{ const b=new a.constructor(a.length*2); b.set(a); return b; };
    this.cap*=2; this.S=g(this.S); this.O=g(this.O); this.nc=g(this.nc); this.ch=g(this.ch); this.seq=g(this.seq); this.logp=g(this.logp); this.ret=g(this.ret); }
  add(S,Om,C,n,chosen,seq,logp){
    const d=this.d; if(this.nd>=this.cap) this.grow();
    const i=this.nd++;
    this.S.set(S.subarray(0,d.SD),i*d.SD); this.O.set(Om.subarray(0,d.OD),i*d.OD);
    while((this.ncTot+n)*d.CD>this.C.length){ const b=new Uint8Array(this.C.length*2); b.set(this.C); this.C=b; }
    this.C.set(C.subarray(0,n*d.CD),this.ncTot*d.CD); this.ncTot+=n;
    this.nc[i]=n; this.ch[i]=chosen; this.seq[i]=seq; this.logp[i]=logp; return i;
  }
  reset(){ this.nd=0; this.ncTot=0; }
}
/* 一局(或一批)里,某类决策从 r0 起的奖励填成「本队局末效用」。seq&1 = 队号 */
function fillRet(rec,r0,u){ for(let d=r0;d<rec.nd;d++) rec.ret[d]=u[rec.seq[d]&1]; }

/* ---- traj3 文件:头(u32 长度 + JSON,补齐到 8)+ 三段(bid / bury / play 各:S O C nc ch seq logp ret,每块补齐到 8)---- */
function writeTraj3(file,header,secs){
  const sh={}, parts=[];
  for(const nm of TYPES){
    const r=secs[nm], d=(r&&r.d)||DIMS[nm], nd=r?r.nd:0, nct=r?r.ncTot:0;      // Rec3 自带维数(2b-prior 的打牌 S 更长);L.Rec 没有 .d → 原来的 DIMS
    sh[nm]={nd,ncTot:nct,SD:d.SD,OD:d.OD,CD:d.CD};
    if(!nd) continue;
    parts.push(r.S.subarray(0,nd*d.SD),r.O.subarray(0,nd*d.OD),r.C.subarray(0,nct*d.CD),
      Buffer.from(r.nc.buffer,0,nd*2),Buffer.from(r.ch.buffer,0,nd*2),Buffer.from(r.seq.buffer,0,nd*4),Buffer.from(r.logp.buffer,0,nd*4),Buffer.from(r.ret.buffer,0,nd*4));
  }
  const h=Object.assign({},header,{fmt:'traj3',v:1,sec:sh}), hb=Buffer.from(JSON.stringify(h)), hl=(4+hb.length+7)&~7;
  const head=Buffer.alloc(hl); head.writeUInt32LE(hb.length,0); hb.copy(head,4);
  const fd=fs.openSync(file+'.tmp','w'); fs.writeSync(fd,head);
  for(const p of parts){ const b=Buffer.from(p.buffer,p.byteOffset,p.byteLength); fs.writeSync(fd,b); const pad=((b.length+7)&~7)-b.length; if(pad) fs.writeSync(fd,Buffer.alloc(pad)); }
  fs.closeSync(fd); fs.renameSync(file+'.tmp',file);
}

/* ---- 一批局的记录器:挂在学习队决策器的 hooks 上 ---- */
class Recorder{
  constructor(opts){ this.bid=new Rec3(DIMS.bid); this.bury=new Rec3(DIMS.bury);
    this.play=opts&&opts.prior?new Rec3({SD:F.SD+Prior.PD,CD:F.CD,OD:F.OD}):new L.Rec(false);   // 2b-prior:打牌记录的 S 行 = 656 + 216(先验输入),文件头 SD 跟着变
    this.omni=new Omni(); this.OB=new Uint8Array(270); this.gi=0; this.b0=0; this.y0=0; this.p0=0; this.nBidCall=0; }
  reset(){ this.bid.reset(); this.bury.reset(); this.play.reset(); }
  mark(){ return [this.bid.nd,this.bid.ncTot,this.bury.nd,this.bury.ncTot,this.play.nd,this.play.ncTot]; }
  rollback(m){ this.bid.nd=m[0]; this.bid.ncTot=m[1]; this.bury.nd=m[2]; this.bury.ncTot=m[3]; this.play.nd=m[4]; this.play.ncTot=m[5]; }   // 一局中途出错:丢掉这局已记的步
  begin(gi){ this.gi=gi; this.b0=this.bid.nd; this.y0=this.bury.nd; this.p0=this.play.nd; }
  end(u){ fillRet(this.bid,this.b0,u); fillRet(this.bury,this.y0,u); }       // 打牌的奖励由 playKernelGame 填
  hooks(){
    return {
      onBid:(D,r)=>{ const f=r.feat; if(!f||f.nc<2) return; this.omni.fill(D.seat,this.OB); this.bid.add(f.S,this.OB,f.C,f.nc,f.chosen,this.gi*4+D.seat,r.logp); },
      onBury:(hand,trump,r,ctx)=>{ for(const st of r.steps){ if(st.nc<2) continue; this.omni.fill(ctx.seat,this.OB); this.bury.add(st.S,this.OB,st.C,st.nc,st.chosen,this.gi*4+ctx.seat,st.logp); } },
    };
  }
  onDeal(info){ this.omni.snap(info); }
}

/* ---- 开局:学习队座位(learn[team])用 learnDec,其余用 oppDec。返回 OP.run 的结果 ---- */
function openGame(E,seed,o){
  const M=matchOf(E,seed);
  return OP.run(E,seed,M,{deciders:s=>o.learn[s&1]?o.learnDec:o.oppDec,fullRebel:rbOf(E,seed,o.rb),onDeal:o.onDeal});
}

/* ---- 纯内核整局(开局用真实流程)。o:{learn:[bool,bool],cur:T,learnDec,opp:T|null,oppDec,rec:Recorder|null,gi,rngS,rb} ---- */
function playGame(E,seed,o){
  const rec=o.rec;
  if(rec){ rec.begin(o.gi); seedRngs(o.cur,seed); }
  const op=openGame(E,seed,{learn:o.learn,learnDec:o.learnDec,oppDec:o.oppDec,rb:o.rb,onDeal:rec?(i=>rec.onDeal(i)):undefined});
  const roles=[0,1,2,3].map(s=>o.learn[s&1]?{pol:o.cur.play,sample:!o.greedy,record:!!rec&&!o.noPlayRec&&!o.greedy}:{pol:o.opp.play,sample:false,record:false});
  const {res}=L.playKernelGame(op,roles,rec&&!o.noPlayRec?rec.play:null,o.gi,o.rngS||K.makeRng(seed*977+5),undefined,o.trace);
  if(rec) rec.end([L.utility(res,0,res.declTeam),L.utility(res,1,res.declTeam)]);
  return {op,res};
}

/* 开局的「身份」:亮主 / 庄家 / 强度 / 重发 / 扣底,用来比两次开局是否相同 */
const openKey=op=>[op.ts,op.declSeat,op.declStrength,op.redeals,op.kT.join(',')].join('|');
const bidKey=op=>[op.ts,op.declSeat,op.declStrength,op.redeals].join('|');

module.exports={L,K,F,OP,ON,DIMS,TYPES,P_REDEAL,rbOf,matchOf,loadTriple,soften,mkDecider,seedRngs,Omni,Rec3,fillRet,writeTraj3,Recorder,openGame,playGame,openKey,bidKey,CandNet,BidPolicy,BuryPolicy};
