/* ai3/pnet-hook.js 的场景重建(fromView)自检 —— 给 ai-scenarios 的 PNET 支路做对账用。
 *
 *   PNET=ai3/out/net-r3b node test/pnet-hook-selfcheck.js [局数=6] [采样率=0.2] [html=80fen-test.html]
 *
 * 用引擎(关收官搜索,快)打 N 局完整的牌,同时让「全程同步」的内核状态(hook A)跟着走;
 * 随机抽一部分决策点,把**当时那个座位看得见的**东西(手牌、平铺的 history、本墩已出的牌、庄家 / 主 / 埋底)
 * 交给另一个 hook B 的 fromView 重建内核状态(别家手牌用没见过的牌补),然后对三件事:
 *   1. 重建成功率(失败要有原因);
 *   2. B 重建出来选的牌 == A 全程同步状态下选的牌(网络只看自己的牌,必须一致);
 *   3. B 的候选集合与引擎判的合法出牌一致(hook.checkCands:跟牌全量、领出非甩牌 ≤4 张全量)。 */
'use strict';
const fs=require('fs'), vm=require('vm');
const file=process.argv[4]||'80fen-test.html', N=+process.argv[2]||6, RATE=+process.argv[3]||0.2;
const b=[...fs.readFileSync(file,'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
const ctx={module:{exports:{}},console,Math,Object,Array,Set,Map,JSON,String,Number}; ctx.globalThis=ctx; vm.createContext(ctx); vm.runInContext(b[0],ctx);
const E=ctx.module.exports; E.AIP.egSearch=0;
const mk=require('../ai3/pnet-hook.js').create;
if(!process.env.PNET){ console.error('要设 PNET=<权重目录>'); process.exit(1); }
const A=mk(process.env.PNET), B=mk(process.env.PNET);
let rs=7; const rnd=()=>{ rs=(rs*1103515245+12345)&0x7fffffff; return rs/0x7fffffff; };
const S={decs:0,tried:0,built:0,same:0,diff:0,chk:0,chkSkip:0,chkBad:0,lead:0,follow:0,bad:[],diffs:[]};
function game(seed){
  const {first}=E.cutForFirst(seed); const {hands,kitty}=E.dealRound(seed,first);
  let best=null, declSeat=-1;
  for(let s=0;s<4;s++){ const o=E.declOptions(hands[s],E.RULES.levelStart)[0]; if(o&&(!best||o.strength>best.strength)){best=o;declSeat=s;} }
  const trump=best?{suit:best.suit,rank:E.RULES.levelStart}:{suit:null,rank:E.RULES.levelStart}; if(!best) declSeat=first;
  const rand=E.rng(seed^0x9e3779b9);
  hands[declSeat].push(...kitty);
  const buried=E.aiDiscard(hands[declSeat],trump); buried.forEach(c=>E.removeCard(hands[declSeat],c));
  A.begin(hands,buried,trump,declSeat);
  const history=[]; let leader=declSeat;
  while(hands.some(h=>h.length)){
    const plays=[];
    for(let i=0;i<4;i++){
      const seat=(leader+i)%4;
      const view={seat,hand:hands[seat],trump,declSeat,history:[...history,...plays],buriedKnown:seat===declSeat?buried:[]};
      let cards;
      if(i===0){ cards=E.aiChooseLead(view).cards; const chk=E.checkThrow(hands,seat,cards,trump); if(!chk.ok) cards=chk.forced; }
      else{ const lead=E.classify(plays[0].cards,trump); cards=E.aiChooseFollow(view,plays).cards;
        if(!E.isLegalFollow(hands[seat],lead,cards,trump)) cards=E.genFollow(hands[seat],lead,trump,rand); }
      // 抽样:这一刻 A 的内核状态 = 全程同步的真状态
      S.decs++;
      if(rnd()<RATE){
        S.tried++; const pl=plays.map(p=>({seat:p.seat,cards:p.cards}));
        const r=B.fromView({seat,hand:hands[seat].slice(),trump,declSeat,history:history.map(p=>({seat:p.seat,cards:p.cards})),buriedKnown:seat===declSeat?buried:[]},pl);
        if(!r.skip){
        S.built++; i===0?S.lead++:S.follow++;
        const ta=A.pick(hands[seat]).map(c=>c).sort((x,y)=>x.id-y.id).map(c=>c.id%54).join(',');
        const tb=r.cards.slice().sort((x,y)=>x.id-y.id).map(c=>c.id%54).join(',');
        if(ta===tb) S.same++; else { S.diff++; if(S.diffs.length<5) S.diffs.push({a:ta,b:tb,seat,lead:i===0,left:hands[seat].length}); }
        // fromView 之后 B.st 是重建态;checkCands 用它
        const c=B.checkCands(E,{seat,hand:hands[seat],trump},pl); S.chk++;
        if(c.skip) S.chkSkip++; else if(c.extra.length||c.missing.length){ S.chkBad++; if(S.bad.length<5) S.bad.push({kind:c.kind,extra:c.extra.slice(0,3),missing:c.missing.slice(0,3)}); }
        }
      }
      // 同步真状态:A.pick 只在抽样时调用过,会动 A.nnet 计数但不改状态;这里用真实选择同步
      A.sync(cards,i===0);
      cards.forEach(c=>E.removeCard(hands[seat],c)); plays.push({seat,cards});
    }
    history.push(...plays);
    leader=E.resolveTrick(plays,trump).winner;
  }
}
for(let s=1;s<=N;s++) game(s*7919);
console.log(`决策点 ${S.decs},抽样 ${S.tried},重建成功 ${S.built}(领出 ${S.lead} / 跟牌 ${S.follow}),重建失败 ${S.tried-S.built} ${JSON.stringify(B.skips)}`);
console.log(`重建态选牌 == 全程同步态选牌:${S.same}/${S.built}  不同 ${S.diff} ${JSON.stringify(S.diffs)}`);
console.log(`候选集对账 ${S.chk} 次:没比(组合太多 / 超 cap)${S.chkSkip},不一致 ${S.chkBad} ${JSON.stringify(S.bad)}`);
