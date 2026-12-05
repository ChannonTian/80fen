/* ai3/bid-hints.js —— 引擎自己对每个合法选项的判断(亮主网络 v3 的候选特征)。
 *   const {pre,h}=BH.engineHints(E,D,legal);
 *   pre = 与 opening.js enginePre(E,D) 逐字相同的裸判断 {re,d:{opt,margin,pass}|null}(同一套引擎函数,没有重写公式);
 *   h   = {m:[每个 legal 选项的边际 m_o = scoreDeclOption(D,o).score − base − th(加固项为 0)],  量化到 1/16
 *          top:引擎最高分选项在 legal 里的下标(没有非加固选项 → -1),
 *          pass:top 的边际 ≥ 0(= aiDeclDecide 的 pass,用精确值判,不看量化后的数),
 *          reIdx:引擎选加固的那个 legal 下标(asPair>asSingle),否则 -1,
 *          hasRe:此刻能加固(canReinforce2),
 *          rm:asPair − asSingle(量化到 1/16;不能加固时 0)}
 * legal = D.legal()(opening.js:加固项在最前,其后是 declOptions(+王对)里压得过的,顺序与 aiDeclDecide 的 legal 一致)。
 * 引擎自己的 legal(含 hasPair 标记)用同样的函数重建,按顺序一一对应。base / th 取自 aiDeclDecide 的返回(baseline / threshold),不重算。 */
'use strict';
const Q=16, QMAX=32000;
const qz=x=>Math.max(-QMAX,Math.min(QMAX,Math.round(x*Q)))/Q;
function engineHints(E,D,legal){
  let re=null, hasRe=false, rm=0, reIdx=-1;
  if(E.canReinforce2(D.curDecl,D.seat,D.vis,D.trumpRank,D.rebelHappened)){
    hasRe=true;
    const asPair=E.scoreDeclOption(D,{suit:D.curDecl.suit,strength:2}).score;
    const asSingle=E.scoreDeclOption(D,{suit:D.curDecl.suit,strength:1,hasPair:true}).score;
    rm=qz(asPair-asSingle);
    if(asPair>asSingle) re={suit:D.curDecl.suit,strength:2};
  }
  const d=E.aiDeclDecide(D);
  const pre={re,d:d?{opt:d.opt,margin:d.score-d.threshold,pass:d.pass}:null};
  const m=new Array(legal.length).fill(0);
  let top=-1;
  const nre=legal.length&&legal[0].re?1:0;
  if(nre&&re) reIdx=0;
  if(d){
    const cands=[...E.declOptions(D.vis,D.trumpRank)], jp=E.jokerPairOf(D.vis); if(jp) cands.push(jp);
    const eo=cands.filter(o=>E.canOverride(D.curDecl,o,D.seat));
    if(eo.length!==legal.length-nre) throw new Error('bid-hints: 引擎选项数与 legal 不一致');
    const dm=d.score-d.threshold;
    for(let i=0;i<eo.length;i++){
      const o=eo[i], li=nre+i;
      if(o.suit!==legal[li].suit||o.strength!==legal[li].strength) throw new Error('bid-hints: 选项顺序与 legal 不一致');
      const isTop=o.suit===d.opt.suit&&o.strength===d.opt.strength&&!!o.hasPair===!!d.opt.hasPair;
      if(isTop) top=li;
      m[li]=isTop?dm:(eo.length===1?dm:E.scoreDeclOption(D,o).score-d.baseline-d.threshold);
    }
    for(let i=0;i<m.length;i++) if(!(nre&&i===0)) m[i]=qz(m[i]);
    if(top<0) throw new Error('bid-hints: 找不到引擎最高分选项');
  }
  const h={m,top,pass:!!(d&&d.pass),reIdx,hasRe,rm};
  return {pre,h};
}
/* 校验:hints 与 enginePre 逐项一致(给检查脚本用)。返回错误描述或 null。 */
function check(E,D,legal,enginePre){
  const A=enginePre(E,D), {pre,h}=engineHints(E,D,legal);
  const same=(a,b)=>(!a&&!b)||(a&&b&&a.suit===b.suit&&a.strength===b.strength);
  if(!same(A.re,pre.re)) return 're 不一致';
  if(!A.d!==!pre.d) return 'd 有无不一致';
  if(A.d){ if(!same(A.d.opt,pre.d.opt)||A.d.pass!==pre.d.pass||A.d.margin!==pre.d.margin) return 'd 不一致';
    if(h.top<0||!same(legal[h.top],A.d.opt)) return 'top 不是引擎选项';
    if(h.pass!==A.d.pass) return 'pass 不一致';
    // top 的量化边际必须是所有选项里最大的(并列允许),符号与 pass 一致
    const mt=h.m[h.top]; for(let i=0;i<h.m.length;i++) if(!(legal[i].re)&&h.m[i]>mt+1e-9) return '有选项边际高于 top';
    if(A.d.pass&&mt<-0.0625-1e-9) return 'pass 但边际为负'; if(!A.d.pass&&mt>0.0625+1e-9) return '不动但边际为正'; }
  if(h.reIdx>=0!==!!A.re) return 'reIdx 与 re 不一致';
  return null;
}
module.exports={engineHints,check,Q};
