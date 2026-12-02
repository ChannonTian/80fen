/* 把 ai3 策略网络打成测试版能「按需加载」的引擎模块(设置 →「AI 引擎版本」里选)。
 *
 *   node engines/build-nn.js [netDir=ai3/out/net-rl1] [name=nn-rl1]
 *
 * 生成两个文件(都由本脚本产出,不要手改):
 *   engines/<name>.js    IIFE:内核 / 特征 / 网络 / 策略 / view-state 五个 CommonJS 模块经一个极小的 require 垫片打进来,
 *                        内嵌 manifest + meta,外加适配层(见下)。
 *   engines/<name>.f32   权重原样拷贝(float32,~10 MB)。不内嵌进 js:内嵌要么 base64 膨胀 1/3,要么拖慢解析;
 *                        单独 fetch 还能被浏览器按 URL 缓存。
 *
 * 适配层:
 *   · 脚本一执行就同步登记 window.__ENGINE_WAIT[name] = 一个 Promise(fetch 权重 → 校验长度 → 建网络 → 注册 window.__ENGINES[name]),
 *     页面的 loadEngine 在 script.onload 里等它,免得「脚本加载完了、权重还没到」被当成加载成功。
 *   · 只接管领出 / 跟牌;亮主 / 埋底(aiDeclDecide / scoreDeclOption / aiDiscard)和 AIP 都转给 window.__CUR_ENGINE(页面内置的现引擎)。
 *   · 每次决策从 view 重建内核状态(别家手牌补填,网络特征不读它们),重建不了或抛异常 → 记账并交还现引擎,牌桌不会卡住。
 * 规则仍以页面为准:网络给的牌不合法时牌桌有 checkThrow / isLegalFollow 兜底。 */
'use strict';
const fs=require('fs'), path=require('path');
const ROOT=path.join(__dirname,'..'), AI3=path.join(ROOT,'ai3');

function build(netDir,name){
  const dir=path.resolve(ROOT,netDir);
  const man=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'));
  const meta=JSON.parse(fs.readFileSync(path.join(dir,'meta.json'),'utf8'));
  const w=fs.readFileSync(path.join(dir,'weights.f32'));
  const want=4*man.tensors.reduce((a,t)=>a+t.n,0);
  if(w.length!==want) throw new Error(`weights.f32 长度 ${w.length} ≠ manifest 要的 ${want}`);
  const mods=['kernel','feat','net','policy','view-state'].map(m=>{
    const src=fs.readFileSync(path.join(AI3,m+'.js'),'utf8');
    return `__defs[${JSON.stringify(m)}]=function(module,exports,require){\n${src}\n};`;
  }).join('\n');
  const N=JSON.stringify(name);
  const out=`/* 80分 策略网络引擎 ${name}(权重 ${path.relative(ROOT,dir)},迭代 ${meta.iter},自对弈 ${meta.games} 局)。
 * 由 engines/build-nn.js 生成,不要手改。权重在同目录 ${name}.f32,首次加载约 ${(w.length/1048576).toFixed(0)} MB。 */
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
var K=__req('kernel'), Net=__req('net'), NetPolicy=__req('policy'), VS=__req('view-state');

// ---- 适配层 ----
var NAME=${N};
var MAN=${JSON.stringify(man)};
var META=${JSON.stringify(meta)};
var SRC=document.currentScript&&document.currentScript.src;   // 必须同步取:异步回调里 currentScript 已是 null
var st=K.newState(), P=null, warned={};
var stat={lead:0,follow:0,fallback:0,skips:{},ms:0,policy:null,meta:META};
function now(){ return typeof performance!=='undefined'?performance.now():Date.now(); }
function base(){ var b=window.__CUR_ENGINE; if(!b) throw new Error('nn 引擎:页面没有设置 window.__CUR_ENGINE'); return b; }
function fallback(reason){
  stat.fallback++; stat.skips[reason]=(stat.skips[reason]||0)+1;
  if(!warned[reason]){ warned[reason]=1; console.warn('[nn 引擎] 交还内置引擎:'+reason); }
}
// 网络选的牌种 → view.hand 里的牌对象(按花色 / 点数配,同一个对象不会给两次)
function pickCards(hand){
  var i=P.choose(st), p=K.pos[i], L=P.buf[p], used=[], out=[];
  if(!(L>=1)) throw new Error('网络没给出候选');
  for(var k=0;k<L;k++){
    var t=P.buf[p+1+k], c=null;
    for(var j=0;j<hand.length;j++) if(used.indexOf(j)<0&&VS.typeOf(hand[j])===t){ used.push(j); c=hand[j]; break; }
    if(!c) throw new Error('选出的牌手里没有');
    out.push(c);
  }
  return out;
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
    var cards=pickCards(view.hand);
    if(isLead) stat.lead++; else stat.follow++;
    return {cards:cards,reason:'策略网络'};
  }catch(e){
    fallback('异常:'+(e&&e.message||e)); return fb();
  }finally{ stat.ms+=now()-t0; }
}
function aiChooseLead(view){ return decide(view,[],true,function(){ return base().aiChooseLead(view); }); }
function aiChooseFollow(view,plays){ return decide(view,plays,false,function(){ return base().aiChooseFollow(view,plays); }); }

var engine={ver:NAME,aiChooseLead:aiChooseLead,aiChooseFollow:aiChooseFollow,
  aiDeclDecide:function(){ var b=base(); return b.aiDeclDecide.apply(b,arguments); },
  scoreDeclOption:function(){ var b=base(); return b.scoreDeclOption.apply(b,arguments); },
  aiDiscard:function(){ var b=base(); return b.aiDiscard.apply(b,arguments); },
  get AIP(){ return base().AIP; },
  stat:stat};

var waits=(window.__ENGINE_WAIT=window.__ENGINE_WAIT||{});
var pr=waits[NAME]=fetch(new URL(NAME+'.f32',SRC)).then(function(r){
  if(!r.ok) throw new Error('权重请求失败 '+(r.status||''));
  return r.arrayBuffer();
}).then(function(ab){
  var want=0; MAN.tensors.forEach(function(t){ want+=4*t.n; });
  if(ab.byteLength!==want) throw new Error('权重长度 '+ab.byteLength+' ≠ '+want);
  P=new NetPolicy(new Net(MAN,new Float32Array(ab)),K.makeRng(1));
  stat.policy=P.stat;
  (window.__ENGINES=window.__ENGINES||{})[NAME]=engine;
});
pr.catch(function(){});   // 页面那边会处理失败;这里挂一个空处理,免得没人接时报 unhandledrejection
})();
`;
  fs.writeFileSync(path.join(__dirname,name+'.js'),out);
  fs.writeFileSync(path.join(__dirname,name+'.f32'),w);
  console.log(`engines/${name}.js  ${(out.length/1024).toFixed(0)} KB   engines/${name}.f32  ${(w.length/1048576).toFixed(1)} MB  ← ${path.relative(ROOT,dir)} (iter ${meta.iter}, ${meta.games} 局)`);
}
if(require.main===module) build(process.argv[2]||'ai3/out/net-rl1',process.argv[3]||'nn-rl1');
module.exports={build};
