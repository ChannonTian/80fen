/* 教练跟网络(v0.8.4,80fen-test.html 的 COACH_NET 段)的验收:真人牌谱上,旧教练(内置引擎首选)和新教练(网络首选)
 * 各报了多少、报的那些对不对。
 *
 *   node test/coach-net-audit.js [牌谱.jsonl=ai3/out/records-1206.jsonl] [--workers=2] [--limit=局数] [--thr=12] [--out=结果.json]
 *
 * 牌谱:剔掉 isTestGame(浏览器整局测试传上去的局)、校验不过的(规则照 records-seat-swap 的 verify)、没有完整手牌的。
 *   牌谱来自几位试玩玩家,不是产品方本人。
 * 决策点:人那一座**自己出的**每一手(by = h;托管 a、没得选 f 不算),从第一墩起(牌谱里有四家扣底后的完整手牌)。
 * 每个决策点(门槛默认 12 =「中」,和界面默认一样;牌谱当局的规则开关照记录):
 *   OLD = v0.8.1 的教练(界面 humanPlay 原来那段,这里照抄):引擎首选 vs 你这手,gap > 门槛且不是「垫给队友」那类(feedOK 而下家没断门)
 *         → ⚠️;命中两类已知短板(跨阶梯线你抢了 / 垫给队友的分夹着已断门的下家)→ 存疑(🤔,不计入)。
 *   NEW = COACH_NET 段**原样**从 80fen-test.html 抽出来(按段首 / 段尾两行标记)和块① 一起放进 vm:
 *         coachNetAdv(网络模块 = engines/nn-rl3.js 照 nn-engine-check 的方式加载) + coachNetVerdict → ⚠️ / 存疑 / 🤔 net(不计入)。
 * 每个报出来的点做一对续打(在真实牌局上 —— 开天眼的续打,不是教练能知道的东西):
 *   (教练推荐那手:OLD = 引擎首选,NEW = 网络那手) vs (你那手);之后四家都由 nn-rl3 的出牌网络
 *   (ai3 内核 + ai3/out/rl4p/ckpt/c0807/play,argmax;和浏览器模块逐手一致,见 test/nn-engine-check.js)打到底。
 *   --samples=K(K > 1,选做):每边改成 K 次按网络 softmax 采样(温度 1,= RL 采样)的续打取平均,两边第 k 次用同一个种子 ——
 *   argmax 续打每个点只有一个样本,这样能看噪声有多大。默认 1 = argmax。
 *   兜底同界面:领出过 checkThrow(真手牌)、跟牌过 isLegalFollow(不合法换 genFollow)。
 *   结果 = 人那一队的 pts / lv(同 records-seat-swap:pts = 本队得分 − 100,lv = (本队净升 − 对方净升) / 2)。
 *   续打是确定性的,每个点只有一对;噪声来自「之后的牌局怎么走」,配对抵消一部分 —— 单个点上的好坏不说明什么,看比例和均值。
 * 报告:每局报几条、准确率(推荐那手的续打结果比你那手 严格更好 / 相等 / 更差)、平均结果差 ± SE;
 *   人这一座的决策里网络首选 ≠ 引擎首选的比例;每次评估耗时(OLD = 引擎 + 判定;NEW = 引擎 + 网络 + 判定)。 */
'use strict';
const fs=require('fs'), vm=require('vm'), path=require('path');
const {fork}=require('child_process');
const ROOT=path.join(__dirname,'..');
const argv=process.argv.slice(2);
const opt=(k,d)=>{ const a=argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const FILE=path.resolve(ROOT,argv.find(a=>!a.startsWith('--'))||'ai3/out/records-1206.jsonl');
const WORKERS=Math.max(1,+opt('workers',2)), LIMIT=+opt('limit',0)||Infinity, THR=+opt('thr',12), OUT=opt('out','');
const SAMPLES=Math.max(1,+opt('samples',1)|0);
const PAGE=path.join(ROOT,'80fen-test.html'), NNAME='nn-rl3', PLAYNET=path.join(ROOT,'ai3/out/rl4p/ckpt/c0807/play');
const {isTestGame}=require('./records-filter.js');

/* ---------------- 装载:块① + COACH_NET 段(同一个 vm 上下文),网络模块(假浏览器) ---------------- */
function loadPage(){
  const html=fs.readFileSync(PAGE,'utf8');
  const blk=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
  const a=html.indexOf('/* ==== COACH_NET 段开始'), b=html.indexOf('/* ==== COACH_NET 段结束 ==== */');
  if(a<0||b<a) throw new Error('80fen-test.html 里找不到 COACH_NET 段的标记');
  const ctx={module:{exports:{}},console,Math,Object,Array,Set,Map,JSON,String,Number};
  ctx.globalThis=ctx; vm.createContext(ctx);
  vm.runInContext(blk,ctx);
  vm.runInContext(html.slice(a,b),ctx);
  const get=n=>vm.runInContext(n,ctx);
  return {E:ctx.module.exports,coachNetAdv:get('coachNetAdv'),coachNetVerdict:get('coachNetVerdict'),COACH_NET:get('COACH_NET'),coachSameT:get('coachSameT')};
}
async function loadNN(E){
  const sb={console:{log(){},warn(){},error:console.error},performance,URL,
    fetch:async u=>{ const b=fs.readFileSync(path.join(ROOT,new URL(String(u)).pathname));
      return {ok:true,arrayBuffer:async()=>b.buffer.slice(b.byteOffset,b.byteOffset+b.length)}; },
    document:{currentScript:{src:`http://127.0.0.1/engines/${NNAME}.js`}}};
  sb.window=sb; sb.__CUR_ENGINE=E; vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(ROOT,'engines',NNAME+'.js'),'utf8'),sb);
  await sb.__ENGINE_WAIT[NNAME];
  return sb.__ENGINES[NNAME];
}

/* ---------------- 牌谱 ---------------- */
const code=c=>c.suit+c.rank, sortKey=a=>a.slice().sort().join(',');
function verify(E,r){   // 照 records-seat-swap.js verify(规则一致)
  if(!Array.isArray(r.initialHands)||r.initialHands.length!==4||!Array.isArray(r.tricks)||!Array.isArray(r.buried)) return '缺手牌或出牌记录';
  if(r.human==null) return '没有人那一座';
  if(r.seed!=null&&r.firstTaker!=null){
    const d=E.dealRound(parseInt(String(r.seed),10),r.firstTaker);
    for(let s=0;s<4;s++){
      const got=s===r.declSeat?r.initialHands[s].concat(r.buried):r.initialHands[s];
      const want=s===r.declSeat?d.hands[s].map(code).concat(d.kitty.map(code)):d.hands[s].map(code);
      if(sortKey(got)!==sortKey(want)) return `发牌对不上种子(座位 ${s})`;
    }
  }
  let uid=0; const hands=r.initialHands.map(h=>h.map(x=>({suit:x[0],rank:+x.slice(1),id:'c'+(uid++)})));
  const trump=r.trump; let leader=r.declSeat;
  for(let ti=0;ti<r.tricks.length;ti++){
    const t=r.tricks[ti], plays=[];
    if(t.plays.length!==4) return `第 ${ti+1} 墩不是四家`;
    for(let i=0;i<4;i++){
      const p=t.plays[i]; if(p.seat!==(leader+i)%4) return `第 ${ti+1} 墩出牌顺序不对`;
      const h=hands[p.seat], before=h.slice(), cards=[];
      for(const x of p.cards){ const k=h.findIndex(y=>code(y)===x); if(k<0) return `第 ${ti+1} 墩座位 ${p.seat} 手里没有 ${x}`; cards.push(h.splice(k,1)[0]); }
      if(i===0){ const cl=E.classify(cards,trump); if(!cl) return `第 ${ti+1} 墩领出不成牌型`;
        if(cl.type==='throw'&&!E.checkThrow(hands.map((x,s)=>s===p.seat?before:x),p.seat,cards,trump).ok) return `第 ${ti+1} 墩甩牌不成立`; }
      else if(!E.isLegalFollow(before,E.classify(plays[0].cards,trump),cards,trump)) return `第 ${ti+1} 墩跟牌不合法`;
      plays.push({seat:p.seat,cards});
    }
    const res=E.resolveTrick(plays,trump);
    if(res.winner!==t.winner||res.points!==t.points) return `第 ${ti+1} 墩赢家 / 分数不对`;
    leader=res.winner;
  }
  return '';
}
function loadRecords(E){
  const seen=new Set(), out=[], drop={};
  const bump=k=>{ drop[k]=(drop[k]||0)+1; };
  for(const line of fs.readFileSync(FILE,'utf8').split('\n')){
    if(!line.trim()) continue;
    let r; try{ r=JSON.parse(line); }catch(e){ bump('解析失败'); continue; }
    if(r.id&&seen.has(r.id)){ bump('重复 id'); continue; } seen.add(r.id);
    if(isTestGame(r)){ bump('自动测试局'); continue; }
    if(!r.initialHands){ bump('没开打'); continue; }
    const restore=applyRules(E,r);
    let v; try{ v=verify(E,r); }finally{ restore(); }
    if(v){ bump('校验不过'); continue; }
    if(!r.tricks.some(t=>t.plays.some(p=>p.seat===r.human&&(p.by||'h')==='h'))){ bump('没有自己出的手'); continue; }
    out.push(r);
  }
  return {recs:out,drop};
}
function applyRules(E,r){
  const o={}; for(const k of ['strictTractorFollow','partialTractorFollow']) if(E.RULES&&k in E.RULES&&r.rules&&k in r.rules){ o[k]=E.RULES[k]; E.RULES[k]=r.rules[k]; }
  return ()=>Object.assign(E.RULES,o);
}

/* ---------------- 续打(真实牌局,四家都是出牌网络) ---------------- */
function mkRollout(E){
  const pnet=require('../ai3/pnet-hook.js'), hook=pnet.create(PLAYNET), K=pnet.KERN, P=hook.P;
  // 采样版的 pick(--samples > 1):同一次前向的 softmax 里抽一手(同 ai3/rl/lib.js)
  let rnd=null;
  const pick=hand=>{
    if(!rnd) return hook.pick(hand);
    let i=P.choose(hook.st); const n=P.lastN;
    if(n>1){ let m=-Infinity; for(let k=0;k<n;k++) m=Math.max(m,P.sc[k]); let z=0; for(let k=0;k<n;k++) z+=Math.exp(P.sc[k]-m);
      let r=rnd()*z; i=n-1; for(let k=0;k<n;k++){ r-=Math.exp(P.sc[k]-m); if(r<0){ i=k; break; } } }
    const q=K.pos[i], L=P.buf[q], used=new Set(), out=[];
    for(let k=0;k<L;k++){ const t=P.buf[q+1+k], c=hand.find(x=>pnet.typeOf(x)===t&&!used.has(x)); used.add(c); out.push(c); }
    return out;
  };
  /* r:牌谱;D:决策点({hist:此前的全部出牌 [{seat,cards}],plays:本墩已出,hands0:扣底后四家手牌(牌对象),
   * hands:此刻四家手牌,defPts,lastWinner,lastLeadSize});first:人这一座出的那手 */
  function rollout(r,D,first){
    if(SAMPLES===1) return rollout1(r,D,first);
    let pts=0, lv=0;
    for(let k=0;k<SAMPLES;k++){ rnd=K.makeRng(1000+k); const o=rollout1(r,D,first); pts+=o.pts; lv+=o.lv; }
    rnd=null;
    return {pts:pts/SAMPLES,lv:lv/SAMPLES};
  }
  return rollout;
  function rollout1(r,D,first){
    const T=r.trump, Dl=r.declSeat, H=r.human;
    hook.begin(D.hands0,D.buried,T,Dl);
    // 内核重放到决策点:完整墩 + 本墩已出(领出 = 每墩第一手)
    let k=0; for(const p of D.hist){ hook.sync(p.cards,k%4===0); k++; }
    D.plays.forEach((p,i)=>hook.sync(p.cards,i===0));
    const hands=D.hands.map(h=>h.slice());
    let plays=D.plays.slice(), defPts=D.defPts, lastWinner=D.lastWinner, lastLeadSize=D.lastLeadSize;
    const play=(seat,cards)=>{ hook.sync(cards,plays.length===0); cards.forEach(c=>E.removeCard(hands[seat],c)); plays.push({seat,cards}); };
    let cards=first.map(c=>hands[H].find(x=>x.id===c.id));
    if(!plays.length){ const chk=E.checkThrow(hands,H,cards,T); if(!chk.ok) cards=chk.forced; }
    play(H,cards);
    for(;;){
      while(plays.length<4){
        const seat=(plays[0].seat+plays.length)%4, hand=hands[seat];
        let cs=pick(hand);
        if(!plays.length){ const chk=E.checkThrow(hands,seat,cs,T); if(!chk.ok) cs=chk.forced; }
        else{ const lead=E.classify(plays[0].cards,T); if(!E.isLegalFollow(hand,lead,cs,T)) cs=E.genFollow(hand,lead,T,E.rng(1)); }
        play(seat,cs);
      }
      const res=E.resolveTrick(plays,T);
      if(res.winner%2!==Dl%2) defPts+=res.points;
      lastWinner=res.winner; lastLeadSize=plays[0].cards.length;
      const lead=res.winner; plays=[];
      if(!hands.some(h=>h.length)) break;
      // 下一墩由赢家领
      let cs=pick(hands[lead]);
      const chk=E.checkThrow(hands,lead,cs,T); if(!chk.ok) cs=chk.forced;
      play(lead,cs);
    }
    const sc=E.scoreRound({defPoints:defPts,kitty:D.buried,defWonLastTrick:lastWinner%2!==Dl%2,lastLeadSize});
    const team=H%2, declTeam=Dl%2;
    const pts=(declTeam===team)?200-sc.total:sc.total;
    const defUp=sc.defendersWin?1+(sc.defenderLevelsUp||0):0, decUp=sc.defendersWin?0:(sc.declarerLevelsUp||0);
    const mine=declTeam===team?decUp:defUp, theirs=declTeam===team?defUp:decUp;
    return {pts:pts-100,lv:(mine-theirs)/2,nsync:hook.nsync};
  }
}

/* ---------------- 一局 ---------------- */
function processRecord(L,NN,rollout,r){
  const {E,coachNetAdv,coachNetVerdict,coachSameT}=L;
  const restore=applyRules(E,r);
  try{
    const T=r.trump, Dl=r.declSeat, H=r.human;
    let uid=0;
    const hands=r.initialHands.map(h=>h.map(x=>({suit:x[0],rank:+x.slice(1),id:'c'+(uid++)})));
    const buried=r.buried.map(x=>({suit:x[0],rank:+x.slice(1),id:'b'+(uid++)}));
    const hands0=hands.map(h=>h.slice());
    const log=Array.isArray(r.decl)?r.decl:[], last=log.length?log[log.length-1]:null;
    const decl=last?{seat:last.seat,suit:last.suit,strength:last.strength}:null;
    const hist=[]; let defPts=0, lastWinner=Dl, lastLeadSize=1;
    const decs=[];
    for(const t of r.tricks){
      const plays=[];
      for(const p of t.plays){
        const cards=[]; const h=hands[p.seat];
        for(const x of p.cards){ const k=h.findIndex(y=>code(y)===x&&!cards.includes(y)); cards.push(h[k]); }
        if(p.seat===H&&(p.by||'h')==='h'){
          const view={seat:H,hand:h,trump:T,declSeat:Dl,history:[...hist,...plays],buriedKnown:H===Dl?buried:[],
                      decl,declLog:log,humanSeat:H};
          const isLead=!plays.length, pl=plays.slice();
          const d={trick:r.tricks.indexOf(t)+1,isLead,n:h.length};
          // OLD(v0.8.1 humanPlay 原样):引擎首选
          let t0=performance.now();
          const E0=isLead?E.aiChooseLead(view):E.aiChooseFollow(view,pl);
          const tE=performance.now()-t0; t0=performance.now();
          const ev0=isLead?E.coachEvalLead(view,cards,E0):E.coachEvalFollow(view,pl,cards,E0);
          const feedOK0=!isLead&&!!ev0.feedDoubt&&E.coachFeedOK(view,pl,ev0.adv,cards);
          const feedKnown0=feedOK0&&!!ev0.feedDoubt.known;
          let kind0=null;
          if(ev0.gap>THR&&!(feedOK0&&!feedKnown0)){
            const youTake=!isLead&&E.currentWinner(pl.concat([{seat:H,cards}]),T).seat%2===H%2;
            kind0=(ev0.ladder&&youTake)||feedKnown0?'doubt':'warn';
          }
          d.msOld=tE+performance.now()-t0;
          d.old={kind:kind0,gap:ev0.gap,rec:ev0.adv.cards.map(code)};
          d.engSame=coachSameT(ev0.adv.cards,cards);
          // NEW(COACH_NET 段)
          t0=performance.now();
          const NA=coachNetAdv(NN,view,pl,E0);
          if(NA){
            const V=coachNetVerdict(view,pl,cards,THR,NA);
            d.msNew=tE+performance.now()-t0;
            d.new={kind:V.kind,gap:V.ev.gap,pY:V.pY,pN:V.pN,conf:NA.net.conf,agree:NA.net.agree,rec:NA.cards.map(code)};
            d.netSame=coachSameT(NA.cards,cards);
          }else d.new=null;
          d.recOld=ev0.adv.cards; d.recNew=NA?NA.cards:null; d.sel=cards;
          d.state={hist:hist.slice(),plays:pl,hands0,hands:hands.map(x=>x.slice()),buried,defPts,lastWinner,lastLeadSize};
          decs.push(d);
        }
        cards.forEach(c=>E.removeCard(h,c));
        plays.push({seat:p.seat,cards});
      }
      hist.push(...plays);
      const res=E.resolveTrick(plays,T);
      if(res.winner%2!==Dl%2) defPts+=res.points;
      lastWinner=res.winner; lastLeadSize=plays[0].cards.length;
    }
    // 续打:报出来的点(同一手只打一次)
    for(const d of decs){
      const need=[];
      if(d.old.kind) need.push(['old',d.recOld]);
      if(d.new&&d.new.kind) need.push(['new',d.recNew]);
      if(!need.length) continue;
      const memo={}, run=cs=>{ const k=sortKey(cs.map(code)); return memo[k]||(memo[k]=rollout(r,d.state,cs)); };
      const hum=run(d.sel);
      for(const [w,cs] of need){ const rec=run(cs); d[w].out={dp:rec.pts-hum.pts,dl:rec.lv-hum.lv}; }
    }
    return {id:r.id,decs:decs.map(d=>({trick:d.trick,isLead:d.isLead,n:d.n,msOld:d.msOld,msNew:d.msNew,engSame:d.engSame,netSame:d.netSame,old:d.old,new:d.new}))};
  }finally{ restore(); }
}

/* ---------------- 汇总 ---------------- */
function stat(xs){
  const n=xs.length; if(!n) return {n:0};
  const m=xs.reduce((a,x)=>a+x,0)/n, sd=n>1?Math.sqrt(xs.reduce((a,x)=>a+(x-m)*(x-m),0)/(n-1)):0;
  return {n,mean:m,se:sd/Math.sqrt(n)};
}
const pct=(a,b)=>b?(100*a/b).toFixed(0)+'%':'—';
function report(results,drop,nRecs,wall){
  const games=results.length, decs=results.flatMap(r=>r.decs);
  console.log(`\n教练跟网络验收  牌谱 ${path.relative(ROOT,FILE)}:续打 ${SAMPLES===1?'argmax':SAMPLES+' 次采样取平均'};用 ${games} 局(剔掉 ${JSON.stringify(drop)}),人自己出的决策 ${decs.length} 个,门槛 ${THR}(「中」)`);
  const withNet=decs.filter(d=>d.new);
  console.log(`  网络可用 ${withNet.length}/${decs.length};网络首选 ≠ 引擎首选 ${pct(withNet.filter(d=>!d.new.agree).length,withNet.length)}`+
    `(领出 ${pct(withNet.filter(d=>d.isLead&&!d.new.agree).length,withNet.filter(d=>d.isLead).length)} / 跟牌 ${pct(withNet.filter(d=>!d.isLead&&!d.new.agree).length,withNet.filter(d=>!d.isLead).length)})`);
  console.log(`  你出的 = 引擎首选 ${pct(decs.filter(d=>d.engSame).length,decs.length)};= 网络首选 ${pct(withNet.filter(d=>d.netSame).length,withNet.length)}`);
  const cf={high:0,mid:0,low:0}; withNet.forEach(d=>cf[d.new.conf]++);
  console.log(`  网络把握 高 ${pct(cf.high,withNet.length)} / 中 ${pct(cf.mid,withNet.length)} / 低 ${pct(cf.low,withNet.length)}`);
  const ms=k=>{ const xs=decs.map(d=>d[k]).filter(x=>x!=null).sort((a,b)=>a-b); return xs.length?`平均 ${(xs.reduce((a,x)=>a+x,0)/xs.length).toFixed(1)} / 中位 ${xs[xs.length>>1].toFixed(1)} / p95 ${xs[Math.floor(xs.length*0.95)].toFixed(1)} ms`:'—'; };
  console.log(`  每次评估耗时(Node 单核):OLD ${ms('msOld')};NEW ${ms('msNew')}`);
  const rows=[['OLD ⚠️ 计入失误',d=>d.old,'warn'],['OLD 🤔 存疑',d=>d.old,'doubt'],
              ['NEW ⚠️ 计入失误',d=>d.new,'warn'],['NEW 🤔 存疑',d=>d.new,'doubt'],['NEW 🤔 网络(不计入)',d=>d.new,'net']];
  console.log('\n  类别                   条数   每局    推荐那手续打:更好 / 相等 / 更差     分差(推荐 − 你)     级差');
  const summary={};
  for(const [name,get,kind] of rows){
    const xs=decs.map(get).filter(v=>v&&v.kind===kind);
    const os=xs.map(v=>v.out).filter(Boolean);
    const b=os.filter(o=>o.dp>0).length, e=os.filter(o=>o.dp===0).length, w=os.filter(o=>o.dp<0).length;
    const sp=stat(os.map(o=>o.dp)), sl=stat(os.map(o=>o.dl));
    summary[name]={n:xs.length,perGame:xs.length/games,better:b,equal:e,worse:w,dp:sp,dl:sl};
    console.log(`  ${name.padEnd(18)} ${String(xs.length).padStart(6)} ${(xs.length/games).toFixed(2).padStart(6)}    `+
      `${pct(b,os.length).padStart(4)} / ${pct(e,os.length).padStart(4)} / ${pct(w,os.length).padStart(4)}       `+
      `${sp.n?`${sp.mean>=0?'+':''}${sp.mean.toFixed(2)} ±${sp.se.toFixed(2)}`:'—'}        ${sl.n?`${sl.mean>=0?'+':''}${sl.mean.toFixed(3)} ±${sl.se.toFixed(3)}`:'—'}`);
  }
  // 两边重叠:旧教练报了、新教练不报的(和反过来)
  const oldW=decs.filter(d=>d.old.kind==='warn'), newW=decs.filter(d=>d.new&&d.new.kind==='warn');
  const both=oldW.filter(d=>d.new&&d.new.kind==='warn').length;
  const oldOnly=oldW.filter(d=>!(d.new&&d.new.kind==='warn'));
  const sp=stat(oldOnly.map(d=>d.old.out&&d.old.out.dp).filter(x=>x!=null));
  console.log(`\n  ⚠️ 重叠:两边都报 ${both};只有旧的报 ${oldOnly.length}(其中旧推荐那手续打 分差 ${sp.n?`${sp.mean>=0?'+':''}${sp.mean.toFixed(2)} ±${sp.se.toFixed(2)}`:'—'});只有新的报 ${newW.length-both}`);
  console.log(`  旧教练报 ⚠️ 的点里,你出的正是网络首选:${oldW.filter(d=>d.netSame).length}(新教练这些都不报)`);
  console.log(`\n  注:续打 = 在真实牌局(四家真手牌)上让出牌网络把这局打完,是开天眼的对照,不是教练能看到的;`+
    (SAMPLES===1?'每个点一对、argmax 确定性,':`每个点两边各 ${SAMPLES} 次采样(第 k 次同种子)取平均,`)+
    `单点噪声大,只看比例和均值。用时 ${(wall/1000).toFixed(0)}s。`);
  return summary;
}

/* ---------------- 主流程(--workers 个子进程分片) ---------------- */
async function worker(){
  const L=loadPage(), NN=await loadNN(L.E), rollout=mkRollout(L.E);
  process.on('message',m=>{
    if(m.recs){
      const out=[];
      for(const r of m.recs){
        try{ out.push(processRecord(L,NN,rollout,r)); }
        catch(e){ out.push({id:r.id,err:String(e&&e.stack||e)}); }
        process.send({tick:1});
      }
      process.send({done:out,nnStat:{coach:NN.stat.coach,coachSkip:NN.stat.coachSkip,coachMs:NN.stat.coachMs}});
    }
  });
  process.send({ready:1});
}
async function main(){
  const L=loadPage();
  if(!L.COACH_NET) console.log('注意:80fen-test.html 里 COACH_NET = 0');
  const {recs:all,drop}=loadRecords(L.E);
  const recs=all.slice(0,LIMIT);
  console.log(`牌谱 ${recs.length} 局,${WORKERS} 个子进程`);
  const t0=Date.now(), shards=[...Array(WORKERS)].map(()=>[]);
  recs.forEach((r,i)=>shards[i%WORKERS].push(r));
  let ticks=0;
  const parts=await Promise.all(shards.map(sh=>new Promise((res,rej)=>{
    const ch=fork(__filename,[...argv,'--worker'],{stdio:['ignore','inherit','inherit','ipc']});
    ch.on('message',m=>{
      if(m.ready) ch.send({recs:sh});
      else if(m.tick){ if(++ticks%50===0) process.stderr.write(`  …${ticks}/${recs.length} 局 ${((Date.now()-t0)/1000).toFixed(0)}s\n`); }
      else if(m.done){ res(m); ch.kill(); }
    });
    ch.on('error',rej);
    ch.on('exit',c=>{ if(c) rej(new Error('子进程退出 '+c)); });
  })));
  const results=parts.flatMap(p=>p.done);
  const errs=results.filter(r=>r.err);
  if(errs.length){ console.log(`出错 ${errs.length} 局,例:${errs[0].id} ${errs[0].err.split('\n').slice(0,3).join(' | ')}`); }
  const ok=results.filter(r=>!r.err);
  const ns=parts.reduce((a,p)=>({coach:a.coach+p.nnStat.coach,coachSkip:a.coachSkip+p.nnStat.coachSkip}),{coach:0,coachSkip:0});
  const summary=report(ok,drop,recs.length,Date.now()-t0);
  console.log(`  网络模块 coachEval:${ns.coach} 次,返回 null ${ns.coachSkip}`);
  if(OUT) fs.writeFileSync(OUT,JSON.stringify({file:FILE,thr:THR,games:ok.length,summary,results:ok}));
  process.exitCode=errs.length?1:0;
}
if(argv.includes('--worker')) worker().catch(e=>{ console.error(e); process.exit(2); });
else main().catch(e=>{ console.error(e); process.exit(2); });
