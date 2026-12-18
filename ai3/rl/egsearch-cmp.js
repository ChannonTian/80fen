/* ai3/rl/egsearch-cmp.js —— 两个 eval-egsearch 配置在相同种子上的配对差(搜索那一遍 x / xl;不搜索那遍两边相同,顺带核对)。
 *   node ai3/rl/egsearch-cmp.js <A 前缀> <B 前缀>     例:ai3/out/egsearch/npkw-W16z1-N8 ai3/out/egsearch/W16z1-N8
 * 输出 A − B:分/局、级/局 ± 标准误(按种子),各自相对不搜索的收益,改判率,每步毫秒。 */
'use strict';
const fs=require('fs'), path=require('path');
function load(pre){ const d=path.dirname(pre), b=path.basename(pre), m=new Map();
  for(const f of fs.readdirSync(d)) if(f.startsWith(b+'-')&&f.endsWith('.jsonl')&&/^\d+$/.test(f.slice(b.length+1,-6)))
    for(const l of fs.readFileSync(path.join(d,f),'utf8').split('\n')) if(l.trim()){ const r=JSON.parse(l); m.set(r.s,r); }
  return m; }
const A=load(process.argv[2]), B=load(process.argv[3]);
const ss=[...A.keys()].filter(s=>B.has(s)).sort((a,b)=>a-b);
const ms=xs=>{ const m=xs.reduce((a,b)=>a+b,0)/xs.length; const v=xs.reduce((a,b)=>a+(b-m)*(b-m),0)/(xs.length-1||1); return [m,Math.sqrt(v/xs.length)]; };
const f=(x,d=2)=>(x>=0?'+':'')+x.toFixed(d);
let bad=0; for(const s of ss){ const a=A.get(s), b=B.get(s); if(a.b.join()!==b.b.join()||a.bl.join()!==b.bl.join()) bad++; }
const sum=(M,k)=>ss.reduce((a,s)=>a+M.get(s)[k],0);
const row=(name,M)=>{ const [p,pe]=ms(ss.map(s=>{ const r=M.get(s); return (r.x[0]+r.x[1]-r.b[0]-r.b[1])/4; })), [l,le]=ms(ss.map(s=>{ const r=M.get(s); return (r.xl[0]+r.xl[1]-r.bl[0]-r.bl[1])/4; }));
  console.log(`${name}:搜索 − 不搜索 分/局 ${f(p)} ±${pe.toFixed(2)}  级/局 ${f(l,3)} ±${le.toFixed(3)}  改判 ${(100*sum(M,'nc')/sum(M,'nd')).toFixed(1)}%  ${(sum(M,'ms')/sum(M,'nd')).toFixed(0)}ms/步`); };
console.log(`${ss.length} 个共同种子(不搜索那遍不一致 ${bad})`);
row('A '+path.basename(process.argv[2]),A); row('B '+path.basename(process.argv[3]),B);
const [p,pe]=ms(ss.map(s=>{ const a=A.get(s), b=B.get(s); return (a.x[0]+a.x[1]-b.x[0]-b.x[1])/4; }));
const [l,le]=ms(ss.map(s=>{ const a=A.get(s), b=B.get(s); return (a.xl[0]+a.xl[1]-b.xl[0]-b.xl[1])/4; }));
console.log(`A − B:分/局 ${f(p)} ±${pe.toFixed(2)}  级/局 ${f(l,3)} ±${le.toFixed(3)}`);
