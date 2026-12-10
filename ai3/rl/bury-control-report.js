/* ai3/rl/bury-control-report.js —— 读 bury-control-kernel 的 JSONL,出:各扣法的 A / B 指标与结果表(按牌配对)、哪些指标预测结果、扣底网络在产品方点名的指标上的位置。
 *   node ai3/rl/bury-control-report.js [--dir=ai3/out/bury-control] [--prefix=kernel] [--base=net] */
'use strict';
const fs=require('fs'), path=require('path');
const C=require('./bury-control.js');
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const DIR=path.resolve(arg('dir','ai3/out/bury-control')), PRE=arg('prefix','kernel'), BASE=arg('base','net');
const rows=[];
for(const f of fs.readdirSync(DIR)) if(f.startsWith(PRE+'-')&&f.endsWith('.jsonl'))
  for(const l of fs.readFileSync(path.join(DIR,f),'utf8').split('\n')){ if(l.trim()) try{ rows.push(JSON.parse(l)); }catch(e){} }
rows.sort((a,b)=>a.seed-b.seed);
const names=Object.keys(rows[0].v);
const fmt=(x,d=2)=>Number.isFinite(x)?x.toFixed(d):'—';
const f2=(x,d=2)=>(x>=0?'+':'')+x.toFixed(d);
const pad=(s,n)=>String(s).padStart(n);
console.log(`庄家手牌 ${rows.length} 手(seed ${rows[0].seed}..${rows[rows.length-1].seed},c0773 三件套四家 argmax);变体:${names.join(' ')}`);
const same=n=>rows.filter(r=>r.v[n].bury.join()===r.v[BASE].bury.join()).length;
console.log('与 '+BASE+' 扣法完全相同的手数:'+names.map(n=>`${n} ${same(n)}`).join(',  '));

const AK=['voids','junk','junkCards','short','aces','ak','topPairs','masters','tLen','jokers','tTop','tMasters','ptsKept','ptsBury'];
const BK=['firstRun','meanRun','maxRun','declLeadFail','declLeadFailPts','regainMean','regainMax','oppLeadTricks','oppLedPts','oppSideLeads','oppFree','oppFreePts','oppLeadStolen','lastWin','kittyLoss','declTrickPts','defTrickPts'];
function table(title,keys,get,sub){
  console.log('\n==== '+title+' ====');
  console.log('变体'.padEnd(8)+pad('n',5)+keys.map(k=>pad(k,12)).join(''));
  for(const n of names){ const rs=sub(n); console.log(n.padEnd(8)+pad(rs.length,5)+keys.map(k=>pad(fmt(C.mean(rs.map(r=>get(r.v[n],k)))),12)).join('')); }
}
const all=n=>rows.filter(r=>r.v[n]);
const srchRows=rows.filter(r=>r.v.srch);
table('A. 扣底后手里结构(均值)',AK,(v,k)=>v.A[k],all);
table('B. 打牌过程(均值)',BK,(v,k)=>v.B[k],all);

/* 结果:绝对值与对 BASE 的配对差 */
console.log('\n==== 结果(庄家队视角)与对 '+BASE+' 的配对差(同牌;正 = 比 '+BASE+' 好) ====');
console.log('变体'.padEnd(8)+pad('n',5)+pad('pts',9)+pad('lv',9)+pad('rew',9)+pad('Δpts',16)+pad('Δlv',17)+pad('Δrew',17)+pad('胜率',8));
for(const n of names){
  const rs=all(n), b=rs.map(r=>r.v[BASE].o), o=rs.map(r=>r.v[n].o);
  const d=k=>o.map((x,i)=>x[k]-b[i][k]);
  const dp=d('pts'), dl=d('lv'), dr=d('rew');
  console.log(n.padEnd(8)+pad(rs.length,5)+pad(fmt(C.mean(o.map(x=>x.pts))),9)+pad(fmt(C.mean(o.map(x=>x.lv)),3),9)+pad(fmt(C.mean(o.map(x=>x.rew)),3),9)
    +pad(f2(C.mean(dp))+'±'+fmt(C.se(dp)),16)+pad(f2(C.mean(dl),3)+'±'+fmt(C.se(dl),3),17)+pad(f2(C.mean(dr),3)+'±'+fmt(C.se(dr),3),17)+pad(fmt(C.mean(o.map(x=>x.win)),3),8));
}
if(srchRows.length){
  console.log(`\n搜索扣底(srch)只跑了 ${srchRows.length} 手;在同一批手上对 ${BASE}:`);
  const b=srchRows.map(r=>r.v[BASE].o), o=srchRows.map(r=>r.v.srch.o), dp=o.map((x,i)=>x.pts-b[i].pts), dr=o.map((x,i)=>x.rew-b[i].rew);
  console.log(`  Δpts ${f2(C.mean(dp))}±${fmt(C.se(dp))}  Δrew ${f2(C.mean(dr),3)}±${fmt(C.se(dr),3)};搜索改动了 ${srchRows.filter(r=>r.srchChanged).length} 手`);
}

/* 哪些指标预测结果:(1)同一手牌内,变体之间的差(去掉牌的好坏):对 Δ 做相关 / 回归;(2)跨手相关(含牌的好坏) */
console.log('\n==== 哪些指标预测结果 ====');
const feat=(v)=>Object.assign({},v.A,v.B,{});
const KEYS=['voids','junk','short','aces','ak','topPairs','masters','tLen','jokers','tTop','tMasters','ptsKept','ptsBury','ptsKeptSide','firstRun','meanRun','declLeadFail','declLeadFailPts','regainMean','regainMax','oppLedPts','oppFree','oppFreePts','oppLeadStolen','lastWin','kittyLoss'];
// 同手内去均值:每手的每个变体 − 该手各变体均值
const dev=[];
for(const r of rows){ const vs=names.filter(n=>r.v[n]); if(vs.length<3) continue;
  const mu={}, ys={pts:0,rew:0}; const fs_=vs.map(n=>feat(r.v[n]));
  for(const k of KEYS) mu[k]=C.mean(fs_.map(f=>f[k]));
  const mp=C.mean(vs.map(n=>r.v[n].o.pts)), mr=C.mean(vs.map(n=>r.v[n].o.rew));
  vs.forEach((n,i)=>{ const row={pts:r.v[n].o.pts-mp,rew:r.v[n].o.rew-mr}; for(const k of KEYS) row[k]=fs_[i][k]-mu[k]; dev.push(row); });
}
console.log(`(1) 同一手牌内、不同扣法之间的偏差(${dev.length} 个观察,已去掉该手各变体均值):`);
console.log('  指标'.padEnd(20)+pad('corr(pts)',11)+pad('corr(rew)',11)+pad('单变量斜率(pts/单位)',22));
const cs=[];
for(const k of KEYS){ const x=dev.map(d=>d[k]); if(C.sd(x)<1e-9){ continue; } const cp=C.corr(x,dev.map(d=>d.pts)), cr=C.corr(x,dev.map(d=>d.rew));
  const sl=C.corr(x,dev.map(d=>d.pts))*C.sd(dev.map(d=>d.pts))/C.sd(x); cs.push([k,cp,cr,sl]); }
cs.sort((a,b)=>Math.abs(b[1])-Math.abs(a[1]));
for(const [k,cp,cr,sl] of cs) console.log('  '+k.padEnd(18)+pad(f2(cp),11)+pad(f2(cr),11)+pad(f2(sl),22));
const REG=['voids','junk','masters','ptsBury','tMasters','firstRun','regainMean','oppFreePts','kittyLoss'];
{ const X=dev.map(d=>REG.map(k=>d[k])), res=C.ols(X,dev.map(d=>d.pts));
  if(res){ console.log('\n  同手内多元回归 pts ~ '+REG.join(' + ')+'(去均值,'+dev.length+' 个观察;注意 B 类指标是结果的一部分,只作机制线索):');
    REG.forEach((k,i)=>console.log('    '+k.padEnd(14)+pad(f2(res.beta[i+1]),8)+'  ±'+fmt(res.se[i+1])+'  t='+fmt(res.t[i+1],1))); } }
{ const REGA=['voids','junk','masters','ptsBury','tMasters'], X=dev.map(d=>REGA.map(k=>d[k])), res=C.ols(X,dev.map(d=>d.pts));
  if(res){ console.log('\n  只用 A 类(扣底后一眼可见的结构)回归 pts:');
    REGA.forEach((k,i)=>console.log('    '+k.padEnd(14)+pad(f2(res.beta[i+1]),8)+'  ±'+fmt(res.se[i+1])+'  t='+fmt(res.t[i+1],1))); } }
// 跨手:只看 BASE
console.log('\n(2) 只看 '+BASE+' 一个扣法、跨手相关(含牌的好坏):');
{ const base=rows.map(r=>r.v[BASE]); const cc=[];
  for(const k of KEYS){ const x=base.map(v=>feat(v)[k]); if(C.sd(x)<1e-9) continue; cc.push([k,C.corr(x,base.map(v=>v.o.pts))]); }
  cc.sort((a,b)=>Math.abs(b[1])-Math.abs(a[1])); console.log('  '+cc.slice(0,12).map(([k,c])=>k+' '+f2(c)).join(',  ')); }

/* 网络扣底在产品方点名的指标上:与引擎 / 专家规则比 */
console.log('\n==== 网络扣底 vs 其他扣法:在点名指标上的差(均值,正 = 其他扣法更大) ====');
for(const n of names){ if(n===BASE) continue;
  const rs=all(n), d=k=>C.mean(rs.map(r=>feat(r.v[n])[k]-feat(r.v[BASE])[k]));
  console.log('  '+n.padEnd(6)+`断门 ${f2(d('voids'))}  零碎门 ${f2(d('junk'))}  A数 ${f2(d('aces'))}  masters ${f2(d('masters'))}  埋分 ${f2(d('ptsBury'))}  首段领出 ${f2(d('firstRun'))}  夺回时间 ${f2(d('regainMean'))}  对方白领分 ${f2(d('oppFreePts'))}  丢底分 ${f2(d('kittyLoss'))}`); }
/* 网络扣底「留了零碎」的比例 */
console.log('\n网络扣底的分布:断门数 '+[0,1,2,3].map(v=>`${v}门 ${rows.filter(r=>r.v[BASE].A.voids===v).length}`).join(' / ')+';留下零碎门数 '+[0,1,2,3].map(v=>`${v} ${rows.filter(r=>r.v[BASE].A.junk===v).length}`).join(' / ')
  +';埋分手数 '+rows.filter(r=>r.v[BASE].A.ptsBury>0).length+` / ${rows.length}(平均埋 ${fmt(C.mean(rows.map(r=>r.v[BASE].A.ptsBury)),1)} 分)`);
