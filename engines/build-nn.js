/* 把 ai3 策略网络打成测试版能「按需加载」的引擎模块(设置 →「AI 引擎版本」里选)。
 *
 *   node engines/build-nn.js [netDir=ai3/out/net-rl1] [name=nn-rl1]            单网络(只出牌)
 *   node engines/build-nn.js ai3/out/rl4p/ckpt/c0807 nn-rl3                      三件套:netDir 下有 play / bid / bury 三个子目录(meta.json 在 netDir 顶层)
 *                                                                                 出牌网络 manifest 带 prior:1 时(eP 权重在 weights.f32 里)也能用:ai3/prior.js 一起打包,浏览器里算先验与 Node 同一份代码
 *
 * 生成两个文件(都由本脚本产出,不要手改):
 *   engines/<name>.js    IIFE:内核 / 特征 / 网络 / 策略 / view-state 五个 CommonJS 模块经一个极小的 require 垫片打进来,
 *                        内嵌 manifest + meta,外加适配层(见下)。
 *   engines/<name>.f32   权重原样拷贝(float32,单网络 ~10 MB)。不内嵌进 js:内嵌要么 base64 膨胀 1/3,要么拖慢解析;
 *                        单独 fetch 还能被浏览器按 URL 缓存。三件套模式下是 play / bid / bury 三份权重按这个顺序首尾相接成一个文件,
 *                        js 里内嵌三份 manifest + 字节偏移,加载时校验总长。
 *
 * 适配层:
 *   · 脚本一执行就同步登记 window.__ENGINE_WAIT[name] = 一个 Promise(fetch 权重 → 校验长度 → 建网络 → 注册 window.__ENGINES[name]),
 *     页面的 loadEngine 在 script.onload 里等它,免得「脚本加载完了、权重还没到」被当成加载成功。
 *   · 单网络:只接管领出 / 跟牌;亮主 / 埋底(aiDeclDecide / scoreDeclOption / aiDiscard)和 AIP 都转给 window.__CUR_ENGINE(页面内置的现引擎)。
 *   · 三件套:再多两个入口 —— declPre(ctx)(亮主网络,照 ai3/open-net.js,页面照 ai3/opening.js applyDice 掷骰子)和 aiDiscard(扣底网络);
 *     aiDeclDecide / scoreDeclOption / AIP 仍转给现引擎。任何异常都记账并交还现引擎。
 *   · 每次决策从 view 重建内核状态(别家手牌补填,网络特征不读它们),重建不了或抛异常 → 记账并交还现引擎,牌桌不会卡住。
 *   · 领出 / 跟牌的结果除了 cards 还带同一次前向的 softmax(温度 1,与 RL 采样同口径,只是多读几个数、选牌不变):
 *     p(选中那手的概率)、n(候选数)、top(前 4 手 [{cards,p}],选中的在最前)、probOf(cards)(任意一手的概率;不在候选里 → null)。
 *   · coachEval(view, plays)(v0.8.4,教练用):在「你」的座位上问网络会出哪手,结果同上;单独一份策略对象和内核状态,
 *     不动牌桌决策的随机数、不记 stat.lead / follow / fallback(另记 stat.coach / coachSkip / coachMs);重建不了或异常返回 null。
 *   · 收官搜索(v0.8.8,三件套才有):手里 ≤ 8 张(5 档 ≤ 12 张)、候选 > 1 时,网络前 4 个候选在 16 个按公开信息抽的世界上用同一份出牌网络推演到底,
 *     配对差 > 1 个标准误才改判(ai3/eg-search.js,与验收尺子 test/ai-h2h.js PNET …:eg= 同一份代码,随机数按局面定 → 逐手可对账)。
 *     engine.eg = 档位:0 关(= v0.8.7 行为),1 = npkw(底牌按庄家扣法 + 「没对子」),2 = 再按别家出牌似然加权,
 *     3 = bn(猜牌改用读牌网络 ai3/bel-net.js 出的落点概率),4 = bn-T0.8(读牌网络温度 0.8),
 *     5 = bn 且手里 ≤ 12 张就搜(v0.8.10 起默认;读牌 v2 让 9~12 张猜得够准);默认 EG_DEFAULT。
 *   · 读牌网络(三件套 + 能找到权重才有;env BEL=<bel manifest json>,默认 ai3/out/bel2/bel-v2.json(v0.8.10 起;v0.8.9 是 ai3/out/bel/bel-v1.json),BEL=0 不带):权重(v2 ~4 MB)单独放 engines/<name>-bel.f32(取时带 ?n=字节数,换权重不吃旧缓存),
 *     manifest 内嵌在模块里。出牌权重到了引擎就绪,读牌权重在后面不阻塞地 fetch;到了才能用 3~5 档,没到(或 fetch 失败)时选了 3~5 的那一手改按 1 档(stat.egBelMiss++,
 *     失败原因记 stat.belErr,stat.bel = 是否已载入)。Worker 同样要读牌权重:init 消息里带上,晚到则补发 'bel' 消息。
 *     亮主钉牌要 view.declLog(没有就用 view.decl)和 view.levels / view.dealerKnown(没有就只钉与庄家同队的)。教练 coachEval 不搜。
 * 规则仍以页面为准:网络给的牌不合法时牌桌有 checkThrow / isLegalFollow 兜底。 */
'use strict';
const fs=require('fs'), path=require('path');
const ROOT=path.join(__dirname,'..'), AI3=path.join(ROOT,'ai3');
const EG_DEFAULT=+(process.env.EG_DEFAULT||5);   // 收官搜索默认档位(三件套才有;0 = 关 = v0.8.7 行为,1 = v0.8.8,3 = v0.8.9,5 = v0.8.10 起;没打包读牌网络时 3~5 改成 1)
const BEL_SRC=process.env.BEL===undefined?path.join(AI3,'out/bel2/bel-v2.json'):(process.env.BEL==='0'?null:path.resolve(ROOT,process.env.BEL));   // 读牌网络 manifest;null / 不存在 = 不带

/* 三件套模式多出来的适配层(原样塞进生成物)。ES5 写法,不含反引号 / 美元花括号。 */
const TRIPLE_CODE=String.raw`

// ---- 三件套:亮主网络 declPre / 扣底网络 aiDiscard(照 ai3/open-net.js;骰子由页面掷,见 80fen-test.html aiDeclThink)----
var bidPol=null, buryPol=null, hintMargin=false;
var EB={};   // 亮主网络要的引擎函数(bid-hints / bid-policy 用),每次现取页面当前的内置引擎
['canReinforce2','scoreDeclOption','aiDeclDecide','declOptions','jokerPairOf','canOverride'].forEach(function(k){
  EB[k]=function(){ var b=base(); return b[k].apply(b,arguments); };
});
function openFallback(reason){
  stat.openFallback++; stat.openSkips[reason]=(stat.openSkips[reason]||0)+1;
  if(!warned['o:'+reason]){ warned['o:'+reason]=1; console.warn('[nn 引擎] 亮主交还内置引擎:'+reason); }
}
// 此刻真拿得出且压得过的选项,加固项在最前(同 ai3/opening.js mkD.legal)
function mkLegal(D){
  var b=base(), out=[], cur=D.curDecl;
  if(b.canReinforce2(cur,D.seat,D.vis,D.trumpRank,D.rebelHappened)) out.push({suit:cur.suit,strength:2,re:1});
  var c=Array.from(b.declOptions(D.vis,D.trumpRank)), jp=b.jokerPairOf(D.vis); if(jp) c.push(jp);
  for(var i=0;i<c.length;i++) if(b.canOverride(cur,c[i],D.seat)) out.push({suit:c[i].suit,strength:c[i].strength});
  return out;
}
// 内置引擎对这一刻的「裸判断」(同 ai3/opening.js enginePre):亮主网络没就绪 / 出异常时用
function basePre(D){
  var b=base(), re=null;
  if(b.canReinforce2(D.curDecl,D.seat,D.vis,D.trumpRank,D.rebelHappened)){
    var asPair=b.scoreDeclOption(D,{suit:D.curDecl.suit,strength:2}).score;
    var asSingle=b.scoreDeclOption(D,{suit:D.curDecl.suit,strength:1,hasPair:true}).score;
    if(asPair>asSingle) re={suit:D.curDecl.suit,strength:2};
  }
  var d=b.aiDeclDecide(D);
  return {re:re,d:d?{opt:d.opt,margin:d.score-d.threshold,pass:d.pass}:null};
}
// 亮主:返回 {re,d}(还没掷骰子;页面按 ai3/opening.js applyDice 的语义掷)。没有合法选项 → {re:null,d:null}(不前向)
function declPre(ctx){
  var t0=now(); stat.bid++;
  try{
    if(!bidPol) throw new Error('亮主网络未就绪');
    var D=Object.assign({},ctx), legal=mkLegal(D);
    if(!legal.length) return {re:null,d:null};
    stat.bidNet++;
    D.legal=function(){ return legal; };
    var r=bidPol.decide(D,{sample:false}), pre={re:null,d:null};
    if(r.pass){
      if(r.re) pre.re={suit:r.opt.suit,strength:2};
      else pre.d={opt:r.opt,margin:hintMargin&&r.hints?Math.max(0,r.hints.m[r.chosen-1]):r.margin,pass:true};
    }
    return pre;
  }catch(e){
    openFallback('异常:'+(e&&e.message||e));
    return basePre(ctx);
  }finally{ stat.bidMs+=now()-t0; }
}
// 扣底:网络逐张挑 8 张;不是 hand 里 8 张互不相同的牌就交还内置引擎
function aiDiscard(hand,trump,opt){
  var t0=now(); stat.bury++;
  try{
    if(!buryPol) throw new Error('扣底网络未就绪');
    var r=buryPol.choose(hand,trump,null,{sample:false,record:false}), cs=r&&r.cards;
    if(!cs||cs.length!==8) throw new Error('没给出 8 张');
    for(var i=0;i<8;i++){ if(hand.indexOf(cs[i])<0||cs.indexOf(cs[i])!==i) throw new Error('牌不在手里或重复'); }
    return cs;
  }catch(e){
    stat.buryFallback++;
    if(!warned['b']){ warned['b']=1; console.warn('[nn 引擎] 扣底交还内置引擎:'+(e&&e.message||e)); }
    return base().aiDiscard(hand,trump,opt);
  }finally{ stat.buryMs+=now()-t0; }
}

// ---- 收官搜索(v0.8.8,ai3/eg-search.js):decide() 在 netPick 之后调 egHook;st / P / K.pos 仍是刚才那次选牌的 ----
// 不卡界面:页面排 AI 出牌时先调 prepare(view, plays),在 Web Worker 里(同一个文件、同一份出牌网络、同一个随机数种子)算好,
// 定时器到点后页面等它算完再调 aiChoose…,egHook 直接用缓存。Worker 起不来(file:// 等)→ 在 aiChoose… 里同步算。
// prepare 发出去还没回来就被问(页面等超时)→ 这一手不搜,用网络首选(不在主线程上再算一遍)。
var EGS=null, PR=null, egMode=EG_DEFAULT, egObj={}, egCache={}, egKeys=[], bel=null, belAb=null;
var wk=null, wkReady=false, wkSeq=0, wkPend={};
// 3~5 档要读牌网络;没载入(还没到 / 失败 / 没打包)就按 1 档
function egEff(mode){ return mode>=3&&!bel?1:mode; }
// 手里 ≤ 几张才搜(5 档 12 张,其余 8 张;按实际生效的档位)
function egN(mode){ return (EGS&&EGS.NOF&&EGS.NOF[egEff(mode)])||8; }
function egSearch(mode){ mode=egEff(mode); if(!egObj[mode]) egObj[mode]=EGS.create({roll:PR,kodds:KODDS,mode:mode,bel:bel}); return egObj[mode]; }
function egPinsOf(view){
  return EGS.pinsOf({declLog:view.declLog||(view.decl?[view.decl]:[]),trump:view.trump,declSeat:view.declSeat,
    levels:view.levels,dealerKnown:view.dealerKnown});
}
function egKey(view,plays){
  var h=(view.history||[]).concat(plays||[]), a=[egEff(egMode),view.seat,view.declSeat,view.hand.map(VS.typeOf).sort(function(x,y){ return x-y; }).join(',')];
  for(var k=0;k<h.length;k++) a.push(h[k].seat+':'+h[k].cards.map(VS.typeOf).sort(function(x,y){ return x-y; }).join(','));
  return a.join('|');
}
// 主线程 / Worker 共用:从 view 重建、网络选、搜索 → {ts,b,gain,ms} 或 null(不搜)
function egCompute(view,plays,mode){
  var r=VS.rebuildFromView(st,viewNoTrick(view,plays),plays,{rawLead:true});
  if(r.skip) return null;
  var i=P.choose(st), n=P.lastN;
  if(!(n>1)||view.hand.length>egN(mode)) return null;
  return egSearch(mode).pick(st,P,i,n,egPinsOf(view));
}
function egPut(key,ent){ egCache[key]=ent; egKeys.push(key); while(egKeys.length>24) delete egCache[egKeys.shift()]; }
function egHook(view,plays,x){
  if(!egMode||!PR||!(x.n>1)||view.hand.length>egN(egMode)) return x;
  try{
    if(egMode>=3&&!bel) stat.egBelMiss++;
    var key=egKey(view,plays), c=egCache[key], r;
    if(c){
      if(!c.done){ stat.egLate++; return x; }
      if(c.err) throw new Error('Worker:'+c.err);
      r=c.r; if(r) stat.egWorker++;
    }else r=egSearch(egMode).pick(st,P,x.i,x.n,egPinsOf(view));
    if(!r) return x;
    stat.eg++; stat.egMs+=r.ms; if(r.ms>stat.egMaxMs) stat.egMaxMs=r.ms;
    if(r.b===0) return x;
    stat.egChg++;
    var cards=cardsOf(view.hand,r.ts), p=x.probOf(cards), kc=typeKey(r.ts), top=[{cards:cards,p:p}];
    if(p==null) throw new Error('搜索给的牌不在候选里');
    for(var k=0;k<x.top.length&&top.length<4;k++) if(typeKey(x.top[k].cards.map(VS.typeOf))!==kc) top.push(x.top[k]);
    return {cards:cards,p:p,n:x.n,top:top,probOf:x.probOf,i:x.i,eg:1};
  }catch(e){
    stat.egFail++;
    if(!warned['eg']){ warned['eg']=1; console.warn('[nn 引擎] 收官搜索出错,用网络首选:'+(e&&e.message||e)); }
    return x;
  }
}
function slimCards(cs){ return (cs||[]).map(function(c){ return {suit:c.suit,rank:c.rank}; }); }
function slimView(v){
  return {seat:v.seat,declSeat:v.declSeat,trump:{suit:v.trump.suit,rank:v.trump.rank},hand:slimCards(v.hand),
    history:(v.history||[]).map(function(p){ return {seat:p.seat,cards:slimCards(p.cards)}; }),
    buriedKnown:slimCards(v.buriedKnown),decl:v.decl?{seat:v.decl.seat,suit:v.decl.suit,strength:v.decl.strength}:null,
    declLog:v.declLog?v.declLog.map(function(d){ return {seat:d.seat,suit:d.suit,strength:d.strength}; }):null,
    levels:v.levels?v.levels.slice():null,dealerKnown:v.dealerKnown};
}
function wkFail(msg){
  stat.egWorkerErr=String(msg); wk=null; wkReady=false;
  for(var id in wkPend) wkPend[id]({r:null,err:'Worker 停了'});
  wkPend={};
  if(!warned['wk']){ warned['wk']=1; console.warn('[nn 引擎] 收官搜索的 Worker 用不了,改在主线程算:'+msg); }
}
function startWorker(ab){
  if(typeof Worker==='undefined'||!SRC||/^file:/.test(SRC)) return;
  try{
    wk=new Worker(SRC);
    wk.onmessage=function(ev){ var m=ev.data;
      if(m.t==='ready'){ wkReady=true; return; }
      if(m.t==='err'){ wkFail('初始化:'+m.msg); return; }
      if(m.t==='belerr'){ wkFail('读牌网络:'+m.msg); return; }
      if(m.t==='res'){ var f=wkPend[m.id]; if(f){ delete wkPend[m.id]; f(m); } } };
    wk.onerror=function(e){ if(e&&e.preventDefault) e.preventDefault(); wkFail(e&&e.message||'出错'); };
    var cp=ab.slice(TRI.play.off,TRI.play.off+TRI.play.len), bp=belAb?belAb.slice(0):null;
    wk.postMessage({t:'init',ab:cp,bel:bp},bp?[cp,bp]:[cp]);
  }catch(e){ wkFail(e&&e.message||e); }
}
// 页面排 AI 出牌时调:要搜的局面在 Worker 里先算,返回 Promise(算完 resolve);不需要 / 没有 Worker → null
function prepare(view,plays){
  plays=plays||[];
  try{
    if(!egMode||!wk||!wkReady||!view||!view.hand||view.hand.length>egN(egMode)) return null;
    var key=egKey(view,plays), c=egCache[key];
    if(c) return c.done?null:c.pending;
    var id=++wkSeq, ent={done:false};
    ent.pending=new Promise(function(res){ wkPend[id]=function(m){ ent.done=true; ent.r=m.r; ent.err=m.err; ent.pending=null; res(); }; });
    egPut(key,ent);
    wk.postMessage({t:'search',id:id,view:slimView(view),plays:plays.map(function(p){ return {seat:p.seat,cards:slimCards(p.cards)}; }),mode:egEff(egMode)});
    return ent.pending;
  }catch(e){
    if(!warned['prep']){ warned['prep']=1; console.warn('[nn 引擎] prepare 出错:'+(e&&e.message||e)); }
    return null;
  }
}
// 读牌网络:主线程 / Worker 共用的装载;换了网络,按档位缓存的搜索对象作废
function setBel(ab){
  bel=BelNet.load({manifest:BELMAN,f32:ab}); egObj={}; stat.bel=true;
}
// 主线程:出牌权重就绪、引擎注册之后再不阻塞地取读牌权重;失败只记账,3~5 档一直按 1 档
function loadBel(){
  if(!BELMAN) return;
  fetch(new URL(NAME+'-bel.f32?n='+BELBYTES,SRC)).then(function(r){
    if(!r.ok) throw new Error('读牌权重请求失败 '+(r.status||''));
    return r.arrayBuffer();
  }).then(function(ab){
    if(ab.byteLength!==BELBYTES) throw new Error('读牌权重长度 '+ab.byteLength+' ≠ '+BELBYTES);
    belAb=ab; setBel(ab);
    if(wk){ try{ var bp=ab.slice(0); wk.postMessage({t:'bel',ab:bp},[bp]); }catch(e){ wkFail(e&&e.message||e); } }
  }).catch(function(e){
    stat.belErr=String(e&&e.message||e);
    if(!warned['bel']){ warned['bel']=1; console.warn('[nn 引擎] 读牌网络没载入,3~5 档按 1 档:'+stat.belErr); }
  });
}
// Worker 里:收权重、建网络,按请求算
function workerMain(){
  self.onmessage=function(ev){
    var m=ev.data;
    if(m.t==='init'){
      try{
        P=new NetPolicy(new Net(MAN,new Float32Array(m.ab)),K.makeRng(1));
        EGS=__req('eg-search'); PR=new NetPolicy(P.net,K.makeRng(1));
        if(m.bel) setBel(m.bel);
        self.postMessage({t:'ready'});
      }catch(e){ self.postMessage({t:'err',msg:String(e&&e.message||e)}); }
      return;
    }
    if(m.t==='bel'){
      try{ setBel(m.ab); }catch(e){ self.postMessage({t:'belerr',msg:String(e&&e.message||e)}); }
      return;
    }
    if(m.t==='search'){
      var r=null, err=null;
      try{ r=egCompute(m.view,m.plays,m.mode); }catch(e){ err=String(e&&e.message||e); }
      self.postMessage({t:'res',id:m.id,r:r,err:err});
    }
  };
}`;
const LOAD3=String.raw`  if(ab.byteLength!==TRI.total) throw new Error('权重长度 '+ab.byteLength+' ≠ '+TRI.total);
  P=new NetPolicy(new Net(MAN,new Float32Array(ab,TRI.play.off,TRI.play.len>>2)),K.makeRng(1));
  stat.policy=P.stat; PC=new NetPolicy(P.net,K.makeRng(1));
  hintMargin=TRI.bid.man.marginSrc==='hints';
  bidPol=new BidPolicy(new CandNet(TRI.bid.man,new Float32Array(ab,TRI.bid.off,TRI.bid.len>>2)),K.makeRng(1),EB);
  EGS=__req('eg-search'); PR=new NetPolicy(P.net,K.makeRng(1));
  startWorker(ab);
  buryPol=new BuryPolicy(new CandNet(TRI.bury.man,new Float32Array(ab,TRI.bury.off,TRI.bury.len>>2)),K.makeRng(1));
`;

function readNet(d){
  const man=JSON.parse(fs.readFileSync(path.join(d,'manifest.json'),'utf8'));
  const w=fs.readFileSync(path.join(d,'weights.f32'));
  const want=4*man.tensors.reduce((a,t)=>a+t.n,0);
  if(w.length!==want) throw new Error(`${d}/weights.f32 长度 ${w.length} ≠ manifest 要的 ${want}`);
  return {man,w};
}
function build(netDir,name){
  const triple0=['play','bid','bury'].every(k=>fs.existsSync(path.join(path.resolve(ROOT,netDir),k,'manifest.json')));
  let BEL=null;   // {man,f32:Buffer} 或 null
  if(triple0&&BEL_SRC&&fs.existsSync(BEL_SRC)){
    const man=JSON.parse(fs.readFileSync(BEL_SRC,'utf8')), f32=fs.readFileSync(path.join(path.dirname(BEL_SRC),man.f32));
    const want=4*Math.max(...man.layers.map(l=>l.b+l.out));
    if(f32.length!==want) throw new Error(`${BEL_SRC} 的权重长度 ${f32.length} ≠ manifest 要的 ${want}`);
    BEL={man,f32};
  }
  const dir=path.resolve(ROOT,netDir);
  const triple=['play','bid','bury'].every(k=>fs.existsSync(path.join(dir,k,'manifest.json')));
  const meta=JSON.parse(fs.readFileSync(path.join(dir,'meta.json'),'utf8'));
  let man,w,TRI=null;
  if(triple){
    const parts={}; for(const k of ['play','bid','bury']) parts[k]=readNet(path.join(dir,k));
    if(parts.bid.man.kind!=='bid'||parts.bury.man.kind!=='bury') throw new Error('bid / bury 的 manifest.kind 不对');
    man=parts.play.man; w=Buffer.concat(['play','bid','bury'].map(k=>parts[k].w));
    let off=0; TRI={};
    for(const k of ['play','bid','bury']){ TRI[k]={man:parts[k].man,off,len:parts[k].w.length}; off+=parts[k].w.length; }
    TRI.total=off;
  }else{
    ({man,w}=readNet(dir));
  }
  const mods=['kernel','feat','prior','net','policy','view-state'].concat(triple?['cand-net','bid-feat','bid-hints','bid-policy','bury-feat','bury-policy','eg-worlds','eg-lik','eg-pimc','eg-search']:[]).concat(BEL?['bel-feat','bel-net']:[]).map(m=>{
    const src=fs.readFileSync(path.join(AI3,m+'.js'),'utf8');
    return `__defs[${JSON.stringify(m)}]=function(module,exports,require){\n${src}\n};`;
  }).join('\n');
  const N=JSON.stringify(name);
  const LOAD1=`  var want=0; MAN.tensors.forEach(function(t){ want+=4*t.n; });
  if(ab.byteLength!==want) throw new Error('权重长度 '+ab.byteLength+' ≠ '+want);
  P=new NetPolicy(new Net(MAN,new Float32Array(ab)),K.makeRng(1));
  stat.policy=P.stat; PC=new NetPolicy(P.net,K.makeRng(1));
`;
  const T3=triple;   // 三件套才有的几段(单网络模式下全是空串)
  const hdr3=T3?`(出牌 + 亮主 + 扣底三个网络,${(TRI.total/1048576).toFixed(1)} MB)`:'';
  const req3=T3?`\nvar CandNet=__req('cand-net'), BidPolicy=__req('bid-policy'), BuryPolicy=__req('bury-policy');`+(BEL?`\nvar BelNet=__req('bel-net');`:''):'';
  const kodds=T3?JSON.parse(fs.readFileSync(path.join(AI3,'kitty-odds.json'),'utf8')).odds:null;
  const man3=T3?`\nvar EG_DEFAULT=${EG_DEFAULT>=3&&!BEL?1:EG_DEFAULT}, KODDS=${JSON.stringify(kodds)};\nvar TRI=${JSON.stringify({play:{off:TRI.play.off,len:TRI.play.len},bid:{man:TRI.bid.man,off:TRI.bid.off,len:TRI.bid.len},bury:{man:TRI.bury.man,off:TRI.bury.off,len:TRI.bury.len},total:TRI.total})};\nvar BELMAN=${BEL?JSON.stringify(BEL.man):'null'}, BELBYTES=${BEL?BEL.f32.length:0};`:'';
  const stat3=T3?`,bid:0,bidNet:0,bidMs:0,bury:0,buryMs:0,buryFallback:0,openFallback:0,openSkips:{},eg:0,egChg:0,egMs:0,egMaxMs:0,egFail:0,egWorker:0,egLate:0,egWorkerErr:null,bel:false,belErr:null,egBelMiss:0`:'';
  const out=`/* 80分 策略网络引擎 ${name}(权重 ${path.relative(ROOT,dir)},迭代 ${meta.iter},自对弈 ${meta.games} 局)${hdr3}。
 * 由 engines/build-nn.js 生成,不要手改。权重在同目录 ${name}.f32,首次加载约 ${(w.length/1048576).toFixed(0)} MB。${BEL?`收官搜索的读牌网络权重在 ${name}-bel.f32(约 ${(BEL.f32.length/1048576).toFixed(0)} MB)。`:''} */
(function(){
'use strict';
// ---- 极小的 CommonJS 垫片:ai3 下的模块原样打进来;fs / path 只有 Net.load 用,浏览器里不走它 ----
var __defs={}, __mods={};
function __req(n){
  n=String(n).replace(/^\\.\\//,'').replace(/\\.js$/,'');
  if(n==='fs'||n==='path') return {};
  var m=__mods[n]; if(m) return m.exports;
  if(!__defs[n]) throw new Error('nn 引擎:缺模块 '+n);
  m=__mods[n]={exports:{}}; __defs[n](m,m.exports,__req); return m.exports;
}
${mods}
var K=__req('kernel'), Net=__req('net'), NetPolicy=__req('policy'), VS=__req('view-state');${req3}

// ---- 适配层 ----
var NAME=${N};
var MAN=${JSON.stringify(man)};
var META=${JSON.stringify(meta)};${man3}
var IN_WORKER=typeof document==='undefined'&&typeof importScripts==='function';   // 收官搜索的 Worker 也加载这个文件
var SRC=IN_WORKER?null:(document.currentScript&&document.currentScript.src);   // 必须同步取:异步回调里 currentScript 已是 null
var st=K.newState(), P=null, warned={};
var stat={lead:0,follow:0,fallback:0,skips:{},ms:0,policy:null,meta:META,coach:0,coachSkip:0,coachMs:0${stat3}};
function now(){ return typeof performance!=='undefined'?performance.now():Date.now(); }
function base(){ var b=window.__CUR_ENGINE; if(!b) throw new Error('nn 引擎:页面没有设置 window.__CUR_ENGINE'); return b; }
function fallback(reason){
  stat.fallback++; stat.skips[reason]=(stat.skips[reason]||0)+1;
  if(!warned[reason]){ warned[reason]=1; console.warn('[nn 引擎] 交还内置引擎:'+reason); }
}
// 牌种 → hand 里的牌对象(按花色 / 点数配,同一个对象不会给两次)
function cardsOf(hand,ts){
  var used=[], out=[];
  for(var k=0;k<ts.length;k++){
    var t=ts[k], c=null;
    for(var j=0;j<hand.length;j++) if(used.indexOf(j)<0&&VS.typeOf(hand[j])===t){ used.push(j); c=hand[j]; break; }
    if(!c) throw new Error('选出的牌手里没有');
    out.push(c);
  }
  return out;
}
function typeKey(ts){ return ts.slice().sort(function(a,b){ return a-b; }).join(','); }
// 网络在内核状态 s 上选一手(pol.choose,选牌与原来逐字同一条路),外加同一次前向的 softmax(温度 1,与 RL 采样同口径)。
// 返回 {cards, p, n, top:[{cards,p}](前 4,选中的在最前), probOf(cards) → p 或 null(不在候选里)}。只有一个候选时网络不前向,p = 1。
function netPick(pol,s,hand){
  var i=pol.choose(s), n=pol.lastN, p0=K.pos[i], L=pol.buf[p0];
  if(!(L>=1)) throw new Error('网络没给出候选');
  var chosen=[]; for(var k=0;k<L;k++) chosen.push(pol.buf[p0+1+k]);
  var cards=cardsOf(hand,chosen);
  if(!(n>1)) return {cards:cards,p:1,n:1,i:i,top:[{cards:cards,p:1}],probOf:function(cs){ return typeKey(cs.map(VS.typeOf))===typeKey(chosen)?1:null; }};
  // 快照:候选的牌种(之后别的决策会覆盖 pol.buf / K.pos)和概率
  var ts=[], pr=new Float64Array(n), m=-Infinity, z=0;
  for(k=0;k<n;k++){ var q=K.pos[k], t=[]; for(var j=0;j<pol.buf[q];j++) t.push(pol.buf[q+1+j]); ts.push(t); if(pol.sc[k]>m) m=pol.sc[k]; }
  for(k=0;k<n;k++){ pr[k]=Math.exp(pol.sc[k]-m); z+=pr[k]; }
  for(k=0;k<n;k++) pr[k]/=z;
  var top=[{cards:cards,p:pr[i]}], taken=[i];
  while(top.length<4&&taken.length<n){
    var b=-1; for(k=0;k<n;k++) if(taken.indexOf(k)<0&&(b<0||pr[k]>pr[b])) b=k;
    taken.push(b);
    try{ top.push({cards:cardsOf(hand,ts[b]),p:pr[b]}); }catch(e){}
  }
  var map=null;
  function probOf(cs){
    if(!map){ map={}; for(var k=0;k<n;k++){ var kk=typeKey(ts[k]); map[kk]=(map[kk]||0)+pr[k]; } }
    var v=map[typeKey(cs.map(VS.typeOf))]; return v===undefined?null:v;
  }
  return {cards:cards,p:pr[i],n:n,i:i,top:top,probOf:probOf};
}
// 页面的 viewFor 把本墩已出的牌也放进了 history(同时又单独传 plays);rebuildFromView 要的是「不含本墩」的历史,
// 否则本墩会被重放两遍。完整墩数的 history 长度是 4 的倍数,所以长度 % 4 === plays 张数就说明含本墩,剥掉。
function viewNoTrick(view,plays){
  var h=view.history||[], n=plays.length;
  if(n>0&&n<4&&h.length>=n&&h.length%4===n){
    var v={}; for(var k in view) v[k]=view[k]; v.history=h.slice(0,h.length-n); return v;
  }
  return view;
}
function decide(view,plays,isLead,fb){
  var t0=now();
  try{
    var r=VS.rebuildFromView(st,viewNoTrick(view,plays),plays,{rawLead:true});
    if(r.skip){ fallback(r.skip); return fb(); }
    var x=netPick(P,st,view.hand);${T3?'\n    x=egHook(view,plays,x);':''}
    if(isLead) stat.lead++; else stat.follow++;
    return {cards:x.cards,reason:x.eg?'策略网络 + 收官搜索':'策略网络',p:x.p,n:x.n,top:x.top,probOf:x.probOf};
  }catch(e){
    fallback('异常:'+(e&&e.message||e)); return fb();
  }finally{ stat.ms+=now()-t0; }
}
function aiChooseLead(view){ return decide(view,[],true,function(){ return base().aiChooseLead(view); }); }
function aiChooseFollow(view,plays){ return decide(view,plays,false,function(){ return base().aiChooseFollow(view,plays); }); }
// 教练用(80fen-test.html 的 COACH_NET):在「你」的座位上问网络会出哪手、各手的概率(结果同 netPick)。
// 单独一份策略对象和内核状态:不动牌桌决策的随机数(候选超 cap 时才用到)、不记 stat.lead / follow / fallback。
// 重建不了或异常 → null(页面退回内置引擎的教练),不交还引擎。
var stC=K.newState(), PC=null;
function coachEval(view,plays){
  var t0=now(); plays=plays||[];
  try{
    if(!PC) return null;
    var r=VS.rebuildFromView(stC,viewNoTrick(view,plays),plays,{rawLead:true});
    if(r.skip){ stat.coachSkip++; return null; }
    var x=netPick(PC,stC,view.hand);
    stat.coach++;
    return x;
  }catch(e){
    stat.coachSkip++;
    if(!warned['coach']){ warned['coach']=1; console.warn('[nn 引擎] 教练评估失败:'+(e&&e.message||e)); }
    return null;
  }finally{ stat.coachMs+=now()-t0; }
}${T3?TRIPLE_CODE:''}

var engine={ver:NAME,aiChooseLead:aiChooseLead,aiChooseFollow:aiChooseFollow,coachEval:coachEval,
  aiDeclDecide:function(){ var b=base(); return b.aiDeclDecide.apply(b,arguments); },
  scoreDeclOption:function(){ var b=base(); return b.scoreDeclOption.apply(b,arguments); },
  aiDiscard:${T3?'aiDiscard':"function(){ var b=base(); return b.aiDiscard.apply(b,arguments); }"},${T3?'\n  declPre:declPre,\n  get eg(){ return egMode; }, set eg(v){ v=+v; egMode=v>=0&&v<=5?v|0:0; },\n  prepare:prepare,':''}
  get AIP(){ return base().AIP; },
  stat:stat};

if(IN_WORKER){ ${T3?'workerMain(); ':''}return; }
var waits=(window.__ENGINE_WAIT=window.__ENGINE_WAIT||{});
var pr=waits[NAME]=fetch(new URL(NAME+'.f32',SRC)).then(function(r){
  if(!r.ok) throw new Error('权重请求失败 '+(r.status||''));
  return r.arrayBuffer();
}).then(function(ab){
${T3?LOAD3:LOAD1}  (window.__ENGINES=window.__ENGINES||{})[NAME]=engine;${T3?'\n  loadBel();':''}
});
pr.catch(function(){});   // 页面那边会处理失败;这里挂一个空处理,免得没人接时报 unhandledrejection
})();
`;
  fs.writeFileSync(path.join(__dirname,name+'.js'),out);
  fs.writeFileSync(path.join(__dirname,name+'.f32'),w);
  if(BEL) fs.writeFileSync(path.join(__dirname,name+'-bel.f32'),BEL.f32);
  console.log(`engines/${name}.js  ${(out.length/1024).toFixed(0)} KB   engines/${name}.f32  ${(w.length/1048576).toFixed(1)} MB  ← ${path.relative(ROOT,dir)} (iter ${meta.iter}, ${meta.games} 局)${BEL?`;  engines/${name}-bel.f32  ${(BEL.f32.length/1048576).toFixed(1)} MB(读牌网络)`:''}`);
}
if(require.main===module) build(process.argv[2]||'ai3/out/net-rl1',process.argv[3]||'nn-rl1');
module.exports={build};
