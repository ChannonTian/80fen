/* 分层:多埋分 / 多断门(xv4 − net)的配对差,按手里主牌强弱;以及网络自己什么时候埋分。 */
'use strict';
const fs=require('fs'), path=require('path'), C=require('./bury-control.js');
const DIR=path.resolve('ai3/out/bury-control'); const rows=[];
for(const f of fs.readdirSync(DIR)) if(f.startsWith('k2-')) for(const l of fs.readFileSync(path.join(DIR,f),'utf8').split('\n')) if(l.trim()) rows.push(JSON.parse(l));
const f=(x,d=2)=>(x>=0?'+':'')+x.toFixed(d), ms=a=>a.length?`${f(C.mean(a))}±${C.se(a).toFixed(2)} (n=${a.length})`:'—';
const net=r=>r.v.net, dp=(r,n)=>r.v[n].o.pts-r.v.net.o.pts;
const extra=rows.filter(r=>r.v.xv4.A.ptsBury>net(r).A.ptsBury);
console.log('xv4 比 net 多埋分的手 '+extra.length+';分层(net 手里 33 张的主牌):');
const st=[['主牌 tLen ≤8',r=>net(r).A.tLen<=8],['9~11',r=>net(r).A.tLen>=9&&net(r).A.tLen<=11],['≥12',r=>net(r).A.tLen>=12],
  ['王 0',r=>net(r).A.jokers===0],['王 1',r=>net(r).A.jokers===1],['王 ≥2',r=>net(r).A.jokers>=2],['tMasters ≥2(大王小王 / 王王连)',r=>net(r).A.tMasters>=2],['tMasters ≤1',r=>net(r).A.tMasters<=1]];
for(const [nm,fn] of st) console.log('  '+nm.padEnd(28)+'多埋分 xv4−net Δpts '+ms(extra.filter(fn).map(r=>dp(r,'xv4'))));
// 多埋的分数 vs Δ
for(const [lo,hi] of [[1,5],[6,10],[11,20],[21,99]]){ const a=extra.filter(r=>{ const d=r.v.xv4.A.ptsBury-net(r).A.ptsBury; return d>=lo&&d<=hi; }); console.log(`  多埋 ${lo}~${hi} 分:Δpts ${ms(a.map(r=>dp(r,'xv4')))}  守方赢末墩率 xv4 ${C.mean(a.map(r=>r.v.xv4.B.lastWin)).toFixed(2)} net ${C.mean(a.map(r=>net(r).B.lastWin)).toFixed(2)}`); }
// xv4 比 net 少埋分(换进手里)的手
const less=rows.filter(r=>r.v.xv5.A.ptsBury<net(r).A.ptsBury);
console.log('xv5(只肯埋 5 分)比 net 少埋分的手 '+less.length+':Δpts '+ms(less.map(r=>dp(r,'xv5')))+';其中 net 埋的分 ≥10:'+ms(less.filter(r=>net(r).A.ptsBury>=10).map(r=>dp(r,'xv5'))));
// 守方赢末墩时的倍数:末墩领出张数分布(net)
const lastN={}; for(const r of rows){ const m=net(r).B.kittyLoss&&net(r).A.ptsBury?net(r).B.kittyLoss/net(r).A.ptsBury:0; if(m) lastN[m]=(lastN[m]||0)+1; }
console.log('net 丢底的手里 倍数分布(2=单张末墩 4=对子 …):',JSON.stringify(lastN));
// 网络自己埋分的规律
const hp=rows.filter(r=>net(r).A.ptsBury>0), np=rows.filter(r=>net(r).A.ptsBury===0);
console.log(`net 埋分的手 ${hp.length}:平均手里主牌 ${C.mean(hp.map(r=>net(r).A.tLen)).toFixed(1)},王 ${C.mean(hp.map(r=>net(r).A.jokers)).toFixed(2)};不埋分的手 ${np.length}:主牌 ${C.mean(np.map(r=>net(r).A.tLen)).toFixed(1)},王 ${C.mean(np.map(r=>net(r).A.jokers)).toFixed(2)}`);
console.log('net 守方赢末墩率:埋分的手 '+C.mean(hp.map(r=>net(r).B.lastWin)).toFixed(3)+',不埋分 '+C.mean(np.map(r=>net(r).B.lastWin)).toFixed(3)+';全体 '+C.mean(rows.map(r=>net(r).B.lastWin)).toFixed(3));
