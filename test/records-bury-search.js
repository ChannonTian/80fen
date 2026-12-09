/* 真人扣底 vs 网络扣底 vs 现引擎扣底 vs 扣底搜索 —— 同一副牌、同一手 33 张,只换「埋哪 8 张」。
 *   (records-bury-swap.js 的扩展:多一列 S = ai3/bury-search.js 的搜索结果;搜索只用庄家合法知道的 33 张 + 公开亮牌记录,别家手牌是抽样的世界,绝不看记录里的真手牌。
 *    加 --shard=i --nshard=n 分片(结果写 --out),--merge=a.json,b.json 合并出报告。)
 *
 *   node test/records-bury-swap.js <牌谱.jsonl>... [--limit=N] [--out=结果.json]
 *        [--play=ai3/out/rl3/ckpt/c0773/play] [--bury=ai3/out/rl3/ckpt/c0773/bury]
 *
 * 取「真人自己坐庄且亲手扣底」的局(buryBy==='h';托管扣的 'a' 不要),照记录还原扣底那一刻:
 *   人手里的 33 张 = 记录里 initialHands[人] + buried,主 / 庄家 / 级照记录,别家手牌照记录。
 *   三种扣法(各 8 张):
 *     H  真人的实际扣底(记录);
 *     N  nn-rl2 扣底网络(BuryPolicy 取 argmax,和 engines/nn-rl2.js 的 aiDiscard 同一个调用);
 *     E  当前 80fen-test.html 的 aiDiscard(块①,手写引擎)。
 *   每种扣法都从第 1 墩起,四家全用 nn-rl2 出牌网络(argmax,按真实手牌)打到底,裁判是当前版
 *   (resolveTrick / scoreRound / checkThrow / isLegalFollow 都是 80fen-test.html 的;网络只负责选牌)。
 *   所以 H / N / E 三个结果之差只来自「埋哪 8 张」(出牌网络对三者一视同仁)。
 * 指标与 records-seat-swap.js 同口径(人这一队视角,庄家方):pts = 本队得分 − 100;lv = 单局净升级差 / 2。
 * 报告:N−H、E−H(配对差,均值 ± 配对 SE,t,n)、N−E,以及 8 张里 N / E 与真人相同的张数(按花色 + 点数,多重集)。
 * 不测亮主(叫牌)。 */
'use strict';
const fs=require('fs'), path=require('path');
const ROOT=path.join(__dirname,'..');
const argv=process.argv.slice(2);
const opt=(k,d)=>{ const a=argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const S=require('./records-seat-swap.js');          // 被 require:只导出局面还原工具
const {isTestGame}=require('./records-filter.js');
const KERN=require('../ai3/kernel.js'), Net=require('../ai3/net.js'), NetPolicy=require('../ai3/policy.js');
const CandNet=require('../ai3/cand-net.js'), BuryPolicy=require('../ai3/bury-policy.js');
const {typeOf,tsOf}=require('../ai3/view-state.js');
const R=S.getCur(), code=S.code;
const BSE=require('../ai3/rl/bury-env.js').setup(), BSR=require('../ai3/bury-search.js');
const SEARCH=BSR.create({E:R,play:BSE.T.play,nets:BSE.nets});
const SP={n0:+opt('n0','16'),keep:+opt('keep','4'),n1:+opt('n1','16'),srcs:opt('srcs','n758,eng,smpT1,smpT2,smpT3').split(',').filter(Boolean)};

const PLAY_DIR=path.resolve(ROOT,opt('play','ai3/out/rl3/ckpt/c0773/play'));
const BURY_DIR=path.resolve(ROOT,opt('bury','ai3/out/rl3/ckpt/c0773/bury'));
const playNet=new NetPolicy(Net.load(PLAY_DIR),KERN.makeRng(1));
const buryPol=new BuryPolicy(CandNet.load(BURY_DIR),KERN.makeRng(1));
const KST=KERN.newState(), KBUF=new Uint8Array(64);
let NSYNC=0, NNET=0;

/* ---- 统计 ---- */
function pairStat(xs){
  const n=xs.length; if(!n) return {n:0};
  const m=xs.reduce((a,x)=>a+x,0)/n;
  const sd=n>1?Math.sqrt(xs.reduce((a,x)=>a+(x-m)*(x-m),0)/(n-1)):0, se=sd/Math.sqrt(n);
  return {n,mean:m,se,t:se>0?m/se:(m===0?0:Infinity)};
}
const f2=(x,d=2)=>(x>=0?'+':'')+x.toFixed(d);
const fmt=(s,d)=>s.n?`${f2(s.mean,d)} ±${s.se.toFixed(d)} t=${Number.isFinite(s.t)?s.t.toFixed(1):'inf'} n=${s.n}`:'—';

/* ---- 单局:给定三十三张里扣掉的 8 张,四家网络打到底 ---- */
function mk(x,id){ return {suit:x[0],rank:+x.slice(1),id}; }
function playHand(r, hand25, buried8, others){
  // hand25/buried8:牌对象;others:{1,2,3}→牌对象数组。id = 牌种 + 54*第几张同牌,保证 id%54 = 牌种且互不相同
  const hands=[hand25.slice(),others[1].slice(),others[2].slice(),others[3].slice()];
  const T=r.trump, D=r.declSeat;
  KERN.reset(KST,hands.map(h=>h.map(typeOf)),buried8.map(typeOf),tsOf(T),T.rank,D);
  let leader=D, defPts=0, lastWinner=D, lastLeadSize=1;
  while(hands.some(h=>h.length)){
    const plays=[];
    for(let i=0;i<4;i++){
      const seat=(leader+i)%4, hand=hands[seat];
      const ci=playNet.choose(KST), p=KERN.pos[ci], L=playNet.buf[p], used=new Set(); let cards=[];
      for(let k=0;k<L;k++){ const t=playNet.buf[p+1+k], c=hand.find(x=>typeOf(x)===t&&!used.has(x)); used.add(c); cards.push(c); }
      NNET++;
      if(i===0){ const chk=R.checkThrow(hands,seat,cards,T); if(!chk.ok) cards=chk.forced; }
      else{ const lead=R.classify(plays[0].cards,T); if(!R.isLegalFollow(hand,lead,cards,T)) cards=R.genFollow(hand,lead,T,R.rng(1)); }
      cards=cards.map(c=>hand.find(x=>x.id===c.id)||c);
      const ts=cards.map(typeOf).sort((a,b)=>a-b); KBUF[0]=ts.length; for(let k=0;k<ts.length;k++) KBUF[1+k]=ts[k];
      if(i===0){ if(KERN.playLead(KST,KBUF,0)!==0) NSYNC++; } else KERN.playFollow(KST,KBUF,0);
      cards.forEach(c=>R.removeCard(hand,c)); plays.push({seat,cards});
    }
    const res=R.resolveTrick(plays,T);
    if(res.winner%2!==D%2) defPts+=res.points;
    leader=lastWinner=res.winner; lastLeadSize=plays[0].cards.length;
  }
  const sc=R.scoreRound({defPoints:defPts,kitty:buried8,defWonLastTrick:lastWinner%2!==D%2,lastLeadSize});
  const team=r.human%2, declTeam=D%2;
  const pts=(declTeam===team)?200-sc.total:sc.total;
  const defUp=sc.defendersWin?1+(sc.defenderLevelsUp||0):0, decUp=sc.defendersWin?0:(sc.declarerLevelsUp||0);
  const mine=declTeam===team?decUp:defUp, theirs=declTeam===team?defUp:decUp;
  return {pts:pts-100, lv:(mine-theirs)/2, total:sc.total};
}

function oneGame(r){
  const restore=S.applyRules(r);
  try{
    // 牌对象:id = 牌种 + 54*序,同牌第二张序 1
    const seen={}; const mkc=x=>{ const c=mk(x,0); const t=typeOf(c); const k=seen[t]=(seen[t]||0); seen[t]++; c.id=t+54*k; return c; };
    const mine=r.initialHands[r.human].concat(r.buried).map(mkc);   // 33 张
    const others={}; for(const s of [1,2,3]) others[s]=r.initialHands[(r.human+s)%4].map(mkc);
    // others 以座位号为键:人在 0 座(筛选时保证),所以座位 s = initialHands[s]
    const buriedRec=r.buried.map(x=>x), keyOf=cs=>cs.map(c=>c.suit+c.rank).sort();
    const split=(chosen)=>{   // 从 33 张里去掉 chosen(按对象),余下 25 张
      const out=mine.slice(); for(const c of chosen) out.splice(out.indexOf(c),1); return out; };
    // H:记录里的 8 张(取 mine 里对应的对象)
    const pool=mine.slice(), H=[]; for(const x of buriedRec){ const i=pool.findIndex(c=>code(c)===x); H.push(pool.splice(i,1)[0]); }
    const N=buryPol.choose(mine,r.trump,null,{sample:false,record:false}).cards;
    const E=R.aiDiscard(mine.slice(),r.trump);
    if(E.length!==8||new Set(E).size!==8||E.some(c=>mine.indexOf(c)<0)) throw new Error('现引擎扣底不是手里 8 张互不相同的牌');
    const run=B=>playHand(r,split(B),B,others);
    // S:扣底搜索。只给 33 张 + 公开亮牌记录(别家手牌是抽的世界,不看 others)
    const sst={seed:(parseInt(String(r.id).replace(/-/g,'').slice(0,7),16)>>>0)%1000003+1,declSeat:r.declSeat,hand33:mine.slice(),trump:{suit:r.trump.suit,rank:r.trump.rank},
      levels:(r.levelsBefore||[2,2]).slice(),dealerKnown:(r.dealer??-1)>=0,dealer:r.dealer??-1,declLog:(r.decl||[]).map(d=>({seat:d.seat,suit:d.suit,strength:d.strength}))};
    const tS=Date.now(), sres=SEARCH.search(sst,SP), msS=Date.now()-tS;
    const Sx=[], poolS=mine.slice(); for(const t of sres.types){ const k=poolS.findIndex(c=>typeOf(c)===t); Sx.push(poolS.splice(k,1)[0]); }
    const same=(A,B)=>{ const a=keyOf(A), b=keyOf(B), m={}; for(const x of b) m[x]=(m[x]||0)+1; let k=0; for(const x of a) if(m[x]>0){ m[x]--; k++; } return k; };
    return {id:r.id.slice(0,8),pid:String(r.pid||'?').slice(0,6),
      H:run(H),N:run(N),E:run(E),S:run(Sx),msS,chgS:sres.changed?1:0,srcS:sres.table[sres.best].src,sh:same(Sx,H),sn:same(Sx,N),
      nh:same(N,H),eh:same(E,H),ne:same(N,E),
      hb:keyOf(H),nb:keyOf(N),eb:keyOf(E)};
  }finally{ restore(); }
}

/* ---- 主程序 ---- */
function main(){
  if(opt('merge')){ const rows=[], excl={}; let wall=0; for(const f of opt('merge').split(',')){ const j=JSON.parse(fs.readFileSync(f,'utf8')); rows.push(...j.games); wall+=j.wallSec; for(const [k,v] of Object.entries(j.excluded||{})) excl[k]=Math.max(excl[k]||0,v); } report(rows,excl,wall); return; }
  const files=argv.filter(a=>!a.startsWith('--'));
  if(!files.length){ console.log('用法:node test/records-bury-swap.js <牌谱.jsonl>... [--limit=N] [--out=x.json]'); process.exit(1); }
  const excl={}; const bump=k=>excl[k]=(excl[k]||0)+1;
  const seen=new Map();
  for(const f of files) for(const l of fs.readFileSync(f,'utf8').split('\n')){ if(!l.trim()) continue; try{ const r=JSON.parse(l); seen.set(r.id||('noid-'+seen.size),r); }catch(e){ bump('读不懂的行'); } }
  console.log(`读入 ${seen.size} 局`);
  let recs=[];
  for(const r of seen.values()){
    if(isTestGame(r)){ bump('自动测试局(isTestGame)'); continue; }
    if(r.partial){ bump('残局(partial)'); continue; }
    if(r.replay){ bump('重打 / 种子开局(replay)'); continue; }
    let why=''; try{ why=S.verify(R,r); }catch(e){ why='重放出错'; }
    if(why){ bump('验收不过(坏局)'); continue; }
    if((r.human??0)!==0){ bump('人不在 0 座'); continue; }
    if(r.declSeat!==r.human){ bump('庄家不是人(人没扣底)'); continue; }
    if(r.buryBy!=='h'){ bump('人坐庄但不是亲手扣底(buryBy='+r.buryBy+',托管)'); continue; }
    if(!Array.isArray(r.buried)||r.buried.length!==8){ bump('记录里没有 8 张扣底'); continue; }
    recs.push(r);
  }
  if(opt('limit')) recs=recs.slice(0,+opt('limit'));
  console.log(`待跑 ${recs.length} 局(单进程)`);
  const SH=+opt('shard','0'), NS=+opt('nshard','1');
  if(NS>1) recs=recs.filter((_,i)=>i%NS===SH);
  const t0=Date.now(), rows=[];
  for(const r of recs){ try{ rows.push(oneGame(r)); }catch(e){ bump('跑失败:'+String(e.message).slice(0,60)); } }
  if(NS>1){ fs.writeFileSync(opt('out'),JSON.stringify({excluded:excl,wallSec:(Date.now()-t0)/1000,games:rows})); console.log(`分片 ${SH}/${NS} 写 ${rows.length} 局 → ${opt('out')}`); return; }
  report(rows,excl,(Date.now()-t0)/1000);
}
function report(rows,excl,wall){
  console.log('\n==== 排除 ===='); for(const [k,v] of Object.entries(excl)) console.log(`  ${k}: ${v}`);
  console.log(`  进入统计: ${rows.length} 局`);
  console.log(`  出牌网络接管 ${NNET} 手,内核同步不符 ${NSYNC}`);

  const m=xs=>xs.reduce((a,x)=>a+x,0)/Math.max(1,xs.length);
  console.log(`\n平均结果(人这一队,四家都是 nn-rl2 出牌网络): H ${f2(m(rows.map(w=>w.H.pts)))} 分 ${f2(m(rows.map(w=>w.H.lv)),3)} 级;N ${f2(m(rows.map(w=>w.N.pts)))} 分 ${f2(m(rows.map(w=>w.N.lv)),3)} 级;E ${f2(m(rows.map(w=>w.E.pts)))} 分 ${f2(m(rows.map(w=>w.E.lv)),3)} 级;S ${f2(m(rows.map(w=>w.S.pts)))} 分 ${f2(m(rows.map(w=>w.S.lv)),3)} 级`);
  console.log(`搜索:平均 ${m(rows.map(w=>w.msS)).toFixed(0)} ms/次,与记录真人 8 张相同 ${m(rows.map(w=>w.sh)).toFixed(2)},与网络 ${m(rows.map(w=>w.sn)).toFixed(2)};搜索改了网络的扣法 ${rows.filter(w=>w.chgS).length}/${rows.length}`);
  const show=(label,a,b)=>{
    console.log(`  ${label.padEnd(8)} 分/局 ${fmt(pairStat(rows.map(w=>w[a].pts-w[b].pts)),2)}`);
    console.log(`  ${''.padEnd(8)} 级/局 ${fmt(pairStat(rows.map(w=>w[a].lv-w[b].lv)),3)}`);
  };
  console.log('\n==== 配对差(扣法 A − 扣法 B,人这一队视角;正 = A 更好) ====');
  show('N − H','N','H'); show('E − H','E','H'); show('N − E','N','E'); show('S − H','S','H'); show('S − N','S','N'); show('S − E','S','E');
  console.log(`\n8 张里相同的张数(按花色 + 点数):N 与真人 ${m(rows.map(w=>w.nh)).toFixed(2)},E 与真人 ${m(rows.map(w=>w.eh)).toFixed(2)},N 与 E ${m(rows.map(w=>w.ne)).toFixed(2)}`
    +`;完全相同的局:N=H ${rows.filter(w=>w.nh===8).length},E=H ${rows.filter(w=>w.eh===8).length},N=E ${rows.filter(w=>w.ne===8).length} / ${rows.length}`);
  const diffOnly=rows.filter(w=>w.nh<8), diffE=rows.filter(w=>w.eh<8);
  console.log(`只看扣法不同的局:N−H n=${diffOnly.length}:分 ${fmt(pairStat(diffOnly.map(w=>w.N.pts-w.H.pts)),2)} 级 ${fmt(pairStat(diffOnly.map(w=>w.N.lv-w.H.lv)),3)};E−H n=${diffE.length}:分 ${fmt(pairStat(diffE.map(w=>w.E.pts-w.H.pts)),2)} 级 ${fmt(pairStat(diffE.map(w=>w.E.lv-w.H.lv)),3)}`);
  const byP={}; for(const w of rows) (byP[w.pid]=byP[w.pid]||[]).push(w);
  console.log('\n按玩家(N−H 分 / E−H 分):');
  for(const k of Object.keys(byP).sort()){ const a=byP[k]; console.log(`  ${k} n=${String(a.length).padStart(3)}  N−H ${fmt(pairStat(a.map(w=>w.N.pts-w.H.pts)),2)}   E−H ${fmt(pairStat(a.map(w=>w.E.pts-w.H.pts)),2)}`); }
  console.log(`\n耗时 ${wall.toFixed(0)} s(单进程)。注:不测亮主(叫牌);四种扣法(H N E S)下出牌都由 nn-rl2 出牌网络(argmax)代打,真人的出牌水平不进来。`);
  if(opt('out')){ fs.writeFileSync(opt('out'),JSON.stringify({excluded:excl,wallSec:wall,games:rows},null,1)); console.log('已写 '+opt('out')); }
}
main();
