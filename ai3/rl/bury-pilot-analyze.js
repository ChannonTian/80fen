/* ai3/rl/bury-pilot-analyze.js —— 读 bury-pilot 的 JSONL,出试点报告。
 *   node ai3/rl/bury-pilot-analyze.js [--dir=ai3/out/bury-search] [--prefix=pilot] */
'use strict';
const fs=require('fs'), path=require('path');
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const DIR=path.resolve(arg('dir','ai3/out/bury-search')), PRE=arg('prefix','pilot');
const K=require('../kernel.js');
const rows=[];
for(const f of fs.readdirSync(DIR)) if(f.startsWith(PRE+'-')&&f.endsWith('.jsonl'))
  for(const l of fs.readFileSync(path.join(DIR,f),'utf8').split('\n')){ if(l.trim()) try{ rows.push(JSON.parse(l)); }catch(e){} }
rows.sort((a,b)=>a.seed-b.seed);
const SRCS=arg('srcs','');           // 只留这些来源的候选(n773 恒留在 0 号),看砍掉没用的候选后的效果
if(SRCS){ const keep=new Set(SRCS.split(',').concat(['n773']));
  for(const r of rows){ const idx=r.cands.map((c,i)=>i).filter(i=>keep.has(r.cands[i].src)); r.cands=idx.map(i=>r.cands[i]); for(const m of ['rew','pts','lv']) r[m]=idx.map(i=>r[m][i]); } }
const nW=rows[0].rew[0].length, M=['rew','pts','lv'];
const mean=a=>a.reduce((x,y)=>x+y,0)/a.length;
const sd=a=>{ const m=mean(a); return Math.sqrt(a.reduce((x,y)=>x+(y-m)*(y-m),0)/Math.max(1,a.length-1)); };
const se=a=>sd(a)/Math.sqrt(a.length);
const f=(x,d=3)=>(x>=0?'+':'')+x.toFixed(d);
const mw=(arr,w0,w1)=>{ let s=0; for(let w=w0;w<w1;w++) s+=arr[w]; return s/(w1-w0); };
console.log(`试点状态 ${rows.length} 个,每个 ${rows[0].cands.length>0?'候选 '+(mean(rows.map(r=>r.cands.length)).toFixed(1)):''}(平均)× ${nW} 世界。单位:reward = 庄队效用(守方赢 −1 / 升级数 + 0.008×分差),pts = 庄队分 − 100,lv = 庄队净升级 / 2。`);
console.log('以下「/局」均为每个庄家手牌的增益;eval-vs3 门检的口径 = 这个 ÷ 2(新方只在一半对局里坐庄)。');

/* 1. 候选均值的散布 */
{
  const sdR=[],rngR=[],sdP=[],bestMinusBase=[],nc=[];
  for(const r of rows){ const mR=r.rew.map(mean), mP=r.pts.map(mean); nc.push(r.cands.length);
    sdR.push(sd(mR)); sdP.push(sd(mP)); rngR.push(Math.max(...mR)-Math.min(...mR)); bestMinusBase.push(Math.max(...mR)-mR[0]); }
  console.log(`\n== 1. 同一状态里候选均值的散布(64 世界均值) ==`);
  console.log(`  候选数 平均 ${mean(nc).toFixed(1)}(范围 ${Math.min(...nc)}–${Math.max(...nc)})`);
  console.log(`  候选均值的标准差:reward ${mean(sdR).toFixed(3)}(中位 ${[...sdR].sort((a,b)=>a-b)[sdR.length>>1].toFixed(3)}),pts ${mean(sdP).toFixed(2)};极差 reward ${mean(rngR).toFixed(3)}`);
  console.log(`  最好 − c0773 argmax(样本内,含选择偏差)reward ${f(mean(bestMinusBase))}`);
}
/* 2. 配对 SE vs 世界数 */
{
  console.log(`\n== 2. 配对 SE(候选 − c0773 argmax,同世界)随世界数 ==`);
  const sdD={rew:[],pts:[],lv:[]};
  for(const r of rows) for(let c=1;c<r.cands.length;c++) for(const m of M) sdD[m].push(sd(r[m][c].map((v,w)=>v-r[m][0][w])));
  const med=a=>[...a].sort((x,y)=>x-y)[a.length>>1];
  console.log(`  配对差的逐世界标准差(中位 / 均值):reward ${med(sdD.rew).toFixed(3)} / ${mean(sdD.rew).toFixed(3)},pts ${med(sdD.pts).toFixed(2)} / ${mean(sdD.pts).toFixed(2)},lv ${med(sdD.lv).toFixed(3)} / ${mean(sdD.lv).toFixed(3)}`);
  const sdAbs=[]; for(const r of rows) for(let c=0;c<r.cands.length;c++) sdAbs.push(sd(r.rew[c]));
  console.log(`  对照:单个候选 reward 的逐世界标准差中位 ${med(sdAbs).toFixed(3)}(不配对);配对后缩小到 ${(med(sdD.rew)/med(sdAbs)).toFixed(2)} 倍`);
  for(const n of [4,8,16,24,32,48,64]) console.log(`  n=${String(n).padStart(2)}:SE(中位)reward ${(med(sdD.rew)/Math.sqrt(n)).toFixed(3)} / pts ${(med(sdD.pts)/Math.sqrt(n)).toFixed(2)} / lv ${(med(sdD.lv)/Math.sqrt(n)).toFixed(3)}`);
}
/* 3. 留出增益:前一半选,后一半量(两个方向都做) */
const selBest=(r,w0,w1)=>{ let b=0,bm=mean(r.rew.map?r.rew[0].slice(w0,w1):[]); for(let c=1;c<r.cands.length;c++){ const m=mw(r.rew[c],w0,w1); if(m>bm+1e-12){ bm=m; b=c; } } return b; };
const baseMean=(r,w0,w1)=>mw(r.rew[0],w0,w1);
function heldOut(selW,measW){
  const out={rew:[],pts:[],lv:[],chg:[],src:[],pick:[],ins:[]};
  for(const r of rows){
    const [a0,a1]=selW,[m0,m1]=measW;
    const b=selBest(r,a0,a1);
    out.chg.push(b!==0?1:0); out.src.push(r.cands[b].src); out.pick.push(b);
    for(const m of M) out[m].push(mw(r[m][b],m0,m1)-mw(r[m][0],m0,m1));
    out.ins.push(mw(r.rew[b],a0,a1)-mw(r.rew[0],a0,a1));
  }
  return out;
}
let HO;
{
  const h=nW>>1, A=heldOut([0,h],[h,nW]), B=heldOut([h,nW],[0,h]);
  const comb=m=>A[m].map((v,i)=>(v+B[m][i])/2);
  HO={A,B};
  console.log(`\n== 3. 去选择偏差的增益(前 ${h} 世界选、后 ${h} 个量;反向再来一遍取平均;全候选 × ${h} 世界,每状态选均值最高者,并列取 c0773 argmax) ==`);
  for(const m of M){ const c=comb(m); console.log(`  ${m.padEnd(3)}:搜索最好 − c0773 argmax = ${f(mean(c),m==='pts'?2:3)} ±${se(c).toFixed(m==='pts'?2:3)} /手(门检口径 ÷2 = ${f(mean(c)/2,m==='pts'?2:3)})`); }
  const insamp=A.ins.map((v,i)=>(v+B.ins[i])/2);
  console.log(`  样本内(选择用的那 ${h} 个世界)reward 增益 ${f(mean(insamp))} → 留出 ${f(mean(comb('rew')))}:选择偏差占 ${(100*(1-mean(comb('rew'))/mean(insamp))).toFixed(0)}%`);
  console.log(`  搜索最好 ≠ c0773 argmax 的状态:${(100*mean(A.chg.concat(B.chg))).toFixed(0)}%(前半选 ${(100*mean(A.chg)).toFixed(0)}% / 后半选 ${(100*mean(B.chg)).toFixed(0)}%);64 世界全用时 ${(100*mean(rows.map(r=>selBest(r,0,nW)!==0?1:0))).toFixed(0)}%`);
  // 换扣法的那些状态里留出增益(另算)
  const chgIdx=[]; for(let i=0;i<rows.length;i++) chgIdx.push(i);
  const gC=[],gN=[]; for(let i=0;i<rows.length;i++){ const a=(A.rew[i]+B.rew[i])/2; if(A.chg[i]||B.chg[i]) gC.push(a); else gN.push(a); }
  console.log(`  其中「改了」的状态(任一方向改了)${gC.length} 个,留出均值 ${f(mean(gC))};没改的 ${gN.length} 个,留出均值 ${f(mean(gN))}(没改时选的就是 c0773 argmax 本身时恒为 0)`);
  // 各来源
  const srcs={}; for(const H of [A,B]) for(let i=0;i<rows.length;i++){ const s=H.src[i]; const o=srcs[s]||(srcs[s]={n:0,rew:0,pts:0,lv:0}); o.n++; o.rew+=H.rew[i]; o.pts+=H.pts[i]; o.lv+=H.lv[i]; }
  console.log(`  胜出的来源(两个方向合计 ${2*rows.length} 次选择;留出 reward 均值):`);
  for(const [s,o] of Object.entries(srcs).sort((a,b)=>b[1].n-a[1].n)) console.log(`    ${s.padEnd(11)} ${String(o.n).padStart(4)} 次(${(100*o.n/(2*rows.length)).toFixed(0)}%)  留出 reward ${f(o.rew/o.n)}  pts ${f(o.pts/o.n,2)}`);
  // 每个来源作为「固定策略」相对 c0773 argmax 的均值(64 世界,无选择)
  const fixed={}; for(const r of rows) for(let c=0;c<r.cands.length;c++){ const s=r.cands[c].src; const o=fixed[s]||(fixed[s]={n:0,rew:0,pts:0,lv:0}); o.n++; for(const m of M) o[m]+=mean(r[m][c])-mean(r[m][0]); }
  console.log(`  各来源「无选择」时相对 c0773 argmax 的均值(出现该候选的状态上;64 世界):`);
  for(const [s,o] of Object.entries(fixed).sort((a,b)=>b[1].rew/b[1].n-a[1].rew/a[1].n)) console.log(`    ${s.padEnd(11)} n=${String(o.n).padStart(3)}  reward ${f(o.rew/o.n)}  pts ${f(o.pts/o.n,2)}  lv ${f(o.lv/o.n)}`);
}
/* 4. 逐轮淘汰参数网格:选择只用到的世界,留出 = 其余世界(两折) */
{
  console.log(`\n== 4. 逐轮淘汰参数(两折:世界 [0,m) 选 / 其余量,与 [nW−m,nW) 选 / 其余量,取平均;m = n0+n1;cost = 平均每状态 rollout 数) ==`);
  const grid=[[8,4,24],[8,3,16],[4,3,12],[8,4,8],[12,4,12],[16,4,16],[16,3,16],[8,6,24],[8,2,24],[6,3,18],[32,0,0],[16,0,0],[8,0,0]];
  const run=(r,sel0,n0,keep,n1,dir)=>{       // 在选择窗口里按顺序用 n0 / n1 个世界;dir=1 正向取世界,−1 反向
    const W=i=>dir>0?i:nW-1-i, nc=r.cands.length;
    const mn=(c,a,b)=>{ let s=0; for(let i=a;i<b;i++) s+=r.rew[c][W(i)]; return s/(b-a); };
    let alive=[...Array(nc).keys()], cost=nc*n0;
    if(n1>0&&nc>keep){ alive.sort((x,y)=>mn(y,0,n0)-mn(x,0,n0)||x-y); alive=alive.slice(0,keep); if(!alive.includes(0)) alive.push(0); cost+=alive.length*n1; }
    const n=n0+(n1>0&&nc>keep?n1:0); let b=alive[0],bm=mn(b,0,n);
    for(const c of alive){ const m=mn(c,0,n); if(m>bm+1e-12||(Math.abs(m-bm)<=1e-12&&c<b)){ b=c; bm=m; } }
    return {b,cost,n};
  };
  for(const [n0,keep,n1] of grid){
    const g={rew:[],pts:[],lv:[]}, cs=[], chg=[]; const mTot=n0+(n1>0?n1:0);
    for(const r of rows) for(const dir of [1,-1]){
      const {b,cost}=run(r,0,n0,keep,n1,dir); cs.push(cost); chg.push(b!==0?1:0);
      const mw0=dir>0?mTot:0, mw1=dir>0?nW:nW-mTot;
      for(const m of M) g[m].push(mw(r[m][b],mw0,mw1)-mw(r[m][0],mw0,mw1));
    }
    console.log(`  n0=${String(n0).padStart(2)} keep=${keep} n1=${String(n1).padStart(2)}  cost ${mean(cs).toFixed(0).padStart(4)}  留出 reward ${f(mean(g.rew))} ±${se(g.rew).toFixed(3)}  pts ${f(mean(g.pts),2)}  lv ${f(mean(g.lv))}  改扣法 ${(100*mean(chg)).toFixed(0)}%`);
  }
}
/* 5. 扣法特征 */
{
  const T={};
  const trait=(r,types)=>{
    const ts=r.trump.suit?'SHDC'.indexOf(r.trump.suit):4, tb=K.tbl(ts,r.trump.rank);
    const cnt=new Uint8Array(54); for(const t of r.hand33) cnt[t]++;
    const bur=new Uint8Array(54); for(const t of types) bur[t]++;
    const pts=types.reduce((a,t)=>a+tb.pts[t],0), trumps=types.filter(t=>tb.eff[t]===4).length;
    let voids=0, shortJunk=0, split=0;
    for(let s=0;s<4;s++){ let have=0,left=0,ace=false; for(let t=0;t<54;t++) if(tb.eff[t]===s){ have+=cnt[t]; left+=cnt[t]-bur[t]; if(cnt[t]-bur[t]>0&&t%13===12) ace=true; }
      if(have>0&&left===0) voids++; else if(left>=1&&left<=2&&!ace) shortJunk++; }
    for(let t=0;t<54;t++) if(cnt[t]===2&&bur[t]===1) split++;
    return {pts,ge10:pts>=10?1:0,trumps,voids,shortJunk,split};
  };
  const add=(name,r,types)=>{ const o=T[name]||(T[name]={n:0,pts:0,ge10:0,trumps:0,voids:0,shortJunk:0,split:0}); const t=trait(r,types); o.n++; for(const k of Object.keys(t)) o[k]+=t[k]; };
  const h=nW>>1;
  for(const r of rows){
    add('c0773 argmax',r,r.cands[0].types);
    const e=r.cands.findIndex(c=>c.src==='eng'); if(e>=0) add('引擎 aiDiscard',r,r.cands[e].types);
    const n8=r.cands.findIndex(c=>c.src==='n758'); add('c0758 argmax',r,r.cands[n8>=0?n8:0].types);
    add('搜索最好(64 世界)',r,r.cands[selBest(r,0,nW)].types);
    add('搜索最好(前半选)',r,r.cands[selBest(r,0,h)].types);
  }
  console.log(`\n== 5. 扣法特征(每个状态一次扣底;c0758 缺席时按 c0773 argmax 记 —— 两者相同时候选去重掉了;引擎缺席同理跳过) ==`);
  console.log('  '+'扣法'.padEnd(18)+'n    埋分   ≥10分  埋主   断门   留短碎门  拆对');
  for(const [k,o] of Object.entries(T)) console.log('  '+k.padEnd(16)+String(o.n).padStart(4)+'  '+(o.pts/o.n).toFixed(2).padStart(5)+'  '+(100*o.ge10/o.n).toFixed(0).padStart(3)+'%  '+(o.trumps/o.n).toFixed(2).padStart(5)+'  '+(o.voids/o.n).toFixed(2).padStart(5)+'  '+(o.shortJunk/o.n).toFixed(2).padStart(6)+'  '+(o.split/o.n).toFixed(2).padStart(6));
  // 与 c0773 argmax 共享的牌数
  const sh=[]; for(const r of rows){ const b=selBest(r,0,nW); const a=new Uint8Array(54); for(const t of r.cands[0].types) a[t]++; let k=0; const bb=new Uint8Array(54); for(const t of r.cands[b].types){ if(bb[t]<a[t]){ k++; } bb[t]++; } sh.push(k); }
  console.log(`  搜索最好(64 世界)与 c0773 argmax 共享的牌数(8 张里)均值 ${mean(sh).toFixed(2)}`);
}
console.log(`\n每状态耗时(含全部候选 × ${nW} 世界)平均 ${(mean(rows.map(r=>r.ms))/1000).toFixed(0)} s`);
