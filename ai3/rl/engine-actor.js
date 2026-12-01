/* ai3/rl/engine-actor.js —— 学习队(当前策略,采样,记录)对现引擎(80fen-test.html 默认,带收官搜索)。引擎慢(约 2 秒/局),单进程常驻。
 *   node ai3/rl/engine-actor.js --root=ai3/out/rl --tag=e0 [--gpb=10]
 * 做法同 gen-records.js:引擎座位用 aiChooseLead / aiChooseFollow,学习队的选择用内核特征 + 网络;每手同步回内核。 */
'use strict';
const fs=require('fs'), path=require('path');
const L=require('./lib.js'), {K,F}=L;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const ROOT=path.resolve(arg('root','ai3/out/rl')), TAG=arg('tag','e0'), GPB=+arg('gpb','10'), SEED0=+arg('seed0','90000000');
const E=require('../../ai2/sim.js').loadEngine();
const rd=f=>JSON.parse(fs.readFileSync(f,'utf8')), exists=f=>fs.existsSync(f);
const ST=K.newState(), KB=new Uint8Array(64), sleep=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
let nsync=0;
function sync(cards,isLead){
  const ts=cards.map(c=>c.id%54).sort((a,b)=>a-b); KB[0]=ts.length; for(let k=0;k<ts.length;k++) KB[1+k]=ts[k];
  if(isLead){ if(K.playLead(ST,KB,0)!==0) nsync++; } else K.playFollow(ST,KB,0);
}
function game(op,pol,lt,rec,gi,rngS){
  const {hands,buried,trump,declSeat,curDecl,rand}=op, history=[];
  K.reset(ST,op.hT,op.kT,op.ts,op.level,op.declSeat); pol.rng=K.makeRng(op.seed*31+1009+7);
  let leader=declSeat, defPoints=0, lastWinner=declSeat, lastLeadSize=1, tricks=0; const declTeam=declSeat%2, r0=rec.nd;
  while(hands.some(h=>h.length)){
    const plays=[];
    for(let i=0;i<4;i++){
      const seat=(leader+i)%4, view={seat,hand:hands[seat],trump,declSeat,history:[...history,...plays],buriedKnown:seat===declSeat?buried:[],curDecl};
      let cards; const mine=(seat&1)===lt;
      if(mine){
        const n=L.evalPolicy(pol,ST); let k=0;
        if(n>1){ k=L.sample(pol.sc,n,rngS()); F.omniFeat(ST,seat,L.OM,0); rec.add(pol.S,L.OM,pol.C,n,k,gi*4+seat,L.lastLogp()); }
        const p=K.pos[k], Ln=pol.buf[p], used=new Set(); cards=[];
        for(let q=0;q<Ln;q++){ const t=pol.buf[p+1+q], c=hands[seat].find(x=>x.id%54===t&&!used.has(x.id)); used.add(c.id); cards.push(c); }
      }
      if(i===0){
        if(!mine) cards=E.aiChooseLead(view).cards;
        const chk=E.checkThrow(hands,seat,cards,trump); if(!chk.ok) cards=chk.forced;
      }else{
        const lead=E.classify(plays[0].cards,trump);
        if(!mine) cards=E.aiChooseFollow(view,plays).cards;
        if(!E.isLegalFollow(hands[seat],lead,cards,trump)) cards=E.genFollow(hands[seat],lead,trump,rand);
      }
      sync(cards,i===0); cards.forEach(c=>E.removeCard(hands[seat],c)); plays.push({seat,cards});
    }
    history.push(...plays); lastLeadSize=plays[0].cards.length;
    const res=E.resolveTrick(plays,trump); leader=res.winner; lastWinner=res.winner; tricks++;
    if(res.winner%2!==declTeam) defPoints+=res.points;
    if(tricks>60) throw new Error('too many tricks');
  }
  const sc=K.score(ST), res={total:sc.total,defendersWin:sc.defendersWin,ups:sc.ups,declTeam:ST.declarer&1};
  const u=[L.utility(res,0,res.declTeam),L.utility(res,1,res.declTeam)];
  for(let d=r0;d<rec.nd;d++) rec.ret[d]=u[rec.seq[d]&1];
  return res;
}
const trajDir=path.join(ROOT,'traj'); fs.mkdirSync(trajDir,{recursive:true});
const stF=path.join(ROOT,`actor-${TAG}.json`); let cnt=exists(stF)?rd(stF).cnt:0;
let cur=null, curVer=-1; const rec=new L.Rec(false); const t0=Date.now(); let tot=0;
for(;;){
  if(exists(path.join(ROOT,'STOP'))) break;
  let cj; try{ cj=rd(path.join(ROOT,'cur.json')); }catch(e){ sleep(1000); continue; }
  if(cj.ver!==curVer){ try{ cur=L.mkPolicy(path.join(ROOT,cj.dir),'cur'); curVer=cj.ver; }catch(e){ continue; } }
  rec.reset(); const stats={eng:{n:0,pts:0,u:0}}; const n0=cnt;
  for(let g=0;g<GPB;g++,cnt++){
    const seed=SEED0+cnt, rr=K.makeRng(seed*6151+3), lt=rr()<0.5?0:1, op=L.opening(E,seed);
    let res; try{ res=game(op,cur,lt,rec,g,K.makeRng(seed*977+5)); }catch(e){ console.error('seed',seed,e.message); continue; }
    const S=stats.eng; S.n++; const np=res.declTeam===lt?200-res.total:res.total; S.pts+=np-100; S.u+=L.utility(res,lt,res.declTeam);
  }
  rec.flush(path.join(trajDir,`t_${String(curVer).padStart(6,'0')}_${TAG}_${String(n0).padStart(8,'0')}.bin`),{ver:curVer,games:stats.eng.n,stats,tag:TAG,nsync});
  fs.writeFileSync(stF,JSON.stringify({cnt})); tot+=stats.eng.n;
  console.log(`${TAG} ${tot} 局 ${((Date.now()-t0)/1000/tot).toFixed(2)} 秒/局 ver ${curVer} 学习队对引擎 ${stats.eng.n?(stats.eng.pts/stats.eng.n).toFixed(2):'-'} 分/局 内核不符 ${nsync}`);
}
