/* ai3/opening.js —— 一局的开局流程(无头、决策可插拔):
 *   (切牌定先) → 逐张发牌边发边亮 / 反主 / 加固 → 定主 → 低分 / 少主造反(可能重发) → 拿底扣底
 * 输入:引擎 E(块① 导出)、种子、整场状态 M;输出内核可直接用的开局(同 ai3/rl/lib.js opening 的形状 + 决策记录)。
 *
 * 两种流程语义(opts.contest):
 *   界面语义(默认):照 80fen-test.html 的 dealTick / aiDeclThink / aiDeclQueue / aiDeclFire / settleTrump / aiLowRebel / afterTrumpSet。
 *     · 发牌每一张:拿到牌的那一家想一次(aiDeclThink now=false);决定要亮 / 加固 → 排队,过 [3.0, 4.5) 秒再按当时局面重判(now=true)才真亮。
 *       发牌 120 ms 一张,所以延迟 = 25~37 张牌后;发完仍排着的按到点先后结掉。发完牌之后**不再**给其他座位机会(界面如此)。
 *     · 界面的随机全是「真随机」:Math.random 只用在排队延迟;其余(亮 / 加固的骰子、造反的骰子)界面本来就是按种子的确定随机:
 *         亮 / 加固  rand = rng(seed*13 + 已发张数)   —— 每次想都新开一把,先给「加固 0.9」(若有)、再给「0.45+margin/40」
 *         低分造反   rand = rng(seed*17 + 5)          —— 一局一把,按座位顺序 1,2,3 依次问(只对够格且是对方队的座位掷一次,< 0.7 就造反)
 *       排队延迟(Math.random)这里换成 rng(seed*29 + 已发张数*7 + 座位) 的一个数,见 DELAY_*。
 *     · 自对弈四家都是 AI:界面只问 AI 座位(座位 0 是真人,托管时才问且造反排最后、亮主不排队),这里**四个座位一视同仁**:
 *       都排队、造反顺序 1,2,3,0(= 界面托管时的顺序)。opts.instant 可指定哪些座位不排队(界面托管的座位 0)。
 *     · 扣底:aiDiscard(hand, trump) 两个参数(界面没传 gateAhead)。
 *   比赛语义(contest:true,逐字照 contest/referee.js playRound 的开局段):
 *     · 发牌每一张后给那一家一次机会,**立刻**生效(没有排队、没有骰子:合法且压得过就亮);
 *     · 发完牌绕圈给**四家**机会,直到一整圈没人动,上限 4 圈;
 *     · 造反从庄家下家起问一圈(座位 0 也问),只问对方队且 canFullRebel 够格的,第一个说「反」的生效;
 *     · 扣底带 {gateAhead}(对方队的级数正好是关卡)。
 *     引擎的比赛决策器 = contest/baseline.js 的 onDeal / onRebel(恒 true)/ discard。
 *
 * 决策器 dec = {decl(D), lowRebel(v), discard(hand,trump,ctx), trusted?}:
 *   decl(D) → {suit,strength} | null。D = {vis,seat,trumpRank,curDecl,dealerKnown,dealer,firstTaker,gates,levels(= aiDeclDecide 的 ctx),
 *     rebelHappened,dealt,now,rand(),legal()};legal() = 此刻这手牌真拿得出且压得过 / 能加固的选项(含加固项 {suit,strength:2,re:1})。
 *   lowRebel(v) → bool。v = {seat,hand,trump,declSeat,reason:{pts,nT,byPts,byTrump},rand(),attempt}。
 *   discard(hand33,trump,ctx) → 8 张牌(对象或 {id});ctx = {seat,levels,gates,M}。
 *   trusted:true 的决策器(引擎)跳过选项合法性校验(热路径省一次 declOptions)。
 */
'use strict';
const SUITC='SHDC';
/* 界面:排队延迟 = aiThinkMax(3.0 秒)+ Math.random()*1.5 秒;发牌是 setTimeout(120 ms) + 每 4 张一次 render,实际一张 ≈ 0.14 秒(143 条真人牌谱里 AI 亮主的
 * 「到点张数 − 排队张数」中位数 27 = 3.75 秒 / 0.14,范围 16~36,因设备而异)。所以延迟换算成发牌张数用 TICK=0.14。 */
const DELAY_BASE=3.0, DELAY_SPAN=1.5, TICK=0.14;
const ty=cards=>cards.map(c=>c.id%54).sort((x,y)=>x-y);
const optKey=o=>o.suit+':'+o.strength;

/* ---- 引擎决策器(界面语义 / 比赛语义)。E = 该座位所用 build 的块① 导出(含 aiDeclDecide / scoreDeclOption / aiDiscard) ---- */
/* 亮主决策拆成两段:pre(D) = 引擎对这一刻局面的「裸判断」(不含骰子,只依赖 D 的牌 / 局面),applyDice(D,pre,contest) = 环境加骰子
 * (界面里这是 aiDeclThink 的事:加固 0.9、首亮 0.45+margin/40;now=true 不掷)。网络替换的是 pre 这一段(ai3/open-net.js)。
 *   pre = {re: {suit,strength:2}|null(能加固且亮对的分高于维持单张),d: {opt,margin(= score−threshold),pass}|null(aiDeclDecide 无合法选项时为 null)}
 * 注意 rand 的取数顺序:加固先掷(若有),再掷首亮 —— 与界面一致(同一把 rng 的第 1、第 2 个数)。 */
function enginePre(E,D){
  let re=null;
  if(E.canReinforce2(D.curDecl,D.seat,D.vis,D.trumpRank,D.rebelHappened)){
    const asPair=E.scoreDeclOption(D,{suit:D.curDecl.suit,strength:2}).score;
    const asSingle=E.scoreDeclOption(D,{suit:D.curDecl.suit,strength:1,hasPair:true}).score;
    if(asPair>asSingle) re={suit:D.curDecl.suit,strength:2};
  }
  const d=E.aiDeclDecide(D);
  return {re,d:d?{opt:d.opt,margin:d.score-d.threshold,pass:d.pass}:null};
}
function applyDice(D,pre,contest){
  if(pre.re&&(contest||D.now||D.rand()<0.9)) return pre.re;
  const d=pre.d;
  if(!d) return null;
  if(contest) return d.pass?d.opt:null;
  if(d.margin<0) return null;
  if(D.now) return d.opt;
  return D.rand()<Math.min(0.95,0.45+d.margin/40)?d.opt:null;
}

/* ---- 引擎决策器(界面语义 / 比赛语义)。E = 该座位所用 build 的块① 导出(含 aiDeclDecide / scoreDeclOption / aiDiscard) ---- */
function engineDecider(E,mode){
  const contest=mode==='contest';
  return {trusted:true,name:'engine-'+(contest?'contest':'ui'),
    pre:D=>enginePre(E,D),
    decl(D){ return applyDice(D,enginePre(E,D),contest); },
    lowRebel(v){ return contest?true:v.rand()<0.7; },
    discard(hand,trump,ctx){
      if(!contest) return E.aiDiscard(hand,trump);
      const opp=1-ctx.seat%2;
      return E.aiDiscard(hand.slice(),trump,{gateAhead:ctx.gates.includes(ctx.levels[opp])});
    },
  };
}

/* ---- 跑一局开局 ----
 * M = {levels:[a,b], dealer(-1 = 无庄盘), round, played, rot?, scramble?};opts:
 *   deciders   座位 → 决策器(数组或函数),必填
 *   contest    比赛语义(见文件头)
 *   fullRebel  'off' | 'redeal' | 'scramble'(默认 'scramble';界面出厂是 'off')
 *   gates      默认 [2,5,10,13]
 *   nextSeed(k) 第 k 次重发用的种子(k≥1),默认 seed+7919*k
 *   log        记决策日志(默认关,热路径不付费)
 *   instant    不排队的座位(界面托管的座位 0),默认 []
 *   fireAt(seat,t0,due) → due:改写排队到点的时刻(以发牌张数计,浮点);回放牌谱对时间用
 *   human      {seat, decl:[{at,suit,strength}], lowRebel:bool, buried:[id|'S12']} 把真人的决定注进去(回放牌谱用)
 *   inject     [{seat,at,suit,strength}] 任意座位的亮主在发到第 at 张时直接应用(只验合法;配合全 null 决策器 = 校验一份亮主记录合不合规则)
 *   onDeal({attempt,hands,kitty,first,aseed,dealerKnown})  每次(重)发牌后的回调(此刻 hands 每家 25 张,kitty 8 张,之后会被改动,要用就当场拷)
 *   redeals0   已经重发过几次(回放牌谱里最后一局用,影响 maxRedeal)
 *   fallbackDiscard(hand,trump) 决策器给的 8 张不合格时的兜底,默认 E.aiDiscard */
function run(E,seed,M,opts){
  opts=opts||{};
  const RULES=E.RULES, contest=!!opts.contest, wantLog=!!opts.log;
  const decOf=typeof opts.deciders==='function'?opts.deciders:(s=>opts.deciders[s]);
  const gates=opts.gates||[2,5,10,13], fullRebel=opts.fullRebel||'scramble';
  const nextSeed=opts.nextSeed||(k=>(seed+7919*k)>>>0);
  const instant=opts.instant||[], human=opts.human||(opts.inject?{seat:-1,decl:opts.inject}:null), hSeat=human?human.seat:-1;
  const rot=M.rot|0;
  let redeals=opts.redeals0|0, scramble=!!M.scramble;
  const log=wantLog?{decl:[],rebel:[],bury:null,events:[]}:null;

  for(let attempt=0;;attempt++){
    const aseed=attempt===0?seed:nextSeed(attempt);
    const dealerKnown=M.dealer>=0&&!scramble;
    scramble=false;
    const first=dealerKnown?M.dealer:(E.cutForFirst(aseed).first+rot)%4;
    const deal=E.dealRound(aseed,first), hands=deal.hands, kitty=deal.kitty;
    if(opts.onDeal) opts.onDeal({attempt,hands,kitty,first,aseed,dealerKnown});   // 可选:每次(重)发牌后给调用方一次回调(PPO 轨迹记全知特征用);默认无
    let trumpRank=dealerKnown?M.levels[M.dealer%2]:M.levels[first%2];
    const rankOf=s=>dealerKnown?trumpRank:M.levels[s%2];
    let decl=null, rebel=false;
    const declLog=[], visCount=[0,0,0,0];
    let dealt=0;

    /* 决策器看到的上下文 D(也是 aiDeclDecide 的 ctx) */
    const mkD=(seat,now)=>{
      const vis=hands[seat].slice(0,visCount[seat]), rank=rankOf(seat), at=dealt, cur=decl, rb=rebel;
      let rr=null;
      return {vis,seat,trumpRank:rank,curDecl:cur,dealerKnown,dealer:M.dealer,firstTaker:first,gates,levels:M.levels,
        rebelHappened:rb,dealt:at,now,
        rand:()=>(rr||(rr=E.rng(aseed*13+at)))(),
        legal:()=>{
          const out=[];
          if(E.canReinforce2(cur,seat,vis,rank,rb)) out.push({suit:cur.suit,strength:2,re:1});
          const c=[...E.declOptions(vis,rank)], jp=E.jokerPairOf(vis); if(jp) c.push(jp);
          for(const o of c) if(E.canOverride(cur,o,seat)) out.push({suit:o.suit,strength:o.strength});
          return out;
        }};
    };
    const logD=(D,kind,ret,extra)=>{
      if(log) log.decl.push({attempt,seat:D.seat,dealt:D.dealt,nvis:D.vis.length,now:D.now,kind,vis:D.vis.map(c=>c.id),
        trumpRank:D.trumpRank,curDecl:D.curDecl?{...D.curDecl}:null,dealerKnown,dealer:M.dealer,firstTaker:first,
        levels:M.levels.slice(),rebelHappened:D.rebelHappened,legal:D.legal(),
        ret:ret?{suit:ret.suit===undefined?null:ret.suit,strength:ret.strength|0}:null,...extra});
    };
    /* 应用一个亮主选项(合法才动)。返回 {applied,re} */
    const applyOpt=(seat,opt,checkHas,at)=>{
      const vis=hands[seat].slice(0,visCount[seat]), rank=rankOf(seat);
      if(checkHas){
        const c=[...E.declOptions(vis,rank)], jp=E.jokerPairOf(vis); if(jp) c.push(jp);
        if(!c.some(o=>o.suit===opt.suit&&o.strength===opt.strength)) return {applied:false,re:false};
      }
      const re=E.canReinforce2(decl,seat,vis,rank,rebel)&&opt.suit===decl.suit&&opt.strength===2;
      if(!re&&!E.canOverride(decl,opt,seat)) return {applied:false,re:false};
      if(!dealerKnown) trumpRank=rank;                 // 无庄盘:级数跟着亮主者走
      decl={seat,suit:opt.suit,strength:opt.strength};
      if(opt.strength>=3) rebel=true;
      declLog.push(re?{seat,suit:opt.suit,strength:opt.strength,at,re:1}:{seat,suit:opt.suit,strength:opt.strength,at});
      return {applied:true,re};
    };
    /* 一次亮主机会(now=true:真亮)。返回是否真的动了 */
    const attemptDecl=(seat,now,kind)=>{
      if(!visCount[seat]) return false;
      const D=mkD(seat,now), dec=decOf(seat);
      const ret=dec.decl(D);
      let r={applied:false,re:false};
      if(ret) r=applyOpt(seat,{suit:ret.suit===undefined?null:ret.suit,strength:ret.strength|0},!dec.trusted,dealt);
      logD(D,kind,ret,{applied:r.applied,re:r.re});
      return r.applied;
    };
    /* 回放:真人的亮主决定直接应用(只验合法) */
    const injectHuman=()=>{
      if(!human||!human.decl) return;
      for(const h of human.decl){
        if(h.at!==dealt) continue;
        const hs=h.seat===undefined?hSeat:h.seat;
        const r=applyOpt(hs,{suit:h.suit,strength:h.strength},true,dealt);
        if(log) log.events.push({kind:'human-decl',attempt,at:dealt,seat:hs,opt:{suit:h.suit,strength:h.strength},legal:r.applied});
        if(!r.applied) human.illegal=(human.illegal|0)+1;
      }
    };

    if(contest){
      for(dealt=1;dealt<=100;dealt++){ const seat=(first+dealt-1)%4; visCount[seat]++; attemptDecl(seat,true,'deal'); }
      dealt=100;
      for(let lap=0;lap<4;lap++){
        let moved=false;
        for(let i=0;i<4;i++) if(attemptDecl((first+i)%4,true,'lap')) moved=true;
        if(!moved) break;
      }
    }else{
      const pend=[null,null,null,null]; let ord=0;
      const fire=(lim)=>{                         // 到点的按先后结掉(lim = 此刻已发张数;Infinity = 发完后全部)
        for(;;){
          let b=-1;
          for(let s=0;s<4;s++) if(pend[s]&&Math.floor(pend[s].due)<=lim&&(b<0||pend[s].due<pend[b].due||(pend[s].due===pend[b].due&&pend[s].ord<pend[b].ord))) b=s;
          if(b<0) return;
          pend[b]=null;
          attemptDecl(b,true,'fire');
        }
      };
      for(dealt=1;dealt<=100;dealt++){
        const seat=(first+dealt-1)%4; visCount[seat]++;
        if(seat!==hSeat&&!pend[seat]){   // 已在排队的那家这一张不另想
          if(instant.includes(seat)) attemptDecl(seat,true,'deal');
          else{
            // 先问一次(now=false);要亮 / 要加固才排队。这一次问的结果只决定排不排,真亮要等到点重判
            const rec=queueProbe(seat);
            if(rec){ let due=dealt+(DELAY_BASE+E.rng((aseed*29+dealt*7+seat)>>>0)()*DELAY_SPAN)/TICK;
              if(opts.fireAt) due=opts.fireAt(seat,dealt,due);
              pend[seat]={due,ord:ord++}; }
          }
        }
        injectHuman();
        fire(dealt);
      }
      dealt=100;
      fire(Infinity);
      function queueProbe(seat){
        const D=mkD(seat,false), ret=decOf(seat).decl(D);   // 只看决策器要不要动,不应用
        logD(D,'deal',ret,{applied:false,queued:!!ret});
        return !!ret;
      }
    }

    /* ---- 定主 ---- */
    const trump={suit:decl?decl.suit:null,rank:trumpRank};
    const declSeat=E.dealerAfterDecl({dealerKnown,dealer:M.dealer,declSeat:decl?decl.seat:-1,firstTaker:first});

    /* ---- 低分 / 少主造反 ---- */
    if(fullRebel!=='off'){
      let rebelBy=-1, rr=null;
      const rand=()=>(rr||(rr=E.rng(aseed*17+5)))();
      const ask=(s)=>{
        const r=E.canFullRebel(hands[s],trump);
        if(!r.ok) return false;
        const v={seat:s,hand:hands[s],trump,declSeat,reason:{pts:r.pts,nT:r.nT,byPts:r.byPts,byTrump:r.byTrump},rand,attempt,
          dealerKnown,levels:M.levels,gates,redeals};
        const yes=!!decOf(s).lowRebel(v);
        if(log) log.rebel.push({attempt,seat:s,hand:hands[s].map(c=>c.id),trump:{...trump},declSeat,reason:v.reason,ret:yes,dealerKnown,levels:M.levels.slice(),redeals});
        return yes;
      };
      if(contest){
        for(let i=1;i<=4;i++){ const s=(declSeat+i)%4; if(s%2===declSeat%2) continue; if(ask(s)){ rebelBy=s; break; } }
      }else{
        // 界面:真人座位先看自己(够格才问,不看队伍),然后 AI 按 1,2,3(托管再加 0)
        if(hSeat>=0){ const r=E.canFullRebel(hands[hSeat],trump); if(r.ok&&human.lowRebel){ rebelBy=hSeat; } }
        if(rebelBy<0) for(const s of [1,2,3,0]){ if(s===hSeat) continue; if(s%2===declSeat%2) continue; if(ask(s)){ rebelBy=s; break; } }
      }
      if(rebelBy>=0&&redeals<RULES.maxRedeal){
        redeals++; scramble=(fullRebel==='scramble');
        if(log) log.events.push({kind:'redeal',attempt,by:rebelBy});
        continue;
      }
    }

    /* ---- 拿底扣底 ---- */
    hands[declSeat].push(...kitty);
    const hand33=hands[declSeat], hand33ids=wantLog?hand33.map(c=>c.id):null;
    let buried=null, badBury=false;
    if(human&&human.buried&&declSeat===hSeat){
      const used=new Set(), nm=c=>c.suit==='X'?'X'+c.rank:c.suit+c.rank;     // human.buried:牌 id 或牌谱写法('S12' / 'X15')
      buried=human.buried.map(x=>{ const c=hand33.find(c=>!used.has(c.id)&&(typeof x==='number'?c.id===x:nm(c)===x)); if(c) used.add(c.id); return c; }).filter(Boolean);
    }else{
      const ret=decOf(declSeat).discard(hand33,trump,{seat:declSeat,levels:M.levels,gates,M});
      const arr=Array.isArray(ret)?ret:(ret&&ret.cards)||[];
      const byId=new Map(hand33.map(c=>[c.id,c])), used=new Set(); buried=[];
      for(const c of arr){ const id=c&&typeof c==='object'?c.id:c; if(!byId.has(id)||used.has(id)){ buried=null; break; } used.add(id); buried.push(byId.get(id)); }
    }
    if(!buried||buried.length!==RULES.kittySize){
      badBury=true;
      const fb=(opts.fallbackDiscard||E.aiDiscard)(hand33,trump); buried=fb.map(c=>hand33.find(x=>x.id===c.id));
    }
    buried.forEach(c=>E.removeCard(hands[declSeat],c));
    if(log) log.bury={seat:declSeat,hand:hand33ids,trump:{...trump},chosen:buried.map(c=>c.id),levels:M.levels.slice(),gates,badBury};

    const curDecl=decl?{seat:decl.seat,suit:decl.suit,strength:decl.strength}:null;
    return {seed,dealSeed:aseed,M,trump,trumpRank,declSeat,level:trump.rank,dealerKnown,first,
      hands,buried,kitty,curDecl,declLog,redeals,declBy:decl?decl.seat:-1,declStrength:decl?decl.strength:0,
      ts:trump.suit?SUITC.indexOf(trump.suit):4,hT:hands.map(ty),kT:ty(buried),
      rand:E.rng(aseed^0x9e3779b9),log,badBury};
  }
}

/* ---- 整场状态采样 ----
 * 池子 ai3/opening-m.json 由 ai3/gen-opening-m.js 生成:引擎对引擎(本模块的界面语义开局 + 内核打牌)打完整场、记每局开局时的 M。
 * 抽样 = 池子里均匀抽一条(每局等权),再随机转座(庄家座位 +r,r 为奇数时两队级数 / played 对调),让座位对称。 */
let POOL=null;
function pool(){ if(!POOL) POOL=JSON.parse(require('fs').readFileSync(require('path').join(__dirname,'opening-m.json'),'utf8')).m; return POOL; }
function sampleMatch(rng,P){
  P=P||pool();
  const e=P[Math.floor(rng()*P.length)], r=Math.floor(rng()*4);
  let [l0,l1,dealer,round,p0,p1]=e;
  if(r&1){ [l0,l1]=[l1,l0]; [p0,p1]=[p1,p0]; }
  return {levels:[l0,l1],dealer:dealer<0?-1:(dealer+r)%4,round,played:[p0,p1],scramble:false,rot:0};
}

module.exports={run,engineDecider,enginePre,applyDice,sampleMatch,DELAY_BASE,DELAY_SPAN,TICK};
