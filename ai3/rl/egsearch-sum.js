/* ai3/rl/egsearch-sum.js —— 汇总 eval-egsearch 的逐种子 jsonl:搜索 − 不搜索(配对),以及两遍各自对旧方。
 *   node ai3/rl/egsearch-sum.js a.jsonl[,b.jsonl…]  (同一配置的几段合在一起) */
'use strict';
const fs=require('fs');
const rows=[]; const seen=new Set();
for(const f of process.argv[2].split(',')) for(const ln of fs.readFileSync(f,'utf8').split('\n')) if(ln.trim()){ const r=JSON.parse(ln); if(!seen.has(r.s)){ seen.add(r.s); rows.push(r); } }
const ms=a=>{ const m=a.reduce((x,y)=>x+y,0)/a.length; const sd=Math.sqrt(a.reduce((x,y)=>x+(y-m)*(y-m),0)/Math.max(1,a.length-1)); return [m,sd/Math.sqrt(a.length)]; };
const per=(r,k)=>(r[k][0]+r[k][1])/4;          // 每局:分 = d/2,两局平均
const f=([m,s],d)=>`${m>=0?'+':''}${m.toFixed(d)} ±${s.toFixed(d)}`;
const nd=rows.reduce((x,r)=>x+r.nd,0), nc=rows.reduce((x,r)=>x+r.nc,0), g=rows.reduce((x,r)=>x+r.g,0), same=rows.filter(r=>r.nc===0).length;
console.log(`种子 ${rows.length}(${2*rows.length} 局);搜索决策 ${nd}(每局 ${(nd/2/rows.length).toFixed(1)}),改判 ${nc}(${(100*nc/Math.max(1,nd)).toFixed(1)}%),推演里改判增益 ${(g/Math.max(1,nc)).toFixed(3)} 效用/次;没改判的种子 ${same}`);
console.log(`  不搜索 对旧方 ${f(ms(rows.map(r=>per(r,'b'))),2)} 分/局 ${f(ms(rows.map(r=>per(r,'bl'))),3)} 级/局`);
console.log(`  搜索   对旧方 ${f(ms(rows.map(r=>per(r,'x'))),2)} 分/局 ${f(ms(rows.map(r=>per(r,'xl'))),3)} 级/局`);
console.log(`  搜索 − 不搜索 ${f(ms(rows.map(r=>per(r,'x')-per(r,'b'))),2)} 分/局 ${f(ms(rows.map(r=>per(r,'xl')-per(r,'bl'))),3)} 级/局`);
