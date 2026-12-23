/* 浏览器端 nn 引擎(engines/nn-rl3.js 的出牌网络)的对账:不开浏览器,在 vm 里按页面的方式加载它,
 *
 *   node test/nn-engine-check.js [局数=200] [种子偏移=0] [引擎名=nn-rl3] [页面=80fen-test.html]
 *
 * 四家全部走 nn 引擎的 view 接口(aiChooseLead(view) / aiChooseFollow(view,trick),view 与页面 viewFor 同形),
 * 同时另养一份「真手牌」的内核状态(pnet-hook 的 begin / sync / pick —— 验收尺子里网络的打法),
 * 每个决策都比两边选的牌。引擎的做法是从 view 重建状态、别家手牌补填,应当与真手牌路径逐手一致;
 * 唯一的例外是候选超 cap(over / trunc)时两边各自随机抽样,抽到的不同,单独计。
 * 开局(发牌 / 亮主 / 埋底)用页面引擎,级数每局轮换 2..14(同 ai3/rl/lib.js opening)。
 * 出牌后的兜底与页面一样:领出过 checkThrow、跟牌过 isLegalFollow(不合法换 genFollow)。
 * MIX=1:1、3 号座位实际由页面引擎出牌(它会甩牌、成立 / 不成立都有),nn 与参照照样在每个决策点各选一手来比 ——
 * 专门用来覆盖「历史里有甩牌」的重放(rawLead 路径);纯 nn 自打几乎不甩牌。
 * v0.8.4 起每个决策点还查教练那条路(NOCOACH=1 关掉):结果带的概率自洽(top[0] = 选中的那手、p = probOf(选中) = top[0].p、
 * top 按概率降序、0 < p ≤ 1),coachEval(view, plays)(单独的策略对象)选的牌和概率与牌桌决策一致(over/trunc 单独计)。
 * v0.8.8 起模块带收官搜索(engine.eg,默认开):EG=0(默认)先把它关掉 = v0.8.7 行为的零点对照;EG=1|2 两边都开同一档
 * (参照 = pnet-hook 的 :eg=,真手牌内核状态上同一份 ai3/eg-search.js),view 带 declLog / levels / dealerKnown(同页面 viewFor),
 * 逐手比;被搜索改判的那手 top[0] = 改判后的牌、其余仍按概率降序,教练(不搜)只和没改判的比。
 * v0.8.9 起 EG=3|4 = 读牌网络猜牌(bn / bn-T0.8),v0.8.10 起 EG=5 = bn 且 ≤ 12 张就搜(要 BELNET=ai3/out/bel2/bel-v2.json,和模块打包的权重一致):模块的读牌权重 engines/<名>-bel.f32 同主权重一样走 fake fetch,参照 = pnet-hook 的 :eg=3|4(BELNET 默认 ai3/out/bel/bel-v1.json);读牌权重没载入或搜索时退回 1 档(stat.egBelMiss)都算失败。
 * WORKER=1(配 EG):假 Worker —— 另开一个 vm 按 Worker 的样子(没有 document、有 importScripts / self.postMessage)再加载同一个模块文件,
 * 消息过 structuredClone、异步投递;每个决策前像页面那样先 await prepare(view, plays),再 aiChoose…(应当全部命中 Worker 的结果)。 */
'use strict';
const fs=require('fs'), vm=require('vm'), path=require('path');
const ROOT=path.join(__dirname,'..');
const MIX=!!process.env.MIX, EG=+(process.env.EG||0);
const N=+process.argv[2]||200, S0=+process.argv[3]||0, NAME=process.argv[4]||'nn-rl3', PAGE=process.argv[5]||'80fen-test.html';

function loadPage(f){
  const b=[...fs.readFileSync(path.join(ROOT,f),'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
  const ctx={module:{exports:{}},console,Math,Object,Array,Set,Map,JSON,String,Number};
  ctx.globalThis=ctx; vm.createContext(ctx); vm.runInContext(b[0],ctx); return ctx.module.exports;
}
const E=loadPage(PAGE);
const {opening}=require('../ai3/rl/lib.js');
const pnet=require('../ai3/pnet-hook.js');

(async()=>{
  // ---- 在假浏览器里加载引擎模块 ----
  const warns=[];
  const sb={console:{log(){},warn:(...a)=>warns.push(a.join(' ')),error:console.error},performance,URL,
    fetch:async u=>{ const p=path.join(ROOT,new URL(String(u)).pathname);
      const b=fs.readFileSync(p); return {ok:true,arrayBuffer:async()=>b.buffer.slice(b.byteOffset,b.byteOffset+b.length)}; },
    document:{currentScript:{src:`http://127.0.0.1/engines/${NAME}.js`}}};
  if(process.env.WORKER){
    sb.Worker=class{ constructor(src){ const me=this, wsb={console:sb.console,performance,URL,importScripts(){}};
        wsb.self=wsb; wsb.postMessage=m=>{ const c=structuredClone(m); setImmediate(()=>me.onmessage&&me.onmessage({data:c})); };
        vm.createContext(wsb); vm.runInContext(fs.readFileSync(path.join(ROOT,'engines',NAME+'.js'),'utf8'),wsb); this.w=wsb; }
      postMessage(m,tr){ const c=structuredClone(m,{transfer:tr||[]}); setImmediate(()=>this.w.onmessage({data:c})); } };
  }
  sb.window=sb; sb.__CUR_ENGINE=E; vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(ROOT,'engines',NAME+'.js'),'utf8'),sb);
  await sb.__ENGINE_WAIT[NAME];
  const NN=sb.__ENGINES[NAME], stat=NN.stat;
  if('eg' in NN) NN.eg=EG; else if(EG) throw new Error('这个模块没有收官搜索');
  if(EG>=3){   // 读牌权重在引擎就绪之后才不阻塞地取(同页面):等它到(fake fetch 读 engines/<名>-bel.f32),3 / 4 档才不会退回 1 档
    for(let k=0;k<400&&!stat.bel&&!stat.belErr;k++) await new Promise(r=>setTimeout(r,25));
    if(!stat.bel) throw new Error('读牌网络没载入:'+stat.belErr);
  }
  if(process.env.WORKER){ await new Promise(r=>setTimeout(r,200)); if(NN.stat.egWorkerErr) throw new Error('Worker:'+NN.stat.egWorkerErr); }
  let nPrep=0;
  const ref=pnet.create(process.env.PNET?path.resolve(ROOT,process.env.PNET):path.join(ROOT,'ai3/out/rl4p/ckpt/c0807/play')+(EG?':eg='+EG:''));
  const ES=require('../ai3/eg-search.js');   // nn-rl3 的出牌网络 = 阶段 3 终轮 c0807/play;对 nn-rl1 时 PNET=ai3/out/net-rl1
  const key=cs=>cs.map(pnet.typeOf).sort((a,b)=>a-b).join(',');

  let egChanged=0, dec=0, mis=0, misOver=0, forcedThrow=0, refNsync=0, illegalFollow=0, rounds=0;
  const COACH=!process.env.NOCOACH; let cN=0, cNull=0, cMis=0, cMisOver=0, pBad=0, pSum=0; const pBadEx=[];
  const examples=[];
  const t0=Date.now();
  for(let s=S0+1;s<=S0+N;s++){
    const level=2+(s%13);
    const o=opening(E,s,level), {hands,buried,trump,declSeat,curDecl,rand}=o;
    ref.begin(hands,buried,trump,declSeat);
    const declLog=curDecl?[curDecl]:[];
    if(EG) ref.setPins(ES.pinsOf({declLog,trump,declSeat,levels:[level,level],dealerKnown:true}));
    const declTeam=declSeat%2, history=[]; let leader=declSeat, tricks=0;
    while(hands.some(h=>h.length)){
      const plays=[];
      for(let i=0;i<4;i++){
        const seat=(leader+i)%4;
        const view={seat,hand:hands[seat],trump,declSeat,history:[...history,...plays],
                    buriedKnown:seat===declSeat?buried:[],decl:curDecl,declLog,levels:[level,level],dealerKnown:true,humanSeat:0};
        const pol=NN.stat.policy, ov0=pol.over+pol.trunc, rv0=ref.P.stat.over+ref.P.stat.trunc;
        let cards, fb0=stat.fallback;
        if(process.env.WORKER){ const pr=NN.prepare(view,i===0?[]:plays.slice()); if(pr){ nPrep++; await pr; } }
        const res=i===0?NN.aiChooseLead(view):NN.aiChooseFollow(view,plays); cards=res.cards;
        const rc=ref.pick(hands[seat]);
        dec++;
        const over=(pol.over+pol.trunc>ov0)||(ref.P.stat.over+ref.P.stat.trunc>rv0);
        if(COACH&&stat.fallback===fb0){
          // 概率自洽
          const t=res.top||[], bad=[];
          if(!(res.p>0&&res.p<=1+1e-9)) bad.push('p='+res.p);
          if(!t.length||key(t[0].cards)!==key(cards)||Math.abs(t[0].p-res.p)>1e-12) bad.push('top[0]≠选中');
          const egc=res.reason==='策略网络 + 收官搜索'; if(egc) egChanged++;
          for(let k=egc?2:1;k<t.length;k++) if(t[k].p>t[k-1].p+1e-12) bad.push('top 没按降序');
          const pc=res.probOf&&res.probOf(cards); if(pc==null||Math.abs(pc-res.p)>1e-9) bad.push('probOf(选中)='+pc);
          if(t.reduce((a,x)=>a+x.p,0)>1+1e-9) bad.push('top 概率和 > 1');
          if(bad.length){ pBad++; if(pBadEx.length<3) pBadEx.push({seed:s,seat,bad}); }
          pSum+=res.p;
          // 教练那条路(单独的策略对象):选的牌、概率与牌桌决策一致
          const ce=NN.coachEval(view,i===0?[]:plays); cN++;
          if(!ce) cNull++;
          else if(!egc&&(key(ce.cards)!==key(cards)||Math.abs(ce.p-res.p)>1e-9)){ if(over) cMisOver++; else cMis++; }
        }
        if(key(cards)!==key(rc)){
          if(!over&&process.env.DEBUG&&!global.__dbg){ global.__dbg=1;   // DEBUG=1:第一个不一致处,把两边内核状态逐字段比一遍
            const K=require('../ai3/kernel.js'), st2=K.newState(); const h=view.history, n=plays.length;
            const v2=(n>0&&h.length%4===n)?{...view,history:h.slice(0,h.length-n)}:view;
            console.log('rebuild',JSON.stringify(require('../ai3/view-state.js').rebuildFromView(st2,v2,plays,{rawLead:true})));
            for(const k of Object.keys(ref.st)){ const a=ref.st[k], b=st2[k];
              if(k==='hand'){ for(let q=0;q<4;q++) if(q===seat){ if(String(a.slice(q*54,q*54+54))!==String(b.slice(q*54,q*54+54))) console.log('  own hand differs'); } continue; }
              if(k==='log'||k==='trickBuf'||k==='trickSeat'||k==='trickLen'){ if(String(a)!==String(b)) console.log('  differs',k,String(a.slice(0,60)),'|',String(b.slice(0,60))); continue; }
              if(typeof a!=='object'&&a!==b) console.log('  differs',k,a,b); else if(a&&a.buffer&&String(a)!==String(b)) console.log('  differs',k); }
            const chk=(st0)=>{ const i=ref.P.choose(st0), q=K.pos[i], L=ref.P.buf[q], t=[]; for(let k=0;k<L;k++) t.push(ref.P.buf[q+1+k]); return t.join(','); };
            console.log('  choose on ref.st',chk(ref.st),'| on rebuilt',chk(st2),'| seat',seat,'decl',declSeat);
            st2.kitty.set(ref.st.kitty); st2.kittyPts=ref.st.kittyPts; console.log('  rebuilt+kitty',chk(st2));
            console.log('  trick hist tail',JSON.stringify(history.slice(-8).map(p=>[p.seat,p.cards.map(pnet.typeOf)])),'plays',JSON.stringify(plays.map(p=>[p.seat,p.cards.map(pnet.typeOf)]))); }
          if(over) misOver++; else { mis++; if(examples.length<5) examples.push({seed:s,level,seat,i,n:hands[seat].length,
            nn:key(cards),ref:key(rc),fb:stat.fallback>fb0}); }
        }
        if(MIX&&seat%2===1) cards=(i===0?E.aiChooseLead(view):E.aiChooseFollow(view,plays)).cards;   // 比完之后才换成页面引擎的出法
        if(i===0){ const chk=E.checkThrow(hands,seat,cards,trump); if(!chk.ok){ cards=chk.forced; forcedThrow++; } }
        else{ const lead=E.classify(plays[0].cards,trump);
          if(!E.isLegalFollow(hands[seat],lead,cards,trump)){ illegalFollow++; cards=E.genFollow(hands[seat],lead,trump,rand); } }
        ref.sync(cards,i===0);
        cards.forEach(c=>E.removeCard(hands[seat],c));
        plays.push({seat,cards});
      }
      history.push(...plays);
      leader=E.resolveTrick(plays,trump).winner;
      if(++tricks>60) break;
    }
    rounds++;
  }
  const sec=(Date.now()-t0)/1000, nnDec=stat.lead+stat.follow;
  console.log(`nn 引擎对账 ${NAME}  ${rounds} 局,${dec} 个决策(领出 ${stat.lead} / 跟牌 ${stat.follow}),用时 ${sec.toFixed(1)}s`);
  console.log(`  不一致:非 over/trunc ${mis},over/trunc(随机抽样)${misOver}`);
  console.log(`  降级交还现引擎 ${stat.fallback}  ${JSON.stringify(stat.skips)}`);
  console.log(`  候选超 cap:nn ${stat.policy.over}/截断 ${stat.policy.trunc};参照 ${ref.P.stat.over}/${ref.P.stat.trunc}`);
  console.log(`  过 checkThrow 被改出(甩牌不成立)${forcedThrow},跟牌不合法被 genFollow 换掉 ${illegalFollow},参照内核同步不符 ${ref.nsync}`);
  console.log(`  nn 平均 ${(stat.ms/Math.max(1,nnDec)).toFixed(3)} ms/决策(含重建状态)`);
  if(process.env.WORKER) console.log(`  Worker:prepare 发出 ${nPrep} 次,结果来自 Worker ${stat.egWorker},等不到 ${stat.egLate},Worker 错误 ${stat.egWorkerErr}`);
  if(EG>=3) console.log(`  读牌网络:载入 ${stat.bel},fetch 出错 ${stat.belErr},退回 1 档 ${stat.egBelMiss} 次`);
  if('eg' in NN) console.log(`  收官搜索 档 ${NN.eg}:搜 ${stat.eg} 步,改判 ${stat.egChg}(牌桌看到 ${egChanged}),出错 ${stat.egFail},平均 ${(stat.egMs/Math.max(1,stat.eg)).toFixed(0)} ms/步,最长 ${stat.egMaxMs.toFixed(0)} ms;参照搜 ${ref.egs?ref.egs.stat.n:0} 步 改判 ${ref.egs?ref.egs.stat.chg:0}`);
  if(COACH){
    console.log(`  概率自洽:不符 ${pBad}(选中那手的平均概率 ${(pSum/Math.max(1,cN)).toFixed(3)})${pBadEx.length?' 例 '+JSON.stringify(pBadEx):''}`);
    console.log(`  教练 coachEval ${cN} 次:返回 null ${cNull},与牌桌决策不一致 非 over/trunc ${cMis} / over/trunc ${cMisOver};平均 ${(stat.coachMs/Math.max(1,cN)).toFixed(3)} ms/次`);
  }
  if(warns.length) console.log('  console.warn:',[...new Set(warns)].join(' | '));
  for(const e of examples) console.log('  例:',JSON.stringify(e));
  process.exitCode=(mis||stat.fallback||pBad||cNull||cMis||(EG&&stat.egFail)||(EG>=3&&stat.egBelMiss))?1:0;
})().catch(e=>{ console.error(e); process.exit(2); });
