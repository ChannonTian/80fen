/* 自检 a:内核回放引擎牌谱到局末,scoreRound 结果和 levelUtility(双方各一个)与引擎自己算的逐局对照。
 *   node ai3/rl/check-reward.js [--games=1000] [--dir=ai3/out/rec] */
'use strict';
const path=require('path'), K=require('../kernel.js'), {replayGame,readRecs}=require('../replay.js'), L=require('./lib.js');
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const G=+arg('games','1000'), DIR=arg('dir',path.join(__dirname,'..','out','rec'));
const E=require('../../ai2/sim.js').loadEngine();
console.log('egPointsEps(引擎)=',E.AIP.egPointsEps,' lib.EPS=',L.EPS);
const card=t=>({rank:t<52?t%13+2:t,suit:t<52?'SHDC'[(t/13)|0]:'X'});
let n=0, badReplay=0, badSc=0, badU=0, maxDu=0, nU=0; const stat={decl:0,win:0};
for(const rec of readRecs(path.join(DIR))){
  if(n>=G) break; n++;
  let S=null; const r=replayGame(rec,st=>{ S=st; });
  if(!r.ok){ badReplay++; continue; }
  const ks=K.score(S), kres={total:ks.total,defendersWin:ks.defendersWin,ups:ks.ups};
  const es=E.scoreRound({defPoints:rec.dp,kitty:rec.k.map(card),defWonLastTrick:!!rec.wl,lastLeadSize:rec.ll});
  const eups=es.defendersWin?es.defenderLevelsUp:es.declarerLevelsUp;
  if(es.total!==ks.total||es.defendersWin!==ks.defendersWin||eups!==ks.ups) badSc++;
  const dt=S.declarer&1; if(dt!==(rec.dc&1)) badSc++;
  for(const team of [0,1]){
    const ue=E.levelUtility(es,team,rec.dc&1), uk=L.utility(kres,team,dt); nU++;
    const d=Math.abs(ue-uk); if(d>maxDu) maxDu=d; if(d>1e-12) badU++;
  }
}
console.log(`回放 ${n} 局:回放不一致 ${badReplay};scoreRound(total / 胜负 / 升级数 / 庄队)与引擎不一致 ${badSc};levelUtility 与引擎不一致 ${badU}/${nU}(两队各算一次,最大差 ${maxDu})`);
process.exit(badReplay||badSc||badU?1:0);
