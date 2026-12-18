/* ai3/rl/bel-parity.js —— 读牌网络 JS ↔ Python 对拍。先 python ai3/rl/bel-train.py --parity <chunk.bin> 写 ai3/out/bel/parity.{f32,json},再
 *   node ai3/rl/bel-parity.js [--w=ai3/out/bel/bel-v1.json] [--dir=ai3/out/bel]
 * 读同一个 chunk 里同样的 ≥2000 个 test 局面,用 bel-net.js 算掩码 softmax(τ=1),比较最大绝对差;并量每次前向的毫秒数。 */
'use strict';
const fs=require('fs'), path=require('path');
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const DIR=arg('dir','ai3/out/bel'), BN=require('../bel-net.js'), BF=require('../bel-feat.js');
const net=BN.load(arg('w',path.join(DIR,'bel-v1.json')));
const pjs=JSON.parse(fs.readFileSync(path.join(DIR,'parity.json'),'utf8')), py=(b=>new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength)))(fs.readFileSync(path.join(DIR,'parity.f32')));
let mx=0, n=0, tot=0; const p=new Float32Array(216);
for(const pj of pjs){
  /* chunk 读取(格式见 bel-gen.js) */
  const b=fs.readFileSync(pj.chunk), hl=b.readUInt32LE(0), h=JSON.parse(b.slice(4,4+hl).toString()); let off=(4+hl+7)&~7;
  const take=(Ctor,n)=>{ const a=new Ctor(b.buffer.slice(b.byteOffset+off,b.byteOffset+off+n*Ctor.BYTES_PER_ELEMENT)); off+=(a.byteLength+7)&~7; return a; };
  const {ng,np,SD,TOKB}=h;
  const gseed=take(Int32Array,ng), tn=take(Uint8Array,ng), tmeta=take(Uint8Array,ng*100*TOKB), tcards=take(Uint8Array,ng*100), pg=take(Uint16Array,np), pme=take(Uint8Array,np), pnt=take(Uint8Array,np), php=take(Uint8Array,np), stat=take(Uint8Array,np*SD), mask=take(Uint8Array,np*216);
  for(const k of pj.sel){
    const g=pg[k], t1=process.hrtime.bigint();
    const lg=net.logits(stat.subarray(k*SD,(k+1)*SD),tmeta.subarray(g*100*TOKB,(g+1)*100*TOKB),tcards.subarray(g*100,(g+1)*100),pnt[k],pme[k]);
    net.softmax(lg,mask.subarray(k*216,(k+1)*216),1,p);
    tot+=Number(process.hrtime.bigint()-t1);
    for(let j=0;j<216;j++){ const d=Math.abs(p[j]-py[n*216+j]); if(d>mx) mx=d; }
    n++;
  }
}
console.log(`parity: ${n} 个局面,max |p_js − p_py| = ${mx.toExponential(2)}  ${mx<1e-4?'通过':'未通过'};网络前向(含 token 展开)${(tot/n/1e6).toFixed(2)} ms/次`);
