/* ai3/bid-hints-check.js —— 引擎提示(bid-hints.js)与 enginePre 逐项一致的断言。
 *   node ai3/bid-hints-check.js [种子起点=700000000] [局数=20000]
 * 跑真实开局(四家引擎),每个「有合法选项」的决策点:hints.pre 必须与 enginePre 完全相同;top = 引擎选项;pass / 符号 / 加固一致。 */
'use strict';
const OD=require('./open-data.js'), OP=require('./opening.js'), BH=require('./bid-hints.js');
const a=process.argv.slice(2), S0=+(a[0]||700000000), N=+(a[1]||20000);
const E=OD.loadE(), eng=OP.engineDecider(E,'ui');
let n=0, bad=0, multi=0, re=0, act=0; const msgs={};
const dec={trusted:true,pre:eng.pre,lowRebel:eng.lowRebel,discard:eng.discard,
  decl(D){ const legal=D.legal(); if(legal.length){ n++; const e=BH.check(E,D,legal,OP.enginePre); if(e){ bad++; msgs[e]=(msgs[e]||0)+1; }
    const {h}=BH.engineHints(E,D,legal); if(legal.length>(h.hasRe?2:1)) multi++; if(h.reIdx>=0) re++; if(h.top>=0&&h.pass) act++; }
    return eng.decl(D); }};
for(let s=S0+1;s<=S0+N;s++){ const M=OP.sampleMatch(E.rng(s*31+7)); OP.run(E,s,M,{deciders:()=>dec,fullRebel:s%7===0?'redeal':'off'}); }
console.log(JSON.stringify({openings:N,decisions:n,mismatch:bad,msgs,multiOption:multi,reinforceChosen:re,engineActs:act}));
process.exit(bad?1:0);
