/* 单核 actor 速度:按对手类型(self = 四家当前策略采样并记录;ref = 学习队采样 + net-r3b argmax;eval = 两边都 argmax 不记录)各跑 N 局,含开局(引擎 1.5 ms)与特征记录。 */
'use strict';
const L=require('./lib.js'), {K}=L; const N=+((process.argv.find(x=>x.startsWith('--n='))||'--n=300').slice(4));
const E=require('../../ai2/sim.js').loadEngine(); const dir='ai3/out/net-r3b';
const cur=L.mkPolicy(dir,'cur'), ref=L.mkPolicy(dir,'ref'), rec=new L.Rec(false);
for(const type of ['self','ref','eval']){
  const t0=Date.now(); let dec=0; rec.reset();
  for(let g=0;g<N;g++){
    const seed=60000000+g, op=L.opening(E,seed);
    const roles=[0,1,2,3].map(s=> type==='self'?{pol:cur,sample:true,record:true}: (s&1)===0?{pol:cur,sample:type==='ref',record:type==='ref'}:{pol:ref,sample:false,record:false});
    L.playKernelGame(op,roles,rec,g,K.makeRng(seed*977+5)); if(g%100===99) rec.reset();
  }
  const sec=(Date.now()-t0)/1000; console.log(`${type}: ${N} 局 ${sec.toFixed(1)}s = ${(N/sec).toFixed(1)} 局/秒(单核)`);
}
