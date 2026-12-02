/* ai3/rl/actor.js —— 自对弈 actor(一个 node 进程)。
 *   node ai3/rl/actor.js --root=ai3/out/rl --tag=a0 --w=0 [--gpb=100] [--maxfiles=60]            (RL:一直跑到 <root>/STOP)
 *   node ai3/rl/actor.js --root=... --tag=c0 --w=0 --mode=critic --out=<目录> --games=N --keep=0.3  (评论家预训练数据:四家都是 net-r3b 采样)
 * RL 每批 gpb 局写一个 <root>/traj/t_<ver>_<tag>_<n>.bin:
 *   对手分配(按局,种子决定):55.6% 四家都是当前策略(两队都记)/ 22.2% 学习队 vs 历史检查点 / 22.2% 学习队 vs net-r3b(其余份额给引擎对手,在 engine-actor.js 里);
 *   学习队的座位按 softmax 采样出牌并记录;对手方 argmax,不记录。 */
'use strict';
const fs=require('fs'), path=require('path');
const L=require('./lib.js'), {K}=L;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const ROOT=path.resolve(arg('root','ai3/out/rl')), TAG=arg('tag','a0'), W=+arg('w','0'), GPB=+arg('gpb','100'), MAXF=+arg('maxfiles','60');
const MIX=arg('mix','default'), MODE=arg('mode','rl'), REF=path.resolve(arg('ref',path.join(__dirname,'..','out','net-r3b')));
const E=require('../../ai2/sim.js').loadEngine();
const rd=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const exists=f=>fs.existsSync(f);

function runCritic(){
  const out=path.resolve(arg('out')), N=+arg('games','1000'), keep=+arg('keep','0.3'), seed0=+arg('seed0','200000000')+W*5000000;
  fs.mkdirSync(out,{recursive:true});
  const pol=L.mkPolicy(REF,'ref'), roles=[0,1,2,3].map(()=>({pol,sample:true,record:true}));
  const stF=path.join(out,`state-${TAG}.json`); let cnt=exists(stF)?rd(stF).cnt:0;
  const rec=new L.Rec(true); const t0=Date.now();
  while(cnt<N && !exists(path.join(out,'STOP'))){
    rec.reset(); const n0=cnt;
    for(let g=0;g<GPB&&cnt<N;g++,cnt++){
      const seed=seed0+cnt, op=L.opening(E,seed);
      L.playKernelGame(op,roles,rec,g,K.makeRng(seed*977+5),keep);
    }
    rec.flush(path.join(out,`c_${TAG}_${String(n0).padStart(8,'0')}.bin`),{games:cnt-n0,keep,seed0:seed0+n0});
    fs.writeFileSync(stF,JSON.stringify({cnt}));
    console.log(`${TAG} ${cnt}/${N} 局 ${((Date.now()-t0)/1000).toFixed(0)}s`);
  }
}

function runRL(){
  const trajDir=path.join(ROOT,'traj'), poolDir=path.join(ROOT,'pool'); fs.mkdirSync(trajDir,{recursive:true});
  const stF=path.join(ROOT,`actor-${TAG}.json`); let cnt=exists(stF)?rd(stF).cnt:0;
  const seed0=+arg('seed0','50000000')+W*10000000;
  const ref=L.mkPolicy(REF,'ref'); let cur=null, curVer=-1; const hist=new Map();
  const rec=new L.Rec(false); const t0=Date.now(); let tot=0, nb=0;
  for(;;){
    if(exists(path.join(ROOT,'STOP'))) break;
    if(fs.readdirSync(trajDir).filter(f=>f.endsWith('.bin')).length>=MAXF){ Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2000); continue; }
    let cj; try{ cj=rd(path.join(ROOT,'cur.json')); }catch(e){ Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000); continue; }
    if(cj.ver!==curVer){ try{ cur=L.mkPolicy(path.join(ROOT,cj.dir),'cur'); curVer=cj.ver; }catch(e){ continue; } }
    const pool=exists(poolDir)?fs.readdirSync(poolDir).filter(f=>f.startsWith('h')).sort():[];
    for(const k of [...hist.keys()]) if(!pool.includes(k)) hist.delete(k);
    rec.reset(); const stats={self:{n:0},hist:{n:0,pts:0,u:0},ref:{n:0,pts:0,u:0}}; const n0=cnt; let nGames=0;
    for(let g=0;g<GPB;g++,cnt++){
      const seed=seed0+cnt, rr=K.makeRng(seed*6151+3), u=rr();
      let type=MIX==='refonly'?'ref':u<0.5556?'self':u<0.7778?'hist':'ref';
      let opp=ref;
      if(type==='hist'){ if(!pool.length) type='ref'; else {
        const name=pool[(rr()*pool.length)|0];
        if(!hist.has(name)){ let p=null; try{ p=L.mkPolicy(path.join(poolDir,name),name); }catch(e){}   // learner 可能刚把它从池里删掉
          if(p){ if(hist.size>=4) hist.delete(hist.keys().next().value); hist.set(name,p); } }
        if(hist.has(name)) opp=hist.get(name); else type='ref'; } }
      const op=L.opening(E,seed), lt=rr()<0.5?0:1;           // 学习队
      const roles=[0,1,2,3].map(s=> type==='self'||(s&1)===lt ? {pol:cur,sample:true,record:true} : {pol:opp,sample:false,record:false});
      const g0=rec.nd;
      const {res}=L.playKernelGame(op,roles,rec,g,K.makeRng(seed*977+5));
      const S=stats[type]; S.n++; nGames++;
      if(type!=='self'){ const np=res.declTeam===lt?200-res.total:res.total; S.pts+=np-100; S.u+=L.utility(res,lt,res.declTeam); }
    }
    rec.flush(path.join(trajDir,`t_${String(curVer).padStart(6,'0')}_${TAG}_${String(n0).padStart(8,'0')}.bin`),{ver:curVer,games:nGames,stats,tag:TAG});
    fs.writeFileSync(stF,JSON.stringify({cnt})); tot+=nGames; nb++;
    if(nb%10===0) console.log(`${TAG} ${tot} 局 ${(tot/((Date.now()-t0)/1000)).toFixed(1)} 局/秒 ver ${curVer}`);
  }
}
if(MODE==='critic') runCritic(); else runRL();
