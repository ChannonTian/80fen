/* ai3/gen-opening-m.js —— 生成整场状态池 ai3/opening-m.json(给 opening.js 的 sampleMatch 抽样)。
 *   node ai3/gen-opening-m.js part <起始场号> <场数> <输出>   跑若干场、记下每局开局时的 M
 *   node ai3/gen-opening-m.js merge <输出> <part...>          合并
 * 一场 = 引擎对引擎(界面语义开局 + 内核打牌,网络 net-rl1 四家 argmax)从 2 打到有一队过 A;
 * 每局开局前记 [级数0,级数1,庄家(-1 无庄盘),局序号,played0,played1]。 */
'use strict';
const fs=require('fs'), path=require('path');
const O=require('./opening.js'), L=require('./rl/lib.js');
function loadE(f){ const vm=require('vm');
  const b=[...fs.readFileSync(f,'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
  const ctx={module:{exports:{}},console,Math,Object,Array,Set,Map,JSON,String,Number};
  ctx.globalThis=ctx; vm.createContext(ctx); vm.runInContext(b[0],ctx); return ctx.module.exports; }
const a=process.argv.slice(2);
if(a[0]==='merge'){
  const m=[]; let matches=0, rounds=0;
  for(const f of a.slice(2)){ const j=JSON.parse(fs.readFileSync(f,'utf8')); m.push(...j.m); matches+=j.matches; }
  fs.writeFileSync(a[1],JSON.stringify({note:'整场状态池:[级数0,级数1,庄家,局序号,played0,played1];由 ai3/gen-opening-m.js 生成',matches,n:m.length,m}));
  console.log('merged',matches,'matches',m.length,'rounds'); process.exit(0);
}
const [,s0,cnt,out]=a;
const E=loadE(path.join(__dirname,'..','80fen-test.html'));
const dec=O.engineDecider(E,'ui');
const pol=L.mkPolicy(path.join(__dirname,'out','net-rl1'));
const roles=[0,1,2,3].map(()=>({pol,sample:false,record:false}));
const gates=[2,5,10,13], m=[]; let matches=0;
for(let ms=+s0; ms<+s0+ +cnt; ms++){
  const M={levels:[2,2],dealer:-1,round:0,played:[-1,-1]};
  for(let r=0;r<200;r++){
    m.push([M.levels[0],M.levels[1],M.dealer,M.round,M.played[0],M.played[1]]);
    const op=O.run(E,ms*1000+r+1,M,{deciders:()=>dec,gates});
    const {res}=L.playKernelGame(op,roles,null,0,null);
    const sc=res.defendersWin?{defendersWin:true,defenderLevelsUp:res.ups}:{defendersWin:false,declarerLevelsUp:res.ups};
    const adv=E.advanceMatch(M.levels,op.declSeat,sc,gates,M.played);
    M.levels=adv.levels; M.dealer=adv.dealer; M.round++; if(adv.played) M.played=adv.played;
    if(adv.matchOver) break;
  }
  matches++;
}
fs.writeFileSync(out,JSON.stringify({matches,m}));
console.log('part',s0,cnt,'->',m.length,'rounds');
