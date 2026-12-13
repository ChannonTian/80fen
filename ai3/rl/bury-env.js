/* ai3/rl/bury-env.js —— 扣底搜索的共用装配:引擎 E、c0773 三件套、c0758 扣底网络、温度副本、搜索器。 */
'use strict';
const path=require('path');
const X=require('./lib3.js');
const BS=require('../bury-search.js');
const ROOT=path.resolve(__dirname,'../out');
function setup(o){
  o=o||{};
  const E=require('../../ai2/sim.js').loadEngine();
  const T=X.loadTriple(path.join(ROOT,'rl3/ckpt/c0773'),E,'c0773');
  const B758=new X.BuryPolicy(X.CandNet.load(path.join(ROOT,'rl4p/ckpt/c0758/bury')),null);
  const mkSoft=tau=>{ const b=new X.BuryPolicy(X.CandNet.load(path.join(ROOT,'rl3/ckpt/c0773/bury')),null); const net=b.net; for(let k=0;k<net.h2;k++) net.ow[k]*=tau; net.ob[0]*=tau; return b; };
  const nets={n773:T.bury,n758:B758,samp:[{tag:'smpT1',pol:T.bury,n:4},{tag:'smpT2',pol:mkSoft(0.5),n:6},{tag:'smpT3',pol:mkSoft(0.33),n:6}]};
  const S=BS.create({E,play:T.play,nets});
  return {X,BS,E,T,B758,S,nets,ROOT,dn:X.mkDecider(E,T,false)};
}
module.exports={setup};
