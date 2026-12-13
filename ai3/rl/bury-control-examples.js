/* ai3/rl/bury-control-examples.js —— 挑几手「专家规则扣底在控制力指标上更好、对局却更差」(和一手相反的)的牌,打出可读的 33 张、两种扣底、逐墩过程。
 *   node ai3/rl/bury-control-examples.js [--prefix=k2] [--n=5]  */
'use strict';
const fs=require('fs'), path=require('path');
const C=require('./bury-control.js'), {K}=C;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const DIR=path.resolve('ai3/out/bury-control'), PRE=arg('prefix','k2');
const rows=[]; for(const f of fs.readdirSync(DIR)) if(f.startsWith(PRE+'-')&&f.endsWith('.jsonl')) for(const l of fs.readFileSync(path.join(DIR,f),'utf8').split('\n')) if(l.trim()) rows.push(JSON.parse(l));
rows.sort((a,b)=>a.seed-b.seed);
const {X,E,T,dn}=require('./bury-env.js').setup(); const {L}=X;
const ST=K.newState();
function rollout(hands,kit,ts,tr,declSeat){
  K.reset(ST,hands,kit,ts,tr,declSeat); const pol=T.play; pol.rng=K.makeRng(1); const tricks=[]; let cur=[];
  while(!K.done(ST)){ const seat=ST.cur, n=L.evalPolicy(pol,ST); let i=0; if(n>1) i=L.argmax(pol.sc,n); const pos=K.pos[i]; cur.push({seat,types:[]});
    if(ST.nPlays===0) K.playLead(ST,pol.buf,pos); else K.playFollow(ST,pol.buf,pos);
    if(cur.length===4){ tricks.push({plays:cur,winner:ST.lastWinner,pts:ST.trickPts}); cur=[]; } }
  const sc=K.score(ST); let p=0; for(const tk of tricks) for(const pl of tk.plays){ const seat=ST.log[p++], n=ST.log[p++]; const ty=[]; for(let q=0;q<n;q++) ty.push(ST.log[p++]); pl.seat=seat; pl.types=ty; }
  return {tricks,sc,kittyPts:ST.kittyPts};
}
const name=C.typeName;
function showCards(types,ts,tr){   // 按「主 / 花色」分行,每行大到小
  const Tb=K.tbl(ts,tr), out=[];
  for(const s of [4,0,1,2,3]){ const L2=Tb.sl[s].slice().reverse(); const cs=[]; for(const t of L2){ const n=types.filter(x=>x===t).length; for(let k=0;k<n;k++) cs.push(name(t)); } if(cs.length) out.push((s===4?'主 ':'  ')+cs.join(' ')); }
  return out.join('\n      ');
}
function show(r,nmA,nmB,why){
  const op=X.openGame(E,r.seed,{learn:[true,true],learnDec:dn,oppDec:dn,rb:'mix'}), ts=r.ts, tr=r.tr, D=r.declSeat;
  const suitName=ts===4?'无主花色':'主 '+'♠♥♦♣'[ts], hand33=r.hand33;
  console.log(`\n######## 例 seed ${r.seed}:${why}`);
  console.log(`  ${suitName},级牌 ${tr},庄家座位 ${D}(庄家队 = 座位 ${D&1?'1,3':'0,2'})。庄家 33 张:\n      ${showCards(hand33,ts,tr)}`);
  const res={};
  for(const nm of [nmA,nmB]){
    const v=r.v[nm], cnt=new Uint8Array(54); for(const t of hand33) cnt[t]++; for(const t of v.bury) cnt[t]--;
    const mine=[]; for(let t=0;t<54;t++) for(let k=0;k<cnt[t];k++) mine.push(t);
    const ro=rollout(op.hT.map((h,s)=>s===D?mine:h),v.bury,ts,tr,D); res[nm]=ro;
    console.log(`  [${nm}] 扣:${v.bury.slice().sort((a,b)=>a-b).map(name).join(' ')}(埋分 ${v.A.ptsBury})`);
    console.log(`      留下:${showCards(mine,ts,tr)}`);
    console.log(`      A:断门 ${v.A.voids} 零碎门 ${v.A.junk} A数 ${v.A.aces} masters ${v.A.masters} 手里分 ${v.A.ptsKept};B:首段领出 ${v.B.firstRun} 夺回时间 ${v.B.regainMean.toFixed(1)} 对方白领 ${v.B.oppFree} 墩 ${v.B.oppFreePts} 分;守方得分(墩) ${v.B.defTrickPts},末墩${v.B.lastWin?'守方赢':'庄家队赢'},底分被抠 ${v.B.kittyLoss};结果 庄家队 ${v.o.pts>=0?'+':''}${v.o.pts} 分(守方 ${v.o.total})`);
  }
  for(const nm of [nmA,nmB]){
    console.log(`  --- ${nm} 逐墩(座位:出牌;* = 赢家;庄家队座位 ${D&1?'1,3':'0,2'}) ---`);
    res[nm].tricks.forEach((tk,i)=>{ if(i<8||i>=res[nm].tricks.length-2) console.log(`   ${String(i+1).padStart(2)}. `+tk.plays.map(p=>(p.seat===tk.winner?'*':' ')+p.seat+':'+p.types.map(name).join('')).join('  ')+`  [${tk.pts}分,${(tk.winner&1)===(D&1)?'庄':'守'}赢]`); else if(i===8) console.log('   ...'); });
  }
}
const pick=(cmpName,cond,k,sortBy)=>rows.filter(r=>r.v[cmpName]&&cond(r)).sort(sortBy).slice(0,k);
const dp=(r,n)=>r.v[n].o.pts-r.v.net.o.pts;
const N=+arg('n','5'); void N;
const ex=[];
for(const r of pick('xv4',r=>r.v.xv4.A.voids>r.v.net.A.voids&&r.v.xv4.A.junk<=r.v.net.A.junk&&dp(r,'xv4')<=-30&&r.v.net.bury.join()!==r.v.xv4.bury.join(),3,(a,b)=>dp(a,'xv4')-dp(b,'xv4'))) ex.push([r,'net','xv4','xv4 断门更多 / 零碎更少 / 控制指标好,却比网络扣底少得 '+(-dp(r,'xv4'))+' 分']);
for(const r of pick('xv1',r=>r.v.net.A.ptsBury>=10&&r.v.xv1.A.ptsBury===0&&dp(r,'xv1')<=-25,1,(a,b)=>dp(a,'xv1')-dp(b,'xv1'))) ex.push([r,'net','xv1','xv1「不埋分」,手里留着的分被守方在墩里拿走,比网络少得 '+(-dp(r,'xv1'))+' 分']);
for(const r of pick('xv4',r=>r.v.xv4.A.voids>r.v.net.A.voids&&dp(r,'xv4')>=25,1,(a,b)=>dp(b,'xv4')-dp(a,'xv4'))) ex.push([r,'net','xv4','(反例)xv4 比网络多得 '+dp(r,'xv4')+' 分']);
for(const [r,a,b,why] of ex) show(r,a,b,why);
// 汇总:xv4 / net 谁赢的比例,按 xv4 比 net 多断门的手分
const w=rows.filter(r=>r.v.xv4&&r.v.xv4.A.voids>r.v.net.A.voids), d=w.map(r=>dp(r,'xv4'));
console.log(`\nxv4 比 net 多断门的 ${w.length} 手:Δpts ${C.mean(d).toFixed(2)}±${C.se(d).toFixed(2)};xv4 赢 ${d.filter(x=>x>0).length} / 输 ${d.filter(x=>x<0).length} / 平 ${d.filter(x=>x===0).length}`);
const dw=w.map(r=>r.v.xv4.A.ptsBury-r.v.net.A.ptsBury); console.log(`  其中 xv4 比 net 多埋的分 平均 ${C.mean(dw).toFixed(1)};把多埋的分(>0 / ≤0)分开:Δpts `
  +[w.filter(r=>r.v.xv4.A.ptsBury-r.v.net.A.ptsBury>0),w.filter(r=>r.v.xv4.A.ptsBury-r.v.net.A.ptsBury<=0)].map(a=>a.length+' 手 '+C.mean(a.map(r=>dp(r,'xv4'))).toFixed(2)+'±'+C.se(a.map(r=>dp(r,'xv4'))).toFixed(2)).join(' / '));
