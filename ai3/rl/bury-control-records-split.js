/* 读 ai3/out/bury-control/records.json,看「人闲家比 AI 闲家多赚的分」跟扣底的哪些结构有关(R − 续打 S 的配对差,按 A 指标分层 / 回归)。 */
'use strict';
const fs=require('fs'), C=require('./bury-control.js');
const rows=JSON.parse(fs.readFileSync(process.argv[2]||'ai3/out/bury-control/records.json','utf8'));
const ai=rows.filter(w=>w.burier!=='human'&&w.defender!=='auto');
const H=ai.filter(w=>w.defender==='human'), A=ai.filter(w=>w.defender==='ai');
const f=(x,d=2)=>Number.isFinite(x)?(x>=0?'+':'')+x.toFixed(d):'—';
const ms=(a,d=2)=>a.length?`${f(C.mean(a),d)}±${C.se(a).toFixed(d)}`:'—';
const d=(w,k='pts')=>w.R.o[k]-w.S.o[k];
console.log(`AI 扣底 ${ai.length} 手:闲家含人 ${H.length},闲家全 AI ${A.length}`);
console.log('记录局 R − 续打 S 的 pts(庄家队视角):含人 '+ms(H.map(w=>d(w)))+',全 AI '+ms(A.map(w=>d(w)))+',差(人闲家多赚的分,庄家少得) '+f(C.mean(H.map(w=>d(w)))-C.mean(A.map(w=>d(w)))));
const splits=[['断门 ≥1',w=>w.A.voids>=1],['断门 0',w=>w.A.voids===0],['零碎门 ≥1',w=>w.A.junk>=1],['零碎门 0',w=>w.A.junk===0],['短门(1~2张)≥1',w=>w.A.short>=1],['短门 0',w=>w.A.short===0],
  ['埋了分',w=>w.A.ptsBury>0],['没埋分',w=>w.A.ptsBury===0],['埋分 ≥10',w=>w.A.ptsBury>=10],['A 数 ≤1',w=>w.A.aces<=1],['A 数 ≥3',w=>w.A.aces>=3],['主牌 ≤8',w=>w.A.tLen<=8],['主牌 ≥12',w=>w.A.tLen>=12]];
console.log('\n分层(每格:人闲家组 n / R−S pts;AI 闲家组 n / R−S pts;人 − AI 的差 ± SE):');
for(const [nm,fn] of splits){
  const h=H.filter(fn).map(w=>d(w)), a=A.filter(fn).map(w=>d(w));
  const diff=C.mean(h)-C.mean(a), se=Math.sqrt(C.se(h)**2+C.se(a)**2);
  console.log('  '+nm.padEnd(16)+`人 n=${String(h.length).padStart(3)} ${ms(h).padStart(14)}   AI n=${String(a.length).padStart(3)} ${ms(a).padStart(14)}   差 ${f(diff)}±${se.toFixed(2)}`);
}
// 人闲家额外赚的分:从哪里来(B 指标 R − S 差在两组之间的差)
console.log('\nB 指标 R − S(人组 − AI 组的差):');
for(const k of ['declTrickPts','defTrickPts','kittyLoss','lastWin','oppLedPts','oppFree','oppFreePts','declLeadFail','declLeadFailPts','firstRun','meanRun','regainMean','oppLeadStolen']){
  const h=H.map(w=>w.R.B[k]-w.S.B[k]), a=A.map(w=>w.R.B[k]-w.S.B[k]); console.log('  '+k.padEnd(16)+`人 ${ms(h)}  AI ${ms(a)}  差 ${f(C.mean(h)-C.mean(a))}±${Math.sqrt(C.se(h)**2+C.se(a)**2).toFixed(2)}`);
}
// 回归:Δpts ~ 组 + A 指标 + 组×A 指标
const KS=['voids','junk','ptsBury','aces','tLen'];
const X=[],y=[];
for(const w of ai){ const g=w.defender==='human'?1:0; X.push([g,...KS.map(k=>w.A[k]),...KS.map(k=>g*w.A[k])]); y.push(d(w)); }
const res=C.ols(X,y);
console.log('\n回归 Δpts(R−S)~ 人闲家(g) + A 指标 + g×A 指标 (n='+y.length+'):');
const names=['g',...KS,...KS.map(k=>'g×'+k)];
names.forEach((k,i)=>console.log('  '+k.padEnd(10)+f(res.beta[i+1]).padStart(8)+' ±'+res.se[i+1].toFixed(2)+'  t='+res.t[i+1].toFixed(1)));
