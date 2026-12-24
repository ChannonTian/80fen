/* ai3/bel-net.js —— 读牌网络的 JS 前向(权重由 ai3/rl/bel-train.py 导出:bel-v1.json + bel-v1.f32)。
 *   const net=require('./bel-net.js').load('ai3/out/bel/bel-v1.json');
 *   层宽从清单里读(v1:token 128→64,静态 512→256;v2 更宽也是同一套层名)
 *   net.probs(st,me,pins,W,tau)   // W = 已 prep(st,me,pins,{nopair:true}) 的 eg-worlds;返回 Float32Array(216),下标 牌种*4+位置(下家 / 对家 / 上家 / 底)
 *                                 // = 一张该牌落在该位置的概率(掩码 softmax,温度 tau);给 eg-worlds 的 opt.bel 用
 *   net.logits(stat,meta,cards,nTok,me) // 底层:已展平的特征 → 54×4 logits(规范牌槽),对拍用
 * 浏览器里同样可用:load 接受 {manifest,f32:ArrayBuffer} 或 node 路径。 */
'use strict';
const BF=require('./bel-feat.js'), F=require('./feat.js');

function load(src){
  let man, buf;
  if(typeof src==='string'){ const fs=require('fs'), path=require('path'); man=JSON.parse(fs.readFileSync(src,'utf8')); const b=fs.readFileSync(path.join(path.dirname(src),man.f32)); buf=b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength); }
  else { man=src.manifest; buf=src.f32; }
  const all=new Float32Array(buf), L={};
  for(const l of man.layers){ L[l.name]={in:l.in,out:l.out,w:all.subarray(l.w,l.w+l.in*l.out),b:all.subarray(l.b,l.b+l.out)}; }
  // 第一层 / 静态层按输入稀疏累加:存转置 [in][out]
  const tr=l=>{ const t=new Float32Array(l.in*l.out); for(let o=0;o<l.out;o++) for(let i=0;i<l.in;i++) t[i*l.out+o]=l.w[o*l.in+i]; return t; };
  L.t1.wt=tr(L.t1); L.m1.wt=tr(L.m1);
  if(man.SD!==BF.SD||man.TD!==BF.TD) throw new Error('bel-net: 权重与 bel-feat 布局不一致');
  const TD=BF.TD, SD=BF.SD, SS=Float32Array.from(man.SSCALE), PS=man.POOLSC;
  if(L.t1.in!==TD||L.m1.in!==4*L.t2.out+SD) throw new Error('bel-net: 层宽对不上');
  const x=new Float32Array(TD), h1=new Float32Array(L.t1.out), E2=L.t2.out, NP=4*E2, h2=new Float32Array(E2), pool=new Float32Array(NP), z=new Float32Array(NP+SD), a1=new Float32Array(L.m1.out), a2=new Float32Array(L.m2.out), lg=new Float32Array(216);
  function dense(l,inp,out){                                // out = relu?(W inp + b),W 行主 [out][in]
    const n=l.in, no=l.out, w=l.w;
    for(let o=0;o<no;o++){ let s=l.b[o]; const r=o*n; for(let i=0;i<n;i++) s+=w[r+i]*inp[i]; out[o]=s; }   // 求和顺序别改(要和 v1 逐位一致)
  }
  function sparse(l,inp,n,out){                              // 输入稀疏:只累加非零
    const no=l.out, wt=l.wt; for(let o=0;o<no;o++) out[o]=l.b[o];
    for(let i=0;i<n;i++){ const v=inp[i]; if(v===0) continue; const r=i*no; for(let o=0;o<no;o++) out[o]+=v*wt[r+o]; }
  }
  const relu=(a,n)=>{ for(let i=0;i<n;i++) if(a[i]<0) a[i]=0; };
  const net={man,L,
    /* stat:Uint8Array(SD) 未缩放;meta:Uint8Array(≥nTok*TOKB);cards:牌槽列表(按手牌顺序拼接);返回 Float32Array(216) logits(同一块缓冲,下次调用被覆盖) */
    logits(stat,meta,cards,nTok,me){
      pool.fill(0); let co=0;
      for(let i=0;i<nTok;i++){
        const o=i*BF.TOKB; BF.expandToken(meta,o,cards,co,me,x,0); co+=meta[o+BF.M.NC];
        sparse(L.t1,x,TD,h1); relu(h1,L.t1.out);
        dense(L.t2,h1,h2); relu(h2,E2);
        const rel=(meta[o+BF.M.SEAT]-me)&3, po=rel*E2; for(let k=0;k<E2;k++) pool[po+k]+=h2[k];
      }
      for(let k=0;k<SD;k++) z[k]=stat[k]*SS[k];
      for(let k=0;k<NP;k++) z[SD+k]=pool[k]*PS;
      sparse(L.m1,z,NP+SD,a1); relu(a1,L.m1.out);
      dense(L.m2,a1,a2); relu(a2,L.m2.out);
      dense(L.m3,a2,lg);
      return lg;
    }};
  const TK=BF.newTokens(), PO=BF.newPosOut(false), INVQ=new Float32Array(216);
  /* 掩码 softmax(规范牌槽 × 4):out[c*4+j] */
  function softmax(lg,mask,tau,out){
    for(let c=0;c<54;c++){
      let m=-Infinity; for(let j=0;j<4;j++) if(mask[c*4+j]){ const v=lg[c*4+j]/tau; if(v>m) m=v; }
      let s=0; for(let j=0;j<4;j++){ const e=mask[c*4+j]?Math.exp(lg[c*4+j]/tau-m):0; out[c*4+j]=e; s+=e; }
      if(s>0) for(let j=0;j<4;j++) out[c*4+j]/=s;
    }
  }
  net.softmax=softmax;
  net.probs=function(st,me,pins,W,tau){
    BF.tokens(st,TK); BF.position(st,me,pins,W,TK,PO,TK.n);
    const lg=net.logits(PO.stat,TK.meta,TK.cards,TK.n,me);
    softmax(lg,PO.mask,tau||1,INVQ);
    const slot=F.slotTab(st.ts,st.tr).slot, q=new Float32Array(216);
    for(let t=0;t<54;t++) for(let j=0;j<4;j++) q[t*4+j]=INVQ[slot[t]*4+j];
    return q;
  };
  return net;
}
module.exports={load};
