/* 同桌配对对照 —— 判断一次 AI 改动到底有没有用的唯一诚实指标。
 *
 *   node ai-h2h.js <新版html> <旧版html> [种子数=800]
 *
 * 做法(README「开发备忘」里推荐的那套):
 *   · 引擎(发牌 / 合法性 / 结算)统一用**新版**,规则判定两版一致,不会造成偏差;
 *   · 只把 aiDiscard / aiChooseLead / aiChooseFollow 三个函数**按座位**分派到新旧两版;
 *   · 同一批种子跑两遍并**交换阵营**,消除座位与庄家偏差。
 *
 * 输出净胜分/局、SE、t 值,以及「庄家丢掉最后一墩」的比例。
 *
 * SE 有两个口径,都打出来(v0.7.10 加的配对口径,见 docs/notes/measurement.md):
 *   · 逐副:把 2N 副当成 2N 个独立样本。**这是以前唯一的口径,它系统性高估 SE。**
 *     交换阵营的两副是同一副牌,牌运在它们之间是**反相**的 —— 两版完全一样时
 *     d 与 −d 成对出现,净胜恒等于 0,SE 却算出 1.8 分/局。
 *   · 配对:先把同一种子的两副合成一个数 D=(d₀+d₁)/2,再对 N 个种子求 SE。
 *     两版完全一样时 D 每副都恰好是 0 —— 牌运被消干净,SE 也就是 0。
 *     余下的方差全部来自两版**行为真的不同**的那些副,这才是要量的东西。
 *   均值两个口径完全相同,只有 SE 变。以前的结论都是在被高估的 SE 下做的,
 *   也就是说都偏保守 —— 配对口径只会让原本成立的更显著,不会把结论反过来。
 *
 * 注意它量不到什么:两边虽然是不同版本,但都是同一套启发式的变体 ——
 * 「队友带着意图钓主、我该不该接」这类配合问题不会被出题,
 * 「毙牌用大王而不用主A」这类被支配的选择会淹没在噪声里。那两类看 ai-scenarios.js。
 */
const fs=require('fs'),vm=require('vm');
function load(f){const b=[...fs.readFileSync(f,'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
  const ctx={module:{exports:{}},console,Math,Object,Array,Set,Map,JSON,String,Number};
  ctx.globalThis=ctx;vm.createContext(ctx);vm.runInContext(b[0],ctx);return ctx.module.exports;}
const NEW=load(process.argv[2]||'80fen-test.html');
const OLD=load(process.argv[3]||'index.html');
/* 消融 / 扫参不必再复制 html 手改开关:OVN / OVO 按 JSON 覆盖新版 / 旧版的 AIP,
 *   OVN='{"egKittyModel":0}' node test/ai-h2h.js 80fen-test.html 80fen-test.html 700
 * 同一份文件两边、只在一边覆盖一个开关,就是那个开关的单开关消融。
 * LEVEL=10 把两边的 levelStart 都设成 10 —— 分级(5/10/K 级牌带分)的行为要单独量。 */
if(process.env.OVN) Object.assign(NEW.AIP,JSON.parse(process.env.OVN));
if(process.env.OVO) Object.assign(OLD.AIP,JSON.parse(process.env.OVO));
/* VNET=ai2/weights/vnet-x.json:只给新版注册 ai2 价值网络(还要 OVN='{"vnet":1}' 才生效) */
if(process.env.VNET) require('../ai2/register.js').register(NEW,process.env.VNET);
if(process.env.LEVEL){ NEW.RULES.levelStart=+process.env.LEVEL; OLD.RULES.levelStart=+process.env.LEVEL; }
const E=NEW;
/* PNET=<权重目录>[:agree]:新版这一方的**打牌阶段**由 ai3 策略网络决定(亮主 / 埋底仍用引擎);旧版 = 引擎。
 * 做法:随对局维护一份 ai3 内核状态,轮到网络座位时 特征→候选→前向→取最高分→映射回手里的牌对象;甩牌仍过 checkThrow。
 * 带 :agree 时,网络座位的每个决策也算一遍引擎的选择,只统计一致率(领出 / 跟牌 × 前半 / 后半),不改打法。不设 PNET 则下面全部不执行。 */
let NETP=null, KST=null, KERN=null, AGREE=null, EARLY=0, NSYNC=0, NNET=0, EGS=null, PINS=null;
if(process.env.PNET){
  const [dir,flag]=process.env.PNET.split(':');
  KERN=require('../ai3/kernel.js'); KST=KERN.newState();
  NETP=new (require('../ai3/policy.js'))(require('../ai3/net.js').load(dir),KERN.makeRng(1));
  const fl=(flag||'').split(',');
  if(fl.includes('agree')) AGREE={};
  if(fl.includes('early')) EARLY=12;        // :early 只在手牌 > 12 张时用网络,≤ 12 张交还引擎(带搜索)
  const fe=fl.find(f=>/^early=\d+$/.test(f)); if(fe) EARLY=+fe.slice(6);   // :early=N 手牌 ≤ N 张交还引擎
  /* :eg=1|2 收官搜索(ai3/eg-search.js,与测试版 nn 引擎同一份):手里 ≤ 8 张(5 档 ≤ 12 张)时在 16 个按公开信息抽的世界上推演网络前 4 个候选;
   * 1 = npkw,2 = npkw + 别家出牌似然 β0.1,3 / 4 = 猜牌用读牌网络(权重取 BELNET,默认 ai3/out/bel2/bel-v2.json;v0.8.9 用的是 ai3/out/bel/bel-v1.json)/ 温度 0.8,5 = 3 且手里 ≤ 12 张就搜(v0.8.10 默认)。推演用同一份权重的独立策略对象。 */
  const fg=fl.find(f=>/^eg=\d$/.test(f));
  if(fg) EGS=require('../ai3/eg-search.js').create({bel:+fg.slice(3)>=3?require('../ai3/bel-net.js').load(require('path').resolve(process.env.BELNET||require('path').join(__dirname,'..','ai3','out','bel2','bel-v2.json'))):null,roll:new (require('../ai3/policy.js'))(NETP.net,KERN.makeRng(1)),
    kodds:JSON.parse(require('fs').readFileSync(require('path').join(__dirname,'..','ai3','kitty-odds.json'),'utf8')).odds,mode:+fg.slice(3)});
}
const KBUF=new Uint8Array(64);
function netCards(seat,hands){        // 网络在当前内核状态上选一手,映射成 seat 手里的牌对象
  const i=NETP.choose(KST), p=KERN.pos[i], L=NETP.buf[p], used=new Set(), out=[];
  let ts=[]; for(let k=0;k<L;k++) ts.push(NETP.buf[p+1+k]);
  if(EGS){ const r=EGS.pick(KST,NETP,i,NETP.lastN,PINS); if(r) ts=r.ts; }
  for(const t of ts){ const c=hands[seat].find(x=>x.id%54===t&&!used.has(x.id)); used.add(c.id); out.push(c); }
  return out;
}
function kSync(cards,isLead){          // 把这一手(已过 checkThrow / 合法性修正)喂给内核状态
  const ts=cards.map(c=>c.id%54).sort((a,b)=>a-b); KBUF[0]=ts.length; for(let k=0;k<ts.length;k++) KBUF[1+k]=ts[k];
  if(isLead){ if(KERN.playLead(KST,KBUF,0)!==0) NSYNC++; } else KERN.playFollow(KST,KBUF,0);
}
const tkey=cards=>cards.map(c=>c.id%54).sort((a,b)=>a-b).join(',');

/* OPEN=real:用真实开局(ai3/opening.js,界面语义:切牌定先 / 逐张发牌边发边亮 / 反主 / 低分造反(可重发)/ 拿底扣底)代替下面的简化开局。
 * 每座位按自己那一份 build 的引擎做亮主 / 造反 / 扣底决策(和 aiDiscard 按座位分派同一个做法);整场状态 M 按种子从
 * ai3/opening-m.json 的池子里抽(同一个种子 → 同一个 M、同一副牌;交换阵营只换决策者)。LEVEL=n 把两队级数都钉成 n。
 * OPENRB=off|redeal|scramble 造反规则(默认 scramble)。不设 OPEN 则下面全部不执行,输出与改动前逐字相同。 */
const OPEN_REAL=process.env.OPEN==='real';
let OPENM=null; const DECS=new Map();
if(OPEN_REAL) OPENM=require('../ai3/opening.js');
/* PBURY=<目录> / PBID=<目录>(只在 OPEN=real 下有意义,只换新版这一方):扣底 / 亮主由 ai3 的模仿网络决定(argmax),另一件仍是引擎;造反仍是引擎。
 * 亮主网络只替换 aiDeclDecide 的「裸判断」,骰子仍由环境掷(ai3/open-net.js)。不设则下面全部不执行,输出与改动前逐字相同。 */
let NETDEC=null;
if(OPEN_REAL&&(process.env.PBURY||process.env.PBID)) NETDEC=require('../ai3/open-net.js').netDeciders(NEW,{buryDir:process.env.PBURY,bidDir:process.env.PBID});
const decOf=b=>{ if(NETDEC&&b===NEW) return NETDEC; let d=DECS.get(b); if(!d){ d=OPENM.engineDecider(b,'ui'); DECS.set(b,d); } return d; };

function playRound(seed, aiOf){
  let hands,trump,declSeat,curDecl,buried,rand,declLog=null;
  if(OPEN_REAL){
    const M=OPENM.sampleMatch(E.rng(seed*31+7));
    if(process.env.LEVEL) M.levels=[+process.env.LEVEL,+process.env.LEVEL];
    const op=OPENM.run(E,seed,M,{deciders:s=>decOf(aiOf(s)),fullRebel:process.env.OPENRB||'scramble'});
    ({hands,trump,declSeat,curDecl,buried,rand}=op); declLog=op.declLog;
    if(EGS) PINS=require('../ai3/eg-search.js').pinsOf({declLog,trump,declSeat,levels:M.levels,dealerKnown:op.dealerKnown});
  }else{
  const {first}=E.cutForFirst(seed);
  const dl=E.dealRound(seed,first); hands=dl.hands; const kitty=dl.kitty;
  let best=null; declSeat=-1;
  for(let s=0;s<4;s++){
    const o=E.declOptions(hands[s],E.RULES.levelStart)[0];
    if(o&&(!best||o.strength>best.strength)){best=o;declSeat=s;}
  }
  rand=E.rng(seed^0x9e3779b9);
  if(!best){trump={suit:null,rank:E.RULES.levelStart};declSeat=first;}
  else{
    trump={suit:best.suit,rank:E.RULES.levelStart};
    for(let s=0;s<4;s++){
      if(s!==declSeat&&E.jokerPairOf(hands[s])&&rand()<0.3){
        trump={suit:null,rank:E.RULES.levelStart};declSeat=s;break;}
    }
  }
  // 亮主信息也进 view(裁判和界面都给;egDeclKnown 靠它把亮主者的级牌钉在他手里)
  curDecl=!best?null:{seat:declSeat,suit:trump.suit,
    strength:trump.suit?best.strength:(E.jokerPairOf(hands[declSeat])||{strength:3}).strength};
  if(EGS) PINS=require('../ai3/eg-search.js').pinsOf({declLog:curDecl?[curDecl]:[],trump,declSeat,levels:[E.RULES.levelStart,E.RULES.levelStart],dealerKnown:true});
  hands[declSeat].push(...kitty);
  buried=aiOf(declSeat).aiDiscard(hands[declSeat],trump);
  buried.forEach(c=>E.removeCard(hands[declSeat],c));
  }
  const declTeam=declSeat%2, history=[];
  if(NETP) KERN.reset(KST,hands.map(h=>h.map(c=>c.id%54)),buried.map(c=>c.id%54),trump.suit?'SHDC'.indexOf(trump.suit):4,trump.rank,declSeat);
  let leader=declSeat, defPoints=0, lastWinner=declSeat, lastLeadSize=1, tricks=0;
  while(hands.some(h=>h.length)){
    const plays=[];
    for(let i=0;i<4;i++){
      const seat=(leader+i)%4;
      const view={seat,hand:hands[seat],trump,declSeat,history:[...history,...plays],
                  buriedKnown:seat===declSeat?buried:[],curDecl};
      if(declLog){ view.decl=curDecl; view.declLog=declLog; }     // 界面的 viewFor 另带这两个(OPEN=real 才给)
      let cards;
      const useNet=NETP&&aiOf(seat)===NEW&&!(EARLY&&hands[seat].length<=EARLY);
      if(i===0){
        if(useNet){ cards=netCards(seat,hands); NNET++; } else cards=aiOf(seat).aiChooseLead(view).cards;
        if(useNet&&AGREE&&NETP.lastN>=2){ const k=(hands[seat].length>12?'前半':'后半')+'·领出'; const a=AGREE[k]||(AGREE[k]=[0,0]);
          a[1]++; if(tkey(aiOf(seat).aiChooseLead(view).cards)===tkey(cards)) a[0]++; }
        const chk=E.checkThrow(hands,seat,cards,trump);
        if(!chk.ok) cards=chk.forced;
      }else{
        const lead=E.classify(plays[0].cards,trump);
        if(useNet){ cards=netCards(seat,hands); NNET++; } else cards=aiOf(seat).aiChooseFollow(view,plays).cards;
        if(useNet&&AGREE&&NETP.lastN>=2){ const k=(hands[seat].length>12?'前半':'后半')+'·跟牌'; const a=AGREE[k]||(AGREE[k]=[0,0]);
          a[1]++; if(tkey(aiOf(seat).aiChooseFollow(view,plays).cards)===tkey(cards)) a[0]++; }
        if(!E.isLegalFollow(hands[seat],lead,cards,trump))
          cards=E.genFollow(hands[seat],lead,trump,rand);
      }
      if(NETP) kSync(cards,i===0);
      cards.forEach(c=>E.removeCard(hands[seat],c));
      plays.push({seat,cards});
    }
    history.push(...plays);
    lastLeadSize=plays[0].cards.length;
    const res=E.resolveTrick(plays,trump);
    leader=res.winner; lastWinner=res.winner; tricks++;
    if(res.winner%2!==declTeam) defPoints+=res.points;
    if(tricks>60) break;
  }
  const sc=E.scoreRound({defPoints,kitty:buried,
    defWonLastTrick:lastWinner%2!==declTeam,lastLeadSize});
  return {...sc, declTeam, defWonLast:lastWinner%2!==declTeam};
}

const N=+process.argv[4]||800;
const S0=+(process.env.SEED0||0);          // 种子偏移:分批跑互不重叠的样本,好做多批合并
let diff=0, n=0, sq=0, lostNew=0, lostOld=0, nNew=0, nOld=0, held=0, nDecl=0;
const paired=[];                            // 每个种子一个 D=(d₀+d₁)/2
/* 级数口径(v0.7.19 加)—— **这才是游戏真正的目标函数**。
 *
 * 在这之前 ai-h2h 只报净胜分。可打级赛真正在意的是「升不升、跳不跳、会不会被跳」:
 *   · 闲家赢下来(上台)本身记 1 级,再按 scoreRound 的台阶加;
 *   · 庄家守住:total<40 升 2 级,total===0 升 3 级(剃光),否则 1 级。
 * 也就是说 40 分和 79 分在级数上**完全一样**,而 79 和 80 差一整级还外加上台 ——
 * 分数口径把这两种情形看成「差 39 分」和「差 1 分」,正好反了。
 *
 * 后果:**过去所有「打平」的结论都是在分数口径下做的。** 一个改动完全可能
 * 分数打平、级数不平(cf-line 那条就是分数亏、级数赚)。所以两个口径都要报。 */
const pairedLv=[];
let jumpNew=0, jumpOld=0;                   // 本局升 ≥2 级(跳级)的次数
/* 这一副里「新版这一队」净升几级 − 「旧版那一队」净升几级 */
function netLv(r, team){
  const defUp=r.defendersWin?1+(r.defenderLevelsUp||0):0;   // 闲家赢:上台记 1,再加台阶
  const decUp=r.defendersWin?0:(r.declarerLevelsUp||0);
  const iAmDecl=team===r.declTeam;
  return {mine:iAmDecl?decUp:defUp, theirs:iAmDecl?defUp:decUp};
}
for(let s=S0+1;s<=S0+N;s++){
  const d2=[], d2lv=[];
  for(const newTeam of [0,1]){
    const aiOf=seat=>seat%2===newTeam?NEW:OLD;
    let r; try{ r=playRound(s,aiOf); }catch(e){ continue; }
    // 新版这一队本局拿到多少分:闲家拿 total,庄家方拿 200−total
    const newPts = (r.declTeam===newTeam) ? 200-r.total : r.total;
    const oldPts = 200-newPts;
    const d=newPts-oldPts;
    diff+=d; sq+=d*d; n++; d2.push(d);
    const lv=netLv(r,newTeam);
    d2lv.push(lv.mine-lv.theirs);
    if(lv.mine>=2) jumpNew++;
    if(lv.theirs>=2) jumpOld++;
    nDecl++; if(!r.defendersWin) held++;
    if(r.declTeam===newTeam){ nNew++; if(r.defWonLast) lostNew++; }
    else { nOld++; if(r.defWonLast) lostOld++; }
  }
  // 只有两副都跑完才配得成对;半副废掉的种子进不了配对口径(但仍留在逐副口径里)
  if(d2.length===2) paired.push((d2[0]+d2[1])/2);
  if(d2lv.length===2) pairedLv.push((d2lv[0]+d2lv[1])/2);
  /* DUMP=<文件>:每个种子一行 {s,d,lv}(新版视角,两副),给两次运行做逐种子配对(ai3/rl/h2h-diff.js)。不设则不写。 */
  if(process.env.DUMP) require('fs').appendFileSync(process.env.DUMP,JSON.stringify({s,d:d2,lv:d2lv})+'\n');
}
const mean=diff/n, sd=Math.sqrt(sq/n-mean*mean), se=sd/Math.sqrt(n);
const P=paired.length;
const mP=paired.reduce((a,x)=>a+x,0)/P;
const sdP=Math.sqrt(paired.reduce((a,x)=>a+(x-mP)*(x-mP),0)/P);
const seP=sdP/Math.sqrt(P);
const nzArr=paired.filter(x=>x!==0);        // 两版行为真的不同的种子 —— 真实样本量
const nz=nzArr.length;
// 符号检验:每副净分差是重尾的,t 检验因此偏保守(见 docs/notes/measurement.md 清单第 10 条)。
// 配对之后每个种子就是一个独立读数,可以直接数正负号,不必再等「多批合并」。
const pos=nzArr.filter(x=>x>0).length;
const z=nz?(Math.abs(pos-nz/2)-0.5)/Math.sqrt(nz/4):0;         // 连续性修正
const pSign=nz?2*(1-(x=>{                                       // 标准正态尾概率(Abramowitz-Stegun 7.1.26)
  const t=1/(1+0.2316419*x), d=Math.exp(-x*x/2)/Math.sqrt(2*Math.PI);
  return 1-d*t*(0.319381530+t*(-0.356563782+t*(1.781477937+t*(-1.821255978+t*1.330274429))));
})(z)):1;
console.log(`同桌配对对照 ${n} 副(${N} 种子 × 交换阵营${S0?`,自 ${S0+1} 起`:''})`);
console.log(`  新版 ${process.argv[2]||'80fen-test.html'}   旧版 ${process.argv[3]||'index.html'}`);
console.log(`  新版净胜 ${(mP/2).toFixed(2)} 分/局  (SE ${(seP/2).toFixed(2)}, t=${seP?(mP/seP).toFixed(2):'—'})  [配对口径]`);
console.log(`    逐副口径(旧)     SE ${(se/2).toFixed(2)}, t=${(mean/se).toFixed(2)}  ` +
            `—— 把同一副牌的两半当独立样本,SE 高估 ${seP?(se/seP).toFixed(1):'∞'} 倍`);
console.log(`    两版行为不同的种子 ${nz}/${P}(${(100*nz/P).toFixed(1)}%)—— 其余种子 D 恒为 0,不贡献信息`);
console.log(`    其中新版更好 ${pos}/${nz}(${(100*pos/(nz||1)).toFixed(1)}%),符号检验双尾 p=${pSign<1e-4?pSign.toExponential(1):pSign.toFixed(4)}`);
/* ---- 级数口径 ---- */
const PL=pairedLv.length;
const mL=pairedLv.reduce((a,x)=>a+x,0)/PL;
const sdL=Math.sqrt(pairedLv.reduce((a,x)=>a+(x-mL)*(x-mL),0)/PL);
const seL=sdL/Math.sqrt(PL);
const nzL=pairedLv.filter(x=>x!==0), posL=nzL.filter(x=>x>0).length;
const zL=nzL.length?(Math.abs(posL-nzL.length/2)-0.5)/Math.sqrt(nzL.length/4):0;
const pL=nzL.length?2*(1-(x=>{const t=1/(1+0.2316419*x),d=Math.exp(-x*x/2)/Math.sqrt(2*Math.PI);
  return 1-d*t*(0.319381530+t*(-0.356563782+t*(1.781477937+t*(-1.821255978+t*1.330274429))));})(zL)):1;
console.log(`  新版净升 ${(mL/2)>=0?'+':''}${(mL/2).toFixed(3)} 级/局  (SE ${(seL/2).toFixed(3)}, t=${seL?(mL/seL).toFixed(2):'—'})  [配对口径]`
  +`  ← **游戏真正的目标函数**`);
console.log(`    级数上两版不同的种子 ${nzL.length}/${PL}(${(100*nzL.length/PL).toFixed(1)}%),`
  +`其中新版更好 ${posL}/${nzL.length},符号检验双尾 p=${pL<1e-4?pL.toExponential(1):pL.toFixed(4)}`);
console.log(`    跳级(本局升 ≥2 级)  新版 ${jumpNew} 次 / 旧版 ${jumpOld} 次  —— 差 ${jumpNew-jumpOld>=0?'+':''}${jumpNew-jumpOld}`);
console.log(`  新版坐庄丢掉最后一墩 ${(100*lostNew/nNew).toFixed(1)}%  (${lostNew}/${nNew})`);
console.log(`  旧版坐庄丢掉最后一墩 ${(100*lostOld/nOld).toFixed(1)}%  (${lostOld}/${nOld})`);
console.log(`  庄家守住 ${(100*held/nDecl).toFixed(1)}%  (${held}/${nDecl})—— 两边合计,LEVEL 分级对照时看它`);
if(NETDEC) console.log(`  [PBURY/PBID] 亮主网络前向 ${NETDEC.stat.bidNet} 次(被问 ${NETDEC.stat.bid} 次),扣底网络 ${NETDEC.stat.bury} 次,回退引擎 ${NETDEC.stat.fallback} 次`);
if(NETP){
  console.log(`  [PNET] 网络接管 ${NNET} 手(领出 ${NETP.stat.lead} / 跟牌 ${NETP.stat.follow},降级或超 cap ${NETP.stat.over}),内核同步不符 ${NSYNC}`);
  if(EGS){ const t=EGS.stat; console.log(`  [EG] 收官搜索 档 ${EGS.mode}:搜 ${t.n} 步,改判 ${t.chg}(${(100*t.chg/Math.max(1,t.n)).toFixed(1)}%),平均 ${(t.ms/Math.max(1,t.n)).toFixed(0)} ms/步,跳过 ${t.skip},钉牌退回 ${EGS.PS.WS.usedPins?0:'≥1'}、没对子退回 ${EGS.PS.WS.npFail}`); }
  if(AGREE) console.log('  [PNET] 与引擎选择的一致率(候选≥2 的决策):'+Object.keys(AGREE).sort().map(k=>`${k} ${(100*AGREE[k][0]/AGREE[k][1]).toFixed(1)}%(${AGREE[k][1]})`).join('  '));
}
