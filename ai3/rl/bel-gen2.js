/* ai3/rl/bel-gen2.js —— 读牌网络 v2 的训练数据:同 bel-gen.js(格式 / 局面口径完全一样,末尾多一段 gkind u8[ng]),打法更杂。
 *   node ai3/rl/bel-gen2.js --seed0=310000000 --n=250 --out=ai3/out/bel2/data [--check=1] [--kind=k 只生成这一类,量耗时用]
 * 每局按种子定一类(占比见 SHARE):
 *   0 c0807 对 c0807(argmax) 30% | 1 c0807 自对弈按策略采样(T=1) 20% | 2 c0807 对 c0773(argmax) 15%
 *   3 带噪声 15%:c0807,每个座位各抽一档 {无, T=1.5, T=2, ε=0.05, ε=0.15}(ε = 均匀随机出一手合法候选) 
 *   4 规则引擎 20%:1~3 个座位换成页面引擎(亮主 / 扣底 / 打牌都用它),版本 v0.7.67 占 40%,0.7.10/19/26/30 各 15%;其余座位 c0807 argmax
 * 续跑同 bel-gen.js。训练 / 验证 / 测试按种子 %10 切(0 = test,1 = val)。 */
'use strict';
const fs=require('fs'), path=require('path');
const X=require('./lib3.js'), {L,K,OP}=X;
const BF=require('../bel-feat.js'), BS=require('../bury-search.js');
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const S0=+arg('seed0','310000000'), N=+arg('n','250'), OUT=arg('out','ai3/out/bel2/data'), CHECK=arg('check','0')==='1', KIND=+arg('kind','-1');
const HMAX=+arg('hmax','12');
fs.mkdirSync(OUT,{recursive:true});
const file=path.join(OUT,`g${S0}.bin`);
if(fs.existsSync(file)){ console.log('skip '+file); process.exit(0); }
const SIM=require('../../ai2/sim.js'), E=SIM.loadEngine();
const pn=X.loadTriple(path.resolve('ai3/out/rl4p/ckpt/c0807'),E,'new'), po=X.loadTriple(path.resolve('ai3/out/rl3/ckpt/c0773'),E,'old');
const dn=X.mkDecider(E,pn,false), dO=X.mkDecider(E,po,false);
const ENGF=['ai3/out/old-v0767.html','ai3/out/pool/v0.7.10.html','ai3/out/pool/v0.7.19.html','ai3/out/pool/v0.7.26.html','ai3/out/pool/v0.7.30.html'], ENGP=[0.4,0.15,0.15,0.15,0.15];
const ENG=[], engOf=i=>ENG[i]||(ENG[i]=(e=>({E:e,dec:OP.engineDecider(e,'ui')}))(SIM.loadEngine(path.resolve(ENGF[i]))));
const WS=require('../eg-worlds.js').create();
const pinsOf=op=>BS.pinsFromLog({declLog:op.declLog,dealerKnown:op.dealerKnown,levels:op.M.levels,dealer:op.M.dealer,declSeat:-1});
const SHARE=[0.30,0.20,0.15,0.15,0.20];
const pickW=(u,w)=>{ let i=0; while(i<w.length-1&&u>=w[i]){ u-=w[i]; i++; } return i; };
const NOISE=[{},{T:1.5},{T:2},{eps:0.05},{eps:0.15}];

const G={seed:[],tn:[],meta:[],cards:[],kind:[]}, P={g:[],me:[],nt:[],hn:[],stat:[],mask:[],label:[]};
const ST=K.newState(), TK=BF.newTokens(), PO=BF.newPosOut(true), EB=new Uint8Array(64), TS=new Float32Array(4096);
let nBad=0, nSkip=0, nCheckBad=0, nEngMoves=0, nEngBad=0, nEngErr=0;
const kms=[0,0,0,0,0], kn=[0,0,0,0,0];
function playOne(seed,gl){
  const rk=K.makeRng(seed*13+9); rk(); 
  const kind=KIND>=0?KIND:pickW(rk(),SHARE), nt=K.makeRng(seed*13+5)()<0.5?0:1;
  const rm=K.makeRng(seed*389+21); rm(); rm();
  /* 引擎座位 */
  const eng=[null,null,null,null];
  if(kind===4){
    const cnt=1+((rm()*3)|0), order=[0,1,2,3];
    for(let i=3;i>0;i--){ const j=(rm()*(i+1))|0; const x=order[i]; order[i]=order[j]; order[j]=x; }
    for(let k=0;k<cnt;k++) eng[order[k]]=engOf(pickW(rm(),ENGP));
  }
  const noise=[0,1,2,3].map(()=>kind===3?NOISE[(rm()*NOISE.length)|0]:{});
  let op;
  if(kind===4){
    const M=X.matchOf(E,seed);
    op=OP.run(E,seed,M,{deciders:s=>eng[s]?eng[s].dec:dn,fullRebel:X.rbOf(E,seed,'mix')});
  }else{
    const learn=kind===2?[nt===0,nt===1]:[true,true];
    op=X.openGame(E,seed,{learn,learnDec:dn,oppDec:dO,rb:'mix'});
  }
  const pins=pinsOf(op), st=ST; K.reset(st,op.hT,op.kT,op.ts,op.level,op.declSeat);
  const roles=[0,1,2,3].map(s=>kind===2&&(s&1)!==nt?po.play:pn.play);
  const used=new Set(); for(const r of roles) used.add(r);
  let k=0; for(const p of used) p.rng=K.makeRng(op.seed*31+(++k)*1009+7);
  const rngS=K.makeRng(seed*977+5), pend=[];
  /* 引擎座位要牌对象:四家都跟着维护 */
  const hands=kind===4?op.hands.map(h=>h.slice()):null, history=[]; let plays=[];
  while(!K.done(st)){
    const seat=st.cur, hn=st.hn[seat];
    if(hn>1&&hn<=HMAX){
      try{
        WS.prep(st,seat,pins,{nopair:true});
        BF.tokens(st,TK);
        BF.position(st,seat,pins,WS,TK,PO);
        pend.push({me:seat,nt:TK.n,hn,stat:Uint8Array.from(PO.stat),mask:Uint8Array.from(PO.mask),label:Uint8Array.from(PO.label),meta:CHECK?Uint8Array.from(TK.meta.subarray(0,TK.n*BF.TOKB)):null});
      }catch(e){ nSkip++; }
    }
    const lead=st.nPlays===0, lp=st.logLen;
    let done=false;
    if(eng[seat]){
      try{
        const view={seat,hand:hands[seat],trump:op.trump,declSeat:op.declSeat,history:[...history,...plays],buriedKnown:seat===op.declSeat?op.buried:[],curDecl:op.curDecl,decl:op.curDecl,declLog:op.declLog};
        const cards=lead?eng[seat].E.aiChooseLead(view).cards:eng[seat].E.aiChooseFollow(view,plays).cards;
        const ts=cards.map(c=>c.id%54).sort((a,b)=>a-b);
        EB[0]=ts.length; for(let q=0;q<ts.length;q++) EB[1+q]=ts[q];
        if(lead) done=K.playLead(st,EB,0)>=0;
        else if(K.isLegalFollow(st,seat,EB,0)){ K.playFollow(st,EB,0); done=true; }
        if(done) nEngMoves++; else nEngBad++;
      }catch(e){ nEngErr++; }
    }
    if(!done){
      const pol=roles[seat], nz=noise[seat];
      const n=L.evalPolicy(pol,st);
      let i=0;
      if(n>1){
        if(kind===1) i=L.sample(pol.sc,n,rngS());
        else if(nz.T){ for(let q=0;q<n;q++) TS[q]=pol.sc[q]/nz.T; i=L.sample(TS,n,rngS()); }
        else if(nz.eps&&rngS()<nz.eps) i=(rngS()*n)|0;
        else i=L.argmax(pol.sc,n);
      }
      const pos=K.pos[i];
      if(lead) K.playLead(st,pol.buf,pos); else K.playFollow(st,pol.buf,pos);
    }
    if(hands){                                           // 按内核日志(含甩牌被强制出的牌)从手里拿掉
      const n=st.log[lp+1], cards=[];
      for(let q=0;q<n;q++){ const t=st.log[lp+2+q], j=hands[seat].findIndex(c=>c.id%54===t); cards.push(hands[seat][j]); hands[seat].splice(j,1); }
      plays.push({seat,cards});
      if(plays.length===4){ history.push(...plays); plays=[]; }
    }
  }
  BF.tokens(st,TK);
  if(TK.nc!==100||TK.n>100){ nBad++; return; }
  if(CHECK) for(const q of pend){ const a=TK.meta.subarray(0,q.nt*BF.TOKB); for(let j=0;j<a.length;j++) if(a[j]!==q.meta[j]){ nCheckBad++; break; } }
  G.seed.push(seed); G.kind.push(kind); G.tn.push(TK.n); G.meta.push(padTo(TK.meta.subarray(0,TK.n*BF.TOKB),100*BF.TOKB)); G.cards.push(Uint8Array.from(TK.cards.subarray(0,100)));
  for(const q of pend){ P.g.push(gl); P.me.push(q.me); P.nt.push(q.nt); P.hn.push(q.hn); P.stat.push(q.stat); P.mask.push(q.mask); P.label.push(q.label); }
  return kind;
}
const padTo=(a,n)=>{ const o=new Uint8Array(n); o.set(a); return o; };
const t0=Date.now();
for(let s=0;s<N;s++){
  const t1=process.hrtime.bigint();
  try{ const k=playOne(S0+s,G.seed.length); if(k!==undefined){ kn[k]++; kms[k]+=Number(process.hrtime.bigint()-t1)/1e6; } }
  catch(e){ nBad++; console.error('seed '+(S0+s)+' '+e.message); }
}
const cat=(arrs,len)=>{ const o=new Uint8Array(arrs.length*len); arrs.forEach((a,i)=>o.set(a,i*len)); return o; };
const ng=G.seed.length, np=P.g.length;
const hdr={fmt:'bel1',v:1,kn,kms:kms.map(x=>Math.round(x)),eng:{moves:nEngMoves,illegal:nEngBad,err:nEngErr},SD:BF.SD,TOKB:BF.TOKB,ng,np,seed0:S0,n:N,bad:nBad,skip:nSkip};
const hb=Buffer.from(JSON.stringify(hdr)), hl=(4+hb.length+7)&~7, head=Buffer.alloc(hl); head.writeUInt32LE(hb.length,0); hb.copy(head,4);
const parts=[Int32Array.from(G.seed),Uint8Array.from(G.tn),cat(G.meta,100*BF.TOKB),cat(G.cards,100),Uint16Array.from(P.g),Uint8Array.from(P.me),Uint8Array.from(P.nt),Uint8Array.from(P.hn),cat(P.stat,BF.SD),cat(P.mask,216),cat(P.label,216),Uint8Array.from(G.kind)];
const fd=fs.openSync(file+'.tmp','w'); fs.writeSync(fd,head);
for(const p of parts){ const b=Buffer.from(p.buffer,p.byteOffset,p.byteLength); fs.writeSync(fd,b); const pad=((b.length+7)&~7)-b.length; if(pad) fs.writeSync(fd,Buffer.alloc(pad)); }
fs.closeSync(fd); fs.renameSync(file+'.tmp',file);
console.log(`done ${ng} games ${np} positions (bad ${nBad}, skipped positions ${nSkip}${CHECK?`, prefix-check bad ${nCheckBad}`:''}) in ${((Date.now()-t0)/1000).toFixed(0)}s -> ${file} ${(fs.statSync(file).size/1e6).toFixed(1)}MB; kind n ${kn.join('/')} ms/game ${kms.map((x,i)=>kn[i]?Math.round(x/kn[i]):0).join('/')}; eng moves ${nEngMoves} illegal ${nEngBad} err ${nEngErr}`);
