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
 * top 按概率降序、0 < p ≤ 1),coachEval(view, plays)(单独的策略对象)选的牌和概率与牌桌决策一致(over/trunc 单独计)。 */
'use strict';
const fs=require('fs'), vm=require('vm'), path=require('path');
const ROOT=path.join(__dirname,'..');
const MIX=!!process.env.MIX;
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
  sb.window=sb; sb.__CUR_ENGINE=E; vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(ROOT,'engines',NAME+'.js'),'utf8'),sb);
  await sb.__ENGINE_WAIT[NAME];
  const NN=sb.__ENGINES[NAME], stat=NN.stat;
  const ref=pnet.create(process.env.PNET?path.resolve(ROOT,process.env.PNET):path.join(ROOT,'ai3/out/rl4p/ckpt/c0807/play'));   // nn-rl3 的出牌网络 = 阶段 3 终轮 c0807/play;对 nn-rl1 时 PNET=ai3/out/net-rl1
  const key=cs=>cs.map(pnet.typeOf).sort((a,b)=>a-b).join(',');

  let dec=0, mis=0, misOver=0, forcedThrow=0, refNsync=0, illegalFollow=0, rounds=0;
  const COACH=!process.env.NOCOACH; let cN=0, cNull=0, cMis=0, cMisOver=0, pBad=0, pSum=0; const pBadEx=[];
  const examples=[];
  const t0=Date.now();
  for(let s=S0+1;s<=S0+N;s++){
    const level=2+(s%13);
    const o=opening(E,s,level), {hands,buried,trump,declSeat,curDecl,rand}=o;
    ref.begin(hands,buried,trump,declSeat);
    const declTeam=declSeat%2, history=[]; let leader=declSeat, tricks=0;
    while(hands.some(h=>h.length)){
      const plays=[];
      for(let i=0;i<4;i++){
        const seat=(leader+i)%4;
        const view={seat,hand:hands[seat],trump,declSeat,history:[...history,...plays],
                    buriedKnown:seat===declSeat?buried:[],decl:curDecl,humanSeat:0};
        const pol=NN.stat.policy, ov0=pol.over+pol.trunc, rv0=ref.P.stat.over+ref.P.stat.trunc;
        let cards, fb0=stat.fallback;
        const res=i===0?NN.aiChooseLead(view):NN.aiChooseFollow(view,plays); cards=res.cards;
        const rc=ref.pick(hands[seat]);
        dec++;
        const over=(pol.over+pol.trunc>ov0)||(ref.P.stat.over+ref.P.stat.trunc>rv0);
        if(COACH&&stat.fallback===fb0){
          // 概率自洽
          const t=res.top||[], bad=[];
          if(!(res.p>0&&res.p<=1+1e-9)) bad.push('p='+res.p);
          if(!t.length||key(t[0].cards)!==key(cards)||Math.abs(t[0].p-res.p)>1e-12) bad.push('top[0]≠选中');
          for(let k=1;k<t.length;k++) if(t[k].p>t[k-1].p+1e-12) bad.push('top 没按降序');
          const pc=res.probOf&&res.probOf(cards); if(pc==null||Math.abs(pc-res.p)>1e-9) bad.push('probOf(选中)='+pc);
          if(t.reduce((a,x)=>a+x.p,0)>1+1e-9) bad.push('top 概率和 > 1');
          if(bad.length){ pBad++; if(pBadEx.length<3) pBadEx.push({seed:s,seat,bad}); }
          pSum+=res.p;
          // 教练那条路(单独的策略对象):选的牌、概率与牌桌决策一致
          const ce=NN.coachEval(view,i===0?[]:plays); cN++;
          if(!ce) cNull++;
          else if(key(ce.cards)!==key(cards)||Math.abs(ce.p-res.p)>1e-9){ if(over) cMisOver++; else cMis++; }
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
  if(COACH){
    console.log(`  概率自洽:不符 ${pBad}(选中那手的平均概率 ${(pSum/Math.max(1,cN)).toFixed(3)})${pBadEx.length?' 例 '+JSON.stringify(pBadEx):''}`);
    console.log(`  教练 coachEval ${cN} 次:返回 null ${cNull},与牌桌决策不一致 非 over/trunc ${cMis} / over/trunc ${cMisOver};平均 ${(stat.coachMs/Math.max(1,cN)).toFixed(3)} ms/次`);
  }
  if(warns.length) console.log('  console.warn:',[...new Set(warns)].join(' | '));
  for(const e of examples) console.log('  例:',JSON.stringify(e));
  process.exitCode=(mis||stat.fallback||pBad||cNull||cMis)?1:0;
})().catch(e=>{ console.error(e); process.exit(2); });
