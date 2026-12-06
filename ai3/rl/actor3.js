/* ai3/rl/actor3.js —— 阶段 3 自对弈 actor(一个 node 进程):整局 = 真实开局(亮主 + 扣底网络,采样)+ 打牌网络(采样),三类决策都记。
 *   node ai3/rl/actor3.js --root=ai3/out/rl3 --tag=a0 --w=0 [--gpb=100] [--maxfiles=60]            (RL:一直跑到 <root>/STOP)
 *   node ai3/rl/actor3.js --root=ai3/out/rl3 --mode=critic3 --init=<三件套> --out=<目录> --tag=c0 --w=0 --games=N   (亮主 / 扣底评论家预训练数据:四家都是初始(软化)三件套采样,只记亮主 / 扣底步)
 * RL 每批 gpb 局写一个 <root>/traj/t_<ver>_<tag>_<n>.bin(traj3 格式,见 lib3.js writeTraj3):
 *   对手分配(按局,种子决定):55.6% 四家都是当前策略(两队都记)/ 22.2% 学习队 vs 历史三件套 / 22.2% 学习队 vs 参考三件套(net-rl1 + bid-v3 + bury-v1,argmax);其余份额给 engine-actor3.js。
 * 种子:actor 从 4.0e8 + w×1e7 起(评测用 1.0e6~1.6e6 与 1e8;open-data 用 3e8)。 */
'use strict';
const fs=require('fs'), path=require('path');
const X=require('./lib3.js'), {L,K}=X;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const ROOT=path.resolve(arg('root','ai3/out/rl3')), TAG=arg('tag','a0'), W=+arg('w','0'), GPB=+arg('gpb','100'), MAXF=+arg('maxfiles','60');
const MIX=arg('mix','default'), MODE=arg('mode','rl'), REFD=path.resolve(arg('ref',path.join(__dirname,'..','out','ref3')));
const PRIOR=arg('prior','0')==='1';      // 2b-prior:当前打牌网络带先验输入(打牌记录的 S 行 = 656 + 216);不设 = 原样
const E=require('../../ai2/sim.js').loadEngine();
const rd=f=>JSON.parse(fs.readFileSync(f,'utf8')), exists=f=>fs.existsSync(f);
const sleep=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);

function runCritic(){
  const out=path.resolve(arg('out')), N=+arg('games','1000'), seed0=+arg('seed0','470000000')+W*1000000;
  fs.mkdirSync(out,{recursive:true});
  const cur=X.loadTriple(path.resolve(arg('init',path.join(ROOT,'init3'))),E,'init'), rec=new X.Recorder(), dec=X.mkDecider(E,cur,true,rec.hooks());
  const stF=path.join(out,`state-${TAG}.json`); let cnt=exists(stF)?rd(stF).cnt:0; const t0=Date.now();
  while(cnt<N&&!exists(path.join(out,'STOP'))){
    rec.reset(); const n0=cnt;
    for(let g=0;g<GPB&&cnt<N;g++,cnt++){
      const seed=seed0+cnt;
      X.playGame(E,seed,{learn:[true,true],cur,learnDec:dec,oppDec:dec,opp:cur,rec,gi:g,noPlayRec:true,rngS:K.makeRng(seed*977+5)});
    }
    X.writeTraj3(path.join(out,`c_${TAG}_${String(n0).padStart(8,'0')}.bin`),{games:cnt-n0,seed0:seed0+n0,tag:TAG,stats:{}},{bid:rec.bid,bury:rec.bury,play:null});
    fs.writeFileSync(stF,JSON.stringify({cnt}));
    console.log(`${TAG} ${cnt}/${N} 局 ${((Date.now()-t0)/1000).toFixed(0)}s  亮主步 ${rec.bid.nd} 扣底步 ${rec.bury.nd}`);
  }
}

function runRL(){
  const trajDir=path.join(ROOT,'traj'), poolDir=path.join(ROOT,'pool'); fs.mkdirSync(trajDir,{recursive:true});
  const stF=path.join(ROOT,`actor-${TAG}.json`); let cnt=exists(stF)?rd(stF).cnt:0;
  const seed0=+arg('seed0','400000000')+W*10000000;
  const ref=X.loadTriple(REFD,E,'ref'), refDec=X.mkDecider(E,ref,false);
  const rec=new X.Recorder(PRIOR?{prior:true}:undefined); let cur=null, curDec=null, curVer=-1; const hist=new Map();   // name → {T,dec}
  const t0=Date.now(); let tot=0, nb=0;
  for(;;){
    if(exists(path.join(ROOT,'STOP'))) break;
    if(fs.readdirSync(trajDir).filter(f=>f.endsWith('.bin')).length>=MAXF){ sleep(2000); continue; }
    let cj; try{ cj=rd(path.join(ROOT,'cur.json')); }catch(e){ sleep(1000); continue; }
    if(cj.ver!==curVer){ try{ cur=X.loadTriple(path.join(ROOT,cj.dir),E,'cur'); curDec=X.mkDecider(E,cur,true,rec.hooks()); curVer=cj.ver; }catch(e){ sleep(500); continue; }
      if(!!cur.play.net.prior!==PRIOR) throw new Error(`打牌网络 prior=${!!cur.play.net.prior} 与 --prior=${PRIOR?1:0} 不符`); }
    const pool=exists(poolDir)?fs.readdirSync(poolDir).filter(f=>f.startsWith('h')).sort():[];
    for(const k of [...hist.keys()]) if(!pool.includes(k)) hist.delete(k);
    rec.reset(); const stats={self:{n:0},hist:{n:0,pts:0,u:0},ref:{n:0,pts:0,u:0}}; const n0=cnt; let nGames=0, nRedeal=0; const fb0=curDec.stat.fallback;
    for(let g=0;g<GPB;g++,cnt++){
      const seed=seed0+cnt, rr=K.makeRng(seed*6151+3), u=rr();
      let type=MIX==='refonly'?'ref':u<0.5556?'self':u<0.7778?'hist':'ref';
      let opp=ref, oppDec=refDec;
      if(type==='hist'){ if(!pool.length) type='ref'; else {
        const name=pool[(rr()*pool.length)|0];
        if(!hist.has(name)){ let h=null; try{ const T=X.loadTriple(path.join(poolDir,name),E,name); h={T,dec:X.mkDecider(E,T,false)}; }catch(e){}   // learner 可能刚把它从池里删掉
          if(h){ if(hist.size>=4) hist.delete(hist.keys().next().value); hist.set(name,h); } }
        if(hist.has(name)){ opp=hist.get(name).T; oppDec=hist.get(name).dec; } else type='ref'; } }
      const lt=rr()<0.5?0:1, learn=type==='self'?[true,true]:[lt===0,lt===1];
      const {op,res}=X.playGame(E,seed,{learn,cur,learnDec:curDec,opp,oppDec,rec,gi:g});
      const S=stats[type]; S.n++; nGames++; if(op.redeals) nRedeal++;
      if(type!=='self'){ const np=res.declTeam===lt?200-res.total:res.total; S.pts+=np-100; S.u+=L.utility(res,lt,res.declTeam); }
    }
    X.writeTraj3(path.join(trajDir,`t_${String(curVer).padStart(6,'0')}_${TAG}_${String(n0).padStart(8,'0')}.bin`),{ver:curVer,games:nGames,stats,tag:TAG,nRedeal,fallback:curDec.stat.fallback-fb0},{bid:rec.bid,bury:rec.bury,play:rec.play});
    fs.writeFileSync(stF,JSON.stringify({cnt})); tot+=nGames; nb++;
    if(nb%10===0) console.log(`${TAG} ${tot} 局 ${(tot/((Date.now()-t0)/1000)).toFixed(1)} 局/秒 ver ${curVer} 亮主回退/扣底回退 ${curDec.stat.fallback}`);
  }
}
/* 自检用:--mode=dump --init=<三件套> --out=<traj3 文件> --games=N [--seed0=] —— 一个文件、三类决策都记(四家采样),另写 <out>.json:每局效用 + 三类每条记录的 chosen / seq / logp / ret(往返对账用) */
function runDump(){
  const out=path.resolve(arg('out')), N=+arg('games','200'), seed0=+arg('seed0','460000000');
  const cur=X.loadTriple(path.resolve(arg('init',path.join(ROOT,'init3'))),E,'init'), rec=new X.Recorder(cur.play.net.prior?{prior:true}:undefined), dec=X.mkDecider(E,cur,true,rec.hooks());
  const games=[]; rec.reset();
  for(let g=0;g<N;g++){
    const seed=seed0+g;
    const {op,res}=X.playGame(E,seed,{learn:[true,true],cur,learnDec:dec,oppDec:dec,opp:cur,rec,gi:g});
    games.push({seed,u:[L.utility(res,0,res.declTeam),L.utility(res,1,res.declTeam)],redeals:op.redeals});
  }
  X.writeTraj3(out,{games:N,seed0,tag:'dump',stats:{}},{bid:rec.bid,bury:rec.bury,play:rec.play});
  const side={games,sec:{}};
  for(const [t,r] of [['bid',rec.bid],['bury',rec.bury],['play',rec.play]]){ const nd=r.nd;
    side.sec[t]={nd,ncTot:r.ncTot,ch:Array.from(r.ch.subarray(0,nd)),seq:Array.from(r.seq.subarray(0,nd)),nc:Array.from(r.nc.subarray(0,nd)),logp:Array.from(r.logp.subarray(0,nd)),ret:Array.from(r.ret.subarray(0,nd))}; }
  fs.writeFileSync(out+'.json',JSON.stringify(side));
  console.log(`dump ${N} 局:亮主 ${rec.bid.nd} 步,扣底 ${rec.bury.nd} 步,打牌 ${rec.play.nd} 步 → ${out}`);
}
if(MODE==='critic3') runCritic(); else if(MODE==='dump') runDump(); else runRL();
