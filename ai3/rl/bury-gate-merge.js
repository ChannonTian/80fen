/* 合并门检分片结果,口径同 eval-vs3:node ai3/rl/bury-gate-merge.js <前缀>-*.jsonl ... */
'use strict';
const fs=require('fs');
const files=process.argv.slice(2).filter(a=>!a.startsWith('--'));
const rows=new Map();
for(const f of files) for(const l of fs.readFileSync(f,'utf8').split('\n')){ if(!l.trim()) continue; const r=JSON.parse(l); rows.set(r.seed,r); }
const R=[...rows.values()].sort((a,b)=>a.seed-b.seed), n=R.length;
const ms=a=>{ const m=a.reduce((x,y)=>x+y,0)/a.length; const sd=Math.sqrt(a.reduce((x,y)=>x+(y-m)*(y-m),0)/a.length); return [m/2,sd/Math.sqrt(a.length)/2]; };
const [pm,pse]=ms(R.map(r=>r.P)), [lm,lse]=ms(R.map(r=>r.PL));
console.log(JSON.stringify({seeds:n,games:2*n,pts:pm,ptsSE:pse,lv:lm,lvSE:lse}));
console.log(`${2*n} 局(${n} 种子 × 换座位):${pm.toFixed(2)} ±${pse.toFixed(2)} 分/局,${lm.toFixed(3)} ±${lse.toFixed(3)} 级/局`);
if(R[0].ms!==undefined){
  const ch=R.filter(r=>r.changed), dec=R.filter(r=>true);
  const mean=a=>a.reduce((x,y)=>x+y,0)/Math.max(1,a.length);
  console.log(`搜索:平均 ${mean(R.map(r=>r.ms)).toFixed(0)} ms/次(含并行负载),${mean(R.map(r=>r.roll)).toFixed(0)} 次 rollout,改了扣底 ${ch.length}/${n} = ${(100*ch.length/n).toFixed(0)}%`);
  const s={}; for(const r of R) if(r.changed) s[r.src]=(s[r.src]||0)+1; console.log('改扣底的来源:',JSON.stringify(s));
  // 只在「改了」的种子上
  const [cp,cse]=ms(ch.map(r=>r.P)); console.log(`只看改了扣底的 ${ch.length} 个种子:${cp.toFixed(2)} ±${cse.toFixed(2)} 分/局(这 ${ch.length} 种子上的平均,不是全体)`);
}
