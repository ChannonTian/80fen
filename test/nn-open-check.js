/* 浏览器端 nn-rl3 的「亮主 + 扣底」对账:不开浏览器,在 vm 里按页面的方式加载 engines/nn-rl3.js,
 * 与 Node 参照实现(ai3/open-net.js netDeciders —— 验收 ai-h2h OPEN=real PNET/PBID/PBURY 量过的那份)逐局比。
 *
 *   node test/nn-open-check.js [局数=2000] [种子偏移=0] [引擎名=nn-rl3] [页面=80fen-test.html]
 *   环境变量 CKPT=<三件套目录>(默认 ai3/out/rl4p/ckpt/c0807)
 *
 * 每个种子用 OP.run(E,seed,M,{deciders,fullRebel:'off',log:true}) 跑两次(开局流程 = ai3/opening.js,与界面语义逐项对过):
 *   A 参照:网络座位用 netDeciders(sample:false)(亮主 = BidPolicy 裸判断 + OP.applyDice 掷骰;扣底 = BuryPolicy)
 *   B 浏览器:网络座位的 decl(D) = OP.applyDice(D, nn.declPre(页面那份 ctx), false),discard = nn.aiDiscard(hand,trump),lowRebel = 引擎
 *     —— 页面 aiDeclThink 里 declPre 之后的骰子逻辑就是 applyDice 的逐字照搬,所以这样比等于比页面的行为。
 * 种子编号从 5e8 起(避开 1.0e6~1.9e6 的验收段);单号种子四个座位都用网络,双号种子只有 0 / 2 号座位用网络、1 / 3 号是引擎(混座)。
 * 比:每一次亮主询问(含排队探测、到点重判)的返回、生效的亮主序列、最终主 / 庄、埋的 8 张牌 id、被问次数与前向次数。
 * 期望:0 不一致、0 降级。 */
'use strict';
const fs=require('fs'), vm=require('vm'), path=require('path');
const ROOT=path.join(__dirname,'..');
const N=+process.argv[2]||2000, S0=+process.argv[3]||0, NAME=process.argv[4]||'nn-rl3', PAGE=process.argv[5]||'80fen-test.html';
const CKPT=path.resolve(ROOT,process.env.CKPT||'ai3/out/rl4p/ckpt/c0807');

function loadPage(f){
  const b=[...fs.readFileSync(path.join(ROOT,f),'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
  const ctx={module:{exports:{}},console,Math,Object,Array,Set,Map,JSON,String,Number};
  ctx.globalThis=ctx; vm.createContext(ctx); vm.runInContext(b[0],ctx); return ctx.module.exports;
}
const E=loadPage(PAGE);
const OP=require('../ai3/opening.js'), ON=require('../ai3/open-net.js');

(async()=>{
  // ---- 假浏览器里加载引擎模块;__CUR_ENGINE 只给页面 CUR_ENGINE 有的那九个入口 ----
  const warns=[];
  const sb={console:{log(){},warn:(...a)=>warns.push(a.join(' ')),error:console.error},performance,URL,
    fetch:async u=>{ const p=path.join(ROOT,new URL(String(u)).pathname);
      const b=fs.readFileSync(p); return {ok:true,arrayBuffer:async()=>b.buffer.slice(b.byteOffset,b.byteOffset+b.length)}; },
    document:{currentScript:{src:`http://127.0.0.1/engines/${NAME}.js`}}};
  sb.window=sb; vm.createContext(sb);
  const CUR={}; for(const k of ['aiChooseLead','aiChooseFollow','aiDeclDecide','scoreDeclOption','aiDiscard','canReinforce2','declOptions','jokerPairOf','canOverride']){
    if(typeof E[k]!=='function') throw new Error('块① 没导出 '+k); CUR[k]=E[k]; }
  sb.__CUR_ENGINE=CUR;
  vm.runInContext(fs.readFileSync(path.join(ROOT,'engines',NAME+'.js'),'utf8'),sb);
  await sb.__ENGINE_WAIT[NAME];
  const NN=sb.__ENGINES[NAME], st=NN.stat;
  if(typeof NN.declPre!=='function') throw new Error('引擎没有 declPre');

  const engDec=OP.engineDecider(E,'ui');
  const refDec=ON.netDeciders(E,{bidDir:path.join(CKPT,'bid'),buryDir:path.join(CKPT,'bury'),sample:false});
  // 页面传给 declPre 的 ctx:aiDeclThink 里的 ctx + {rebelHappened,dealt,now}(不带 legal / rand)
  const ctxFrom=D=>({vis:D.vis,seat:D.seat,trumpRank:D.trumpRank,curDecl:D.curDecl,dealerKnown:D.dealerKnown,dealer:D.dealer,
    firstTaker:D.firstTaker,gates:D.gates,levels:D.levels,rebelHappened:D.rebelHappened,dealt:D.dealt,now:D.now});
  const brDec={trusted:false,name:'browser',
    decl(D){ return OP.applyDice(D,NN.declPre(ctxFrom(D)),false); },
    lowRebel:engDec.lowRebel,
    discard(hand,trump){ return NN.aiDiscard(hand,trump); }};

  const key=r=>JSON.stringify({declLog:r.declLog,trump:r.trump,declSeat:r.declSeat,trumpRank:r.trumpRank,redeals:r.redeals,
    buried:r.buried.map(c=>c.id),hand:r.hands.map(h=>h.map(c=>c.id)),badBury:r.badBury});
  let rounds=0, mis=0, qDecl=0, appliedDecl=0, nBury=0, withDecl=0, mixRounds=0, declMis=0, buryMis=0, finalMis=0;
  const examples=[], t0=Date.now();
  let msRef=0, msBr=0;
  for(let s=S0+1;s<=S0+N;s++){
    const seed=500000000+s, M=OP.sampleMatch(E.rng(seed*31+7));
    const mix=s%2===0, netSeat=q=>!mix||q%2===0;
    const A=refDec.stat, b0={bid:A.bid,bidNet:A.bidNet,bury:A.bury,fb:A.fallback};
    const n0={bid:st.bid,bidNet:st.bidNet,bury:st.bury,bf:st.buryFallback,of:st.openFallback};
    let t=Date.now();
    const ra=OP.run(E,seed,M,{deciders:q=>netSeat(q)?refDec:engDec,fullRebel:'off',log:true});
    msRef+=Date.now()-t; t=Date.now();
    const rb=OP.run(E,seed,M,{deciders:q=>netSeat(q)?brDec:engDec,fullRebel:'off',log:true});
    msBr+=Date.now()-t;
    rounds++; if(mix) mixRounds++;
    const da=ra.log.decl, db=rb.log.decl;
    qDecl+=da.length; appliedDecl+=ra.declLog.length; if(ra.declLog.length) withDecl++; nBury++;
    let bad=false;
    if(JSON.stringify(da)!==JSON.stringify(db)){ declMis++; bad=true; }
    if(JSON.stringify(ra.log.bury)!==JSON.stringify(rb.log.bury)){ buryMis++; bad=true; }
    if(key(ra)!==key(rb)){ finalMis++; bad=true; }
    // 被问次数 / 前向次数也要一致(参照的 stat 与浏览器的 stat 各自累计,看这一局的增量)
    const dA={bid:A.bid-b0.bid,bidNet:A.bidNet-b0.bidNet,bury:A.bury-b0.bury};
    const dB={bid:st.bid-n0.bid,bidNet:st.bidNet-n0.bidNet,bury:st.bury-n0.bury};
    if(JSON.stringify(dA)!==JSON.stringify(dB)){ bad=true; finalMis++; }
    if(bad){ mis++; if(examples.length<5) examples.push({seed,mix,dA,dB}); }
  }
  const sec=(Date.now()-t0)/1000;
  console.log(`nn 开局对账 ${NAME} vs ${path.relative(ROOT,CKPT)}  ${rounds} 局(其中混座 ${mixRounds}),用时 ${sec.toFixed(1)}s(参照 ${(msRef/1000).toFixed(1)}s / 浏览器模块 ${(msBr/1000).toFixed(1)}s)`);
  console.log(`  对比项:亮主询问 ${qDecl} 次(含排队探测 / 到点重判),生效的亮主 ${appliedDecl} 个(${withDecl} 局有人亮),扣底 ${nBury} 局(8 张 id 逐张比)`);
  console.log(`  不一致局数 ${mis}(亮主询问序列 ${declMis} / 扣底记录 ${buryMis} / 最终主·庄·埋牌·手牌·次数 ${finalMis})`);
  console.log(`  浏览器模块:被问 bid ${st.bid} / 真前向 bidNet ${st.bidNet} / 扣底 bury ${st.bury};参照:bid ${refDec.stat.bid} / bidNet ${refDec.stat.bidNet} / bury ${refDec.stat.bury}`);
  console.log(`  降级:亮主 openFallback ${st.openFallback} ${JSON.stringify(st.openSkips)},扣底 buryFallback ${st.buryFallback};参照扣底降级 ${refDec.stat.fallback}`);
  console.log(`  declPre 平均 ${(st.bidMs/Math.max(1,st.bid)).toFixed(3)} ms/次(真前向 ${(st.bidMs/Math.max(1,st.bidNet)).toFixed(3)} ms),aiDiscard 平均 ${(st.buryMs/Math.max(1,st.bury)).toFixed(2)} ms/次`);
  if(warns.length) console.log('  console.warn:',[...new Set(warns)].join(' | '));
  for(const e of examples) console.log('  例:',JSON.stringify(e));
  process.exitCode=(mis||st.openFallback||st.buryFallback||refDec.stat.fallback)?1:0;
})().catch(e=>{ console.error(e); process.exit(2); });
