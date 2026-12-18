/* ai3/rl/guess-sum.js —— 汇总 eval-guess 的输出:node ai3/rl/guess-sum.js a.jsonl,b.jsonl,…
 * 每种猜牌办法:按真值算的改判收益(分/局、级/局 ± 标准误)、改判率、放对位置的牌占比、底分误差;再列每种减第一种的配对差。 */
'use strict';
const fs=require('fs');
const rows=[]; for(const f of process.argv[2].split(',')) if(fs.existsSync(f)) for(const l of fs.readFileSync(f,'utf8').split('\n')) if(l.trim()) rows.push(JSON.parse(l));
const n=rows.length; if(!n){ console.log('no rows'); process.exit(0); }
const ms=xs=>{ const m=xs.reduce((a,b)=>a+b,0)/xs.length; const v=xs.reduce((a,b)=>a+(b-m)*(b-m),0)/(xs.length-1||1); return [m,Math.sqrt(v/xs.length)]; };
const f=(x,d=2)=>(x>=0?'+':'')+x.toFixed(d);
const nd=rows.reduce((a,r)=>a+r.nd,0);
const VN=Object.keys(rows[0].v);
const [op,ope]=ms(rows.map(r=>r.go[0]/2)), [ol,ole]=ms(rows.map(r=>r.go[1]/2));
console.log(`${n} 种子 × 2 局,${nd} 个决策点(${(nd/n/2).toFixed(1)}/局)`);
console.log(`偷看上限            分/局 ${f(op)} ±${ope.toFixed(2)}  级/局 ${f(ol,3)} ±${ole.toFixed(3)}`);
for(const v of VN){
  const [p,pe]=ms(rows.map(r=>r.v[v].g[0]/2)), [l,le]=ms(rows.map(r=>r.v[v].g[1]/2));
  const nc=rows.reduce((a,r)=>a+r.v[v].nc,0), ac=rows.reduce((a,r)=>a+r.v[v].acc,0), kp=rows.reduce((a,r)=>a+r.v[v].kpe,0), nk=rows.reduce((a,r)=>a+r.v[v].nk,0);
  const dw=rows.reduce((a,r)=>a+(r.v[v].dw||0),0), tms=rows.reduce((a,r)=>a+(r.v[v].ms||0),0), es=rows.reduce((a,r)=>a+(r.v[v].ess||0),0);
  console.log(`${v.padEnd(14)} 改判收益 分/局 ${f(p)} ±${pe.toFixed(2)}  级/局 ${f(l,3)} ±${le.toFixed(3)}  改判 ${(100*nc/nd).toFixed(1)}%  放对 ${(100*ac/nd).toFixed(1)}%  底分误差 ${nk?(kp/nk).toFixed(1):'-'}`+(tms?`  ${(tms/nd).toFixed(0)}ms/步`:'')+(dw?`  不同世界 ${(dw/nd).toFixed(1)}/16`:'')+(es?`  有效世界 ${(100*es/nd).toFixed(0)}%`:''));
}
const b=VN[0];
for(const v of VN.slice(1)){
  const [p,pe]=ms(rows.map(r=>(r.v[v].g[0]-r.v[b].g[0])/2)), [l,le]=ms(rows.map(r=>(r.v[v].g[1]-r.v[b].g[1])/2));
  console.log(`${v} − ${b}: 分/局 ${f(p)} ±${pe.toFixed(2)}  级/局 ${f(l,3)} ±${le.toFixed(3)}`);
}
