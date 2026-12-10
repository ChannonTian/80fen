/* 真人牌谱上量「扣底后手牌的控制力」:网络扣底 / 引擎扣底 / 真人扣底,以及真人闲家 vs AI 闲家。
 *
 *   node test/records-bury-control.js [牌谱.jsonl=ai3/out/records-1209.jsonl] [--out=ai3/out/bury-control/records.json] [--maxAuto=2]
 *
 * 尺子在 ai3/rl/bury-control.js(A = 扣底后手里 25 张的结构;B = 打牌过程:领出连续 / 夺回时间 / 对方白领 / 末墩抠底;定义见该文件头)。
 * 取完整局(剔掉 isTestGame、partial、replay、验收不过的坏局;人坐 0 座)。
 * 分组:扣底方 = 人(buryBy==='h') / 网络(engines[庄]==='nn-rl2') / 引擎(其余版本的 AI 庄家:latest / v0.7.x / nn-rl1 ...);
 *       闲家 = 人在闲家队(且托管墩数 ≤ maxAuto,默认 2:真的是人在打)/ 只有 AI(人在庄家队,或人托管了)。
 * 座位互换续打(配对):同一副牌、同一个扣底,从第 1 墩起四家全换成 c0773 出牌网络(argmax),只看「人换成 AI 之后」B 和结果怎么变。
 *   记录局(R)的结果 − 续打(S)的结果,按组取均值 ± 配对 SE。注意:对「引擎」组,续打还把另外三家引擎换成了网络;
 *   对「网络(nn-rl2)」组,另外三家本来就是网络,所以那一组的 R − S 才是「人 → 网络」的干净对照。 */
'use strict';
const fs=require('fs'), path=require('path');
const ROOT=path.join(__dirname,'..');
const argv=process.argv.slice(2);
const opt=(k,d)=>{ const a=argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const S=require('./records-seat-swap.js');
const {isTestGame}=require('./records-filter.js');
const C=require('../ai3/rl/bury-control.js'), {K}=C;
const L=require('../ai3/rl/lib.js');
const FILE=argv.find(a=>!a.startsWith('--'))||path.join(ROOT,'ai3/out/records-1209.jsonl');
const MAXAUTO=+opt('maxAuto','2');
const play=L.mkPolicy(path.join(ROOT,'ai3/out/rl3/ckpt/c0773/play'),'c0773');
const ST=K.newState();

function rollout(g){
  const hands=g.hands.map((h,s)=>s===g.declSeat?h:h.slice());
  K.reset(ST,hands,g.kitty,g.ts,g.tr,g.declSeat);
  play.rng=K.makeRng(1);
  const tricks=[]; let cur=[];
  while(!K.done(ST)){
    const seat=ST.cur, n=L.evalPolicy(play,ST); let i=0;
    if(n>1) i=L.argmax(play.sc,n);
    const pos=K.pos[i];
    cur.push({seat,types:[]});
    if(ST.nPlays===0) K.playLead(ST,play.buf,pos); else K.playFollow(ST,play.buf,pos);
    if(cur.length===4){ tricks.push({plays:cur,winner:ST.lastWinner,pts:ST.trickPts}); cur=[]; }
  }
  const sc=K.score(ST);
  let p=0; for(const tk of tricks) for(const pl of tk.plays){ const seat=ST.log[p++], n=ST.log[p++]; const ty=[]; for(let q=0;q<n;q++) ty.push(ST.log[p++]); pl.seat=seat; pl.types=ty; }
  return {g:{ts:g.ts,tr:g.tr,declSeat:g.declSeat,hands:g.hands,tricks,kittyPts:ST.kittyPts,mult:sc.mult},o:C.outcome(sc.total,sc.defendersWin)};
}

function loadGames(){
  const excl={}, bump=k=>excl[k]=(excl[k]||0)+1, seen=new Map();
  for(const l of fs.readFileSync(FILE,'utf8').split('\n')){ if(!l.trim()) continue; try{ const r=JSON.parse(l); seen.set(r.id||('noid-'+seen.size),r); }catch(e){ bump('读不懂的行'); } }
  const recs=[];
  for(const r of seen.values()){
    if(isTestGame(r)){ bump('自动测试局'); continue; }
    if(r.partial){ bump('残局'); continue; }
    if(r.replay){ bump('重打 / 种子开局'); continue; }
    let why=''; try{ why=S.verify(S.getCur(),r); }catch(e){ why='重放出错'; }
    if(why){ bump('验收不过'); continue; }
    if((r.human??0)!==0){ bump('人不在 0 座'); continue; }
    if(!Array.isArray(r.buried)||r.buried.length!==8){ bump('没有 8 张扣底'); continue; }
    recs.push(r);
  }
  return {recs,excl,total:seen.size};
}

function oneHand(r){
  const restore=S.applyRules(r);
  try{
    const g=C.gameFromRecord(r), D=r.declSeat;
    const humanDecl=D===r.human, humanDef=(r.human&1)!==(D&1);
    const auto=r.autoTricks||0;
    let burier; if(r.buryBy==='h') burier='human'; else burier=(r.engines&&r.engines[D])==='nn-rl2'?'net':'engine';
    const defender=humanDecl?'ai':(humanDef&&auto<=MAXAUTO?'human':humanDef?'auto':'ai');
    const A=C.keptMetrics(g.hands[D],g.kitty,g.ts,g.tr);
    const B=C.playMetrics(g);
    const o=C.outcome(r.defPoints,!!r.defendersWin);
    const sw=rollout(g);
    const A2=A, B2=C.playMetrics(sw.g);
    return {id:r.id.slice(0,8),pid:String(r.pid||'?').slice(0,6),ver:String(r.version||'').slice(0,20),burier,defender,humanDecl,auto,declEng:(r.engines||[])[D],seed:r.seed,declSeat:D,
      ts:g.ts,tr:g.tr,A,R:{B,o},S:{B:B2,o:sw.o},buried:r.buried,hand25:r.initialHands[D]};
  }finally{ restore(); }
}

const fmt=(x,d=2)=>Number.isFinite(x)?x.toFixed(d):'—';
const ms=a=>`${fmt(C.mean(a))}±${fmt(C.se(a))}`;
function main(){
  const {recs,excl,total}=loadGames();
  console.log(`读入 ${total} 局;进入分析 ${recs.length} 局。排除:`,JSON.stringify(excl));
  const rows=[]; const t0=Date.now();
  for(const r of recs){ try{ rows.push(oneHand(r)); }catch(e){ console.log('失败',r.id,e.message); } }
  console.log(`用时 ${((Date.now()-t0)/1000).toFixed(0)} s,${rows.length} 局`);
  if(opt('out')||true){ const f=path.resolve(opt('out','ai3/out/bury-control/records.json')); fs.mkdirSync(path.dirname(f),{recursive:true}); fs.writeFileSync(f,JSON.stringify(rows)); console.log('已写 '+f); }

  const G=(name,f)=>({name,rows:rows.filter(f)});
  const groups=[
    G('扣底=网络(nn-rl2)  闲家含人',w=>w.burier==='net'&&w.defender==='human'),
    G('扣底=网络(nn-rl2)  闲家全 AI',w=>w.burier==='net'&&w.defender==='ai'),
    G('扣底=引擎         闲家含人',w=>w.burier==='engine'&&w.defender==='human'),
    G('扣底=引擎         闲家全 AI',w=>w.burier==='engine'&&w.defender==='ai'),
    G('扣底=真人(人坐庄)  闲家全 AI',w=>w.burier==='human'&&w.defender==='ai'),
    G('(参考)AI 庄、人闲家但人托管了 >'+MAXAUTO+' 墩',w=>w.defender==='auto'),
  ];
  const merged=[G('AI 扣底(网络+引擎)合计',w=>w.burier!=='human'&&w.defender!=='auto'),G('  其中 闲家含人',w=>w.burier!=='human'&&w.defender==='human'),G('  其中 闲家全 AI',w=>w.burier!=='human'&&w.defender==='ai')];
  const AK=['voids','junk','junkCards','short','aces','ak','topPairs','masters','tLen','jokers','tTop','tMasters','ptsKept','ptsBury'];
  const BK=['firstRun','meanRun','maxRun','declLeadFail','declLeadFailPts','regainMean','regainMax','oppLeadTricks','oppLedPts','oppSideLeads','oppFree','oppFreePts','oppLeadStolen','lastWin','kittyLoss','declTrickPts','defTrickPts'];
  const OK=['pts','lv','rew','win'];
  const show=(title,grs,get)=>{
    console.log('\n==== '+title+' ====');
    console.log('组'.padEnd(34)+'n'.padStart(4)+'  '+get.keys.map(k=>k.padStart(11)).join(''));
    for(const g of grs) console.log(g.name.padEnd(34-(g.name.match(/[^\x00-\xff]/g)||[]).length)+String(g.rows.length).padStart(4)+'  '+get.keys.map(k=>(g.rows.length?fmt(C.mean(g.rows.map(w=>get.f(w,k)))):'—').padStart(11)).join(''));
  };
  const all=groups.concat(merged);
  show('A. 扣底后手里 25 张(庄家)的结构,均值',all,{keys:AK,f:(w,k)=>w.A[k]});
  show('B. 打牌过程(记录局:真人 + 原 AI 实际打的),均值',all,{keys:BK,f:(w,k)=>w.R.B[k]});
  show('结果(庄家队视角,记录局)',all,{keys:OK,f:(w,k)=>w.R.o[k]});
  show('B. 续打局(同牌同扣底,四家 c0773 argmax),均值',all,{keys:BK,f:(w,k)=>w.S.B[k]});
  show('结果(续打局)',all,{keys:OK,f:(w,k)=>w.S.o[k]});
  console.log('\n==== 配对差:记录局 R − 续打局 S(同一副牌同一扣底;正 = 记录局里庄家队更好 / 指标更大),均值±SE ====');
  const PK=['firstRun','meanRun','declLeadFail','regainMean','oppLedPts','oppFree','oppFreePts','oppLeadStolen','lastWin','kittyLoss','declTrickPts'];
  console.log('组'.padEnd(34)+'n'.padStart(4)+'  '+['pts','lv','rew'].concat(PK).map(k=>k.padStart(13)).join(''));
  for(const g of all){ if(!g.rows.length) continue;
    const cells=['pts','lv','rew'].map(k=>ms(g.rows.map(w=>w.R.o[k]-w.S.o[k]))).concat(PK.map(k=>ms(g.rows.map(w=>w.R.B[k]-w.S.B[k]))));
    console.log(g.name.padEnd(34-(g.name.match(/[^\x00-\xff]/g)||[]).length)+String(g.rows.length).padStart(4)+'  '+cells.map(c=>c.padStart(13)).join('')); }
  console.log('\n==== 结果的 ±SE(各组记录局) ====');
  for(const g of all){ if(!g.rows.length) continue; console.log(g.name.padEnd(34-(g.name.match(/[^\x00-\xff]/g)||[]).length)+String(g.rows.length).padStart(4)+'  pts '+ms(g.rows.map(w=>w.R.o.pts))+'  lv '+ms(g.rows.map(w=>w.R.o.lv))+'  kittyLoss '+ms(g.rows.map(w=>w.R.B.kittyLoss))+'  defTrickPts '+ms(g.rows.map(w=>w.R.B.defTrickPts))+'  lastWin(守方赢末墩) '+ms(g.rows.map(w=>w.R.B.lastWin))); }
  // 扣底分(底分 × 倍数)口径:被抠掉的底分 = kittyLoss;埋了分的局里被抠的比例
  const hp=rows.filter(w=>w.A.ptsBury>0);
  console.log('\n==== 埋了分的局(ptsBury>0),守方赢末墩的比例 / 平均丢底分 ====');
  for(const g of all){ const a=g.rows.filter(w=>w.A.ptsBury>0); if(!a.length) continue; console.log(g.name.padEnd(34-(g.name.match(/[^\x00-\xff]/g)||[]).length)+`n=${a.length}  底平均分 ${fmt(C.mean(a.map(w=>w.A.ptsBury)),1)}  守方赢末墩 ${fmt(C.mean(a.map(w=>w.R.B.lastWin)))}  丢底分 ${ms(a.map(w=>w.R.B.kittyLoss))}  续打局丢底分 ${ms(a.map(w=>w.S.B.kittyLoss))}`); }
}
main();
