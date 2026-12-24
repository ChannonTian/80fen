/* 人机尺分组 / 配对:node ai3/rl/ruler-groups.js 牌谱.jsonl 名=结果.json ...
 * 每组 HUMAN−AI(真人 − 坐人位的 AI,分/局、级/局,配对 SE),按时代(AI 座位是引擎 / 网络)和剔托管分组;
 * 多个结果时再给后一个 − 第一个的逐局配对(同一批局)。时代口径同 records-seat-swap 的 eraOf。 */
'use strict';
const fs=require('fs');
const [recf,...specs]=process.argv.slice(2);
const rec=new Map(fs.readFileSync(recf,'utf8').trim().split('\n').map(l=>{ const r=JSON.parse(l); return [String(r.id).slice(0,8),r]; }));
const runs=specs.map(s=>{ const [n,f]=s.split('='); const j=JSON.parse(fs.readFileSync(f,'utf8')); return {n,g:new Map(j.games.filter(g=>g.keptFid).map(g=>[g.id,g]))}; });
const kind=(r,s)=>(r.engines&&r.engines[s])||'latest';
const era=r=>{ const ks=[1,2,3].map(s=>kind(r,s)); return ks.some(k=>k.startsWith('nn-'))?'net':ks.every(k=>k==='latest')?'engine':'hist'; };
const st=a=>{ const n=a.length, m=a.reduce((x,y)=>x+y,0)/n, v=a.reduce((x,y)=>x+(y-m)**2,0)/(n-1); return {n,m,se:Math.sqrt(v/n)}; };
const f=(s,d)=>`${s.m>=0?'+':''}${s.m.toFixed(d)} ±${s.se.toFixed(d)}`;
const ids=[...runs[0].g.keys()].filter(id=>runs.every(R=>R.g.has(id))&&rec.has(id));
const groups=[['全部',()=>true],['引擎时代(另三家是手写引擎)',r=>era(r)==='engine'],['网络时代(另三家有网络)',r=>era(r)==='net'],
  ['  其中 nn-rl3 局(v0.8.7+)',r=>(r.engines||[]).includes('nn-rl3')],['历史引擎局',r=>era(r)==='hist']];
for(const auto of [false,true]){
  console.log(`\n==== ${auto?'剔除托管+照提示 > 20%':'全部局'}(同一批局,${ids.length} 局) ====`);
  for(const [gn,gf] of groups){
    const I=ids.filter(id=>gf(rec.get(id))&&(!auto||runs[0].g.get(id).share<=0.2)); if(I.length<3) continue;
    const line=runs.map(R=>{ const p=st(I.map(id=>R.g.get(id).actual.pts-R.g.get(id).new.pts)), l=st(I.map(id=>R.g.get(id).actual.lv-R.g.get(id).new.lv)); return `${R.n}: ${f(p,2)} 分 / ${f(l,3)} 级`; }).join('   ');
    console.log(`  ${gn.padEnd(22)} n=${String(I.length).padStart(4)}  真人−AI  ${line}`);
    for(let k=1;k<runs.length;k++){ const A=runs[0], B=runs[k];
      const p=st(I.map(id=>B.g.get(id).new.pts-A.g.get(id).new.pts)), l=st(I.map(id=>B.g.get(id).new.lv-A.g.get(id).new.lv));
      console.log(`  ${''.padEnd(22)}          AI 配对 ${B.n} − ${A.n}: ${f(p,2)} 分 / ${f(l,3)} 级`); }
  }
}
/* 玩家聚类:≥5 局的玩家,各人均值的均值(第一个结果) */
const R0=runs[0], byP={}; for(const id of ids){ const g=R0.g.get(id); (byP[g.pid]=byP[g.pid]||[]).push(g.actual.pts-g.new.pts); }
const pm=Object.values(byP).filter(a=>a.length>=5).map(a=>a.reduce((x,y)=>x+y,0)/a.length);
if(pm.length>=3) console.log(`\n玩家聚类(${R0.n},≥5 局 ${pm.length} 位,各人均值的均值):${f(st(pm),2)} 分/局`);
