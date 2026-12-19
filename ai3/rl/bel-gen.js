/* ai3/rl/bel-gen.js —— 读牌网络的训练数据:真实开局的整局,每个座位每个出牌回合(手里 2..12 张)记一个局面。
 *   node ai3/rl/bel-gen.js --seed0=300000000 --n=250 --out=ai3/out/bel/data [--check=1]
 * 种子 %3:0 = c0807 对 c0807(argmax);1 = c0807 对 c0807(按策略采样出牌);2 = c0807 对 c0773(argmax,哪队是新的由种子定)。
 * 一个文件 g{seed0}.bin(先 .tmp 再改名,已有就跳过 → 可续跑):头(u32 长度 + JSON)+ 各段(每段补齐到 8 字节):
 *   局:gseed i32[ng] | tn u8[ng](这局共几手牌 ≤ 100)| tmeta u8[ng*100*TOKB](补零)| tcards u8[ng*100](每局 100 张牌的规范牌槽,按手牌顺序拼接,每手张数在 tmeta 的 NC 字节)
 *   局面:pg u16[np](局序号)| pme u8 | pnt u8(此刻已出了几手牌)| php u8(我手里几张)| stat u8[np*SD] | mask u8[np*216] | label u8[np*216]
 * 特征的定义全在 ai3/bel-feat.js。训练 / 验证 / 测试按 (种子−300000000)%10 切(0 = test,1 = val)。 */
'use strict';
const fs=require('fs'), path=require('path');
const X=require('./lib3.js'), {L,K}=X;
const BF=require('../bel-feat.js'), BS=require('../bury-search.js');
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const S0=+arg('seed0','300000000'), N=+arg('n','250'), OUT=arg('out','ai3/out/bel/data'), CHECK=arg('check','0')==='1';
const HMAX=+arg('hmax','12');
fs.mkdirSync(OUT,{recursive:true});
const file=path.join(OUT,`g${S0}.bin`);
if(fs.existsSync(file)){ console.log('skip '+file); process.exit(0); }
const E=require('../../ai2/sim.js').loadEngine();
const pn=X.loadTriple(path.resolve('ai3/out/rl4p/ckpt/c0807'),E,'new'), po=X.loadTriple(path.resolve('ai3/out/rl3/ckpt/c0773'),E,'old');
const dn=X.mkDecider(E,pn,false), dO=X.mkDecider(E,po,false);
const WS=require('../eg-worlds.js').create();
const pinsOf=op=>BS.pinsFromLog({declLog:op.declLog,dealerKnown:op.dealerKnown,levels:op.M.levels,dealer:op.M.dealer,declSeat:-1});

const G={seed:[],tn:[],meta:[],cards:[]}, P={g:[],me:[],nt:[],hn:[],stat:[],mask:[],label:[]};
const ST=K.newState(), TK=BF.newTokens(), TK2=BF.newTokens(), PO=BF.newPosOut(true);
let nBad=0, nSkip=0, nCheckBad=0;
function playOne(seed,gl){
  const mode=seed%3, nt=K.makeRng(seed*13+5)()<0.5?0:1;
  const learn=mode===2?[nt===0,nt===1]:[true,true];
  const op=X.openGame(E,seed,{learn,learnDec:dn,oppDec:dO,rb:'mix'});
  const pins=pinsOf(op), st=ST; K.reset(st,op.hT,op.kT,op.ts,op.level,op.declSeat);
  const roles=[0,1,2,3].map(s=>mode===2&&(s&1)!==nt?po.play:pn.play);
  const used=new Set(); for(const r of roles) used.add(r);
  let k=0; for(const p of used) p.rng=K.makeRng(op.seed*31+(++k)*1009+7);
  const rngS=K.makeRng(seed*977+5), pend=[];
  while(!K.done(st)){
    const seat=st.cur, pol=roles[seat], hn=st.hn[seat];
    if(hn>1&&hn<=HMAX){
      try{
        WS.prep(st,seat,pins,{nopair:true});
        BF.tokens(st,TK);
        BF.position(st,seat,pins,WS,TK,PO);
        pend.push({me:seat,nt:TK.n,hn,stat:Uint8Array.from(PO.stat),mask:Uint8Array.from(PO.mask),label:Uint8Array.from(PO.label),meta:CHECK?Uint8Array.from(TK.meta.subarray(0,TK.n*BF.TOKB)):null});
      }catch(e){ nSkip++; }
    }
    const n=L.evalPolicy(pol,st);
    let i=0; if(n>1) i=mode===1?L.sample(pol.sc,n,rngS()):L.argmax(pol.sc,n);
    const pos=K.pos[i];
    if(st.nPlays===0) K.playLead(st,pol.buf,pos); else K.playFollow(st,pol.buf,pos);
  }
  BF.tokens(st,TK);
  if(TK.nc!==100||TK.n>100){ nBad++; return; }
  if(CHECK) for(const q of pend){ const a=TK.meta.subarray(0,q.nt*BF.TOKB); for(let j=0;j<a.length;j++) if(a[j]!==q.meta[j]){ nCheckBad++; break; } }
  G.seed.push(seed); G.tn.push(TK.n); G.meta.push(padTo(TK.meta.subarray(0,TK.n*BF.TOKB),100*BF.TOKB)); G.cards.push(Uint8Array.from(TK.cards.subarray(0,100)));
  for(const q of pend){ P.g.push(gl); P.me.push(q.me); P.nt.push(q.nt); P.hn.push(q.hn); P.stat.push(q.stat); P.mask.push(q.mask); P.label.push(q.label); }
}
const padTo=(a,n)=>{ const o=new Uint8Array(n); o.set(a); return o; };
const t0=Date.now();
for(let s=0;s<N;s++){ playOne(S0+s,G.seed.length); }
const cat=(arrs,len)=>{ const o=new Uint8Array(arrs.length*len); arrs.forEach((a,i)=>o.set(a,i*len)); return o; };
const ng=G.seed.length, np=P.g.length;
const hdr={fmt:'bel1',v:1,SD:BF.SD,TOKB:BF.TOKB,ng,np,seed0:S0,n:N,bad:nBad,skip:nSkip};
const hb=Buffer.from(JSON.stringify(hdr)), hl=(4+hb.length+7)&~7, head=Buffer.alloc(hl); head.writeUInt32LE(hb.length,0); hb.copy(head,4);
const parts=[Int32Array.from(G.seed),Uint8Array.from(G.tn),cat(G.meta,100*BF.TOKB),cat(G.cards,100),Uint16Array.from(P.g),Uint8Array.from(P.me),Uint8Array.from(P.nt),Uint8Array.from(P.hn),cat(P.stat,BF.SD),cat(P.mask,216),cat(P.label,216)];
const fd=fs.openSync(file+'.tmp','w'); fs.writeSync(fd,head);
for(const p of parts){ const b=Buffer.from(p.buffer,p.byteOffset,p.byteLength); fs.writeSync(fd,b); const pad=((b.length+7)&~7)-b.length; if(pad) fs.writeSync(fd,Buffer.alloc(pad)); }
fs.closeSync(fd); fs.renameSync(file+'.tmp',file);
console.log(`done ${ng} games ${np} positions (bad ${nBad}, skipped positions ${nSkip}${CHECK?`, prefix-check bad ${nCheckBad}`:''}) in ${((Date.now()-t0)/1000).toFixed(0)}s -> ${file} ${(fs.statSync(file).size/1e6).toFixed(1)}MB`);
